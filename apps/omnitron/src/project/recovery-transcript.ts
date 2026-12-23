import { isDeepStrictEqual } from 'node:util';
import { check, checkObservation, checkObservations, digest, encoded, parseStrict, phases, recoveryHistory,
  type RecoveryObservation } from '../../data/operations/recovery-observations.js';
import { validateRecoveryQualification, type RecoveryQualificationExpected } from '../services/recovery-qualification.js';
import { stableJson } from '../shared/canonical-json.js';

/** Supply the pins independently of the captured request/observation pairs. */
export interface RecoveryTranscriptInput {
  readonly transcript: Uint8Array;
  readonly transcriptSha256: string;
  /** SHA-256 of the canonical output.data from the independently retained QA receipt. */
  readonly receiptSha256: string;
  readonly expected: RecoveryQualificationExpected;
  /** Incumbent source inventory. Compiled database checksums have a separate identity. */
  readonly priorMigrations: Readonly<Record<string, string>>;
  readonly verifier: string;
  readonly challenge: string;
}

export interface RecoveryTranscriptReview {
  readonly kind: 'transcript-consistency';
  readonly transcriptSha256: string;
  readonly phases: 10;
  readonly replayPairs: 2;
  readonly deploymentAuthorized: false;
}

const sha = (value: unknown) => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const retries = new Set(['candidate-write', 'recovery-read', 'recovery-write', 'recovery-replay']);

function fields(value: unknown, ...names: string[]): asserts value is Record<string, unknown> {
  check(value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === names.length && names.every(name => Object.hasOwn(value, name)), 'Unexpected fields');
}

/**
 * Audit independently captured native wire data, without running a probe. The
 * transcript contains { protocol: 1, receipt, observations: [{ request, observation }] }.
 * Its receipt is the installed worker's data object. Consistency cannot establish
 * execution, process identity or deployment authority.
 */
export function verifyRecoveryTranscript(input: RecoveryTranscriptInput): RecoveryTranscriptReview {
  let stage = 'inputs';
  try {
    fields(input, 'transcript', 'transcriptSha256', 'receiptSha256', 'expected', 'priorMigrations', 'verifier', 'challenge');
    const { transcript, transcriptSha256, receiptSha256, expected, priorMigrations, verifier, challenge } = input;
    check(sha(verifier) && sha(transcriptSha256) && sha(receiptSha256) &&
      typeof challenge === 'string' && /^[0-9a-f]{48}$/.test(challenge),
      'Invalid pins');
    validateRecoveryQualification(expected);
    const { recordSets, replayRecordSet } = expected.probe;
    check(expected.probe.runner === 'xec' && replayRecordSet !== undefined, 'Xec replay policy required');
    const apps = Object.keys(expected.incumbent.artifacts).sort();
    for (const role of [expected.candidate, expected.recovery])
      check(isDeepStrictEqual(Object.keys(role.artifacts).sort(), apps), 'Artifact membership differs');
    const spec = Buffer.from(stableJson(expected));
    check(spec.length <= 96 * 1024 - 128, 'Qualification exceeds the native input budget');
    const prior = recoveryHistory({ migrations: priorMigrations, artifacts: [] });
    const { addedMigrations } = expected;
    check(Object.keys(prior).length + addedMigrations.length <= 4096 &&
      addedMigrations.every(name => !Object.hasOwn(prior, name)), 'Invalid prior inventory');

    stage = 'transcript';
    check(transcript instanceof Uint8Array && transcript.byteLength <= 6 * 1024 ** 2, 'Invalid transcript size');
    const bytes = Buffer.from(transcript);
    check(digest(bytes) === transcriptSha256, 'Transcript digest differs');
    const wire = parseStrict(bytes);
    fields(wire, 'protocol', 'receipt', 'observations');
    const pairs = wire['observations'];
    check(wire['protocol'] === 1 && Array.isArray(pairs) && pairs.length === 10, 'Incomplete transcript');

    const values: Record<'full' | 'partial', Record<string, RecoveryObservation>> = { full: {}, partial: {} };
    const summaries: { phase: string; sha256: string }[] = [];
    for (const scenario of ['full', 'partial'] as const) {
      for (const [phase, role] of phases[scenario]) {
        stage = scenario + '/' + phase;
        check(role === 'incumbent' || role === 'candidate' || role === 'recovery', 'Unexpected role');
        const pair: unknown = pairs[summaries.length];
        fields(pair, 'request', 'observation');
        const raw = pair['request'];
        const retry = retries.has(phase);
        fields(raw, 'protocol', 'scenario', 'phase', 'challenge', 'recordSets', 'addedMigrations',
          'releaseId', 'manifestSha256', ...(retry ? ['replay'] : []));
        let replay;
        if (retry) {
          const operation = raw['replay'];
          fields(operation, 'recordSet', 'key');
          const key = operation['key'];
          check(typeof key === 'string' && uuid.test(key), 'Invalid replay key');
          replay = { recordSet: replayRecordSet, key };
        }
        const request = { protocol: 1, scenario, phase, challenge, recordSets, addedMigrations,
          releaseId: expected[role].id, manifestSha256: expected[role].manifestSha256, ...(replay && { replay }) };
        check(isDeepStrictEqual(raw, request), 'Request differs');
        const observation = pair['observation'];
        const measured = checkObservation(observation, request);
        check(encoded(observation).length <= 512 * 1024, 'Observation exceeds the native buffer');
        values[scenario][phase] = measured;
        summaries.push({ phase: stage, sha256: digest(encoded(measured)) });
      }
    }
    stage = 'replay-and-recovery';
    // The worker checks both UUID pairs and compares all protected records
    // through recovery-restart and the independent interrupted migration trial.
    checkObservations(values, addedMigrations, prior, replayRecordSet);
    stage = 'receipt';
    check(digest(encoded(wire['receipt'])) === receiptSha256 &&
      summaries.length === pairs.length && isDeepStrictEqual(wire['receipt'], {
      protocol: 2, verifier, challenge, inputs: digest(spec), phases: summaries,
    }), 'Receipt differs');
    return { kind: 'transcript-consistency', transcriptSha256, phases: 10, replayPairs: 2, deploymentAuthorized: false };
  } catch {
    // Native validation errors can contain project-specific identifiers.
    throw Object.assign(Error('Recovery transcript refused (' + stage + ')'), { reason: stage });
  }
}
