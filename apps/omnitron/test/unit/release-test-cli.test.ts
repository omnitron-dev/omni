import { afterEach, describe, expect, it, vi } from 'vitest';
import { pinnedBuildTests, releaseBuildCommand } from '../../src/commands/release.js';
import type { PipelineRun } from '../../src/shared/dto/pipelines.js';
import { assertPreparationReceipt, preparationFromRun } from '../../src/shared/release-reading.js';
import { buildJournalReceipt, deploymentBuildDefinition, deploymentBuildInput, readActivity } from '../../src/services/deployment-build-pipeline.js';

const mock = vi.hoisted(() => ({
  build: vi.fn(), getStack: vi.fn(), get: vi.fn(), preflight: vi.fn(), previewTests: vi.fn(), disconnect: vi.fn(), error: vi.fn(),
}));
vi.mock('../../src/daemon/daemon-client.js', () => ({
  createDaemonClient: () => ({ service: async () => mock, disconnect: mock.disconnect }),
}));
vi.mock('../../src/project/registry.js', () => ({
  ProjectRegistry: { open: () => ({ resolveStack: (scope: unknown) => scope, get: () => ({}) }) },
}));
vi.mock('../../src/commands/output.js', () => ({ emitJson: () => true, emitError: mock.error, isJsonMode: () => true }));
const scope = { project: 'example', stack: 'prod', nodeId: 'builder', projectCommit: 'a'.repeat(40), omniCommit: 'b'.repeat(40) };
const testBase = 'c'.repeat(40);
const manifestSha256 = 'd'.repeat(64);
const selection = { id: 'previous', manifestSha256 };

afterEach(() => { process.exitCode = undefined; vi.resetAllMocks(); });

describe('release test selection at the CLI boundary', () => {
  it.each([{}, { tests: 'none' as const }, { tests: 'affected' as const, testBase }])('binds the recipient and both hashes to the reviewed job %j', choice => {
    const testScope = '1'.repeat(64), captureFor = 'target', declarationsSha256 = '2'.repeat(64);
    const input = { ...scope, ...choice, captureFor, testScope };
    expect(() => deploymentBuildDefinition({ ...input, captureFor: 'local' })).toThrow(/recipient/);
    expect(() => deploymentBuildDefinition({ ...input, captureFor: 'node extra' })).toThrow(/recipient/);
    const step = deploymentBuildDefinition(input).steps[0]!;
    const activity = deploymentBuildInput(step)!;
    expect(activity).toEqual({ kind: 'build', ...input });
    const testPlan = { mode: 'tests' in choice ? choice.tests : 'all', selected: ['build'], omitted: [],
      ...('testBase' in choice && { base: testBase, changedPackages: ['.'] }) };
    const captured = { releaseId: 'release-1', manifestSha256, captureFor, declarationsSha256 };
    const receipt = (overrides: object) => JSON.stringify({ ok: true, data: { protocol: 1, ...scope, ...captured,
      testPlan, checks: { exitCode: 0 }, testScope, ...overrides } });
    for (const bad of [{ captureFor: 'other' }, { declarationsSha256: '' }, { captureFor: undefined }, { checks: { exitCode: 1 } }])
      expect(buildJournalReceipt(receipt(bad), activity)).toBeUndefined();
    const releaseBuild = buildJournalReceipt(receipt({}), activity)!;
    expect(releaseBuild).toEqual(captured);
    const run = { id: 'run', status: 'success', activity: readActivity(activity, releaseBuild),
      steps: [{ name: 'build-release', status: 'success', exitCode: 0, duration: 12, releaseBuild }] } as PipelineRun;
    const identity = { runId: 'run', project: scope.project, stack: scope.stack, release: captured.releaseId };
    const paths = { sourceRoot: '/source', storeRoot: '/releases', fileTransferId: 'transfer' };
    const request = preparationFromRun(run, identity, paths);
    expect(request.input).toEqual({ nodeId: captureFor, manifestSha256, declarationsSha256, sourceRoot: '/source', storeRoot: '/releases' });
    expect(request.fileTransferId).toBe('transfer');
    const confirmed = { protocol: 1 as const, project: scope.project, stack: scope.stack, release: captured.releaseId, commit: scope.projectCommit,
      nodeId: captureFor, manifestSha256, declarationsSha256, digest: '3'.repeat(64), sshFingerprint: 'fixture',
      publication: { attemptId: 'attempt', fileTransferId: 'transfer' } };
    assertPreparationReceipt(request, confirmed);
    expect(() => assertPreparationReceipt(request, confirmed, 'e'.repeat(40))).toThrow(/receipt/);
    for (const mismatch of [{ nodeId: 'other' }, { manifestSha256: declarationsSha256 }, { declarationsSha256: manifestSha256 },
      { publication: { attemptId: 'attempt', fileTransferId: 'different' } }])
      expect(() => assertPreparationReceipt(request, { ...confirmed, ...mismatch })).toThrow(/receipt/);
    for (const mismatch of [{ project: 'other' }, { stack: 'other' }, { release: 'other' }, { runId: 'other' }])
      expect(() => preparationFromRun(run, { ...identity, ...mismatch }, paths)).toThrow(/successful/);
    expect(() => preparationFromRun({ ...run, status: 'failed' }, identity, paths)).toThrow(/successful/);
    expect(() => preparationFromRun({ ...run, steps: [{ ...run.steps[0]!, remoteOutcome: 'unconfirmed' }] },
      identity, paths)).toThrow(/successful/);
    expect(() => preparationFromRun(run, identity, { ...paths, storeRoot: './releases' })).toThrow(/absolute/);
    run.steps[0]!.releaseBuild = { ...releaseBuild, declarationsSha256: manifestSha256 };
    expect(() => preparationFromRun(run, identity, paths)).toThrow(/successful/);
    expect(readActivity(activity, { ...releaseBuild, captureFor: 'other' })).toEqual(activity);
  });

  it('pins the actual selected manifest before admission and rejects a substituted manifest', async () => {
    mock.getStack.mockResolvedValue({ selectedRelease: selection });
    const manifest = { id: selection.id, project: { commit: testBase } };
    mock.get.mockResolvedValueOnce({ ...selection, manifest }).mockResolvedValueOnce({ ...selection, manifest, manifestSha256: '0'.repeat(64) });
    const resolve = () => pinnedBuildTests(scope.project, scope.stack, { tests: 'affected' });
    await expect(resolve()).resolves.toEqual({ tests: 'affected', testBase });
    await expect(resolve()).rejects.toThrow(/verified selected release/);
    expect(mock.disconnect).toHaveBeenCalledTimes(2);
  });

  it('never asks a legacy daemon to run a different mode', async () => {
    mock.preflight.mockResolvedValue({});
    await releaseBuildCommand(scope.project, { tests: 'none' }, true);
    expect(mock.error).toHaveBeenCalledWith(expect.stringContaining('cannot select tests'));
    expect(mock.build).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });

  it.each([40, 64])('pins the remote comparison to the controller preview for %i-digit project OIDs', async length => {
    mock.getStack.mockResolvedValue({ type: 'remote', selectedRelease: selection });
    mock.preflight.mockResolvedValue({ testPreview: 1 });
    const projectCommit = 'a'.repeat(length), base = 'c'.repeat(length);
    const request = { tests: 'affected' as const, projectCommit };
    const preview = { baseRelease: selection, testPlan: { mode: 'affected', base }, projectCommit };
    mock.previewTests.mockResolvedValueOnce(preview)
      .mockResolvedValueOnce({ ...preview, baseRelease: { ...selection, manifestSha256: '0'.repeat(64) } })
      .mockResolvedValueOnce({ ...preview, projectCommit: '0'.repeat(length) })
      .mockResolvedValueOnce({ ...preview, testPlan: { mode: 'affected', base: 'c'.repeat(length === 40 ? 64 : 40) } })
      .mockResolvedValueOnce({ ...preview, testPlan: { mode: 'affected', base: 'abbrev' } });
    const resolve = () => pinnedBuildTests(scope.project, scope.stack, request);
    await expect(resolve()).resolves.toEqual({ tests: 'affected', testBase: base });
    expect(mock.previewTests).toHaveBeenCalledWith({ project: scope.project, forStack: scope.stack, ...request });
    for (let attempt = 0; attempt < 4; attempt++) await expect(resolve()).rejects.toThrow(/test-base/);
    expect(mock.get).not.toHaveBeenCalled();
    expect(mock.build).not.toHaveBeenCalled();
  });

  it('keeps full SHA-256 project and comparison OIDs through capture, the activity and its receipt', () => {
    const projectCommit = 'a'.repeat(64), base = 'c'.repeat(64), testScope = '1'.repeat(64), captureFor = 'recipient';
    const input = { ...scope, projectCommit, tests: 'affected' as const, testBase: base, testScope, captureFor };
    const step = deploymentBuildDefinition(input).steps[0]!;
    if (step.kind !== 'shell') throw Error('Expected an issuer command');
    const activity = deploymentBuildInput(step)!;
    expect(activity).toEqual({ kind: 'build', ...input });
    expect(readActivity(activity)).toEqual(activity);
    const captured = { releaseId: 'release-1', manifestSha256, captureFor, declarationsSha256: '2'.repeat(64) };
    const testPlan = { mode: 'affected', base, changedPackages: ['.'], selected: ['build'], omitted: [] };
    const journal = JSON.stringify({ ok: true, data: { protocol: 1, ...scope, projectCommit, ...captured,
      testPlan, checks: { exitCode: 0 }, testScope } });
    expect(buildJournalReceipt(journal, activity)).toEqual(captured);
    for (const field of ['projectCommit', 'testBase'] as const) {
      const full = input[field], prefix = full.slice(0, 40);
      expect(() => deploymentBuildDefinition({ ...input, [field]: prefix })).toThrow(/object format/);
      expect(deploymentBuildInput({ ...step, run: step.run.replace(full, prefix) })).toBeUndefined();
      expect(readActivity({ ...activity, [field]: prefix })).toBeUndefined();
      expect(buildJournalReceipt(journal.replace(full, prefix), activity)).toBeUndefined();
    }
  });

  it('checks a local manifest instead of trusting a legacy preview with no selection receipt', async () => {
    mock.getStack.mockResolvedValue({ type: 'remote', selectedRelease: selection });
    mock.preflight.mockResolvedValue({ testPreview: 1 });
    mock.previewTests.mockResolvedValue({ testPlan: { mode: 'affected', base: '0'.repeat(40) } });
    mock.get.mockResolvedValue({ ...selection, manifest: { id: selection.id, project: { commit: testBase } } });
    await expect(pinnedBuildTests(scope.project, scope.stack, { tests: 'affected' })).resolves.toEqual({ tests: 'affected', testBase });
    expect(mock.get).toHaveBeenCalledWith({ id: selection.id });
  });

  it('pins required checks by default, without silently requesting all on older controllers', async () => {
    mock.preflight.mockResolvedValueOnce({}).mockResolvedValue({ testSelection: 1 });
    await releaseBuildCommand(scope.project, {}, true);
    expect(mock.build).not.toHaveBeenCalled();
    expect(mock.error).toHaveBeenCalledWith(expect.stringContaining('cannot select tests'));
    await releaseBuildCommand(scope.project, {}, true);
    expect(mock.build).toHaveBeenLastCalledWith({ project: scope.project, tests: 'none' });
    await releaseBuildCommand(scope.project, { tests: 'all' }, true);
    expect(mock.build).toHaveBeenLastCalledWith({ project: scope.project, tests: 'all' });
    await expect(pinnedBuildTests(scope.project, scope.stack, { skipGates: true })).resolves.toEqual({});
    await releaseBuildCommand(scope.project, { tests: 'affected', testBase }, true);
    expect(mock.build).toHaveBeenLastCalledWith({ project: scope.project, tests: 'affected', testBase });
  });

  it('rejects unpinned and ambiguous requests', async () => {
    await expect(pinnedBuildTests(scope.project, undefined, { tests: 'affected' })).rejects.toThrow(/stack/);
    await expect(pinnedBuildTests(scope.project, scope.stack, { tests: 'none', testBase })).rejects.toThrow(/SHA/);
    await expect(pinnedBuildTests(scope.project, scope.stack, { tests: 'none', skipGates: true })).rejects.toThrow(/skip-gates/);
    expect(mock.getStack).not.toHaveBeenCalled();
  });

  it.each([{ tests: 'affected' as const, testBase }, { tests: 'none' as const }, { tests: 'all' as const }])('binds $tests to the command, review and receipt', choice => {
    const testScope = 'e'.repeat(64);
    expect(() => deploymentBuildDefinition({ ...scope, ...choice })).toThrow(/workspace/);
    const def = deploymentBuildDefinition({ ...scope, ...choice, testScope });
    expect(def.name).not.toBe(deploymentBuildDefinition({ ...scope, ...choice, testScope: 'a'.repeat(64) }).name);
    expect(def.name).not.toBe(deploymentBuildDefinition(scope).name);
    const step = def.steps[0]!;
    const activity = deploymentBuildInput(step)!;
    expect(activity).toEqual({ kind: 'build', ...scope, ...choice, testScope });
    expect(readActivity(activity)).toEqual(activity);
    expect(readActivity({ ...activity, testBase: 'HEAD' })).toBeUndefined();
    if (step.kind !== 'shell') throw Error('Expected an issuer command');
    expect(deploymentBuildInput({ ...step, run: step.run + ' --skip-gates' })).toBeUndefined();
    const receipt = (plan?: unknown, exitCode = 0) => JSON.stringify({ ok: true, data: { protocol: 1, ...scope, releaseId: 'release-1',
      manifestSha256, testPlan: plan, checks: { exitCode }, testScope } });
    const plan = { mode: choice.tests, base: choice.testBase, ...(choice.testBase && { changedPackages: ['apps/api'] }),
      selected: ['build'], omitted: choice.tests === 'all' ? [] : ['unit'] };
    expect(buildJournalReceipt(receipt(), activity)).toBeUndefined();
    expect(buildJournalReceipt(receipt({ ...plan, base: 'f'.repeat(40) }), activity)).toBeUndefined();
    expect(buildJournalReceipt(receipt({ ...plan, selected: [] }), activity)).toBeUndefined();
    expect(buildJournalReceipt(receipt({ ...plan, omitted: ['build'] }), activity)).toBeUndefined();
    expect(buildJournalReceipt(receipt(plan, 1), activity)).toBeUndefined();
    expect(buildJournalReceipt(receipt(plan).replace(testScope, 'a'.repeat(64)), activity)).toBeUndefined();
    expect(buildJournalReceipt(receipt(plan), activity))
      .toEqual({ releaseId: 'release-1', manifestSha256 });
  });
});
