import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { resetEnvCache, setEnvOverride } from '../../src/shared/env-config.js';
import { deployProjectCommand } from '../../src/commands/deploy-project.js';
import { log } from '@xec-sh/kit';

const { service, native } = vi.hoisted(() => ({
  service: { listPipelines: vi.fn(), getPipeline: vi.fn(), prepareRun: vi.fn(), startRun: vi.fn(), getRunStatus: vi.fn(),
    prepareRemoteReleaseSource: vi.fn(), checkRelease: vi.fn() },
  native: vi.fn(),
}));
vi.mock('../../src/daemon/daemon-client.js', () => ({
  LONG_REQUEST_TIMEOUT: 600_000,
  createDaemonClient: () => ({ service: async () => service, disconnect: async () => {} }),
  isRequestTimeout: (error: unknown) => (error as Error).message === 'timeout',
}));
vi.mock('../../src/commands/stack.js', async importOriginal => ({
  ...await importOriginal<typeof import('../../src/commands/stack.js')>(), stackStartCommand: native,
}));

const scope = { project: 'shop', stack: 'live', nodeId: randomUUID() };
const deployment = { ...scope, operator: 'f'.repeat(40), revision: 'a'.repeat(40), artifact: 'b'.repeat(64) };
const item = { name: 'publish', id: randomUUID(), revision: 'e'.repeat(64), deployment };
const step = { kind: 'xec', nodeId: scope.nodeId, name: 'publish' };
const definition = { ...item, steps: [{ ...step, run: 'not-public-source', env: {
  OMNITRON_DEPLOYMENT_TARGET: JSON.stringify(deployment), PRIVATE_PARAMETER: 'must-stay-private' } }] };
const runId = randomUUID();
const options = { stack: scope.stack, review: 'd'.repeat(64), runId };
const prepared = {
  id: runId, pipelineId: item.id, deployment, status: 'awaiting-review',
  review: { protocol: 1, definitionRevision: item.revision, digest: 'd'.repeat(64), parameterNames: [] },
};
const confirmed = { ...prepared, status: 'success', steps: [{ ...step, status: 'success', exitCode: 0,
  output: JSON.stringify({ status: 'confirmed', deployment }) + '\n' }] };
beforeEach(() => {
  vi.resetAllMocks();
  process.exitCode = undefined;
  setEnvOverride({ OMNITRON_OUTPUT: 'json' });
  service.listPipelines.mockResolvedValue({ items: [item], total: 1 });
  service.getPipeline.mockResolvedValue(definition);
  service.prepareRun.mockResolvedValue(prepared);
  service.getRunStatus.mockResolvedValue(prepared);
  service.startRun.mockResolvedValue(confirmed);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  resetEnvCache();
  process.exitCode = undefined;
});
async function attempt(args: Parameters<typeof deployProjectCommand>[1] = options) {
  const out: string[] = [];
  const write = (chunk: unknown) => { out.push(String(chunk)); return true; };
  vi.spyOn(process.stdout, 'write').mockImplementation(write);
  vi.spyOn(process.stderr, 'write').mockImplementation(write);
  await deployProjectCommand(scope.project, args);
  return JSON.parse(out.join(''));
}

it('reviews only one exact target without creating a run or leaking the worker environment', async () => {
  const answer = await attempt({ stack: scope.stack, nodeId: scope.nodeId, dryRun: true });
  expect(answer).toMatchObject({ ok: true, data: { definitionRevision: item.revision, status: 'preview', target: deployment } });
  expect(JSON.stringify(answer)).not.toMatch(/not-public-source|must-stay-private/);
  expect(service.listPipelines).toHaveBeenCalledWith({ deployment: scope, limit: 2 });
  expect(service.prepareRun).not.toHaveBeenCalled();
});
it.each(['stale', 'ambiguous', 'legacy', 'unbound', 'foreign'] as const)('blocks %s discovery before admission', async problem => {
  if (problem === 'stale') service.getPipeline.mockResolvedValue({ ...definition, revision: 'c'.repeat(64) });
  if (problem === 'ambiguous') service.listPipelines.mockResolvedValue({ total: 2, items: [item, item] });
  if (problem === 'legacy') service.listPipelines.mockResolvedValue({ total: 1, items: [{ ...item, deployment: undefined }] });
  if (problem === 'unbound') service.getPipeline.mockResolvedValue({ ...definition, steps: [step] });
  if (problem === 'foreign') service.listPipelines.mockResolvedValue({ total: 1, items: [{ ...item, deployment: { ...deployment, stack: 'other' } }] });
  expect(await attempt()).toMatchObject({ ok: false, outcome: 'not-started' });
  expect(service.prepareRun).not.toHaveBeenCalled();
});
it('points to the controller when the deployment scope was ignored, even for many unrelated rows', async () => {
  const unrelated = { ...item, deployment: undefined, name: 'unrelated private name' };
  service.listPipelines.mockResolvedValue({ total: 40, items: [unrelated, unrelated] });
  const result = await attempt({ stack: scope.stack, dryRun: true });
  expect(result).toMatchObject({ ok: false, error: expect.stringMatching(/update the controller/i), outcome: 'not-started' });
  expect(result.error).not.toMatch(/--node-id|private name/);
  expect(service.getPipeline).not.toHaveBeenCalled();
  expect(service.prepareRun).not.toHaveBeenCalled();
});
it('only suggests choosing a node when distinct nodes were actually returned', async () => {
  const second = { ...item, id: randomUUID(), deployment: { ...deployment, nodeId: randomUUID() } };
  service.listPipelines.mockResolvedValue({ total: 2, items: [item, second] });
  expect((await attempt({ stack: scope.stack, dryRun: true })).error).toMatch(/--node-id/);
  service.listPipelines.mockResolvedValue({ total: 2, items: [item, { ...second, deployment }] });
  const duplicate = await attempt({ stack: scope.stack, nodeId: scope.nodeId, dryRun: true });
  expect(duplicate.error).toMatch(/multiple workflows/i);
  expect(duplicate.error).not.toContain('--node-id');
  expect(service.getPipeline).not.toHaveBeenCalled();
  expect(service.prepareRun).not.toHaveBeenCalled();
});
it('rejects a definition hash in place of the exact recipient admission', async () => {
  expect(await attempt({ ...options, review: item.revision })).toMatchObject({ ok: false });
  expect(service.prepareRun).not.toHaveBeenCalled();
  expect(service.startRun).not.toHaveBeenCalled();
});
it('recovers a dropped preparation reply, repeating only admission and keeping one UUID', async () => {
  service.prepareRun.mockRejectedValueOnce(Error('timeout'));
  expect(await attempt({ stack: scope.stack, prepare: true, runId })).toMatchObject({
    ok: true, data: { status: 'awaiting-review', review: prepared.review.digest, runId } });
  expect(service.prepareRun).toHaveBeenCalledTimes(2);
  expect(service.prepareRun.mock.calls[1]).toEqual(service.prepareRun.mock.calls[0]);
  expect(service.startRun).not.toHaveBeenCalled();
});
it('recovers a dropped start reply by reading the reviewed request, without another dispatch', async () => {
  service.startRun.mockRejectedValueOnce(Error('timeout'));
  service.getRunStatus.mockResolvedValueOnce(prepared).mockResolvedValue(confirmed);
  expect(await attempt()).toMatchObject({ ok: true, data: { status: 'confirmed', runId } });
  expect(service.startRun).toHaveBeenCalledExactlyOnceWith({ runId, expectedDigest: prepared.review.digest });
  expect(service.getRunStatus).toHaveBeenCalledTimes(2);
  expect(service.getRunStatus).toHaveBeenLastCalledWith({ runId });
});
it('accepts the original confirmed receipt without another start', async () => {
  service.getRunStatus.mockResolvedValue(confirmed);
  expect(await attempt()).toMatchObject({ ok: true, data: { runId } });
  expect(service.startRun).not.toHaveBeenCalled();
});

it('reconnects to observe, printing complete redacted lines once without terminal escapes', async () => {
  vi.useFakeTimers();
  setEnvOverride({ OMNITRON_OUTPUT: 'human' });
  const info = vi.spyOn(log, 'info').mockImplementation(() => {});
  vi.spyOn(log, 'success').mockImplementation(() => {});
  const running = (output: string) => ({ ...prepared, status: 'running', steps: [{ ...step, output }] });
  service.startRun.mockResolvedValue(running('one\npar'));
  service.getRunStatus.mockResolvedValueOnce(prepared).mockRejectedValueOnce(Error('timeout'))
    .mockResolvedValueOnce(running('one\npart\u001b[34mial\u001b[0m\n'))
    .mockResolvedValueOnce({ ...confirmed, steps: [{ ...confirmed.steps[0],
      output: 'one\npart\u001b[34mial\u001b[0m\n' + confirmed.steps[0]!.output }] });
  const work = deployProjectCommand('shop', { ...options, logs: true });
  await vi.advanceTimersByTimeAsync(4000);
  await work;
  expect(info.mock.calls.filter(([message]) => message === 'one')).toHaveLength(1);
  expect(info.mock.calls.filter(([message]) => message === 'partial')).toHaveLength(1);
  expect(info.mock.calls.flat().join('')).not.toContain('\u001b');
  expect(service.startRun).toHaveBeenCalledTimes(1);
  expect(service.getRunStatus).toHaveBeenCalledTimes(4);
});
it('rejects a success for another artifact even when the run ID is unchanged', async () => {
  service.startRun.mockResolvedValue({ ...confirmed, steps: [{ ...confirmed.steps[0],
    output: JSON.stringify({ status: 'confirmed', deployment: { ...deployment, artifact: 'a'.repeat(64) } }) }] });
  expect(await attempt()).toMatchObject({ ok: false, outcome: 'unconfirmed', runId });
  expect(process.exitCode).toBe(1);
});
it('keeps native admission, return selection and stable-generation checks on the existing path', async () => {
  const request = { stack: 'prod', release: 'candidate', recoveryRelease: 'return', recoveryRun: runId, recoveryProbe: 'd'.repeat(40) };
  await deployProjectCommand('shop', { ...request, dryRun: true });
  expect(native).toHaveBeenCalledWith('shop', 'prod', expect.objectContaining({ dryRun: true, release: 'candidate' }));
  await deployProjectCommand('shop', { ...request, review: item.revision });
  expect(native).toHaveBeenCalledWith('shop', 'prod', expect.objectContaining({
    deploymentReview: item.revision, waitHealthy: '120', recoveryRun: runId, recoveryRelease: 'return', recoveryProbe: request.recoveryProbe,
  }));
  expect(service.listPipelines).not.toHaveBeenCalled();
});

it('does not treat a preview as a successful noninteractive deploy', async () => {
  expect(await attempt({ stack: scope.stack })).toMatchObject({ ok: false, outcome: 'not-started' });
  expect(service.listPipelines).not.toHaveBeenCalled();
});

it.each([true, false])('prepares a pinned issuer run and checks the matching return plan without starting it (%s)', async match => {
  const release = 'shop-release', digest = 'e'.repeat(64);
  const build = { releaseId: release, captureFor: scope.nodeId, manifestSha256: '1'.repeat(64), declarationsSha256: '2'.repeat(64) };
  service.getRunStatus.mockResolvedValue({ id: runId, status: 'success', activity: { ...build, ...scope, kind: 'build',
    projectCommit: deployment.revision, nodeId: 'issuer', testScope: '3'.repeat(64) },
    steps: [{ name: 'build-release', status: 'success', exitCode: 0, releaseBuild: build }] });
  service.prepareRemoteReleaseSource.mockResolvedValue({ ...scope, protocol: 1, release, commit: deployment.revision, digest,
    manifestSha256: build.manifestSha256, declarationsSha256: build.declarationsSha256, publication: { fileTransferId: 'transfer' } });
  service.checkRelease.mockResolvedValue({ ok: true, deployment: { ...scope, release, digest: item.revision,
    prepared: match ? digest : 'a'.repeat(64), rollback: { release: 'old' }, stop: { applications: ['api'], containers: ['db'] } } });
  const result = await attempt({ stack: scope.stack, prepare: true, buildRun: runId, fileTransfer: 'transfer',
    source: '/clean/source', releaseRoot: '/verified/store' });
  expect(service.prepareRemoteReleaseSource).toHaveBeenCalledWith(expect.objectContaining({ release,
    input: expect.objectContaining({ nodeId: scope.nodeId, manifestSha256: build.manifestSha256 }), fileTransferId: 'transfer' }));
  expect(result.ok).toBe(match);
  if (match) expect(result.data).toMatchObject({ status: 'prepared', buildRun: runId, release, review: item.revision });
  else expect(result.error).toMatch(/differs/);
  expect(native).not.toHaveBeenCalled();
});
