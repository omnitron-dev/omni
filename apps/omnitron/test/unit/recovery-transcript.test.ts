import { describe, expect, it } from 'vitest';
import { digest, encoded } from '../../data/operations/recovery-observations.js';
import { verifyRecoveryTranscript, type RecoveryTranscriptInput } from '../../src/project/recovery-transcript.js';
import type { RecoveryQualificationExpected } from '../../src/services/recovery-qualification.js';
import { stableJson } from '../../src/shared/canonical-json.js';

const hash = (name: string) => digest(Buffer.from(name));
const key1 = '01234567-89ab-4def-8123-456789abcdef';
const key2 = '12345678-9abc-4def-9012-3456789abcde';
const order = [
  ['full', 'baseline', 'incumbent', 1],
  ['full', 'candidate-write', 'candidate', 2, key1],
  ['full', 'recovery-read', 'recovery', 2, key1],
  ['full', 'recovery-write', 'recovery', 3, key2],
  ['full', 'recovery-replay', 'recovery', 3, key2],
  ['full', 'recovery-restart', 'recovery', 3],
  ['partial', 'baseline', 'incumbent', 1],
  ['partial', 'candidate-partial', 'candidate', 2],
  ['partial', 'recovery-complete', 'recovery', 2],
  ['partial', 'recovery-repeat', 'recovery', 2],
] as const;

function fixture() {
  const challenge = 'a'.repeat(48), verifier = hash('verifier');
  const priorMigrations = { 'main/001': hash('original source') }, addition = 'main/002';
  const release = (id: string) => ({ id, manifestSha256: hash(id), artifacts: { app: hash(id + ' archive') },
    commit: hash(id + ' commit').slice(0, 40), tree: hash(id + ' tree').slice(0, 40), staticsIndexSha256: null });
  const expected: RecoveryQualificationExpected = {
    project: 'sample', stack: 'stage', nodeId: 'recipient', addedMigrations: [addition],
    incumbent: release('before'), candidate: release('next'), recovery: release('back'),
    probe: { runner: 'xec', commit: 'b'.repeat(40), sha256: hash('probe'), image: 'sha256:' + hash('image'),
      recordSets: ['orders'], replayRecordSet: 'orders' },
  };
  const observations = order.map(([scenario, phase, role, count, key]) => {
    const interrupted = phase === 'candidate-partial';
    const history = ['main/001', ...(phase === 'baseline' || interrupted ? [] : [addition])]
      .map(name => ({ name, sha256: hash('compiled ' + name) }));
    const records = { orders: Object.fromEntries(Array.from({ length: count }, (_, i) => [String(i), hash('row ' + i)])) };
    const replay = key && { key: String(key), recordSet: 'orders' };
    const request = { protocol: 1, scenario, phase, challenge, recordSets: ['orders'], addedMigrations: [addition],
      releaseId: expected[role].id, manifestSha256: expected[role].manifestSha256, ...(replay && { replay }) };
    const observation = { challenge, phase, history, records, verification: {
      exitCode: 0, historySha256: digest(encoded(history)), checkedMigrations: history.length,
      ...(interrupted && { interruptedMigration: { name: addition, exitCode: 75 } }),
      ...(replay && { replay: { ...replay, recordId: String(count - 1), requestSha256: hash('submit ' + key) } }),
    } };
    return { request, observation };
  });
  // Recompute even the phase digests on changed observations. The semantic
  // checks must detect a contradictory transcript with consistent hashes.
  const wire = () => ({ protocol: 1, observations, receipt: {
    protocol: 2, verifier, challenge, inputs: hash(stableJson(expected)),
    phases: observations.map(({ request, observation: { history, records, verification } }) => {
      const { replay, interruptedMigration } = verification;
      const measured = { history, records, ...(replay && { replay }), ...(interruptedMigration && { interruptedMigration }) };
      return { phase: request.scenario + '/' + request.phase, sha256: digest(encoded(measured)) };
    }),
  } });
  const pin = (transcript: Uint8Array = encoded(wire())): RecoveryTranscriptInput =>
    ({ transcript, transcriptSha256: digest(transcript), receiptSha256: digest(encoded(wire().receipt)),
      expected, priorMigrations, verifier, challenge });
  return { observations, wire, pin };
}

describe('offline recovery transcript consistency', () => {
  it('checks a captured native replay and restart without granting authority or disclosing inputs', () => {
    const input = fixture().pin();
    expect(verifyRecoveryTranscript(input)).toEqual({ kind: 'transcript-consistency',
      transcriptSha256: input.transcriptSha256, phases: 10, replayPairs: 2, deploymentAuthorized: false });
  });

  it('requires separate pins, a complete expected inventory and an Xec replay policy', () => {
    const input = fixture().pin();
    for (const changed of [
      { verifier: hash('other') }, { challenge: 'c'.repeat(48) }, { transcriptSha256: hash('other') }, { receiptSha256: hash('other') },
      { priorMigrations: { 'main/other': hash('other') } },
      { expected: { ...input.expected, project: 'other' } },
    ]) expect(() => verifyRecoveryTranscript({ ...input, ...changed })).toThrow('Recovery transcript refused');
    const legacy = fixture().pin();
    delete legacy.expected.probe.replayRecordSet;
    expect(() => verifyRecoveryTranscript(legacy)).toThrow('(inputs)');
    const oversized = new Uint8Array(6 * 1024 ** 2 + 1);
    expect(() => verifyRecoveryTranscript(fixture().pin(oversized))).toThrow('(transcript)');
  });

  it('detects a fully rehashed replacement with the original, independently pinned receipt', () => {
    const { observations, pin } = fixture();
    const original = pin();
    for (const pair of observations) pair.observation.records.orders['0'] = hash('replacement seed');
    const replacement = pin();
    expect(verifyRecoveryTranscript(replacement).deploymentAuthorized).toBe(false);
    expect(() => verifyRecoveryTranscript({ ...replacement, receiptSha256: original.receiptSha256 }))
      .toThrow('Recovery transcript refused (receipt)');
  });

  it('rejects ambiguous JSON, unsupported fields, missing phases and substituted receipt hashes', () => {
    const { pin, wire } = fixture();
    const raw = JSON.stringify(wire());
    expect(() => verifyRecoveryTranscript(pin(Buffer.from('{"protocol":1,' + raw.slice(1))))).toThrow('(transcript)');
    const swapped = wire();
    swapped.receipt.phases[5]!.sha256 = hash('other');
    for (const changed of [
      swapped, { ...wire(), extra: true }, { ...wire(), receipt: { ...wire().receipt, extra: true } },
      { ...wire(), observations: wire().observations.slice(0, -1) },
      { ...wire(), observations: [...wire().observations].reverse() },
    ]) expect(() => verifyRecoveryTranscript(pin(encoded(changed)))).toThrow('Recovery transcript refused');
  });

  it('binds every phase and challenge to the role selected by the native worker', () => {
    for (const change of [
      { releaseId: 'next' }, { manifestSha256: hash('next') }, { challenge: 'c'.repeat(48) },
      { replay: { key: 'not-issued', recordSet: 'orders' } }, { extra: '/private/secret' },
    ]) {
      const { observations, pin } = fixture();
      Object.assign(observations[2]!.request, change);
      expect(() => verifyRecoveryTranscript(pin())).toThrow(/^Recovery transcript refused \(full\/recovery-read\)$/);
    }
    const { observations, pin } = fixture();
    observations[5]!.observation.challenge = 'd'.repeat(48);
    expect(() => verifyRecoveryTranscript(pin())).toThrow('full/recovery-restart');
  });

  it('requires independent write keys and the same business request and result on each retry', () => {
    for (const index of [2, 4]) {
      const { observations, pin } = fixture();
      observations[index]!.observation.verification.replay!.requestSha256 = hash('different');
      expect(() => verifyRecoveryTranscript(pin())).toThrow('replay-and-recovery');
    }
    const { observations, pin } = fixture();
    for (const index of [3, 4]) {
      observations[index]!.request.replay!.key = key1;
      observations[index]!.observation.verification.replay!.key = key1;
    }
    expect(() => verifyRecoveryTranscript(pin())).toThrow('replay-and-recovery');
  });

  it('requires a failed interruption and intact records through restart and completion', () => {
    const interrupted = fixture();
    interrupted.observations[7]!.observation.verification.interruptedMigration!.exitCode = 0;
    expect(() => verifyRecoveryTranscript(interrupted.pin())).toThrow('partial/candidate-partial');
    for (const index of [2, 4, 5, 8, 9]) {
      const { observations, pin } = fixture();
      delete observations[index]!.observation.records.orders['1'];
      expect(() => verifyRecoveryTranscript(pin())).toThrow('Recovery transcript refused');
    }
  });
});
