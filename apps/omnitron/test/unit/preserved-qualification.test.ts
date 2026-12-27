import { qualificationFixture as fixture, scope } from '../fixtures/preserved-qualification.js';
import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { digest } from '../../data/operations/recovery-observations.js';
import {
  assertPreservedMigrationQualification, preservedMigrationInputs, qualifyPreservedMigration,
} from '../../src/project/preserved-qualification.js';
import { loadIssuedRecoverySources, recoveryQualificationInputs } from '../../src/project/recovery-sources.js';
import { prepareHandlerRecovery } from '../../src/recovery-review.js';
import { installedRecoveryCommand, inspectRecoveryQualification, recoveryQualificationDefinition,
  type RecoveryQualificationExpected } from '../../src/services/recovery-qualification.js';
import { stableJson } from '../../src/shared/canonical-json.js';
import type { Pipeline, PipelineRun } from '../../src/shared/dto/pipelines.js';

beforeEach(() => { vi.resetAllMocks(); });

describe('controller qualification for an infrastructure-preserving migration', () => {
  it('requires a complete native receipt, reopens it on each admission and issues an immutable in-process token', async () => {
    const { input, expected, verify } = fixture();
    const planned = await preservedMigrationInputs(input);
    expect(planned).toEqual(expected);
    expect(verify).not.toHaveBeenCalled();
    expect(() => assertPreservedMigrationQualification(planned)).toThrow('fresh');
    const now = new Date().toISOString();
    const nodes: Parameters<typeof recoveryQualificationDefinition>[2] = {
      getNode: id => ({ id, name: id, host: id + '.example.invalid', isLocal: false, sshPort: 22, sshUser: 'operator',
        sshAuthMethod: 'key', createdAt: now, updatedAt: now, tags: [], status: null, daemonPort: 9700, runtime: 'node' }),
      nodeToSshTarget: async node => ({ host: node.host, username: node.sshUser, port: node.sshPort,
        expectedHostFingerprint: node.id === 'qa' ? 'SHA256:' + 'B'.repeat(43) : input.sshFingerprint }),
    };
    const graph = await recoveryQualificationDefinition(planned, 'qa', nodes);
    const definition: Pipeline = { ...graph, description: graph.description!, triggers: graph.triggers!,
      id: randomUUID(), revision: digest('revision'), createdAt: now, updatedAt: now };
    const step = graph.steps[0]!, { verifier } = await installedRecoveryCommand(step);
    const phases = ['full/baseline', 'full/candidate-write', 'full/recovery-read', 'full/recovery-write', 'full/recovery-replay',
      'full/recovery-restart', 'partial/baseline', 'partial/candidate-partial', 'partial/recovery-complete', 'partial/recovery-repeat'];
    const output = JSON.stringify({ ok: true, data: { protocol: 2, verifier, challenge: 'a'.repeat(48),
      inputs: digest(stableJson(expected)), phases: phases.map(phase => ({ phase, sha256: digest(phase) })) } });
    const run: PipelineRun = { id: input.runId, pipelineId: definition.id, status: 'success', startedBy: 'owner',
      startedAt: now, completedAt: now, triggeredBy: 'manual', params: null,
      review: { digest: digest('review'), protocol: 1, definitionRevision: definition.revision, projects: [], parameterNames: [] },
      steps: [{ name: step.name, kind: 'shell', nodeId: 'qa', sourceHash: digest(JSON.stringify(step)), output,
        duration: 1, attempts: 1, exitCode: 0, status: 'success', outputTruncated: false }] };
    verify.mockImplementation((id, spec) => inspectRecoveryQualification(id, spec, definition, run, nodes));
    const proof = await qualifyPreservedMigration(input);
    assertPreservedMigrationQualification(proof);
    expect(proof).toMatchObject({ ...scope, selection: input.selection, inputDigest: digest(stableJson(expected)),
      recovery: { id: 'back', prepared: input.recovery.receipt.digest }, replayRecordSet: 'receipts',
      recordSets: expected.probe.recordSets, addedMigrations: expected.addedMigrations });
    expect(Object.isFrozen(proof)).toBe(true);
    for (const nested of Object.values(proof)) if (typeof nested === 'object') expect(Object.isFrozen(nested)).toBe(true);
    for (const copy of [structuredClone(proof), { ...proof }, Object.create(proof), null])
      expect(() => assertPreservedMigrationQualification(copy)).toThrow('fresh');
    run.steps[0]!.outputTruncated = true;
    await expect(qualifyPreservedMigration(input)).rejects.toThrow('approved run');
    expect(verify).toHaveBeenCalledTimes(2);
    expect(loadIssuedRecoverySources).toHaveBeenCalledTimes(3);
  });

  it('rejects receipt and recipient substitutions before loading stores or looking up a run', async () => {
    for (const change of [{ project: 'other' }, { nodeId: 'other' }, { digest: 'bad' },
      { sshFingerprint: 'SHA256:' + 'C'.repeat(43) }, { manifestSha256: digest('wrong') }, { commit: 'b'.repeat(40) }]) {
      const { input, verify } = fixture();
      Object.assign(input.recovery.receipt, change);
      await expect(qualifyPreservedMigration(input)).rejects.toThrow('Prepared release');
      expect(verify).not.toHaveBeenCalled();
    }
    expect(loadIssuedRecoverySources).not.toHaveBeenCalled();
  });

  it('rejects missing replay, non-equivalent statics and changed application inputs before QA', async () => {
    for (const edit of [
      (e: RecoveryQualificationExpected) => { delete e.probe.replayRecordSet; },
      (e: RecoveryQualificationExpected) => { e.probe.replayRecordSet = 'other'; },
      (e: RecoveryQualificationExpected) => { e.recovery.staticsIndexSha256 = digest('other'); },
      (e: RecoveryQualificationExpected) => { e.recovery.artifacts['worker'] = digest('other'); },
      (e: RecoveryQualificationExpected) => { e.recovery.artifacts = e.candidate.artifacts; },
      (e: RecoveryQualificationExpected) => { e.addedMigrations.length = 0; },
    ]) {
      const { input, expected, verify } = fixture();
      edit(expected);
      await expect(qualifyPreservedMigration(input)).rejects.toThrow();
      expect(verify).not.toHaveBeenCalled();
    }
  });

  it('propagates verification failures and refuses a change during inspection', async () => {
    const { input, verify } = fixture();
    vi.mocked(recoveryQualificationInputs).mockRejectedValueOnce(Error('migration history changed'));
    await expect(qualifyPreservedMigration(input)).rejects.toThrow('history changed');
    expect(verify).not.toHaveBeenCalled();
    verify.mockRejectedValueOnce(Error('approval missing')).mockResolvedValueOnce('invalid').mockImplementationOnce(async () => {
      input.candidate.receipt.digest = digest('replaced');
      return digest('proof');
    });
    await expect(qualifyPreservedMigration(input)).rejects.toThrow('approval missing');
    for (let i = 0; i < 2; i++) await expect(qualifyPreservedMigration(input)).rejects.toThrow('native proof');
  });

  it('binds an approved handler to the same stores and still demands a successful native rehearsal', async () => {
    const { input, handler, verify, expected } = fixture();
    input.handler = { ...handler, candidate: { ...handler.candidate, sourceRoot: '/other' } };
    await expect(qualifyPreservedMigration(input)).rejects.toThrow('same registered');
    input.handler = { ...handler, approvalSha256: digest('wrong') };
    await expect(qualifyPreservedMigration(input)).rejects.toThrow('approval bytes');
    expect(prepareHandlerRecovery).not.toHaveBeenCalled();
    input.handler = handler;
    expected.nodeId = 'other';
    await expect(qualifyPreservedMigration(input)).rejects.toThrow('enrolled recipient');
    expect(verify).not.toHaveBeenCalled();
    expected.nodeId = scope.nodeId;
    verify.mockRejectedValueOnce(Error('incomplete native receipt'));
    await expect(qualifyPreservedMigration(input)).rejects.toThrow('incomplete native receipt');
    await expect(qualifyPreservedMigration(input)).resolves.toMatchObject({ approvalSha256: handler.approvalSha256 });
    expect(verify).toHaveBeenCalledWith(input.runId, expected);
    expect(recoveryQualificationInputs).not.toHaveBeenCalled();
  });
});
