import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { resetEnvCache, setEnvOverride } from '../../src/shared/env-config.js';
import { deployProjectCommand } from '../../src/commands/deploy-project.js';

const { service, native } = vi.hoisted(() => ({
  service: { listPipelines: vi.fn(), getPipeline: vi.fn(), prepareRun: vi.fn(), startRun: vi.fn(), getRunStatus: vi.fn() },
  native: vi.fn(),
}));
vi.mock('../../src/daemon/daemon-client.js', () => ({
  createDaemonClient: () => ({ service: async () => service, disconnect: async () => {} }),
  isRequestTimeout: (error: unknown) => (error as Error).message === 'timeout',
}));
vi.mock('../../src/commands/stack.js', () => ({ stackStartCommand: native }));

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
it('rejects a success for another artifact even when the run ID is unchanged', async () => {
  service.startRun.mockResolvedValue({ ...confirmed, steps: [{ ...confirmed.steps[0],
    output: JSON.stringify({ status: 'confirmed', deployment: { ...deployment, artifact: 'a'.repeat(64) } }) }] });
  expect(await attempt()).toMatchObject({ ok: false, outcome: 'unconfirmed', runId });
  expect(process.exitCode).toBe(1);
});
it('keeps native admission, return selection and stable-generation checks on the existing path', async () => {
  const request = { stack: 'prod', release: 'candidate', recoveryRelease: 'return', recoveryRun: runId, recoveryProbe: 'd'.repeat(40) };
  await deployProjectCommand('shop', request);
  expect(native).toHaveBeenCalledWith('shop', 'prod', expect.objectContaining({ dryRun: true, release: 'candidate' }));
  await deployProjectCommand('shop', { ...request, review: item.revision });
  expect(native).toHaveBeenCalledWith('shop', 'prod', expect.objectContaining({
    deploymentReview: item.revision, waitHealthy: '120', recoveryRun: runId, recoveryRelease: 'return', recoveryProbe: request.recoveryProbe,
  }));
  expect(service.listPipelines).not.toHaveBeenCalled();
});
