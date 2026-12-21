import { it, expect } from 'vitest';
import { assertChangedSite, assertHotHandoff, receiptSummary } from './transition-evidence.js';

it('separates original and rollback failures without echoing the instance journal', () => {
  const digest = 'a'.repeat(64);
  const raw = JSON.stringify({ protocol: 1, digest, phase: 'recovery-required', restoreAttempted: true,
    phaseEnteredAt: { restoring: 'private', verifying: 'private', private: true },
    error: 'System restart configuration changed since review', recoveryError: 'private', plan: { private: true } });
  expect(receiptSummary(raw, digest)).toEqual({ phase: 'recovery-required', entered: ['verifying', 'restoring'],
    original: 'restart-intent', recovery: 'other', restoreAttempted: true, retirementRecorded: false });
  expect(() => receiptSummary(raw, 'b'.repeat(64))).toThrow('Missing current');
});

it('identifies known pre-stop observations without echoing unknown reasons', () => {
  const digest = 'a'.repeat(64);
  const summarize = (error: string) => receiptSummary(JSON.stringify({ protocol: 1, digest, phase: 'aborted',
    phaseEnteredAt: { draining: 'private', aborted: 'private' }, error }), digest);
  expect(summarize('Execution mutations have not settled').original).toBe('recovery-busy');
  expect(summarize('System backup admission did not return a confirmed reply').original).toBe('admission-unconfirmed');
  expect(summarize('The system pair or its inventory changed').original).toBe('identity-changed');
  expect(summarize('Execution mutations have not settled private')).toEqual({ phase: 'aborted',
    entered: ['draining', 'aborted'], original: 'other', recovery: null, restoreAttempted: false, retirementRecorded: false });
});

function sample(offset: number) {
  return {
    ownerId: 'owner-' + offset, epoch: offset, stacks: ['alpha/local', 'beta/local'],
    pids: { owner: offset + 1, backend: offset + 2, guardian: offset + 3 },
    apps: ['alpha', 'beta'].map((project, index) => ({
      name: project + '/local/worker', pid: offset + 4 + index, restarts: 0, generation: project + offset,
    })),
  };
}

it('requires fresh service and application identities on both legs and after return', () => {
  const initial = sample(100), upgraded = sample(200), returned = sample(300);
  assertChangedSite(initial, upgraded);
  assertChangedSite(upgraded, returned);
  assertChangedSite(initial, returned);
  returned.apps[0]!.pid = initial.pids.backend;
  expect(() => assertChangedSite(initial, returned)).toThrow('survived');
});

it('checks controller replacement without process or generation changes on each hot handoff', () => {
  const source = sample(100);
  const after = { ...source, epoch: 101, pids: { ...source.pids, backend: 200 } };
  assertHotHandoff(source, after);
  for (const change of [{ epoch: 100 }, { ownerId: 'other' }, { pids: source.pids },
    { pids: { ...after.pids, guardian: 201 } }, { apps: sample(200).apps }, { stacks: [] }])
    expect(() => assertHotHandoff(source, { ...after, ...change })).toThrow();
});

it.each(['owner', 'backend', 'guardian'] as const)('rejects a retained %s process', role => {
  const next = sample(200);
  next.pids[role] = 101;
  expect(() => assertChangedSite(sample(100), next)).toThrow('survived');
});

it('refuses a different stack, stale generation, missing worker or startup retry', () => {
  const from = sample(100);
  const stale = sample(200);
  stale.apps[0]!.generation = from.apps[1]!.generation;
  expect(() => assertChangedSite(from, stale)).toThrow('generation');
  const retried = sample(200);
  retried.apps[1]!.restarts++;
  expect(() => assertChangedSite(from, retried)).toThrow();
  expect(() => assertChangedSite(from, { ...sample(200), stacks: ['alpha/local'] })).toThrow('scope');
  expect(() => assertChangedSite(from, { ...sample(200), apps: [] })).toThrow();
});
