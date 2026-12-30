import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { it, expect, vi } from 'vitest';
import { assertChangedSite, assertHotHandoff, assertNativeReturn, automaticReturnEvidence, nativeEffects,
  readCertifiedInventory, receiptSummary, refusalSample, applicationSummary, rehearsalPublications } from './transition-evidence.js';

it.each([
  ['receiver-builds', '0.4.33', 51607646619, '0.4.43', 52395484114],
  ['system-transition-builds', '0.4.29', 50630114063, '0.4.33', 51607646619],
] as const)('binds each published backend and target to its own source run for %s', (file, before, priorRun, after, nextRun) => {
  const [, backend, target] = JSON.parse(readFileSync(new URL('../../../../.xec/host-update/' + file + '.json', import.meta.url), 'utf8'));
  expect(rehearsalPublications(backend, target)).toMatchObject({
    backendPublication: { commit: backend.commit, version: before },
    backendQualification: { workflowCommit: backend.commit, sourceRun: priorRun, sourceAttempt: 1 },
    publication: { commit: target.commit, version: after },
    qualification: { workflowCommit: target.commit, sourceRun: nextRun, sourceAttempt: 1 },
  });
  expect(() => rehearsalPublications(target, backend)).toThrow();
  expect(() => rehearsalPublications(backend, backend)).toThrow();
});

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
  const timeout = 'System pair acceptance remains unconfirmed after 900000 ms. Last pending observation in ';
  expect(summarize(timeout + 'applications — private').original).toBe('timeout-applications');
  expect(summarize(timeout + 'applications — Waiting for healthy replacement generations').original).toBe('timeout-generations');
  expect(summarize(timeout + 'applications — Checking replacement health on unchanged generations').original).toBe('timeout-refusal-window');
  expect(summarize(timeout + 'applications — Checking replacement health on unchanged generations private').original).toBe('timeout-applications');
  expect(summarize(timeout + 'controller (PID 417) — private').original).toBe('timeout-controller');
  expect(summarize(timeout + 'custom-private — private').original).toBe('other');
  expect(summarize('System backup admission did not return a confirmed reply').original).toBe('admission-unconfirmed');
  expect(summarize('The system pair or its inventory changed').original).toBe('identity-changed');
  expect(summarize('Unconfirmed system pair observation [working-start]').original).toBe('observation-working-start');
  expect(summarize('Unconfirmed system pair observation [private]').original).toBe('other');
  expect(summarize('Unconfirmed system pair observation [control] private').original).toBe('other');
  expect(summarize('Execution mutations have not settled private')).toEqual({ phase: 'aborted',
    entered: ['draining', 'aborted'], original: 'other', recovery: null, restoreAttempted: false, retirementRecorded: false });
});

it('reports a missing or stopped release separately from an online worker without publishing private data', () => {
  const apps = ['alpha', 'beta'].map(role => ({ name: 'transition-' + role + '/local/worker', status: 'online', entry: 'private' }));
  const expected = { total: 2, online: 2, original: true, refusal: true, imported: false };
  expect(applicationSummary({ apps, detail: 'private' })).toEqual(expected);
  const release = { name: 'transition-import/local/worker', status: 'stopped' };
  expect(applicationSummary({ apps: [...apps, release] })).toEqual({ ...expected, total: 3 });
  release.status = 'online';
  expect(applicationSummary({ apps: [...apps, release] })).toEqual({ ...expected, total: 3, online: 3, imported: true });
  expect(() => applicationSummary({})).toThrow();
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

it('requires a fresh refusal from this review, distinct from a missing or stale heartbeat', () => {
  const runId = randomUUID(), review = 'a'.repeat(64), timestamp = Date.now(), generation = randomUUID();
  const checks = [{ name: 'cycle: freshness', status: 'pass', message: new Date(timestamp).toISOString() },
    { name: 'cycle: project input', status: 'pass' },
    { name: 'cycle: refusal ' + review, status: 'fail', message: runId + ':' + timestamp }];
  const status = () => ({ type: 'local', name: 'local', status: 'degraded', apps: [
    { handleKey: 'transition-beta/local/worker', generation, pid: 230, status: 'online', restarts: 0, health: 'unhealthy' }],
  health: { status: 'unhealthy', apps: [{ status: 'unhealthy', checks }] } }) as Parameters<typeof refusalSample>[0];
  expect(refusalSample(status(), review)).toEqual({ runId, timestamp, pid: 230, generation });
  expect(() => refusalSample(status(), 'b'.repeat(64))).toThrow();
  const old = status();
  old.health!.apps[0]!.failedProbes = [{ probe: 'cycle', measuredAt: timestamp - 1 }];
  expect(() => refusalSample(old, review)).toThrow();
  checks[0]!.status = 'fail';
  expect(() => refusalSample(status(), review)).toThrow();
});

it('binds a single failed launch to the retired candidate, return receipt, and three independent reports', () => {
  const hostReview = 'a'.repeat(64), review = 'b'.repeat(64), runId = randomUUID();
  const original = { commit: '1'.repeat(40), runtime: '1'.repeat(64), node: 'node' };
  const candidate = { commit, runtime: '2'.repeat(64), node: 'node' };
  const reading = (revision: number) => {
    const host = sample(revision * 100);
    host.stacks = ['transition-alpha/local', 'transition-beta/local', 'imported/local'];
    host.apps = host.stacks.map((stack, index) => ({ name: stack + '/worker', pid: revision * 100 + 4 + index,
      generation: randomUUID(), restarts: 0 }));
    return { host, revision };
  };
  const before = reading(1), failed = reading(2), restored = reading(3);
  const identity = ({ host, revision }: typeof before, build: typeof original) => ({
    revision, ownerId: host.ownerId, ownerPid: host.pids.owner, guardianPid: host.pids.guardian,
    backendPid: host.pids.backend, ownerCommit: build.commit, backendCommit: build.commit,
    owner: build.runtime, guardian: build.runtime, backend: build.runtime,
  });
  const { generation, pid } = failed.host.apps[1]!;
  const since = Date.now() - 31_000;
  const samples = [0, 5000, 15000].map(ms => ({ runId, pid, generation, timestamp: since + ms }));
  const report = { review, runId, pid, since, timestamp: since + 30_000 };
  const record = {
    protocol: 1, digest: review, phase: 'rolled-back', restoreAttempted: true,
    error: 'Replacement generations remained unhealthy for at least 30 seconds',
    phaseEnteredAt: { draining: '', stopping: '', starting: '', verifying: new Date(since).toISOString(),
      failed: new Date(report.timestamp).toISOString(), 'stopping-candidate': '', restoring: '', 'rolled-back': '' },
    plan: { before: identity(before, original), systemPair: { direct: true, hostReview } },
    rollbackOwner: identity(failed, candidate), acceptance: { ...identity(restored, original),
      stacks: restored.host.apps.map(app => ({ apps: [{ handleKey: app.name, generation: app.generation, health: 'healthy' }] })) },
  };
  const input = { hostReview, review, original, candidate, samples, before, failed, restored,
    receipt: JSON.stringify(record), refusal: JSON.stringify(report) };
  expect(automaticReturnEvidence(input)).toEqual({ phase: 'rolled-back', observations: 3, unhealthyMs: 30_000,
    failedGenerationSha256: createHash('sha256').update(generation).digest('hex') });
  for (const change of [{ error: 'other' }, { phaseEnteredAt: { ...record.phaseEnteredAt, accepted: 'already' } },
    { rollbackOwner: identity(before, original) }, { acceptance: { ...record.acceptance, backend: candidate.runtime } }])
    expect(() => automaticReturnEvidence({ ...input, receipt: JSON.stringify({ ...record, ...change }) })).toThrow();
  for (const change of [{ pid: 1 }, { runId: randomUUID() }, { timestamp: since + 29_999 }])
    expect(() => automaticReturnEvidence({ ...input, refusal: JSON.stringify({ ...report, ...change }) })).toThrow();
  for (const change of [{ generation: randomUUID() }, { timestamp: since + 5000 }])
    expect(() => automaticReturnEvidence({ ...input, samples: [samples[0]!, samples[1]!,
      { ...samples[2]!, ...change }] })).toThrow();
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
