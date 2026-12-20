import { it, expect } from 'vitest';
import { assertChangedSite } from './transition-evidence.js';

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
