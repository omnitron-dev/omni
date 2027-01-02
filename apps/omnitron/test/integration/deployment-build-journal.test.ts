import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { createNullLogger } from '@omnitron-dev/titan/module/logger';
import { SSHClient } from '@xec-sh/ssh';
import type { Command } from '@xec-sh/core';
import type { ExecutionService, SSHTarget } from '../../src/execution/execution.service.js';
import { PipelineService } from '../../src/services/pipeline.service.js';
import { bindBuildIssuer, deploymentBuildArgs, deploymentBuildDefinition } from '../../src/services/deployment-build-pipeline.js';
import { checkPipelineDefinition, PIPELINE_LIMITS } from '../../src/services/pipeline-definition.js';
import { managedIssuerBundle } from '../fixtures/managed-issuer.js';
import { createPipelineTestDatabase } from '../fixtures/pipeline-database.js';
import { preparationFromRun } from '../../src/shared/release-reading.js';

it.each([false, true])('reads a durable issuer build and joins only its own receipt (capture %s)', async capture => {
  const db = createPipelineTestDatabase();
  const source = { project: 'sample', stack: 'remote', projectCommit: 'a'.repeat(40), omniCommit: 'b'.repeat(40), nodeId: 'issuer',
    ...(capture && { captureFor: 'recipient', testScope: '4'.repeat(64) }) };
  const releaseId = 'sample-202611010101-aaaaaaaa-bbbbbbbb', manifestSha256 = 'c'.repeat(64);
  const output = { protocol: 1, ...source, releaseId, manifestSha256, ...(capture && { checks: { exitCode: 0 },
    testPlan: { mode: 'all', selected: ['build'], omitted: [] }, declarationsSha256: '5'.repeat(64) }) };
  let prefix = '';
  const execute = vi.fn(async (command: Command) => {
    const json = prefix + JSON.stringify({ ok: true, detail: 'x'.repeat(4096), data: output });
    if (capture) {
      // The SSH adapter streams stdout into Xec and leaves the returned string empty.
      const sink = command.stdout;
      if (!sink || typeof sink === 'string') throw Error('Expected an Xec output stream');
      sink.write(json.slice(0, 22));
      sink.write(json.slice(22));
    }
    return { exitCode: 0, stdout: capture ? '' : json, stderr: 'verified build phase\n', duration: 1 };
  });
  const executor = { execute } as unknown as ExecutionService;
  const nodes = { getNode: () => ({ id: 'issuer', host: 'issuer.invalid', sshUser: 'builder', sshPort: 22, isLocal: false, createdAt: '2026-01-01' }) as never,
    nodeToSshTarget: async (): Promise<SSHTarget> => ({ host: 'issuer.invalid', username: 'builder', port: 22, expectedHostFingerprint: pin,
      password: 'fixture-private-credential' }) };
  const inspectPipelineIssuer = vi.fn(async () => managedIssuerBundle());
  let pin = 'SHA256:' + 'A'.repeat(43);
  function open() {
    const service = new PipelineService(db, createNullLogger(), executor);
    service.configure(nodes, undefined, { assertLifecycle() {}, projects: { inspectPipelineIssuer, projectConfigurations: () => [],
      resolvePipelineRelease: async () => { throw Error('No application execution'); } } });
    return service;
  }
  const service = open();
  const def = deploymentBuildDefinition(source);
  try {
    const graph = await service.createPipeline(def);
    const prepare = () => service.prepareRun({ id: graph.id, expectedRevision: graph.revision, runId: randomUUID() }, 'admin');
    const prepared = await prepare();
    expect(prepared.review?.issuerArtifact).toBe('1'.repeat(64));
    expect(inspectPipelineIssuer).toHaveBeenCalledWith(source.nodeId, 9700, expect.objectContaining({ expectedHostFingerprint: pin }));
    const row = await db.selectFrom('pipeline_runs').select('admission').where('id', '=', prepared.id).executeTakeFirstOrThrow();
    expect(JSON.stringify(row.admission)).not.toContain('fixture-private-credential');
    expect((await service.listWorkspace({ project: source.project, stack: source.stack, activityOnly: true })).runs)
      .toMatchObject([{ id: prepared.id, status: 'awaiting-review', activity: { kind: 'build', ...source } }]);
    expect((await service.listWorkspace({ project: 'other', stack: source.stack, activityOnly: true })).runs).toHaveLength(0);
    expect((await service.listWorkspace({ project: source.project, stack: 'other', activityOnly: true })).runs).toHaveLength(0);
    await service.startRun({ runId: prepared.id, expectedDigest: prepared.review!.digest }, 'admin');
    await vi.waitFor(async () => expect((await service.getRunStatus(prepared.id))?.status).toBe('success'));
    const backend = '/home/builder/.omnitron/runtime/releases/' + '1'.repeat(64);
    expect(execute).toHaveBeenCalledWith(expect.objectContaining({ command: backend + '/node', shell: false, adapter: 'ssh',
      args: [backend + '/packages/0/dist/cli/omnitron.js', ...deploymentBuildArgs(source)],
      env: expect.objectContaining({ OMNITRON_HOME: '/home/builder/.omnitron' }) }));
    const observer = open();
    if (capture) {
      const reopened = await observer.getRunStatus(prepared.id);
      expect(preparationFromRun(reopened, { runId: prepared.id, project: source.project, stack: source.stack, release: releaseId },
        { sourceRoot: '/qualified', storeRoot: '/releases' }).input)
        .toMatchObject({ nodeId: 'recipient', manifestSha256, declarationsSha256: '5'.repeat(64) });
      expect((await observer.listWorkspace({ project: source.project, stack: source.stack, activityOnly: true })).runs[0]?.activity)
        .toMatchObject({ captureFor: 'recipient', declarationsSha256: '5'.repeat(64) });
    }
    expect(await observer.getRunStatus(prepared.id)).toMatchObject({ steps: [{ status: 'success', stderr: 'verified build phase\n',
      releaseBuild: { releaseId, manifestSha256 } }] });
    expect((await observer.listWorkspace({ project: source.project, stack: source.stack, activityOnly: true })).runs)
      .toMatchObject([{ id: prepared.id, activity: { kind: 'build', releaseId, manifestSha256 } }]);
    await observer.dispose();
    const changedSource = await prepare();
    output.omniCommit = 'd'.repeat(40);
    await service.startRun({ runId: changedSource.id, expectedDigest: changedSource.review!.digest }, 'admin');
    await vi.waitFor(async () => expect((await service.getRunStatus(changedSource.id))?.status).toBe('failed'));
    const mismatch = await service.getRunStatus(changedSource.id);
    expect(mismatch?.activity).not.toHaveProperty('releaseId');
    expect(mismatch?.steps[0]?.releaseBuild).toBeUndefined();
    expect(mismatch).toMatchObject({ steps: [{ status: 'failed', exitCode: 0, remoteOutcome: 'completed',
      error: expect.stringMatching(/manifest receipt/) }], recovery: { completed: [], pending: [], blocked: ['build-release'] } });
    await expect(service.resumeRun({ runId: changedSource.id, expectedDigest: mismatch!.recovery!.digest }, 'admin'))
      .rejects.toThrow(/block/i);
    expect(execute).toHaveBeenCalledTimes(2);

    // The last 32 KiB alone parse as a receipt. Never trust a truncated tail.
    output.omniCommit = source.omniCommit;
    prefix = 'not a receipt' + ' '.repeat(PIPELINE_LIMITS.outputBytes);
    const truncated = await prepare();
    await service.startRun({ runId: truncated.id, expectedDigest: truncated.review!.digest }, 'admin');
    await vi.waitFor(async () => expect((await service.getRunStatus(truncated.id))?.status).toBe('failed'));
    const partial = await service.getRunStatus(truncated.id);
    expect(partial?.activity).not.toHaveProperty('releaseId');
    expect(partial?.steps[0]?.releaseBuild).toBeUndefined();
    expect(partial?.steps[0]?.outputTruncated).toBe(true);
    prefix = '';
    const withProgress = await prepare();
    execute.mockResolvedValueOnce({ exitCode: 0, stdout: JSON.stringify({ ok: true, data: output }),
      stderr: 'progress\n'.repeat(5000), duration: 1 });
    await service.startRun({ runId: withProgress.id, expectedDigest: withProgress.review!.digest }, 'admin');
    await vi.waitFor(async () => expect((await service.getRunStatus(withProgress.id))?.status).toBe('success'));
    expect((await service.getRunStatus(withProgress.id))?.steps[0]).toMatchObject({
      outputTruncated: true, releaseBuild: { releaseId, manifestSha256 } });
    for (const exitCode of [2, -1]) {
      const rejected = await prepare();
      execute.mockResolvedValueOnce({ exitCode, stdout: JSON.stringify({ ok: true, data: output }), stderr: '', duration: 1 });
      await service.startRun({ runId: rejected.id, expectedDigest: rejected.review!.digest }, 'admin');
      const status = exitCode === 2 ? 'failed' : 'interrupted';
      await vi.waitFor(async () => expect((await service.getRunStatus(rejected.id))?.status).toBe(status));
      const saved = await service.getRunStatus(rejected.id);
      expect(saved?.steps[0]?.remoteOutcome).toBe(exitCode === 2 ? 'completed' : 'unconfirmed');
      expect(saved?.activity).not.toHaveProperty('releaseId');
      expect(saved?.recovery?.blocked).toEqual(['build-release']);
    }
    const changedRuntime = await prepare();
    inspectPipelineIssuer.mockResolvedValueOnce(managedIssuerBundle('4'.repeat(64)));
    await expect(service.startRun({ runId: changedRuntime.id, expectedDigest: changedRuntime.review!.digest }, 'admin')).rejects.toThrow('issuer changed');
    const oldReview = await prepare();
    const old = await db.selectFrom('pipeline_runs').select('admission').where('id', '=', oldReview.id).executeTakeFirstOrThrow();
    const record = JSON.parse(String(old.admission));
    expect(record.buildRuntime).toMatch(/^[0-9a-f]{64}$/);
    delete record.buildRuntime;
    await db.updateTable('pipeline_runs').set({ admission: JSON.stringify(record) }).where('id', '=', oldReview.id).execute();
    inspectPipelineIssuer.mockClear();
    await expect(service.startRun({ runId: oldReview.id, expectedDigest: oldReview.review!.digest }, 'admin')).rejects.toThrow('issuer changed');
    expect(inspectPipelineIssuer).not.toHaveBeenCalled();
    const changedIssuer = await prepare();
    inspectPipelineIssuer.mockClear();
    pin = 'SHA256:' + 'B'.repeat(43);
    await expect(service.startRun({ runId: changedIssuer.id, expectedDigest: changedIssuer.review!.digest }, 'admin')).rejects.toThrow('issuer changed');
    expect(inspectPipelineIssuer).not.toHaveBeenCalled();
    expect(execute).toHaveBeenCalledTimes(6);
    expect((await service.listWorkspace({ project: source.project, stack: source.stack, activityOnly: true, limit: 1,
      activityRunId: prepared.id })).runs.map(row => row.id)).toEqual([prepared.id]);
    expect((await service.listWorkspace({ project: 'other', stack: source.stack, activityOnly: true, limit: 1,
      activityRunId: prepared.id })).runs).toEqual([]);
    const arbitrary = await service.createPipeline({ ...def, name: 'other-command', steps: [{ name: 'build-release', kind: 'shell', run: 'echo done' }] });
    const unrelated = await service.prepareRun({ id: arbitrary.id, expectedRevision: arbitrary.revision, runId: randomUUID() }, 'admin');
    expect(unrelated.activity).toBeUndefined();
    // Full reads and compact history must make the same decision for an
    // inconsistent historical row, while retaining the original evidence.
    const success = (await service.getRunStatus(prepared.id))!;
    await db.updateTable('pipeline_runs').set({ steps: JSON.stringify([
      { ...success.steps[0], remoteOutcome: 'unconfirmed' },
    ]) }).where('id', '=', prepared.id).executeTakeFirstOrThrow();
    const conflict = await service.getRunStatus(prepared.id);
    expect(conflict?.steps[0]?.releaseBuild?.releaseId).toBe(releaseId);
    expect(conflict?.activity).not.toHaveProperty('releaseId');
    const summary = await service.listWorkspace({ project: source.project, stack: source.stack, activityOnly: true,
      activityRunId: prepared.id, limit: 1 });
    expect(summary.runs[0]?.id).toBe(prepared.id);
    expect(summary.runs[0]?.activity).toEqual(conflict?.activity);
  } finally { await service.dispose(); await db.destroy(); }
});

const builder = { project: 'sample', stack: 'staging', issuer: 'builder', projectCommit: 'a'.repeat(40),
  omniCommit: 'b'.repeat(40), host: '127.0.0.1' as const, port: 2234, fingerprint: 'SHA256:' + 'A'.repeat(43) };
const workflow = bindBuildIssuer({ name: 'package', steps: [{ name: 'compile', kind: 'xec', run: 'console.log("compiled")' }] }, builder);

it('retains the build and its revisions across an unavailable issuer, a changed host key, a restart and redelivery', async () => {
  const db = createPipelineTestDatabase();
  const probe = vi.spyOn(SSHClient, 'probeHostKey').mockRejectedValueOnce(Error('Connection timed out'))
    .mockResolvedValueOnce('SHA256:' + 'B'.repeat(43)).mockResolvedValue(builder.fingerprint);
  const execute = vi.fn(async () => ({ exitCode: 0, stdout: 'compiled', stderr: '', duration: 1 }));
  const open = () => {
    const service = new PipelineService(db, createNullLogger(), { execute } as unknown as ExecutionService);
    service.configure({ getNode: () => null, nodeToSshTarget: async () => { throw Error('Unexpected node lookup'); } },
      undefined, { assertLifecycle() {}, projects: { projectConfigurations: () => [],
        resolvePipelineRelease: async () => { throw Error('Unexpected application execution'); } } });
    return service;
  };
  let service = open();
  try {
    const graph = await service.createPipeline(workflow);
    const runId = randomUUID();
    const prepare = { id: graph.id, expectedRevision: graph.revision, runId };
    const run = await service.prepareRun(prepare, 'admin');
    expect(await service.prepareRun(prepare, 'admin')).toEqual(run);
    expect(run.activity).toMatchObject({ kind: 'build-workflow', issuer: builder.issuer, projectCommit: builder.projectCommit });
    const start = { runId, expectedDigest: run.review!.digest };
    await service.startRun(start, 'admin');
    await vi.waitFor(async () => expect((await service.getRunStatus(runId))?.status).toBe('failed'));
    expect((await service.startRun(start, 'admin')).steps[0]?.issuerObservation?.status).toBe('unavailable');
    const history = () => service.listWorkspace({ project: builder.project, stack: builder.stack, activityOnly: true });
    expect((await history()).runs).toMatchObject([{ id: runId, issuerObservation: { status: 'unavailable' } }]);
    expect((await service.listWorkspace({ project: 'other', activityOnly: true })).runs).toHaveLength(0);
    expect(execute).not.toHaveBeenCalled();
    await service.dispose();
    service = open();
    const current = async () => (await service.getRunStatus(runId))!;
    const first = await current();
    expect(first.recovery).toMatchObject({ blocked: [], pending: ['check-build-issuer', 'compile'] });
    await service.resumeRun({ runId, expectedDigest: first.recovery!.digest }, 'admin');
    await vi.waitFor(async () => expect((await current()).steps[0]?.issuerObservation?.status).toBe('identity-mismatch'));
    expect(execute).not.toHaveBeenCalled();
    await vi.waitFor(async () => expect((await current()).status).toBe('failed'));
    const resume = { runId, expectedDigest: (await current()).recovery!.digest };
    await Promise.all([service.resumeRun(resume, 'admin'), service.resumeRun(resume, 'admin')]);
    await vi.waitFor(async () => expect((await current()).status).toBe('success'));
    expect((await service.resumeRun(resume, 'admin')).steps).toMatchObject([
      { attempts: 3, issuerObservation: { status: 'reachable' }, lastIssuerFailure: { status: 'identity-mismatch' } },
      { name: 'compile', status: 'success', attempts: 1 },
    ]);
    expect((await history()).runs[0]?.activity).not.toHaveProperty('manifestSha256');
    expect(probe).toHaveBeenCalledTimes(3);
    expect(execute).toHaveBeenCalledTimes(1);
  } finally { probe.mockRestore(); await service.dispose(); await db.destroy(); }
});

it('keeps an uncertain command blocked when the issuer disappears after dispatch', async () => {
  const db = createPipelineTestDatabase();
  const probe = vi.spyOn(SSHClient, 'probeHostKey').mockResolvedValueOnce(builder.fingerprint).mockRejectedValue(Error('Connection lost'));
  const execute = vi.fn(async () => { throw Error('Reply lost after dispatch'); });
  const service = new PipelineService(db, createNullLogger(), { execute } as unknown as ExecutionService);
  try {
    const graph = await service.createPipeline(workflow);
    const run = await service.prepareRun({ id: graph.id, expectedRevision: graph.revision, runId: randomUUID() }, 'admin');
    await service.startRun({ runId: run.id, expectedDigest: run.review!.digest }, 'admin');
    await vi.waitFor(async () => expect((await service.getRunStatus(run.id))?.status).toBe('failed'));
    const checkpoint = (await service.getRunStatus(run.id))!;
    expect(checkpoint.steps[0]?.issuerObservation?.status).toBe('unavailable');
    expect(checkpoint.recovery?.blocked).toEqual(['compile']);
    await expect(service.resumeRun({ runId: run.id, expectedDigest: checkpoint.recovery!.digest }, 'admin')).rejects.toThrow('block continuation');
    expect(execute).toHaveBeenCalledTimes(1);
  } finally { probe.mockRestore(); await service.dispose(); await db.destroy(); }
});

it('rejects graphs that bypass, override or retry the issuer check or its work', async () => {
  await expect(checkPipelineDefinition(workflow)).resolves.toBeUndefined();
  const [check, compile] = workflow.steps;
  for (const steps of [
    [check!, { ...compile!, dependsOn: [] }], [check!, { ...compile!, retries: 1 }],
    [{ ...check!, run: 'exit 0' }, compile!], [{ ...check!, condition: 'params.skip' }, compile!],
  ]) await expect(checkPipelineDefinition({ ...workflow, steps: steps as typeof workflow.steps })).rejects.toThrow();
  expect(() => bindBuildIssuer(workflow, { ...builder, projectCommit: 'main' })).toThrow();
});
