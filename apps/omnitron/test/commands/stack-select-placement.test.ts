import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { stackConfirmStartCommand, stackPlanRecoveryCommand, stackPrepareRehearsalCommand, stackRehearseMigrationsCommand, stackReleaseAdmissionCommand, stackSelectPlacementCommand, stackStartCommand } from '../../src/commands/stack.js';

const rpc = vi.hoisted(() => ({
  getStack: vi.fn(), getDeployProgress: vi.fn(async () => []),
  preflightRemotePlacement: vi.fn(), reviewRemotePlacement: vi.fn(), selectRemotePlacement: vi.fn(), confirmServingRelease: vi.fn(),
  planRecoveryQualification: vi.fn(), checkRelease: vi.fn(), inspectFirstWrite: vi.fn(), prepareRehearsal: vi.fn(), rehearseMigrations: vi.fn(), startStack: vi.fn(), deployReviewedRelease: vi.fn(), reviewStackStart: vi.fn(),
}));
const client = vi.hoisted(() => ({ service: vi.fn(async () => rpc), disconnect: vi.fn() }));

it('confirms a named serving release through Netron without issuing another start', async () => {
  const manifest = 'c'.repeat(64);
  rpc.confirmServingRelease.mockResolvedValueOnce({ status: 'running' });
  await stackConfirmStartCommand('sample', 'prod', { release: 'sample-release', manifest, nodeId: 'receiver' });
  expect(rpc.confirmServingRelease).toHaveBeenCalledWith({ project: 'sample', stack: 'prod', release: 'sample-release', manifestSha256: manifest, nodeId: 'receiver' });
  expect(rpc.startStack).not.toHaveBeenCalled();
  expect(output.emitJson).toHaveBeenCalledWith({ status: 'running' });
});
const output = vi.hoisted(() => ({ emitJson: vi.fn(() => true), emitError: vi.fn(), emitInfo: vi.fn(), emitSuccess: vi.fn(), emitStep: vi.fn(), isJsonMode: () => true }));
vi.mock('../../src/daemon/daemon-client.js', async original => ({
  ...await original<typeof import('../../src/daemon/daemon-client.js')>(), createDaemonClient: () => client,
}));
vi.mock('../../src/commands/output.js', () => output);

const options = { fromNode: 'receiver', release: 'release-2', prepared: 'a'.repeat(64), previousDeclarationCommit: 'b'.repeat(40) };
const request = { project: 'sample', stack: 'prod', fromNodeId: options.fromNode, previousDeclarationCommit: options.previousDeclarationCommit,
  destination: { release: options.release, prepared: options.prepared } };
const exitCode = process.exitCode;
afterEach(() => { vi.clearAllMocks(); process.exitCode = exitCode; });

describe('waiting for a reviewed local working-tree start', () => {
  const scope = { project: 'sample', stack: 'import/dev' };
  const runtimeScope = { project: 'source', stack: 'dev' };
  const digest = 'a'.repeat(64), selection = { workingTree: true };
  const options = { workingTree: true, infrastructure: 'preserve' as const, review: digest, waitHealthy: '120' };
  const plan = { ...scope, protocol: 1, selection, infrastructure: 'preserve', digest,
    targets: [{ node: 'local', infrastructure: { protocol: 1, mode: 'preserve', scope: runtimeScope, digest: 'b'.repeat(64), checks: [] } }] };
  const run = () => stackStartCommand(scope.project, scope.stack, options);
  const at = (ms: number) => new Date(ms).toISOString();
  const stopped = { name: scope.stack, type: 'local', config: { type: 'local' }, runtimeScope, status: 'stopped',
    apps: [{ name: 'api', handleKey: 'source/dev/api', status: 'stopped', pid: null, generation: 'old' }],
    stopOperation: { id: 'a1be1902-99c2-4fb1-9c8e-505ff9b89179', phase: 'stopped', intentCommitted: true,
      keepInfrastructure: true, startedAt: at(1), completedAt: at(2), nodes: [] } };
  const serving = (ms: number) => ({ ...stopped, status: 'running', startedAt: at(3),
    infrastructureMode: 'preserve', infrastructureReview: digest, infrastructure: { ready: true, services: {} },
    stopOperation: { ...stopped.stopOperation, supersededAt: at(4) },
    apps: [{ ...stopped.apps[0]!, status: 'online', pid: 321, generation: 'new', instances: 1, restarts: 0, health: 'healthy',
      release: { state: 'unreported', reason: 'No installed release boundary was recorded for this launch.' } }],
    health: { status: 'healthy', observedAt: at(ms), apps: [{ name: 'api', node: 'local', status: 'healthy', checks: [] }] } });
  beforeEach(() => {
    vi.useFakeTimers();
    rpc.reviewStackStart.mockReset().mockResolvedValue(plan);
    rpc.getStack.mockReset().mockResolvedValueOnce(stopped);
    rpc.startStack.mockReset().mockResolvedValue(serving(5));
  });
  afterEach(() => { vi.useRealTimers(); });

  it('observes only the acknowledged launch through two different healthy samples', async () => {
    rpc.getStack.mockResolvedValueOnce(serving(6)).mockResolvedValueOnce(serving(6)).mockResolvedValueOnce(serving(7));
    await Promise.all([run(), vi.advanceTimersByTimeAsync(4000)]);
    expect(rpc.startStack).toHaveBeenCalledExactlyOnceWith({ ...scope, ...selection, infrastructure: 'preserve', review: digest });
    expect(rpc.getStack).toHaveBeenCalledTimes(4);
    expect(rpc.getStack).toHaveBeenCalledWith(scope);
    expect(output.emitJson).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'confirmed', health: serving(7).health,
      stopOperationId: stopped.stopOperation.id, infrastructureReview: digest }));
    expect(output.emitError).not.toHaveBeenCalled();
  });

  it.each(['review', 'stop', 'scope', 'start', 'membership', 'generation', 'pid', 'restart', 'sample', 'release'] as const)(
    'refuses a healthy replacement after %s changes without starting again', async field => {
      const changed = serving(7);
      if (field === 'review') changed.infrastructureReview = 'c'.repeat(64);
      if (field === 'stop') changed.stopOperation.id = 'a50b9943-c43f-46d4-bfbf-ddd487ae98ce';
      if (field === 'scope') changed.runtimeScope = { ...runtimeScope, stack: 'other' };
      if (field === 'start') changed.startedAt = at(4);
      if (field === 'membership') changed.apps.push(changed.apps[0]!);
      if (field === 'generation') changed.apps[0]!.generation = 'replacement';
      if (field === 'pid') changed.apps[0]!.pid++;
      if (field === 'restart') changed.apps[0]!.restarts++;
      if (field === 'sample') Object.assign(changed.health.apps[0]!, { generation: 'old' });
      if (field === 'release') Object.assign(changed.apps[0]!.release, { releaseId: 'installed' });
      rpc.getStack.mockResolvedValueOnce(serving(6)).mockResolvedValueOnce(changed);
      await Promise.all([run(), vi.advanceTimersByTimeAsync(2000)]);
      expect(process.exitCode).toBe(1);
      expect(rpc.startStack).toHaveBeenCalledOnce();
      expect(rpc.getStack).toHaveBeenCalledTimes(3);
      expect(output.emitJson).not.toHaveBeenCalled();
    });

  it('rejects a changed review or missing retained stop before submitting', async () => {
    rpc.reviewStackStart.mockResolvedValueOnce({ ...plan, digest: 'b'.repeat(64) });
    await run();
    rpc.getStack.mockReset().mockResolvedValue({ ...stopped, stopOperation: undefined });
    await run();
    expect(rpc.startStack).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });

  it('never accepts an unrelated reply or repeats a lost start', async () => {
    rpc.startStack.mockResolvedValueOnce({ ...serving(5), infrastructureReview: 'b'.repeat(64) });
    await run();
    expect(rpc.startStack).toHaveBeenCalledOnce();
    expect(rpc.getStack).toHaveBeenCalledOnce();
    rpc.getStack.mockResolvedValueOnce(stopped);
    rpc.startStack.mockRejectedValueOnce(Error('response lost'));
    await run();
    expect(rpc.startStack).toHaveBeenCalledTimes(2);
    expect(rpc.getStack).toHaveBeenCalledTimes(2);
    expect(output.emitJson).not.toHaveBeenCalled();
  });

  it('bounds a missing health reply and only points to status', async () => {
    rpc.getStack.mockReturnValueOnce(new Promise(() => {}));
    await Promise.all([run(), vi.advanceTimersByTimeAsync(120000)]);
    expect(rpc.startStack).toHaveBeenCalledOnce();
    expect(output.emitError).toHaveBeenCalledWith(expect.stringContaining('stack status'), expect.anything());
    expect(process.exitCode).toBe(1);
  });

  it('requires explicit preserve and exact review before opening a connection', async () => {
    for (const extra of [{ review: '' }, { workingTree: false }, { infrastructure: 'reconcile' as const },
      { dryRun: true }, { release: 'other' }, { reinstall: true }, { allowDirty: true }])
      await expect(stackStartCommand(scope.project, scope.stack, { ...options, ...extra })).rejects.toThrow('--wait-healthy');
    expect(client.service).not.toHaveBeenCalled();
  });
});

it('reviews, runs and reads the same private migration operation using the ordinary CLI', async () => {
  const operation = 'caf62778-98cc-4841-bea1-f0626e0c234a', review = 'b'.repeat(64), app = 'ledger';
  const input = { project: 'fixture', stack: 'cold', release: 'candidate', operationId: operation, app };
  for (const state of ['awaiting-confirmation', 'unconfirmed', 'verified']) {
    const reply = { state, writeAdmission: 'withheld', ...(state === 'verified' && { receipt: { after: [{name:'002_capture'}] } }) };
    rpc.rehearseMigrations.mockResolvedValueOnce(reply);
    const confirmation = state === 'unconfirmed' ? {review} : {};
    await stackRehearseMigrationsCommand('fixture', 'cold', 'candidate', { operation, app, ...confirmation });
    expect(rpc.rehearseMigrations).toHaveBeenLastCalledWith({ ...input, ...confirmation });
    expect(output.emitJson).toHaveBeenLastCalledWith(reply);
    if (state === 'unconfirmed') expect(process.exitCode).toBe(1);
  }
  expect(rpc.deployReviewedRelease).not.toHaveBeenCalled();
  expect(rpc.startStack).not.toHaveBeenCalled();
});

it('previews private rehearsal data and keeps the operation identifier on an ambiguous acknowledgement', async () => {
  const verifyRun = '90af71d8-df66-4b55-b8fa-d892f4411f0a', review = 'd'.repeat(64);
  rpc.prepareRehearsal.mockResolvedValueOnce({ state: 'awaiting-confirmation' });
  await stackPrepareRehearsalCommand('sample', 'prod', 'next', { verifyRun });
  const preview = rpc.prepareRehearsal.mock.calls[0]![0];
  expect(preview).toEqual({ project: 'sample', stack: 'prod', release: 'next', verifyRunId: verifyRun, operationId: expect.any(String) });
  expect(output.emitJson).toHaveBeenCalledWith({ state:'awaiting-confirmation' });
  await stackPrepareRehearsalCommand('sample', 'prod', 'next', { verifyRun, review });
  expect(rpc.prepareRehearsal).toHaveBeenCalledTimes(1);
  rpc.prepareRehearsal.mockRejectedValueOnce(Error('connection lost'));
  await stackPrepareRehearsalCommand('sample', 'prod', 'next', { verifyRun, operation: preview.operationId, review });
  expect(rpc.prepareRehearsal).toHaveBeenLastCalledWith({ ...preview, review });
  expect(output.emitError).toHaveBeenLastCalledWith(expect.stringContaining('connection lost'),
    { ...preview, outcome:'unconfirmed', writeAdmission:'withheld' });
  expect(rpc.startStack).not.toHaveBeenCalled();
});

it('reports a scoped preservation refusal to the operator and to a registering controller', async () => {
  rpc.startStack.mockRejectedValueOnce(Object.assign(Error('Review required'), { details: { reason: 'infrastructure-review-required', private: true } }));
  await stackStartCommand('sample', 'prod');
  expect(output.emitError).toHaveBeenCalledWith('Failed: Review required',
    { project: 'sample', stack: 'prod', outcome: 'refused', reason: 'infrastructure-review-required' });
  expect(process.exitCode).toBe(1);
});

it('passes preflight evidence through JSON and leaves review and selection untouched', async () => {
  const proof = { fromNodeId: 'receiver', toNodeId: 'receiver', source: { revision: 8 } };
  rpc.preflightRemotePlacement.mockResolvedValueOnce(proof);
  await stackSelectPlacementCommand('sample', 'prod', { ...options, preflight: true });
  expect(rpc.preflightRemotePlacement).toHaveBeenCalledWith(request);
  expect(output.emitJson).toHaveBeenCalledWith(proof);
  expect(rpc.reviewRemotePlacement).not.toHaveBeenCalled();
  expect(rpc.selectRemotePlacement).not.toHaveBeenCalled();
  expect(client.disconnect).toHaveBeenCalledOnce();
});

it('rejects confirmation mixed with preflight before connecting', async () => {
  await stackSelectPlacementCommand('sample', 'prod', { ...options, preflight: true, review: 'c'.repeat(64) });
  expect(client.service).not.toHaveBeenCalled();
  expect(output.emitError).toHaveBeenCalledWith(expect.stringContaining('either preflight or confirmation'));
  expect(process.exitCode).toBe(1);
});

it('reports an unsupported preflight without invoking a post-stop operation', async () => {
  rpc.preflightRemotePlacement.mockRejectedValueOnce(Error('Unknown method'));
  await stackSelectPlacementCommand('sample', 'prod', { ...options, preflight: true });
  expect(output.emitError).toHaveBeenCalledWith('Unknown method');
  expect(output.emitJson).not.toHaveBeenCalled();
  expect(rpc.reviewRemotePlacement).not.toHaveBeenCalled();
  expect(rpc.selectRemotePlacement).not.toHaveBeenCalled();
});

it('uses one reviewed deployment from the ordinary start command and dry run', async () => {
  const digest = 'e'.repeat(64), input = { project: 'sample', stack: 'prod', release: 'release-2' };
  const admission = { ok: true, deployment: { digest, nodeId: 'receiver', rollback: { release: 'release-1' } } };
  rpc.checkRelease.mockResolvedValue(admission);
  await stackStartCommand(input.project, input.stack, { release: input.release, dryRun: true });
  expect(rpc.checkRelease).toHaveBeenCalledWith(input);
  expect(output.emitJson).toHaveBeenCalledExactlyOnceWith({
    ...admission,
    action: `omnitron stack start 'sample' 'prod' --release 'release-2' --deployment-review '${digest}' --wait-healthy 120`,
  });
  expect(rpc.deployReviewedRelease).not.toHaveBeenCalled();
  rpc.deployReviewedRelease.mockResolvedValue({ status: 'running', apps: [{ name: 'main', status: 'online' }] });
  await stackStartCommand(input.project, input.stack, { release: input.release, deploymentReview: digest });
  expect(rpc.deployReviewedRelease).toHaveBeenCalledExactlyOnceWith({ ...input, review: digest });
  expect(rpc.startStack).not.toHaveBeenCalled();
  expect(rpc.reviewStackStart).not.toHaveBeenCalled();
  expect(output.emitError).not.toHaveBeenCalled();
});

it('prints the interruption and retains the reviewed owner through CLI confirmation', async () => {
  const input = { project: 'sample', stack: 'prod', release: 'release-2', infrastructure: 'preserve' as const };
  const digest = 'a'.repeat(64);
  const plan = { ...input, digest, nodeId: 'receiver', rollback: { release: 'release-1' },
    stop: { applications: ['api'], containers: [], retainedContainers: ['cache'], digest },
    preservation: { mode: 'applications-only', continuity: 'interrupted', sourcePlacement: digest,
      owner: digest, inventory: digest, infrastructure: digest, forward: 'b'.repeat(64), rollback: 'c'.repeat(64) } };
  rpc.checkRelease.mockResolvedValue({ ok: true, deployment: plan });
  await stackReleaseAdmissionCommand(input.project, input.stack, input.release, false, { infrastructure: input.infrastructure });
  expect(rpc.checkRelease).toHaveBeenCalledWith({ ...input, prepare: false });
  expect(output.emitJson).toHaveBeenCalledWith(expect.objectContaining({
    deployment: plan, action: expect.stringContaining('--infrastructure preserve --wait-healthy 120'),
  }));
  output.emitJson.mockReturnValueOnce(false);
  await stackReleaseAdmissionCommand(input.project, input.stack, input.release, false, { infrastructure: input.infrastructure });
  expect(output.emitInfo).toHaveBeenCalledWith(expect.stringContaining('Applications will be interrupted. Retained containers · cache'));
  const opts = { release: input.release, infrastructure: input.infrastructure, deploymentReview: digest };
  rpc.deployReviewedRelease.mockResolvedValue({ status: 'running', infrastructureMode: 'preserve', apps: [{ name: 'api', status: 'online' }] });
  await stackStartCommand(input.project, input.stack, opts);
  expect(rpc.deployReviewedRelease).toHaveBeenCalledExactlyOnceWith({ ...input, review: digest });
  expect(rpc.reviewStackStart).not.toHaveBeenCalled();
  expect(rpc.startStack).not.toHaveBeenCalled();
  expect(output.emitError).not.toHaveBeenCalled();
  for (const mismatch of [{ preservation: undefined }, { digest: 'e'.repeat(64) }, { stop: { ...plan.stop, containers: ['cache'] } }]) {
    rpc.checkRelease.mockResolvedValueOnce({ ok: true, deployment: { ...plan, ...mismatch } });
    await stackStartCommand(input.project, input.stack, opts);
    expect(process.exitCode).toBe(1);
  }
  expect(rpc.deployReviewedRelease).toHaveBeenCalledOnce();
  expect(rpc.startStack).not.toHaveBeenCalled();
});

it('shows the refusal without a launch command or an implicit start request', async () => {
  const refusal = { ok: false, state: 'replacement-unavailable', because: 'Missing return release' };
  rpc.checkRelease.mockResolvedValue(refusal);
  await stackStartCommand('sample', 'prod', { release: 'release-2', dryRun: true });
  expect(output.emitJson).toHaveBeenCalledExactlyOnceWith(refusal, refusal.because);
  expect(process.exitCode).toBe(1);
  await stackStartCommand('sample', 'prod', { release: 'release-2', deploymentReview: 'f'.repeat(64), workingTree: true });
  expect(rpc.reviewStackStart).not.toHaveBeenCalled();
  expect(rpc.startStack).not.toHaveBeenCalled();
  expect(rpc.deployReviewedRelease).not.toHaveBeenCalled();
});

it('shows the same reviewed command in human output together with the restart scope and return release', async () => {
  const digest = '3'.repeat(64);
  rpc.checkRelease.mockResolvedValue({ ok: true, deployment: { digest, nodeId: 'receiver', rollback: { release: 'release-1' },
    stop: { applications: ['api', 'worker'], containers: ['db'] } } });
  output.emitJson.mockReturnValueOnce(false);
  await stackStartCommand('sample', 'prod', { release: 'release-2', dryRun: true });
  expect(output.emitInfo).toHaveBeenCalledWith('Stop · 2 applications · 1 container');
  expect(output.emitInfo).toHaveBeenCalledWith('Applications · api, worker');
  expect(output.emitInfo).toHaveBeenCalledWith('Containers · db');
  expect(output.emitInfo).toHaveBeenCalledWith('Return release · release-1');
  expect(output.emitInfo).toHaveBeenCalledWith(`omnitron stack start 'sample' 'prod' --release 'release-2' --deployment-review '${digest}' --wait-healthy 120`);
  expect(rpc.deployReviewedRelease).not.toHaveBeenCalled();
  expect(rpc.startStack).not.toHaveBeenCalled();
});

it('explains an additive-history refusal in check-release and preserves its evidence in a JSON dry run', async () => {
  const refusal = { ok: false, state: 'replacement-unavailable', because: 'The return release predates 002.sql',
    migrationHistory: { kind: 'added-migrations', total: 1, entries: ['002.sql'] } };
  rpc.checkRelease.mockResolvedValue(refusal);
  output.emitJson.mockReturnValueOnce(false);
  await stackReleaseAdmissionCommand('sample', 'prod', 'next', false);
  expect(output.emitInfo).toHaveBeenCalledWith(expect.stringMatching(/physical return point/));
  expect(process.exitCode).toBe(1);
  await stackStartCommand('sample', 'prod', { release: 'next', dryRun: true });
  expect(output.emitJson).toHaveBeenLastCalledWith(refusal, refusal.because);
  expect(rpc.startStack).not.toHaveBeenCalled();
  expect(rpc.deployReviewedRelease).not.toHaveBeenCalled();
});

it('summarizes refused targets and each failing check in human output without offering an unverified review', async () => {
  rpc.checkRelease.mockResolvedValue({ ok: true, because: 'Release verified' });
  rpc.reviewStackStart.mockResolvedValue({ project: 'sample', stack: 'prod', protocol: 1, infrastructure: 'preserve',
    selection: { release: 'next' }, digest: null, targets: [{ node: 'first', applicationOnly: true },
      { node: 'second', infrastructure: { checks: [{ resource: 'gateway', state: 'blocked', message: 'Receipt expired' }] } }] });
  output.emitJson.mockReturnValueOnce(false);
  await stackStartCommand('sample', 'prod', { release: 'next', dryRun: true });
  expect(output.emitError).toHaveBeenCalledExactlyOnceWith('Infrastructure preservation partial · 1/2 targets verified\nsecond: gateway: Receipt expired');
  expect(output.emitInfo).not.toHaveBeenCalledWith(expect.stringContaining('Review digest'));
  expect(process.exitCode).toBe(1);
  expect(rpc.startStack).not.toHaveBeenCalled();
});

it('never starts a stack when the controller returns no dry-run receipt', async () => {
  rpc.reviewStackStart.mockResolvedValueOnce(null);
  await stackStartCommand('sample', 'prod', { dryRun: true });
  expect(process.exitCode).toBe(1);
  expect(output.emitError).toHaveBeenCalled();
  expect(rpc.startStack).not.toHaveBeenCalled();
  expect(rpc.deployReviewedRelease).not.toHaveBeenCalled();
});

it('returns a verified closed copy and a refused first write from the ordinary check-release command', async () => {
  const verifyRun = '205656dc-7e3f-4bc5-93f0-b51092e562f6';
  const result = { ok: false, writeAdmission: 'withheld', owner: {}, physical: { state: 'verified-closed-copy', evidence: { verifyRunId: verifyRun } } };
  rpc.inspectFirstWrite.mockResolvedValueOnce(result);
  await stackReleaseAdmissionCommand('sample', 'prod', 'next', false, { firstWrite: true, verifyRun });
  expect(rpc.inspectFirstWrite).toHaveBeenCalledExactlyOnceWith({ project: 'sample', stack: 'prod', release: 'next', verifyRunId: verifyRun });
  expect(output.emitJson).toHaveBeenCalledWith(result);
  expect(process.exitCode).toBe(1);
  await stackReleaseAdmissionCommand('sample', 'prod', 'next', false, { verifyRun });
  expect(rpc.inspectFirstWrite).toHaveBeenCalledTimes(1);
  rpc.inspectFirstWrite.mockRejectedValueOnce(Error('Receiver disconnected'));
  await stackReleaseAdmissionCommand('sample', 'prod', 'next', false, { firstWrite: true, verifyRun });
  expect(output.emitError).toHaveBeenLastCalledWith('First-write inspection unavailable. Receiver disconnected',
    { project: 'sample', stack: 'prod', release: 'next', outcome: 'unverified', writeAdmission: 'withheld' });
  expect(output.emitJson).toHaveBeenCalledTimes(1);
  expect(rpc.checkRelease).not.toHaveBeenCalled();
  expect(rpc.startStack).not.toHaveBeenCalled();
  expect(rpc.deployReviewedRelease).not.toHaveBeenCalled();
});

it('carries the qualified return and run through admission, dry run, continuation and confirmation', async () => {
  const recovery = { release: 'schema-compatible', runId: '31f297a8-93eb-455f-8267-19cdf415bd3f', probeCommit: 'a'.repeat(40) };
  const flags = { recoveryRelease: recovery.release, recoveryRun: recovery.runId, recoveryProbe: recovery.probeCommit };
  const scope = { project: 'sample', stack: 'prod', release: 'candidate' };
  const digest = 'b'.repeat(64);
  const admission = { ok: true, deployment: { digest, rollback: { release: recovery.release },
    postWriteRecovery: { incumbent: { release: 'incumbent' }, runId: recovery.runId, probeCommit: recovery.probeCommit, proofDigest: 'a'.repeat(64) } } };
  rpc.checkRelease.mockResolvedValue(admission);
  await stackReleaseAdmissionCommand(scope.project, scope.stack, scope.release, false, flags);
  expect(rpc.checkRelease).toHaveBeenLastCalledWith({ ...scope, prepare: false, recovery });
  const generated = expect.stringContaining('--recovery-release');
  expect(output.emitJson).toHaveBeenLastCalledWith(expect.objectContaining({ action: generated }));
  await stackStartCommand(scope.project, scope.stack, { release: scope.release, dryRun: true, ...flags });
  expect(rpc.checkRelease).toHaveBeenLastCalledWith({ ...scope, recovery });
  expect(output.emitJson).toHaveBeenLastCalledWith(expect.objectContaining({ action: expect.stringContaining(recovery.runId) }));
  // A fresh terminal can reopen the journal with just the target release.
  await stackStartCommand(scope.project, scope.stack, { release: scope.release, dryRun: true });
  expect(output.emitJson).toHaveBeenLastCalledWith(expect.objectContaining({ action: generated }));
  rpc.deployReviewedRelease.mockResolvedValue({ status: 'running', apps: [{ name: 'main', status: 'online' }] });
  await stackStartCommand(scope.project, scope.stack, { release: scope.release, deploymentReview: digest, ...flags });
  expect(rpc.deployReviewedRelease).toHaveBeenCalledExactlyOnceWith({ ...scope, review: digest, recovery });
  expect(rpc.startStack).not.toHaveBeenCalled();
});

it('refuses incomplete and mixed recovery options before requesting any lifecycle operation', async () => {
  const flags = { recoveryRelease: 'compatible', recoveryRun: 'd1dbed83-2652-4aeb-be5a-87d943d05b68', recoveryProbe: 'a'.repeat(40) };
  for (const extra of [{ firstWrite: true }, { prepared: 'a'.repeat(64) }, { source: '/source' }])
    await stackReleaseAdmissionCommand('sample', 'prod', 'next', false, { ...flags, ...extra });
  await stackReleaseAdmissionCommand('sample', 'prod', 'next', true, flags);
  await stackReleaseAdmissionCommand('sample', 'prod', 'next', false, { recoveryRun: flags.recoveryRun });
  for (const extra of [{}, { dryRun: true, infrastructure: 'preserve' as const }, { dryRun: true, allowDirty: true },
    { deploymentReview: 'a'.repeat(64), reinstall: true }, { dryRun: true, review: 'a'.repeat(64) }])
    await stackStartCommand('sample', 'prod', { release: 'next', ...flags, ...extra });
  expect(process.exitCode).toBe(1);
  expect(rpc.checkRelease).not.toHaveBeenCalled();
  expect(rpc.reviewStackStart).not.toHaveBeenCalled();
  expect(rpc.deployReviewedRelease).not.toHaveBeenCalled();
  expect(rpc.startStack).not.toHaveBeenCalled();
});

it('keeps an unconfirmed recovery request out of the ordinary start and preserve paths', async () => {
  const recovery = { recoveryRelease: 'compatible', recoveryRun: '31f297a8-93eb-455f-8267-19cdf415bd3f', recoveryProbe: 'a'.repeat(40) };
  rpc.checkRelease.mockResolvedValue({ ok: true, because: 'Old controller admitted an ordinary release' });
  await stackStartCommand('sample', 'prod', { release: 'next', dryRun: true, ...recovery });
  expect(process.exitCode).toBe(1);
  expect(output.emitError).toHaveBeenCalledWith(expect.stringContaining('did not confirm'), expect.anything());
  expect(rpc.reviewStackStart).not.toHaveBeenCalled();
  expect(rpc.startStack).not.toHaveBeenCalled();
});

it('prints the server-generated native qualification definition without starting the pipeline or the stack', async () => {
  const options = { recoveryRelease: 'compatible', recoveryProbe: 'a'.repeat(40), qaNode: 'isolated' };
  const definition = { name: 'recovery-trial', steps: [] };
  rpc.planRecoveryQualification.mockResolvedValueOnce(definition);
  await stackPlanRecoveryCommand('sample', 'prod', 'candidate', options);
  expect(rpc.planRecoveryQualification).toHaveBeenCalledExactlyOnceWith({ project: 'sample', stack: 'prod', release: 'candidate',
    recoveryRelease: 'compatible', probeCommit: options.recoveryProbe, qaNodeId: 'isolated' });
  expect(output.emitJson).toHaveBeenCalledWith(definition);
  expect(rpc.startStack).not.toHaveBeenCalled();
});
