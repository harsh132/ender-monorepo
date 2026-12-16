// The lock while a transaction runs: what it waits for, and what ends the wait.
import { expect, test } from 'bun:test';

import { createLocker } from '../src/core/lock';

const cell = <S>(value: S) => {
  const listeners = new Set<() => void>();
  return {
    getState: () => value,
    subscribe: (l: () => void) => (listeners.add(l), () => listeners.delete(l)),
    set: (next: S) => {
      value = next;
      for (const l of listeners) l();
    },
  };
};
const setup = () => {
  const own = cell({ phase: 'idle' });
  const sites = cell({ sending: 0 });
  const status = cell({ status: 'unlocked' });
  let locks = 0;
  const lock = (): void => {
    locks++;
    status.set({ status: 'locked' });
  };
  return { own, sites, status, lock, locks: () => locks, locker: createLocker({ own, sites, vault: { ...status, lock } }) };
};

test('with nothing that runs, it locks at once', () => {
  const t = setup();
  t.locker.whenDone();
  expect(t.locks()).toBe(1);
  expect(t.locker.getState()).toEqual({ running: null, waits: false });
});

test('it waits for the proof, the send and the transactions of the sites, then locks one time', () => {
  const t = setup();
  t.own.set({ phase: 'proving' });
  expect(t.locker.getState()).toEqual({ running: 'proving', waits: false });
  t.locker.whenDone();
  t.own.set({ phase: 'sending' });
  t.sites.set({ sending: 1 });
  expect(t.locker.getState()).toEqual({ running: 'sending', waits: true });
  t.own.set({ phase: 'sent' });
  expect(t.locks()).toBe(0);
  t.sites.set({ sending: 0 });
  expect(t.locks()).toBe(1);
  // The next unlock starts with no wait.
  t.status.set({ status: 'unlocked' });
  t.own.set({ phase: 'sending' });
  t.own.set({ phase: 'sent' });
  expect(t.locks()).toBe(1);
});

test('a failure ends the wait with a lock too; "keep it open" and a direct lock take it back', () => {
  const failed = setup();
  failed.own.set({ phase: 'sending' });
  failed.locker.whenDone();
  failed.own.set({ phase: 'failed' });
  expect(failed.locks()).toBe(1);

  const kept = setup();
  kept.own.set({ phase: 'sending' });
  kept.locker.whenDone();
  kept.locker.keepOpen();
  kept.own.set({ phase: 'sent' });
  expect(kept.locks()).toBe(0);

  const direct = setup();
  direct.own.set({ phase: 'sending' });
  direct.locker.whenDone();
  direct.lock();
  expect(direct.locker.getState().waits).toBe(false);
  direct.status.set({ status: 'unlocked' });
  direct.own.set({ phase: 'idle' });
  expect(direct.locks()).toBe(1);
});
