/**
 * Worker threads for the two large calculations of a first scan: the notes' trial decryption and the
 * Merkle trees' hashes (`./cpu-worker.ts`). They start at the first large job and stop when no job
 * comes for a while. A lock replaces the engine's document, and its workers end with it.
 *
 * A failure is never an answer: the caller then does the work on its own thread, as RAILGUN does.
 */

/** A note as the decryption needs it: the ciphertext, and what gives its keys. */
export type SealedNote =
  | { type: 'transact' | 'legacy'; points: [string, string]; iv: string; tag: string; data: string[]; memo: string | string[] }
  | { type: 'shield'; point: string; bundle: string[] };

export type CpuTask =
  /** The nodes over 2^n leaves, from the leaves' parents to the root: one array for each level. */
  | { kind: 'tree'; leaves: string[] }
  /** For each note: whether the viewing key opens it, as the receiver or as the sender. */
  | { kind: 'opens'; viewingKey: Uint8Array; notes: SealedNote[] };
export type CpuResult = { tree: string[][]; opens: boolean[] };
export type CpuReply = { ok: true; result: unknown } | { ok: false; error: string };

/** The number of workers: two threads stay free, for the engine and for its database. */
export const poolSize = (threads: number | undefined): number => Math.max(1, Math.min(8, (threads || 1) - 2));

const IDLE_MS = 10_000;

export type CpuPool = {
  size: number;
  run<K extends CpuTask['kind']>(tasks: Extract<CpuTask, { kind: K }>[]): Promise<CpuResult[K][]>;
  stop(): void;
};

export const createCpuPool = (make: () => Worker, size = poolSize(navigator.hardwareConcurrency)): CpuPool => {
  type Job = { task: CpuTask; resolve: (v: unknown) => void; reject: (e: Error) => void };
  type Slot = { worker: Worker; job: Job | null };
  let slots: Slot[] = [];
  const queue: Job[] = [];
  let idle: ReturnType<typeof setTimeout> | undefined;
  /** A worker that cannot run here will not run later either. */
  let broken: Error | null = null;

  const stop = (why = new Error('The calculation workers stopped.')): void => {
    clearTimeout(idle);
    for (const s of slots) {
      s.worker.terminate();
      s.job?.reject(why);
    }
    slots = [];
    for (const job of queue.splice(0)) job.reject(why);
  };

  const next = (slot: Slot): void => {
    slot.job = queue.shift() ?? null;
    if (slot.job) return slot.worker.postMessage(slot.job.task);
    if (slots.some((s) => s.job)) return;
    clearTimeout(idle);
    idle = setTimeout(stop, IDLE_MS);
  };

  const start = (): void => {
    for (let i = 0; i < size; i++) {
      const slot: Slot = { worker: make(), job: null };
      slot.worker.onmessage = (e: MessageEvent<CpuReply>) => {
        const job = slot.job;
        if (e.data.ok) job?.resolve(e.data.result);
        else job?.reject(new Error(e.data.error));
        next(slot);
      };
      slot.worker.onerror = (e) => {
        broken = new Error(`A calculation worker failed: ${e.message || 'it did not start'}`);
        stop(broken);
      };
      slots.push(slot);
    }
  };

  return {
    size,
    run: (tasks) => {
      if (broken) return Promise.reject(broken);
      clearTimeout(idle);
      const done = Promise.all(tasks.map((task) => new Promise((resolve, reject) => queue.push({ task, resolve, reject }))));
      if (!slots.length) start();
      for (const s of slots) if (!s.job) next(s);
      return done as Promise<never>;
    },
    stop: () => stop(),
  };
};
