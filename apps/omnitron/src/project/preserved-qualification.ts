import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { digest } from '../../data/operations/recovery-observations.js';
import type { HandlerRecoveryRequest } from '../recovery-review.js';
import type { LoadedRelease } from '../release/load.js';
import { isSshHostFingerprint } from '../services/node-host-key.js';
import { validateRunId } from '../services/pipeline-admission.js';
import type { PipelineService } from '../services/pipeline.service.js';
import { validateRecoveryQualification, type RecoveryQualificationExpected } from '../services/recovery-qualification.js';
import { stableJson } from '../shared/canonical-json.js';
import type { PreparedRemoteReleaseSource, RuntimeStackScope } from '../shared/dto/project.js';
import { loadIssuedRecoverySources, recoveryQualificationInputs } from './recovery-sources.js';

type Source = {
  receipt: PreparedRemoteReleaseSource;
  admitted: LoadedRelease;
  opened: { sourceRoot: string };
};

/** Supplied by the registered controller after reopening all three prepared sources.
 * The selection is the active placement digest. Never populate this from an RPC request. */
export interface PreservedQualificationSources extends RuntimeStackScope {
  nodeId: string;
  sshFingerprint: string;
  selection: string;
  revision: number;
  generations: Record<string, string>;
  registeredRoot: string;
  probeCommit: string;
  incumbent: Source;
  candidate: Source;
  recovery: Source;
  handler?: HandlerRecoveryRequest;
}

export interface PreservedQualificationInput extends PreservedQualificationSources {
  runId: string;
  pipelines: Pick<PipelineService, 'inspectRecoveryQualification'>;
}

type Pin = Readonly<{ id: string; manifestSha256: string; prepared: string }>;
declare const qualified: unique symbol;
export interface PreservedMigrationQualification {
  readonly [qualified]: true;
  readonly project: string;
  readonly stack: string;
  readonly nodeId: string;
  readonly sshFingerprint: string;
  readonly selection: string;
  readonly revision: number;
  readonly generations: Readonly<Record<string, string>>;
  readonly incumbent: Pin;
  readonly candidate: Pin;
  readonly recovery: Pin;
  readonly addedMigrations: readonly string[];
  readonly recordSets: readonly string[];
  readonly replayRecordSet: string;
  readonly runId: string;
  readonly probeCommit: string;
  readonly proofDigest: string;
  readonly inputDigest: string;
  readonly approvalSha256?: string;
}

const issued = new WeakSet<object>();
const roles = ['incumbent', 'candidate', 'recovery'] as const;
const sha = (v: unknown): v is string => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);

/** The journal retains pins only. A resumed operation must requalify them. */
export function assertPreservedMigrationQualification(value: unknown): asserts value is PreservedMigrationQualification {
  if (!value || typeof value !== 'object' || !issued.has(value))
    throw Error('A fresh controller qualification is required for a preserved migration');
}

function capture(input: PreservedQualificationSources) {
  const { project, stack, nodeId, sshFingerprint, selection, registeredRoot, probeCommit } = input;
  if (!isSshHostFingerprint(sshFingerprint) || !sha(selection) || !path.isAbsolute(registeredRoot))
    throw Error('Invalid registered recipient or selection');
  function pin({ receipt, admitted, opened }: Source) {
    const { id, manifestSha256, root, manifest, files } = admitted;
    if (receipt.protocol !== 1 || receipt.project !== project || receipt.stack !== stack ||
        receipt.nodeId !== nodeId || receipt.sshFingerprint !== sshFingerprint ||
        receipt.release !== id || receipt.manifestSha256 !== manifestSha256 || receipt.commit !== manifest.project.commit ||
        !sha(receipt.digest) || !sha(receipt.declarationsSha256) || !sha(manifestSha256) ||
        manifest.id !== id || path.basename(root) !== id)
      throw Error('Prepared release differs from the registered recipient or admitted source');
    return {
      identity: { id, manifestSha256, prepared: receipt.digest },
      store: { storeRoot: path.dirname(root), sourceRoot: opened.sourceRoot, manifestSha256 },
      commit: receipt.commit, declarations: receipt.declarationsSha256,
      artifacts: Object.fromEntries(files.map(file => [file.app, file.sha256])),
    };
  }
  const sources = { incumbent: pin(input.incumbent), candidate: pin(input.candidate), recovery: pin(input.recovery) };
  if (new Set(roles.map(role => sources[role].identity.prepared)).size !== 3)
    throw Error('Three distinct prepared releases are required');
  const { revision, generations } = input;
  if (!Number.isSafeInteger(revision) || revision < 1 || !generations || !Object.keys(generations).length ||
      Object.values(generations).some(g => typeof g !== 'string' || !g || g.length > 256))
    throw Error('Missing serving generations for the incumbent');
  return { project, stack, nodeId, sshFingerprint, selection, revision, generations: { ...generations },
    registeredRoot, probeCommit, sources };
}

function captureHandler(request?: HandlerRecoveryRequest): HandlerRecoveryRequest | undefined {
  if (request === undefined) return undefined;
  if (!(request.approval instanceof Uint8Array) || request.approval.byteLength > 128 * 1024 ||
      !sha(request.approvalSha256) || digest(request.approval) !== request.approvalSha256)
    throw Error('Invalid handler approval bytes');
  // Retain the exact review through asynchronous reads, including Buffer inputs.
  return structuredClone(request);
}

async function rebuild(pins: ReturnType<typeof capture>, handler?: HandlerRecoveryRequest) {
  const { project, stack, nodeId, registeredRoot, probeCommit, sources } = pins;
  const { incumbent, candidate, recovery } = sources;
  let expected: RecoveryQualificationExpected;
  if (handler !== undefined) {
    const reviewed = (source: typeof incumbent) => ({ ...source.store, release: source.identity.id });
    const apps = Object.keys(candidate.artifacts).sort();
    if (registeredRoot !== handler.registeredRoot || !isDeepStrictEqual(apps, [...handler.apps].sort()) ||
        roles.some(role => !isDeepStrictEqual(reviewed(sources[role]), handler[role])))
      throw Error('Handler approval must use the same registered project and prepared release stores');
    const { prepareHandlerRecovery } = await import('../recovery-review.js');
    const plan = await prepareHandlerRecovery(handler);
    if (!sha(plan.approvalSha256) || plan.approvalSha256 !== handler.approvalSha256)
      throw Error('Handler approval changed during review');
    if (plan.issuance && roles.some(role => {
      const binding = plan.issuance![role], source = sources[role];
      return binding.declarationsSha256 !== source.declarations ||
        (role === 'recovery' ? binding.prepared !== undefined : binding.prepared !== source.identity.prepared);
    })) throw Error('Registry issuer receipts differ from the prepared release sources');
    expected = plan.expected;
  } else {
    const stores = { incumbent: incumbent.store, candidate: candidate.store, recovery: recovery.store };
    const reopened = await loadIssuedRecoverySources(stores, registeredRoot,
      { release: incumbent.identity.id, manifestSha256: incumbent.identity.manifestSha256 },
      candidate.identity.id, recovery.identity.id);
    expected = await recoveryQualificationInputs({ project, stack }, nodeId, registeredRoot, probeCommit, ...reopened);
  }
  validateRecoveryQualification(expected);
  if (expected.project !== project || expected.stack !== stack || expected.nodeId !== nodeId ||
      expected.probe.commit !== probeCommit || roles.some(role => {
        const source = sources[role], actual = expected[role];
        return actual.id !== source.identity.id || actual.manifestSha256 !== source.identity.manifestSha256 ||
          actual.commit !== source.commit || !isDeepStrictEqual(actual.artifacts, source.artifacts);
      })) throw Error('Rehearsal differs from the enrolled recipient, probe or prepared release contents');
  if (expected.candidate.staticsIndexSha256 !== expected.recovery.staticsIndexSha256)
    throw Error('The return release must retain the exact candidate static files');
  if (expected.probe.runner !== 'xec' || !expected.probe.replayRecordSet)
    throw Error('A protocol 3 Xec rehearsal with protected record replay is required');
  return expected;
}

/** Planning builds the same inputs, but confers no authority to run migrations. */
export async function preservedMigrationInputs(input: PreservedQualificationSources): Promise<RecoveryQualificationExpected> {
  return rebuild(capture(input), captureHandler(input.handler));
}

/** Only the controller's approved, uninterrupted native Pipeline can attest the
 * reconstructed inputs. An offline transcript or a previous digest is insufficient. */
export async function qualifyPreservedMigration(input: PreservedQualificationInput): Promise<PreservedMigrationQualification> {
  const { runId, pipelines } = input;
  validateRunId(runId);
  const pins = capture(input), handler = captureHandler(input.handler);
  const expected = await rebuild(pins, handler);
  const inputDigest = digest(stableJson(expected));
  const proofDigest = await pipelines.inspectRecoveryQualification(runId, expected);
  if (!sha(proofDigest) || digest(stableJson(expected)) !== inputDigest || input.runId !== runId ||
      !isDeepStrictEqual(capture(input), pins) || !isDeepStrictEqual(captureHandler(input.handler), handler))
    throw Error('Missing native proof or changed qualification inputs');
  const { project, stack, nodeId, sshFingerprint, selection, probeCommit, sources } = pins;
  const result = Object.freeze({
    project, stack, nodeId, sshFingerprint, selection, probeCommit, runId, proofDigest, inputDigest,
    revision: pins.revision, generations: Object.freeze(pins.generations),
    incumbent: Object.freeze(sources.incumbent.identity),
    candidate: Object.freeze(sources.candidate.identity),
    recovery: Object.freeze(sources.recovery.identity),
    addedMigrations: Object.freeze([...expected.addedMigrations]),
    recordSets: Object.freeze([...expected.probe.recordSets]),
    replayRecordSet: expected.probe.replayRecordSet!,
    ...(handler && { approvalSha256: handler.approvalSha256 }),
  }) as PreservedMigrationQualification;
  issued.add(result);
  return result;
}
