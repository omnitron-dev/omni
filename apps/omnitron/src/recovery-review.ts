import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { digest, encoded } from '../data/operations/recovery-observations.js';
import { historicalProducerScope, RecoveryProofFailure } from './project/recovery-inventory.js';
import { loadIssuedRecoverySources } from './project/recovery-sources.js';
import { DeploymentMigrationRefusal, verifyPostWriteRecoveryMigrations } from './project/remote-release-deployment.js';
import { inspectReleaseArtifact } from './release/artifact-inspection.js';
import { isReleaseId, type LoadedRelease } from './release/load.js';
import { verifyRecoveryRepository } from './release/source.js';
import type { RecoveryReleaseStore } from './shared/dto/project.js';

export { verifyRecoveryTranscript, type RecoveryTranscriptInput, type RecoveryTranscriptReview } from './project/recovery-transcript.js';
export type { RecoveryQualificationExpected } from './services/recovery-qualification.js';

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

async function inputs(request: RecoveryReviewRequest) {
  if (!request || !Array.isArray(request.apps) || !request.apps.length || request.apps.length > 256 ||
      !request.apps.every(isReleaseId) || new Set(request.apps).size !== request.apps.length)
    throw Error('A complete, unique list of expected recovery applications is required');
  const apps = [...request.apps].sort();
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
