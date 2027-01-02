import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { log } from '@xec-sh/kit';
import { readFile } from 'node:fs/promises';
import { resetEnvCache, setEnvOverride } from '../../src/shared/env-config.js';

const { service } = vi.hoisted(() => ({ service: { cancelRun: vi.fn(), prepareRun: vi.fn(), resumeRun: vi.fn(), reconcileRun: vi.fn(), startRun: vi.fn(), executePipeline: vi.fn(), getRunStatus: vi.fn(), listPipelines: vi.fn(), getPipeline: vi.fn(), updatePipeline: vi.fn(), createPipeline: vi.fn() } }));
vi.mock('node:fs/promises', async (importOriginal) => ({
  ...await importOriginal<typeof import('node:fs/promises')>(), readFile: vi.fn(),
}));
vi.mock('../../src/daemon/daemon-client.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../src/daemon/daemon-client.js')>(),
  createDaemonClient: () => ({ service: async () => service, disconnect: async () => {} }),
}));
import { pipelineCancelCommand, pipelineShowCommand, pipelineCheckCommand, pipelineListCommand, pipelineStatusCommand, pipelineSaveCommand, pipelineRunCommand, pipelineStartCommand, pipelineReconcileCommand } from '../../src/commands/pipeline.js';
import { hasEmittedJson } from '../../src/commands/output.js';
import { pipelineShellReceipt } from '../../data/operations/pipeline-shell-receipt.js';
import { deploymentBuildDefinition } from '../../src/services/deployment-build-pipeline.js';

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(readFile).mockResolvedValue(JSON.stringify({ name: 'inspect', steps: [{ name: 'one', run: 'echo ready' }] }));
  process.exitCode = undefined;
  setEnvOverride({ OMNITRON_OUTPUT: 'json' });
});
afterEach(() => {
  vi.restoreAllMocks();
  resetEnvCache();
  process.exitCode = undefined;
});

async function capture(run: () => Promise<void>) {
  const out: string[] = [],
    err: string[] = [];
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
    out.push(String(chunk));
    return true;
  });
  vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
    err.push(String(chunk));
    return true;
  });
  await run();
  return { out: out.join(''), err: err.join(''), exitCode: process.exitCode };
}

describe('pipeline CLI uses the shared machine output protocol', () => {
  it('returns an offline graph receipt without source or a daemon operation', async () => {
    const output = await capture(() => pipelineCheckCommand('pipeline.json'));
    expect(output.err).toBe('');
    expect(JSON.parse(output.out)).toEqual({ ok: true, data: {
      scope: 'definition', sourceSha256: expect.stringMatching(/^[a-f0-9]{64}$/),
      name: 'inspect', steps: [{ name: 'one', kind: 'shell', dependsOn: [] }],
    } });
    for (const call of Object.values(service)) expect(call).not.toHaveBeenCalled();
  });

  it('keeps file contents out of parse and validation errors', async () => {
    const privateValue = 'internal-test-value';
    for (const source of [`{"name": "${privateValue}" ${privateValue}}`, JSON.stringify({
      name: 'inspect', steps: [{ name: 'one', run: 'true', condition: `"${privateValue}"` }],
    })]) {
      vi.mocked(readFile).mockResolvedValueOnce(Buffer.from(source));
      const output = await capture(() => pipelineCheckCommand('pipeline.json'));
      expect(output.exitCode).toBe(1);
      expect(JSON.parse(output.err).ok).toBe(false);
      expect(output.err).not.toContain(privateValue);
    }
  });

  it('retains the exact request identity across CLI retries and never falls back to an older executor', async () => {
    const runId = 'ce9658f5-6225-48b5-a916-b7bb2a01ad70';
    service.listPipelines.mockResolvedValue({ items: [{ id: 'id', name: 'pipeline', revision: 'a'.repeat(64) }], total: 1 });
    service.prepareRun.mockResolvedValue({ id: runId, review: { digest: 'b'.repeat(64) } });
    service.startRun.mockRejectedValueOnce(Error('Lost connection'));
    const lost = await capture(() => pipelineRunCommand('pipeline', { runId }));
    expect(JSON.parse(lost.err).error).toContain(runId);
    expect(service.startRun).toHaveBeenCalledWith({ runId, expectedDigest: 'b'.repeat(64), params: undefined });
    service.startRun.mockResolvedValue({ id: runId, status: 'success' });
    const recovered = await capture(() => pipelineStartCommand(runId, { expectedDigest: 'b'.repeat(64) }));
    expect(JSON.parse(recovered.out).data).toMatchObject({ id: runId, status: 'success' });
    service.prepareRun.mockRejectedValueOnce(Error('Method not available'));
    const old = await capture(() => pipelineRunCommand('pipeline', { runId }));
    expect(JSON.parse(old.err).error).toContain('Method not available');
    expect(service.executePipeline).not.toHaveBeenCalled();
  });

  it('recovers an issuer definition after a lost creation reply and requires native admission before dispatch', async () => {
    const scope = { project: 'fixture', stack: 'edge', nodeId: 'issuer', projectCommit: 'a'.repeat(40), omniCommit: 'b'.repeat(40) };
    const definition = deploymentBuildDefinition(scope);
    const runId = 'ce9658f5-6225-48b5-a916-b7bb2a01ad70';
    const graph = { ...definition, id: 'pipeline-id', revision: 'c'.repeat(64) };
    const summary = { id: graph.id, name: graph.name, revision: graph.revision };
    service.listPipelines.mockResolvedValueOnce({ items: [], total: 0 }).mockResolvedValue({ items: [summary], total: 1 });
    service.getPipeline.mockResolvedValue(graph);
    service.createPipeline.mockRejectedValueOnce(Object.assign(Error('reply lost'), { code: 'ECONNRESET' }));
    const prepared = { id: runId, status: 'awaiting-review', review: { digest: 'd'.repeat(64) } };
    const native = { ...prepared, activity: { kind: 'build', ...scope } };
    service.prepareRun.mockResolvedValueOnce({ ...native, review: { ...native.review, issuerArtifact: '9'.repeat(64) } })
      .mockResolvedValueOnce(native).mockResolvedValueOnce(prepared);
    service.startRun.mockResolvedValue({ ...prepared, status: 'running' });
    expect(JSON.parse((await capture(() => pipelineRunCommand(definition, { runId }))).out).data.id).toBe(runId);
    expect(service.startRun).toHaveBeenCalledWith({ runId, expectedDigest: prepared.review.digest, params: undefined });
    expect((await capture(() => pipelineRunCommand(definition, { runId }))).err).toContain('native issuer installation');
    expect((await capture(() => pipelineRunCommand(definition, { runId }))).err).toContain('did not confirm the native issuer');
    expect(service.createPipeline).toHaveBeenCalledTimes(1);
    expect(service.startRun).toHaveBeenCalledTimes(1);
  });
  it('submits the saved revision directly and leaves a stale revision for the controller to reject', async () => {
    const id = '990fed79-57f3-4af5-857c-340dd29c8937';
    const runId = 'ce9658f5-6225-48b5-a916-b7bb2a01ad70';
    const expectedRevision = 'a'.repeat(64);
    service.prepareRun.mockRejectedValue(Error('Pipeline changed after review'));
    const output = await capture(() => pipelineRunCommand(id, { runId, expectedRevision, prepare: true }));
    expect(JSON.parse(output.err).error).toContain('changed after review');
    expect(service.prepareRun).toHaveBeenCalledExactlyOnceWith({ id, runId, expectedRevision });
    expect(service.getPipeline).not.toHaveBeenCalled();
    expect(service.listPipelines).not.toHaveBeenCalled();
    expect(service.startRun).not.toHaveBeenCalled();
  });
  it.each([true, false])('recovers a lost preparation receipt with the same private parameters (prepare only = %s)', async prepare => {
    const id = '990fed79-57f3-4af5-857c-340dd29c8937';
    const expectedRevision = 'a'.repeat(64);
    const receipt = { id: 'ce9658f5-6225-48b5-a916-b7bb2a01ad70', status: 'awaiting-review', review: { digest: 'b'.repeat(64) } };
    const params = { branch: 'main' };
    vi.mocked(readFile).mockResolvedValueOnce(JSON.stringify(params));
    service.prepareRun.mockRejectedValueOnce(Object.assign(Error('Timed out'), { code: 408 })).mockResolvedValueOnce(receipt);
    service.startRun.mockResolvedValueOnce({ ...receipt, status: 'running' });
    const output = await capture(() => pipelineRunCommand(id, { runId: receipt.id, expectedRevision, paramsFile: 'params.json', prepare }));
    const request = { id, expectedRevision, runId: receipt.id, params };
    expect(service.prepareRun.mock.calls).toEqual([[request], [request]]);
    expect(service.startRun.mock.calls).toEqual(prepare ? [] : [[{ runId: receipt.id, expectedDigest: receipt.review.digest, params }]]);
    expect(JSON.parse(output.out).data.status).toBe(prepare ? 'awaiting-review' : 'running');
  });
  it('reports a second lost preparation under the original run ID', async () => {
    const id = '990fed79-57f3-4af5-857c-340dd29c8937';
    const runId = 'ce9658f5-6225-48b5-a916-b7bb2a01ad70';
    service.prepareRun.mockRejectedValue(Object.assign(Error('Socket closed'), { code: 'ECONNRESET' }));
    const output = await capture(() => pipelineRunCommand(id, { runId, expectedRevision: 'a'.repeat(64) }));
    expect(service.prepareRun).toHaveBeenCalledTimes(2);
    expect(service.startRun).not.toHaveBeenCalled();
    expect(output.exitCode).toBe(1);
    expect(JSON.parse(output.err).error).toContain(runId);
  });
  it.each([
    ['nightly', 'a'.repeat(64)],
    ['990fed79-57f3-4af5-857c-340dd29c8937', 'short'],
  ])('requires an exact identity and revision before preparing %s', async (id, expectedRevision) => {
    const output = await capture(() => pipelineRunCommand(id, { expectedRevision }));
    expect(JSON.parse(output.err).error).toContain('--expected-revision');
    expect(service.prepareRun).not.toHaveBeenCalled();
    expect(service.listPipelines).not.toHaveBeenCalled();
  });
  it('reads one definition for a UUID and still resolves a UUID-shaped name', async () => {
    const reference = '990fed79-57f3-4af5-857c-340dd29c8937';
    const namedId = 'abee554b-b149-4b05-aa4b-cf5e152bf324';
    const revision = 'a'.repeat(64);
    service.getPipeline.mockResolvedValueOnce({ id: reference, revision }).mockResolvedValueOnce(null);
    service.prepareRun.mockResolvedValue({ status: 'awaiting-review' });
    await capture(() => pipelineRunCommand(reference, { prepare: true }));
    expect(service.getPipeline).toHaveBeenCalledWith({ id: reference });
    expect(service.listPipelines).not.toHaveBeenCalled();
    expect(service.prepareRun).toHaveBeenLastCalledWith(expect.objectContaining({ id: reference, expectedRevision: revision }));
    service.listPipelines.mockResolvedValue({ items: [{ id: namedId, name: reference, revision }], total: 1 });
    await capture(() => pipelineRunCommand(reference, { prepare: true }));
    expect(service.prepareRun).toHaveBeenLastCalledWith(expect.objectContaining({ id: namedId, expectedRevision: revision }));
  });
  it('passes the recovery digest and reads reconciliation without a second start', async () => {
    service.reconcileRun.mockResolvedValue({ id: 'run', status: 'failed', recovery: { digest: 'c'.repeat(64), blocked: [] } });
    service.resumeRun.mockResolvedValue({ id: 'run', status: 'running' });
    await capture(() => pipelineReconcileCommand('run'));
    await capture(() => pipelineStartCommand('run', { expectedDigest: 'c'.repeat(64) }, true));
    expect(service.reconcileRun).toHaveBeenCalledWith({ runId: 'run' });
    expect(service.resumeRun).toHaveBeenCalledWith({ runId: 'run', expectedDigest: 'c'.repeat(64), params: undefined });
    expect(service.startRun).not.toHaveBeenCalled();
  });
  it.each([{ success: true }, { success: true, status: 'interrupted', unconfirmed: ['copy'] }])(
    'reports cancellation as a controller acknowledgement for %j', async result => {
      setEnvOverride({ OMNITRON_OUTPUT: 'human' });
      const warn = vi.spyOn(log, 'warn').mockImplementation(() => {});
      const success = vi.spyOn(log, 'success').mockImplementation(() => {});
      service.cancelRun.mockResolvedValue(result);
      await pipelineCancelCommand('copy-id');
      expect(service.cancelRun).toHaveBeenCalledExactlyOnceWith({ runId: 'copy-id' });
      expect(service.getRunStatus).not.toHaveBeenCalled();
      expect(success).not.toHaveBeenCalled();
      const message = warn.mock.calls[0]?.[0];
      expect(message).toContain('omnitron pipeline status copy-id');
      expect(message).toContain('Remote work may still be running');
      expect(message).toContain('Check the process and its result on the remote node before retrying');
      expect(message).not.toContain('no longer executing');
      if ('status' in result) {
        expect(message).toContain('interrupted');
        expect(message).toContain('Unconfirmed steps: copy');
      }
    }
  );
  it('points to the original run after a lost cancel reply without issuing another cancellation', async () => {
    setEnvOverride({ OMNITRON_OUTPUT: 'human' });
    const error = vi.spyOn(log, 'error').mockImplementation(() => {});
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => {});
    service.cancelRun.mockRejectedValue(Error('Reply lost'));
    service.getRunStatus.mockResolvedValue({ id: 'copy-id', status: 'running' });
    await pipelineCancelCommand('copy-id');
    expect(service.cancelRun).toHaveBeenCalledExactlyOnceWith({ runId: 'copy-id' });
    expect(service.getRunStatus).toHaveBeenCalledExactlyOnceWith({ runId: 'copy-id' });
    expect(error).toHaveBeenCalledWith('Cancellation was not confirmed. Observed run status: running.');
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('omnitron pipeline status copy-id'));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('remote node before retrying'));
    expect(process.exitCode).toBe(1);
  });
  it.each([
    ['live', { id: 'copy-id', status: 'running' }, 'running'],
    ['terminal', { id: 'copy-id', status: 'cancelled' }, 'cancelled'],
    ['unknown exit', { id: 'copy-id', status: 'interrupted' }, 'interrupted'],
    ['another run', { id: 'other-id', status: 'success' }, null],
    ['no ID', { status: 'success' }, null],
    ['invalid status', { id: 'copy-id', status: 'private-status' }, null],
    ['missing', null, null],
    ['failed read', Error('private-read-error'), null],
  ] as const)('projects only the observed status after a lost cancellation reply (%s)', async (_, read, observedStatus) => {
    service.cancelRun.mockRejectedValue(Object.assign(Error('private-reply'), { code: 'ECONNRESET' }));
    if (read instanceof Error) service.getRunStatus.mockRejectedValue(read);
    else service.getRunStatus.mockResolvedValue(read && { ...read, params: { source: 'private-input' },
      steps: [{ name: 'private-step', output: 'private-output', stderr: 'private-stderr' }] });
    const result = await capture(() => pipelineCancelCommand('copy-id'));
    expect(result.exitCode).toBe(1);
    expect(result.out).toBe('');
    expect(JSON.parse(result.err)).toEqual({ ok: false, runId: 'copy-id', outcome: 'unconfirmed', observedStatus,
      error: expect.stringContaining('Cancellation was not confirmed') });
    expect(result.err).not.toMatch(/other-id|private-|acknowledged/);
    expect(service.cancelRun).toHaveBeenCalledExactlyOnceWith({ runId: 'copy-id' });
    expect(service.getRunStatus).toHaveBeenCalledExactlyOnceWith({ runId: 'copy-id' });
    expect(service.startRun).not.toHaveBeenCalled();
    expect(service.resumeRun).not.toHaveBeenCalled();
  });
  it('preserves both cancellation and status receipts without mixing warnings into machine output', async () => {
    const result = { success: true, status: 'interrupted', unconfirmed: ['copy'] };
    const run = { id: 'copy-id', status: result.status, steps: [{ name: 'copy', remoteOutcome: 'unconfirmed' }] };
    service.cancelRun.mockResolvedValue(result);
    service.getRunStatus.mockResolvedValue(run);
    const cancelled = await capture(() => pipelineCancelCommand(run.id));
    expect(JSON.parse(cancelled.out)).toEqual({ ok: true, data: { runId: run.id, ...result } });
    expect(cancelled.err).toBe('');
    const status = await capture(() => pipelineStatusCommand(run.id));
    expect(JSON.parse(status.out)).toEqual({ ok: true, data: run });
    expect(status.err).toBe('');
    expect(status.exitCode).toBe(1);
  });
  it.each(['cancelling', 'cancelled', 'interrupted'])('never labels a %s step as skipped', async status => {
    setEnvOverride({ OMNITRON_OUTPUT: 'human' });
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => {});
    const info = vi.spyOn(log, 'info').mockImplementation(() => {});
    service.getRunStatus.mockResolvedValue({ id: 'copy-id', status, steps: [
      { name: 'copy', status, duration: 50, ...(status === 'interrupted' && { remoteOutcome: 'unconfirmed' }) },
      { name: 'publish', status: 'skipped', duration: 0 },
    ] });
    await pipelineStatusCommand('copy-id');
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('remote node before retrying'));
    expect(info).toHaveBeenCalledWith(expect.stringContaining(`[${status.toUpperCase()}] copy (50ms)`));
    if (status === 'interrupted') expect(info).toHaveBeenCalledWith(expect.stringContaining('remote command unconfirmed'));
    expect(info).toHaveBeenCalledWith(expect.stringContaining('[SKIP] publish'));
  });
  it.each(['success', 'running', 'failed', 'cancelled', 'interrupted'])(
    'returns one record for a %s run',
    async (status) => {
      const run = { id: 'run-id', status, steps: [] };
      service.getRunStatus.mockResolvedValue(run);
      const output = await capture(() => pipelineStatusCommand(run.id));
      expect(JSON.parse(output.out)).toEqual({ ok: true, data: run });
      expect(output.err).toBe('');
      expect(hasEmittedJson()).toBe(true);
      expect(output.exitCode).toBe(['failed', 'cancelled', 'interrupted'].includes(status) ? 1 : undefined);
    }
  );
  it('reports missing runs as structured failures', async () => {
    service.getRunStatus.mockResolvedValue(null);
    const output = await capture(() => pipelineStatusCommand('missing'));
    expect(output.out).toBe('');
    expect(JSON.parse(output.err)).toMatchObject({ ok: false, error: expect.stringContaining('not found') });
    expect(output.exitCode).toBe(1);
  });
  const runId = 'bde9da32-e470-4711-af57-cf78895db7c5';
  const observedStep = { name: 'observe', nodeId: 'sensor', sourceHash: 'd'.repeat(64), kind: 'shell',
    status: 'success', exitCode: 0, outputTruncated: false, output: 'fixture Ω\n' };
  const observedRun = { id: runId, review: { digest: 'e'.repeat(64) }, status: 'success',
    steps: [observedStep, { ...observedStep, nodeId: 'local', name: 'check' }] };

  it('emits only the stable receipt for a matching set of retained shell outputs', async () => {
    const expected = pipelineShellReceipt(observedRun);
    service.getRunStatus.mockResolvedValue({ ...observedRun, steps: [...observedRun.steps].reverse() });
    const reply = await capture(() => pipelineStatusCommand(runId, { shellReceipt: expected.digest }));
    expect(JSON.parse(reply.out)).toEqual({ ok: true, data: expected });
    expect(reply.out).not.toContain(observedStep.output);
    expect(reply.exitCode).toBeUndefined();
  });

  it.each([
    ['wrong run', { ...observedRun, id: '5f844c62-5ed1-448a-a0e7-4d3588704e15' }],
    ['different review', { ...observedRun, review: { digest: 'c'.repeat(64) } }],
    ['unfinished run', { ...observedRun, status: 'running' }],
    ['duplicate step', { ...observedRun, steps: [observedStep, observedStep] }],
    ...Object.entries({
      name: 'another', nodeId: 'other', sourceHash: '0'.repeat(64), kind: 'xec',
      status: 'failed', exitCode: 1, outputTruncated: true, output: 'fixture Ω',
    }).map(([key, value]) => [key, { ...observedRun, steps: [{ ...observedStep, [key]: value }, observedRun.steps[1]] }]),
  ])('rejects the registered run when %s differs', async (_case, run) => {
    service.getRunStatus.mockResolvedValue(run);
    const reply = await capture(() => pipelineStatusCommand(runId, { shellReceipt: pipelineShellReceipt(observedRun).digest }));
    expect(reply.exitCode).toBe(1);
    expect(JSON.parse(reply.err).ok).toBe(false);
    expect(reply.out).toBe('');
  });
  it('reads every bounded page and refuses a repeated page or a changing catalog', async () => {
    const first = { id: 'first', name: 'release' }, other = { id: 'other', name: 'build' };
    service.listPipelines.mockResolvedValueOnce({ items: [first], total: 2 }).mockResolvedValueOnce({ items: [other], total: 2 });
    expect(JSON.parse((await capture(pipelineListCommand)).out).data.pipelines).toEqual([first, other]);
    expect(service.listPipelines.mock.calls).toEqual([[{ offset: 0, limit: 100 }], [{ offset: 1, limit: 100 }]]);
    for (const second of [{ items: [first], total: 2 }, { items: [], total: 2 }, { items: [other], total: 3 }]) {
      service.listPipelines.mockResolvedValueOnce({ items: [first], total: 2 }).mockResolvedValueOnce(second);
      const result = await capture(pipelineListCommand);
      expect(result.exitCode).toBe(1);
      expect(result.out).toBe('');
    }
  });
  it('rejects a fuzzy result without preparing any command', async () => {
    service.listPipelines.mockResolvedValue({ items: [{ id: 'one', name: 'nearby' }], total: 1 });
    const output = await capture(() => pipelineRunCommand('near'));
    expect(service.listPipelines).toHaveBeenCalledWith({ name: 'near', limit: 2 });
    expect(output.exitCode).toBe(1);
    expect(service.prepareRun).not.toHaveBeenCalled();
  });
  it('only reads the explicitly selected definition, including its revision and original commands', async () => {
    expect((await capture(() => pipelineShowCommand('by-name'))).exitCode).toBe(1);
    expect(service.getPipeline).not.toHaveBeenCalled();
    const id = 'ba57d8eb-3a4e-4e16-9d0b-ae6175bc3be9';
    const item = { id, revision: 'd'.repeat(64), steps: [{ name: 'inspect', run: 'true' }] };
    service.getPipeline.mockResolvedValueOnce(item);
    const shown = await capture(() => pipelineShowCommand(id));
    expect(JSON.parse(shown.out)).toEqual({ ok: true, data: item });
    expect(service.getPipeline).toHaveBeenCalledExactlyOnceWith({ id });
    expect(service.listPipelines).not.toHaveBeenCalled();
    service.getPipeline.mockResolvedValueOnce(null);
    expect((await capture(() => pipelineShowCommand(id))).exitCode).toBe(1);
  });
  it('preserves an empty list as data', async () => {
    service.listPipelines.mockResolvedValue({ items: [], total: 0 });
    const output = await capture(pipelineListCommand);
    expect(JSON.parse(output.out)).toEqual({ ok: true, data: { pipelines: [] } });
    expect(output.err).toBe('');
  });
  it('requires a reviewed revision for updating and refuses an older daemon', async () => {
    const missing = await capture(() => pipelineSaveCommand('pipeline.json', { id: 'pipeline' }));
    expect(JSON.parse(missing.err).error).toContain('--expected-revision');
    expect(service.updatePipeline).not.toHaveBeenCalled();
    service.getPipeline.mockResolvedValue({ id: 'pipeline', revision: 'a'.repeat(64) });
    const old = await capture(() => pipelineSaveCommand('pipeline.json', { id: 'pipeline', expectedRevision: 'a'.repeat(64) }));
    expect(JSON.parse(old.err).error).toContain('Update the daemon');
    expect(service.updatePipeline).not.toHaveBeenCalled();
  });
  const saved = { id: 'one-id', name: 'inspect', revision: 'b'.repeat(64), description: null, triggers: [],
    steps: [{ name: 'one', run: 'echo ready' }] };
  const lostSave = () => Error('RPC request timed out after 60000ms');
  it('confirms the saved graph on a new connection after a create reply was lost', async () => {
    service.createPipeline.mockRejectedValueOnce(lostSave());
    service.listPipelines.mockResolvedValueOnce({ items: [saved], total: 1 });
    service.getPipeline.mockResolvedValueOnce(saved);
    const result = await capture(() => pipelineSaveCommand('pipeline.json'));
    expect(JSON.parse(result.out).data).toEqual({ ...saved, confirmation: 'observed' });
    expect(service.createPipeline).toHaveBeenCalledTimes(1);
    expect(service.getPipeline).toHaveBeenCalledExactlyOnceWith({ id: saved.id });
    expect(service.updatePipeline).not.toHaveBeenCalled();
  });
  it.each([null, { ...saved, id: 'wrong' }, { ...saved, revision: 'f'.repeat(64) },
    { ...saved, description: 'other' }, { ...saved, triggers: [{ type: 'manual', config: {} }] },
    { ...saved, steps: [{ name: 'one', run: 'different secret' }] },
  ])('never retries or accepts an unverified create after losing its reply (%#)', async stored => {
    service.createPipeline.mockRejectedValueOnce(lostSave());
    service.listPipelines.mockResolvedValueOnce({ items: [saved], total: 1 });
    service.getPipeline.mockResolvedValueOnce(stored);
    const result = await capture(() => pipelineSaveCommand('pipeline.json'));
    expect(result.exitCode).toBe(1);
    expect(result.out).toBe('');
    expect(result.err).not.toContain('different secret');
    expect(service.createPipeline).toHaveBeenCalledTimes(1);
    expect(service.updatePipeline).not.toHaveBeenCalled();
  });
  it('does not admit an issuer when the acknowledged graph differs from its request', async () => {
    const definition = deploymentBuildDefinition({ project: 'fixture', stack: 'edge', nodeId: 'issuer',
      projectCommit: 'a'.repeat(40), omniCommit: 'b'.repeat(40) });
    service.listPipelines.mockResolvedValueOnce({ items: [], total: 0 });
    service.createPipeline.mockResolvedValueOnce({ ...definition, steps: [], id: 'mismatch', revision: 'e'.repeat(64) });
    const output = await capture(() => pipelineRunCommand(definition, { prepare: true }));
    expect(output.exitCode).toBe(1);
    expect(service.prepareRun).not.toHaveBeenCalled();
    expect(service.createPipeline).toHaveBeenCalledTimes(1);
  });
  it('does not turn a rejected create into a successful read', async () => {
    service.createPipeline.mockRejectedValueOnce(Object.assign(lostSave(), { code: 403 }));
    const result = await capture(() => pipelineSaveCommand('pipeline.json'));
    expect(result.exitCode).toBe(1);
    expect(service.listPipelines).not.toHaveBeenCalled();
  });
  it.each([true, false])('confirms only a new matching revision after a lost update (changed %s)', async changed => {
    const expectedRevision = 'a'.repeat(64);
    const current = { ...saved, revision: expectedRevision, conditionalUpdates: true };
    service.getPipeline.mockResolvedValueOnce(current).mockResolvedValueOnce(changed ? saved : current);
    service.updatePipeline.mockRejectedValueOnce(Object.assign(Error('reset'), { code: 'ECONNRESET' }));
    const result = await capture(() => pipelineSaveCommand('pipeline.json', { id: saved.id, expectedRevision }));
    if (changed) expect(JSON.parse(result.out).data.confirmation).toBe('observed');
    else expect(result.exitCode).toBe(1);
    expect(service.updatePipeline).toHaveBeenCalledTimes(1);
    expect(service.listPipelines).not.toHaveBeenCalled();
  });
  it('preserves the explicit revision even if another editor changed the current definition', async () => {
    service.getPipeline.mockResolvedValue({ id: 'pipeline', revision: 'b'.repeat(64), conditionalUpdates: true });
    service.updatePipeline.mockRejectedValue(Error('Pipeline changed after review'));
    const result = await capture(() => pipelineSaveCommand('pipeline.json', { id: 'pipeline', expectedRevision: 'a'.repeat(64) }));
    expect(service.updatePipeline).toHaveBeenCalledWith({
      id: 'pipeline', expectedRevision: 'a'.repeat(64), definition: { name: 'inspect', steps: [{ name: 'one', run: 'echo ready' }] },
    });
    expect(JSON.parse(result.err).error).toContain('changed after review');
    expect(result.exitCode).toBe(1);
  });
});
