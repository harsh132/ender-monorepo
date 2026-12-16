/** One worker of `./cpu-pool.ts`. A file of its own in the build (`cpuWorkerOptions`, `../build.mjs`). */
import initPoseidon from '@railgun-community/poseidon-hash-wasm';
import initCurve25519 from '@railgun-community/curve25519-scalarmult-wasm';

import type { CpuReply, CpuTask } from './cpu-pool';
import { runTask } from './cpu-tasks';

const ready = Promise.all([initPoseidon(), initCurve25519()]);
/** `self` is a worker scope here; the DOM lib types it as a window. */
const reply = (msg: CpuReply): void => (self as unknown as { postMessage(m: unknown): void }).postMessage(msg);

self.onmessage = (event: MessageEvent<CpuTask>) => {
  ready
    .then(() => runTask(event.data))
    .then(
      (result) => reply({ ok: true, result }),
      (e: unknown) => reply({ ok: false, error: e instanceof Error ? e.message : String(e) }),
    );
};
