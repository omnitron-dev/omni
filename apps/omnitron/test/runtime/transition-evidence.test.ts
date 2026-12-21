import { randomUUID } from 'node:crypto';
import { it, expect, vi } from 'vitest';
import { assertChangedSite, assertHotHandoff, assertNativeReturn, nativeEffects, readCertifiedInventory,
  receiptSummary } from './transition-evidence.js';

const commit = 'c'.repeat(40);
function pendingSite() {
  const role = (pid: number) => ({ pid, version: '1.2.3', commit, dirty: false });
  return {
    nodeId: 'local', via: 'unix', target: 'test', version: '1.2.3', errors: [], pid: 30,
    roles: { owner: role(10), guardian: role(20), backend: role(30) },
    execution: { mode: 'resident', phase: 'active', handoffSupported: true, epoch: 1,
      owner: { pid: 10, id: randomUUID() }, observedAgeMs: 100, connection: { status: 'connected' },
      recovery: { status: 'pending' }, supervision: { type: 'independent', guardianPid: 20,
        ownerUnit: 'omnitron-owner.service', backendUnit: 'omnitron-daemon.service' },
      blockers: { backupOperations: 0, pipelineRuns: 0, releaseBuilds: 0, terminalSessions: 0, fileTransfers: 0 } },
    appsTotal: 1, appsOnline: 1, apps: [{ name: 'sample/local/worker', generation: randomUUID(),
      critical: true, instances: 1, mode: 'classic', pid: 40, restarts: 0, status: 'online', release: { state: 'unreported' } }],
  };
}

it.each(['ready', 'generation', 'epoch'])('waits only for the original recovery certificate (%s)', async outcome => {
  const first = pendingSite(), next = structuredClone(first);
  next.execution.observedAgeMs++;
  if (outcome === 'epoch') next.execution.epoch++;
  else next.execution.recovery.status = 'ready';
  if (outcome === 'generation') next.apps[0]!.generation = randomUUID();
  const run = vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(next);
  const observed = readCertifiedInventory({ run }, randomUUID(), commit);
  if (outcome === 'ready') await expect(observed).resolves.toMatchObject({ ownerId: first.execution.owner.id });
  else await expect(observed).rejects.toThrow('Host changed');
  expect(run.mock.calls).toEqual([[['status']], [['status']]]);
});

it('does not issue another status read when the pending read exhausted the original deadline', async () => {
  const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
  const run = vi.fn(async () => {
    clock.mockReturnValue(90_000);
    return pendingSite();
  });
  try {
    await expect(readCertifiedInventory({ run }, randomUUID(), commit)).rejects.toThrow('Waiting for the recovery certificate');
    expect(run).toHaveBeenCalledOnce();
  } finally { clock.mockRestore(); }
});

it.each(['unavailable', 'stale', 'busy', 'offline', 'transport'])('does not poll through %s', async issue => {
  const status = pendingSite();
  if (issue === 'unavailable') status.execution.recovery.status = 'unavailable';
  if (issue === 'stale') status.execution.observedAgeMs = 5001;
  if (issue === 'busy') status.execution.blockers.backupOperations++;
  if (issue === 'offline') status.appsOnline = 0;
  const run = vi.fn().mockResolvedValueOnce(status);
  if (issue === 'transport') run.mockReset().mockRejectedValueOnce(Error('no response'));
  await expect(readCertifiedInventory({ run }, randomUUID(), commit)).rejects.toThrow();
  expect(run).toHaveBeenCalledOnce();
});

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

it('distinguishes an empty native journal from an unconfirmed intent without exposing private fields', () => {
  const review = 'a'.repeat(64), hostReview = 'b'.repeat(64);
  const raw = (...effects: unknown[]) => JSON.stringify({ protocol: 1, review, hostReview, effects, site: 'private' });
  const intent = { direction: 'previous', action: 'stop', role: 'backend', note: 'private' };
  const pending = { intent, completed: false };
  expect(nativeEffects(raw(), review, hostReview)).toEqual([]);
  const effects = nativeEffects(raw(pending), review, hostReview);
  expect(effects).toEqual([{ step: 'previous/stop/backend', completed: false }]);
  expect(() => assertNativeReturn(effects)).toThrow('Unconfirmed');
  expect(() => nativeEffects(raw(), hostReview, hostReview)).toThrow('Missing current');
  expect(() => nativeEffects(raw(), review, review)).toThrow('Missing current');
  expect(() => nativeEffects(raw(pending, pending), review, hostReview)).toThrow('Repeated');
  for (const entry of [null, { intent, completed: 'true' }, ...['action', 'role', 'direction'].map(key =>
    ({ ...pending, intent: { ...intent, [key]: 'private' } }))]) {
    expect(() => nativeEffects(raw(entry), review, hostReview)).toThrow('Invalid native intent');
  }
  expect(() => nativeEffects(raw().padEnd(1048577), review, hostReview)).toThrow('Oversized');
});

it('requires confirmed stops and starts in both directions even when the selection revision stays fixed', () => {
  const review = 'a'.repeat(64), hostReview = 'b'.repeat(64);
  const leg = (from: string, to: string) => [
    [from, 'stop', 'backend'], [from, 'stop', 'owner'], [to, 'replace', 'owner'], [to, 'reload', 'owner'],
    [to, 'start', 'owner'], [to, 'start', 'backend'],
  ].map(([direction, action, role]) => ({ intent: { direction, action, role }, completed: true }));
  const raw = JSON.stringify({ review, hostReview, protocol: 1,
    effects: [...leg('previous', 'target'), ...leg('target', 'previous')] });
  const effects = nativeEffects(raw, review, hostReview);
  assertNativeReturn(effects);
  expect(() => assertNativeReturn(effects.slice(0, -1))).toThrow();
  expect(() => assertNativeReturn([...effects].reverse())).toThrow();
  effects[2]!.completed = false;
  expect(() => assertNativeReturn(effects)).toThrow('Unconfirmed');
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
