import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { digest, encoded, parseStrict, recoveryHistory } from '../data/operations/recovery-observations.js';
import { handlerOutput, type HandlerChange } from './project/recovery-handlers.js';
import { verifyRecoveryTranscript, type RecoveryTranscriptInput } from './project/recovery-transcript.js';
import { historicalProducerScope, recoveryInventory, RecoveryProofFailure, verifyDirectIssue } from './project/recovery-inventory.js';
import type { RegistryCliPin } from './project/recovery-registry-cli.js';
import { loadIssuedRecoverySource, loadIssuedRecoverySources } from './project/recovery-sources.js';
import { DeploymentMigrationRefusal, verifyHandlerRehearsalSources, verifyPostWriteRecoveryMigrations } from './project/remote-release-deployment.js';
import { readRecoveryProbeObject, readRecoveryQualificationRelease, recoveryWorkerInput } from './services/recovery-qualification.js';
import { retainRecoveryInputs } from './services/recovery-inputs.js';
import { inspectHandlerArtifact, inspectReleaseArtifact } from './release/artifact-inspection.js';
import type { LoadedRelease } from './release/load.js';
import { isReleaseId } from './shared/release-reading.js';
import { verifyRecoveryRepository } from './release/source.js';
import type { RecoveryReleaseStore } from './shared/dto/project.js';

export { verifyRecoveryTranscript, type RecoveryTranscriptInput, type RecoveryTranscriptReview } from './project/recovery-transcript.js';
export type { RecoveryQualificationExpected } from './services/recovery-qualification.js';
export type { HandlerChange } from './project/recovery-handlers.js';
export { reviewEsbuildInputs, type EsbuildInputsRequest, type EsbuildInputsReview, type EsbuildProfile } from './release/esbuild-inputs.js';
export type { EsbuildPins } from './project/recovery-esbuild.js';
export type { RegistryCliPin, RegistryCliPins } from './project/recovery-registry-cli.js';
export type { RegistryIssuance, RegistrySingleIssuance, RegistryIssuerPin } from './project/recovery-registry-issuance.js';

/** Physical store and separate source checkout pinned by the exact issued manifest. */
export interface RecoveryReviewInput extends RecoveryReleaseStore {
  readonly release: string;
}

export interface RecoveryReviewRequest {
  /** Absolute physical configuration directory, at the same Git prefix as each sourceRoot. */
  readonly registeredRoot: string;
  /** Complete expected artifact membership, including any payload-only aliases. */
  readonly apps: readonly string[];
  readonly incumbent: RecoveryReviewInput;
  readonly candidate: RecoveryReviewInput;
  readonly recovery: RecoveryReviewInput;
}

export interface ReviewedRecoveryRelease {
  readonly release: string;
  readonly manifestSha256: string;
  readonly commit: string;
}

export interface RecoverySourceReview {
  readonly kind: 'source-review';
  readonly apps: readonly string[];
  readonly addedMigrations: readonly string[];
  readonly incumbent: ReviewedRecoveryRelease;
  readonly candidate: ReviewedRecoveryRelease;
  readonly recovery: ReviewedRecoveryRelease;
}

function identity({ id, manifestSha256, manifest }: LoadedRelease): ReviewedRecoveryRelease {
  return { release: id, manifestSha256, commit: manifest.project.commit };
}

async function load({ registeredRoot, incumbent, candidate, recovery }: RecoveryReviewRequest) {
  const { release: serving, ...before } = incumbent;
  const { release: proposed, ...next } = candidate;
  const { release: fallback, ...back } = recovery;
  if (!path.isAbsolute(registeredRoot) || await realpath(registeredRoot) !== registeredRoot)
    throw Error('Invalid registration directory');
  return loadIssuedRecoverySources({ incumbent: before, candidate: next, recovery: back }, registeredRoot,
    { release: serving, manifestSha256: before.manifestSha256 }, proposed, fallback);
}

function expectedApps(request: Pick<RecoveryReviewRequest, 'apps'>) {
  if (!request || !Array.isArray(request.apps) || !request.apps.length || request.apps.length > 256 ||
      !request.apps.every(isReleaseId) || new Set(request.apps).size !== request.apps.length)
    throw Error('A complete, unique list of expected recovery applications is required');
  return [...request.apps].sort();
}

export interface RegistryCliReleaseRequest extends Pick<RecoveryReviewRequest, 'registeredRoot' | 'apps' | 'incumbent'> {
  readonly pin: RegistryCliPin;
  readonly issuance?: import('./project/recovery-registry-issuance.js').RegistrySingleIssuance;
}

export interface RegistryCliReleaseReview {
  readonly kind: 'registry-cli-review';
  readonly deploymentAuthorized: false;
  readonly incumbent: ReviewedRecoveryRelease;
  readonly pin: RegistryCliPin;
  readonly apps: readonly {
    readonly app: string; readonly graphSha256: string; readonly envPrefix: string; readonly defaultDatabase: string;
  }[];
}

/** Diagnose one direct registry release before building either successor.
 * No probe, worker or packaged entry is run. The triple must re-open the
 * original evidence; this report is never an input to the rehearsal. */
export async function reviewRegistryCliRelease(request: RegistryCliReleaseRequest): Promise<RegistryCliReleaseReview> {
  let stage = 'release-stores';
  try {
    const apps = expectedApps(request);
    const { registeredRoot, incumbent: { release: id, ...input } } = request;
    const pin = { ...request.pin };
    const issuance = request.issuance === undefined ? undefined : { ...request.issuance };
    if (!path.isAbsolute(registeredRoot) || await realpath(registeredRoot) !== registeredRoot)
      throw Error('Invalid registration directory');
    const { release, root } = await loadIssuedRecoverySource(id, input, registeredRoot);
    stage = 'consumer-inventory';
    const inventory = await recoveryInventory({ manifest: release.manifest, root }, apps, registeredRoot);
    const store = { root: input.storeRoot, manifestSha256: input.manifestSha256 };
    let history: import('./project/recovery-registry-issuance.js').RegistryIssuerHistory | undefined;
    if (issuance) {
      stage = 'registry-issuance';
      const { verifySingleIssuance } = await import('./project/recovery-registry-issuance.js');
      history = await verifySingleIssuance(registeredRoot, inventory.source, store, issuance);
    }
    await verifyDirectIssue(inventory, registeredRoot, release.manifest, release.manifest, history);
    stage = 'registry-cli';
    const { reviewRegistryCliGraphs } = await import('./project/recovery-registry-cli.js');
    const graphs = await reviewRegistryCliGraphs(inventory, store, pin);
    stage = 'handler-archives';
    await readRecoveryQualificationRelease(release, root);
    return { kind: 'registry-cli-review', deploymentAuthorized: false, incumbent: identity(release), apps: graphs, pin };
  } catch (error) {
    const reason = error instanceof RecoveryProofFailure ? error.stage : stage;
    throw Object.assign(Error('Registry CLI release review refused (' + reason + ')'), { reason });
  }
}

async function inputs(request: RecoveryReviewRequest) {
  const apps = expectedApps(request);
  const { registeredRoot } = request;
  // Git and filesystem exceptions can contain absolute paths or local repository configuration.
  const releases = await load(request).catch(() => {
    throw Error('Could not verify the three pinned release stores, archives and source checkouts');
  });
  return { registeredRoot, apps, releases };
}

/** Read local Git and release evidence with the same checks used before a recovery rehearsal.
 * A source review grants no deployment authority. Record compatibility still needs the native QA Pipeline. */
export async function reviewPostWriteRecovery(request: RecoveryReviewRequest): Promise<RecoverySourceReview> {
  const { registeredRoot, apps, releases: [incumbent, candidate, recovery] } = await inputs(request);
  const source = (input: typeof incumbent) => ({ root: input.root, manifest: input.release.manifest });
  const addedMigrations = await verifyPostWriteRecoveryMigrations(source(incumbent), source(candidate),
    source(recovery), apps, registeredRoot).catch(error => {
    const kind = error instanceof DeploymentMigrationRefusal ? error.recoveryIssue ?? error.history.kind : 'provenance-unavailable';
    const refusal = Error('Post-write recovery source review refused (' + kind + ')');
    throw Object.assign(refusal, { reason: kind,
      ...(error instanceof DeploymentMigrationRefusal && error.inventories && { inventories: error.inventories }) });
  });
  return { kind: 'source-review', apps, addedMigrations, incumbent: identity(incumbent.release),
    candidate: identity(candidate.release), recovery: identity(recovery.release) };
}

// The packer, independently of the SDK installed in the application, chose
// the inventory rule. Only claim a reconstruction for an audited build.
const historicalBuilder = '0.4.30 from omni@8632fdf3b8fd014e27e063ab5a2f1a30125ce3f7';
type Role = 'incumbent' | 'candidate' | 'recovery';
export interface HistoricalScopeReview {
  readonly kind: 'historical-migration-scope';
  readonly deploymentAuthorized: false;
  readonly roles: Readonly<Record<Role, {
    readonly consumer: ReviewedRecoveryRelease;
    readonly producer: string;
    readonly commit: string;
    readonly manifestSha256: string;
    readonly builder: string;
    readonly recorded: number;
    readonly outside: number;
    readonly outsideSha256: string;
    readonly programs: number;
    readonly programsSha256: string;
    readonly unresolved: 'migration-graph-unavailable' | null;
  }>>;
}

/** Reproduce the historical manifest boundary, never reinterpret an unrecorded
 * source as safe. A closure digest proves bytes, not a graph of loader edges. */
export async function reviewHistoricalMigrationScope(request: RecoveryReviewRequest): Promise<HistoricalScopeReview> {
  const { registeredRoot, apps, releases } = await inputs(request);
  const roles = {} as Record<Role, HistoricalScopeReview['roles'][Role]>;
  let stage = 'repository-identity';
  let role: Role | undefined;
  try {
    await verifyRecoveryRepository(registeredRoot, releases.map(({ root, release }) => ({ root, manifest: release.manifest })));
    // Avoid concurrent copies of potentially large archives.
    for (const [index, key] of (['incumbent', 'candidate', 'recovery'] as const).entries()) {
      role = key;
      const { root, release } = releases[index]!;
      stage = 'producer-inventory';
      const scope = await historicalProducerScope({ root, manifest: release.manifest }, apps, registeredRoot);
      stage = 'builder-identity';
      if (scope.builder !== historicalBuilder) throw Error('Unknown historical packer');
      const evidence = [];
      for (const artifact of release.manifest.artifacts) {
        const programs = artifact.packageSource?.migrationPrograms;
        if (!programs?.length) continue;
        stage = 'program-closure';
        const inspected = await inspectReleaseArtifact(release.id, artifact.app, {
          releasesRoot: path.dirname(release.root), files: programs.map(program => ({ path: program.release })),
        });
        if (inspected.manifestSha256 !== release.manifestSha256 || inspected.producer.manifestSha256 !== scope.manifestSha256 ||
            inspected.artifact.sha256 !== artifact.sha256) throw Error('Different issued release');
        stage = 'program-bytes';
        for (const program of programs) {
          if (inspected.files.find(file => file.path === program.release)?.sha256 !== program.releaseSha256)
            throw Error('Incorrect compiled migration program');
          evidence.push({ app: artifact.app, program, archive: artifact.sha256, closure: inspected.closure.sha256 });
        }
      }
      roles[key] = { consumer: identity(release), ...scope, programs: evidence.length, programsSha256: digest(encoded(evidence)),
        unresolved: scope.outside ? 'migration-graph-unavailable' : null };
    }
  } catch (error) {
    const reason = error instanceof RecoveryProofFailure ? error.stage : stage;
    throw Object.assign(Error('Historical migration scope review refused (' + reason + ')'), { reason, role });
  }
  return { kind: 'historical-migration-scope', deploymentAuthorized: false, roles };
}

/** Independently reviewed JSON. The three release pins are manifest SHA-256
 * values, never mutable names. The approval is not read from an application. */
export type HandlerApproval = {
  readonly project: string;
  readonly stack: string;
  readonly nodeId: string;
  readonly incumbent: string;
  readonly candidate: string;
  readonly recovery: string;
  readonly probeCommit: string;
  readonly changes: readonly HandlerChange[];
  /** Separate application, one physical asset.json, both original file digests. */
  readonly sourceStamps?: readonly HandlerChange[];
} & ({ readonly protocol: 1; readonly esbuild?: never; readonly registryCli?: never } |
  { readonly protocol: 2; readonly esbuild: import('./project/recovery-esbuild.js').EsbuildPins; readonly registryCli?: never } |
  { readonly protocol: 3; readonly registryCli: import('./project/recovery-registry-cli.js').RegistryCliPins;
    readonly esbuild?: never; readonly sourceStamps?: never });

export interface HandlerRecoveryRequest extends RecoveryReviewRequest {
  readonly approval: Uint8Array;
  readonly approvalSha256: string;
}

export type HandlerReplayEvidence = Pick<RecoveryTranscriptInput,
  'receiptSha256' | 'transcriptSha256' | 'transcript' | 'challenge'>;

async function handlerInputs(request: HandlerRecoveryRequest) {
  let stage = 'handler-approval';
  try {
    const { approval, approvalSha256 } = request;
    if (!(approval instanceof Uint8Array) || approval.byteLength > 128 * 1024) throw Error('Invalid review');
    const bytes = Buffer.from(approval);
    if (digest(bytes) !== approvalSha256) throw Error('Unexpected approval bytes');
    const record = parseStrict(bytes) as HandlerApproval;
    const fields = 'candidate,changes,' + (record.protocol === 2 ? 'esbuild,' : '') + 'incumbent,nodeId,probeCommit,project,protocol,recovery,';
    const suffix = record.protocol === 3 ? 'registryCli,stack' : record.sourceStamps === undefined ? 'stack' : 'sourceStamps,stack';
    if (![1, 2, 3].includes(record.protocol) || Object.keys(record).sort().join(',') !== fields + suffix)
      throw Error('Unexpected approval fields');
    if (record.protocol === 3) {
      const { assertRegistryCliPins } = await import('./project/recovery-registry-cli.js');
      assertRegistryCliPins(record.registryCli);
    }
    stage = 'release-stores';
    const { registeredRoot, apps, releases } = await inputs(request);
    const [a, b, c] = releases;
    stage = 'handler-approval';
    if (record.incumbent !== a.release.manifestSha256 || record.candidate !== b.release.manifestSha256 ||
        record.recovery !== c.release.manifestSha256) throw Error('Approval for different releases');
    const stamps = record.sourceStamps === undefined ? [] : record.sourceStamps;
    const pins = record.esbuild;
    if (record.protocol === 2 && (!pins || Object.keys(pins).sort().join(',') !== 'app,dependenciesSha256,toolchainSha256' ||
        typeof pins.app !== 'string' || !apps.includes(pins.app) ||
        ![pins.toolchainSha256, pins.dependenciesSha256].every(pin => typeof pin === 'string' && /^[a-f0-9]{64}$/.test(pin))))
      throw Error('Invalid esbuild pins');
    if (!Array.isArray(stamps) || stamps.length > apps.length || new Set(stamps.map(s => s.app)).size !== stamps.length ||
        stamps.some(s => !apps.includes(s.app) || Object.keys(s).sort().join(',') !== 'app,candidateSha256,file,recoverySha256' ||
          typeof s.file !== 'string' || !s.file || s.candidateSha256 === s.recoverySha256 ||
          ![s.candidateSha256, s.recoverySha256].every(h => typeof h === 'string' && /^[a-f0-9]{64}$/.test(h))))
      throw Error('Invalid source stamp review');
    const source = (s: typeof a) => ({ root: s.root, manifest: s.release.manifest });
    stage = 'handler-sources';
    const stores = releases.map(({ release }) => ({
      root: path.dirname(release.root), manifestSha256: release.manifestSha256,
    }));
    const esbuild = pins && { pins, stores };
    const scope = { project: record.project, stack: record.stack, nodeId: record.nodeId };
    const registryCli = record.protocol === 3 ? { pins: record.registryCli, stores, scope } : undefined;
    const { addedMigrations, issuance } = await verifyHandlerRehearsalSources(source(a), source(b), source(c), apps, registeredRoot,
      record.changes, stamps, esbuild, registryCli);
    stage = 'replay-policy';
    const { probe, bytes: probeBytes } = await readRecoveryProbeObject(registeredRoot, b.release.manifest.project.commit, record.probeCommit);
    if (probe.runner !== 'xec' || !probe.replayRecordSet) throw Error('Protocol 3 required');
    stage = 'handler-archives';
    const outputs = new Map<string, string>();
    const unchanged = new Map<string, string>();
    const stamped = new Map<string, string>();
    for (const { release } of releases) {
      for (const item of release.manifest.artifacts) {
        // Already inspected in the full replay against these exact three stores.
        if (registryCli || item.app === pins?.app) continue;
        const files = release === a.release ? [] : record.changes.filter(change => change.app === item.app)
          .map(change => ({ path: handlerOutput(change.file) }));
        const stamp = release === a.release ? undefined : stamps.find(s => s.app === item.app);
        const releasesRoot = path.dirname(release.root);
        const inspection = !item.origin && files.length
          ? await inspectHandlerArtifact(release.id, item.app, releasesRoot, files)
          : await inspectReleaseArtifact(release.id, item.app, { releasesRoot, files,
            ...(stamp && { sourceStamp: { path: stamp.file, manifestSha256: release.manifestSha256, artifactSha256: item.sha256 } }) });
        if (inspection.manifestSha256 !== release.manifestSha256 || inspection.artifact.sha256 !== item.sha256 ||
            inspection.producer.manifestSha256 !== (item.origin?.manifestSha256 ?? release.manifestSha256)) throw Error('Different artifact');
        if ('unchangedSha256' in inspection) {
          if (typeof inspection.unchangedSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(inspection.unchangedSha256))
            throw Error('Missing unchanged archive proof');
          if (release === b.release) unchanged.set(item.app, inspection.unchangedSha256);
          else if (unchanged.get(item.app) !== inspection.unchangedSha256 || !unchanged.delete(item.app))
            throw Error('Unreviewed handler archive output changed');
        }
        if (stamp) {
          const evidence = inspection.sourceStamp;
          const candidate = release === b.release;
          if (!evidence || evidence.sha256 !== (candidate ? stamp.candidateSha256 : stamp.recoverySha256))
            throw Error('Different asset stamp');
          if (candidate) stamped.set(stamp.app, evidence.outputsSha256);
          else if (stamped.get(stamp.app) !== evidence.outputsSha256 || !stamped.delete(stamp.app))
            throw Error('Different stamped application output');
        }
        for (const file of files) {
          const sum = inspection.files.find(member => member.path === file.path)?.sha256;
          const key = item.app + '/' + file.path;
          if (!sum || (release === c.release && (!outputs.has(key) || outputs.get(key) === sum)))
            throw Error('Missing or unchanged handler output');
          outputs.set(key, sum);
        }
      }
    }
    if (stamped.size || unchanged.size) throw Error('Unpaired recovery archive comparison');
    const read = (s: typeof a) => readRecoveryQualificationRelease(s.release, s.root);
    const expected = { project: record.project, stack: record.stack, nodeId: record.nodeId, probe, addedMigrations,
      incumbent: await read(a), candidate: await read(b), recovery: await read(c) };
    if (expected.candidate.staticsIndexSha256 !== expected.recovery.staticsIndexSha256)
      throw Error('Unreviewed static inputs changed');
    const priorMigrations = recoveryHistory(a.release.manifest);
    stage = 'worker-identity';
    const { inputs: input, verifier } = await recoveryWorkerInput(expected);
    const plan = { kind: 'handler-rehearsal-input' as const, deploymentAuthorized: false as const,
      approvalSha256, expected, input, verifier, ...(issuance && { issuance }) };
    return { plan, priorMigrations, releases, probeBytes };
  } catch (error) {
    const reason = error instanceof DeploymentMigrationRefusal ? error.recoveryIssue ?? error.history.kind :
      error instanceof RecoveryProofFailure ? error.stage : stage;
    throw Object.assign(Error('Handler rehearsal refused (' + reason + ')'), { reason });
  }
}

/** Eligibility to exercise a specific change on an isolated QA host. This
 * does not start a probe, select a real stack or produce a deployment token. */
export async function prepareHandlerRecovery(request: HandlerRecoveryRequest) {
  return (await handlerInputs(request)).plan;
}

export interface HandlerRecoveryStaging {
  /** Exact JSON bytes returned to the independent reviewer and their separately retained digest. */
  readonly plan: Uint8Array;
  readonly planSha256: string;
  /** Existing, private physical HOME of the isolated QA user. No ambient HOME fallback. */
  readonly qaHome: string;
}

/** Reconstruct all three releases locally before populating the QA worker's
 * content store. No Pipeline definition, worker execution or deployment grant. */
export async function stageHandlerRecoveryInputs(request: HandlerRecoveryRequest,
  { plan, planSha256, qaHome }: HandlerRecoveryStaging) {
  if (!(plan instanceof Uint8Array) || !plan.byteLength || plan.byteLength > 512 * 1024)
    throw Error('Invalid handler recovery plan size');
  const bytes = Buffer.from(plan);
  if (digest(bytes) !== planSha256) throw Error('Unexpected handler recovery plan digest');
  const reviewed = parseStrict(bytes);
  const { plan: rebuilt, releases, probeBytes } = await handlerInputs(request);
  if (!isDeepStrictEqual(reviewed, rebuilt)) throw Error('Handler recovery plan differs from local evidence');
  const { expected, approvalSha256, verifier } = rebuilt;
  const { files, bytes: total } = await retainRecoveryInputs(qaHome, expected, probeBytes,
    releases.map(({ release }) => release), 'handler').catch(() => {
      throw Error('Could not stage verified handler inputs in the private QA home');
    });
  return { kind: 'handler-rehearsal-staged' as const, deploymentAuthorized: false as const,
    approvalSha256, planSha256, verifier, files, bytes: total };
}

/** Re-read every store and rebuild the exact worker input. Neither a journal
 * digest alone nor a transcript's self-reported command can pass this check. */
export async function reviewHandlerRecovery(request: HandlerRecoveryRequest, proof: HandlerReplayEvidence) {
  const { plan: { approvalSha256, expected, verifier }, priorMigrations } = await handlerInputs(request);
  const result = verifyRecoveryTranscript({ ...proof, expected, priorMigrations, verifier });
  return { kind: 'handler-rehearsal-reviewed' as const, deploymentAuthorized: false as const,
    approvalSha256, verifier, transcriptSha256: result.transcriptSha256,
    phases: result.phases, replayPairs: result.replayPairs };
}

/** Host-side contract for the enrolled data owner. No application or RPC can
 * install a driver through a migration request. */
export type { DataOwnerRegistration, InstalledMigrationOwner, OwnerCall, RetainedStop } from './project/preserved-owner.js';
export type { MigrationRole, MigrationStep, MigrationCommand, MigrationContext, MigrationLayout,
  MigrationObservation, MigrationReceipt, MigrationSettlement } from './project/preserved-migration.js';
export type { PlanPreservedMigration, ReviewPreservedMigration, ApplyPreservedMigration,
  MigrationEnrollment, MigrationPreview, MigrationResult, PreservedMigrationStatus, MigrationStatus } from './shared/dto/preserved-migration.js';

export { createPostgresDataOwner, type MigrationDataHost, type PostgresDataOwnerOptions } from './project/preserved-data-owner.js';
export { PostgresMigrationStore } from './project/preserved-postgres-store.js';
export { observePostgresMigration, type PostgresMigrationDeclaration, type PostgresProjection,
  type PostgresMigrationPrefix, type PostgresMigrationObservation, type PostgresMigrationInspector,
  type PostgresSnapshotReader } from './project/preserved-postgres-observation.js';
export { migrationReviewDigest } from './project/preserved-migration.js';
export { PostgresMigrationFence, type PostgresFenceOptions, type PostgresFenceDatabase,
  type PostgresFenceSnapshot } from './project/preserved-postgres-fence.js';
export { createPreservedMigrationRunner, readPostgresMigrationBarrier, type PreservedMigrationProfile,
  type PreservedMigrationAuthority } from './project/preserved-migration-runner.js';

/** Load the local transport only in the enrolled host process. */
export async function serveMigrationDataOwner(
  ...args: Parameters<typeof import('./project/preserved-owner-transport.js').serveMigrationDataOwner>
) {
  return (await import('./project/preserved-owner-transport.js')).serveMigrationDataOwner(...args);
}
