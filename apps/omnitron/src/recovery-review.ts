import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { loadIssuedRecoverySources } from './project/recovery-sources.js';
import { DeploymentMigrationRefusal, verifyPostWriteRecoveryMigrations } from './project/remote-release-deployment.js';
import { isReleaseId, type LoadedRelease } from './release/load.js';
import type { RecoveryReleaseStore } from './shared/dto/project.js';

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

/** Read local Git and release evidence with the same checks used before a recovery rehearsal.
 * A source review grants no deployment authority. Record compatibility still needs the native QA Pipeline. */
export async function reviewPostWriteRecovery(request: RecoveryReviewRequest): Promise<RecoverySourceReview> {
  if (!request || !Array.isArray(request.apps) || !request.apps.length || request.apps.length > 256 ||
      !request.apps.every(isReleaseId) || new Set(request.apps).size !== request.apps.length)
    throw Error('A complete, unique list of expected recovery applications is required');
  const apps = [...request.apps].sort();
  const { registeredRoot } = request;
  // Git and filesystem exceptions can contain absolute paths or local repository configuration.
  const [incumbent, candidate, recovery] = await load(request).catch(() => {
    throw Error('Could not verify the three pinned release stores, archives and source checkouts');
  });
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
