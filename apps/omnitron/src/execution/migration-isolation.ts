import { createHash } from 'node:crypto';
import type { OperationJournalView } from './operation-journal.js';
import type { OperationReceipt, OperationResource } from '../shared/dto/execution-operations.js';
import type { StackMigrationReview } from '../shared/dto/project.js';

export interface NativeMigrationDatabase { id: string; hostPort: number; network: string }
export interface MigrationIsolation {
  readonly retiredBackup: NonNullable<StackMigrationReview['retiredBackup']>;
  readonly digest: string | null;
}

// A copied summary from an RPC or an earlier review cannot authorize a write.
const issued = new WeakMap<MigrationIsolation, { owner: OperationJournalView; claims: string; receipt: string }>();
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const claimsDigest = (resources: readonly OperationResource[]) => hash(resources.map(resource =>
  JSON.stringify([resource.kind, resource.project, resource.stack, resource.name])).sort());

function containerEndpoint(resources: readonly OperationResource[], name: string): string | undefined {
  const ids: string[] = [];
  for (const resource of resources) {
    if (resource.kind !== 'database-endpoint' || resource.project !== undefined) continue;
    const id = /^\["([a-f0-9]{64})",/.exec(resource.name)?.[1];
    if (id && resource.name === JSON.stringify([id, name])) ids.push(id);
  }
  return ids.length === 1 ? ids[0] : undefined;
}

/** The dump could only share the old database container's namespace.
 * Its unknown outcome and the restore fence survive the migration. */
export async function proveMigrationIsolation(owner: OperationJournalView, resources: readonly OperationResource[],
  native: NativeMigrationDatabase, baseDigest: string | null): Promise<MigrationIsolation | undefined> {
  const conflicts = owner.reviewedConflicts(resources);
  const [prior] = conflicts;
  if (!prior || conflicts.length !== 1 || prior.kind !== 'backup' || prior.state !== 'unknown' ||
      prior.code !== 'BACKUP_EXECUTION_UNCONFIRMED' || prior.artifact || prior.observation ||
      prior.execution?.type !== 'docker-container' || prior.execution.id !== undefined ||
      prior.execution.operationId !== prior.id || prior.review?.decision !== 'allow-new-backup' ||
      prior.review.reviewedRevision + 1 !== prior.revision || Date.parse(prior.review.at) < Date.parse(prior.createdAt) ||
      Date.parse(prior.review.at) > Date.parse(prior.updatedAt) || prior.resources.length !== 2) return undefined;
  const previous = prior.resources.find(resource => resource.kind === 'database');
  const databases = resources.filter(resource => resource.kind === 'database');
  const [database] = databases;
  if (!previous || !database || !database.project || !database.stack || databases.length !== 1 ||
      previous.project !== database.project || previous.stack !== database.stack || previous.name !== database.name ||
      resources.some(resource => resource.kind === 'preserved-migration') ||
      !resources.some(resource => resource.kind === 'stack-migration' && resource.project === database.project &&
        resource.stack === database.stack && resource.name === 'migrations')) return undefined;
  const previousId = containerEndpoint(prior.resources, database.name);
  const currentId = containerEndpoint(resources, database.name);
  if (!previousId || !currentId || currentId === previousId || currentId !== native.id) return undefined;
  const claims = claimsDigest(resources);
  const receipt = hash(prior);
  const input = { previousId, currentId, reviewedAt: prior.review.at, daemonId: prior.execution.daemonId,
    operationId: prior.id, hostPort: native.hostPort };
  // No Docker dependency at controller boot and no external I/O in a SQLite transaction.
  const { observeRetiredDockerBackup } = await import('./retired-docker-backup.js');
  const observed = await observeRetiredDockerBackup(input);
  if (observed.network !== native.network || !unchanged(owner.reviewedConflicts(resources), receipt))
    throw Error('Database network or reviewed backup changed during inspection');
  const retiredBackup = Object.freeze({ id: prior.id, revision: prior.revision,
    evidenceSha256: hash({ protocol: 1, claims, receipt, input, observed }) });
  const isolation = Object.freeze({ retiredBackup, digest: baseDigest === null ? null : hash({ baseDigest, retiredBackup }) });
  issued.set(isolation, { owner, claims, receipt });
  return isolation;
}

function unchanged(conflicts: readonly OperationReceipt[], receipt: string): boolean {
  return conflicts.length === 1 && hash(conflicts[0]) === receipt;
}

export function consumeMigrationIsolation(owner: OperationJournalView, isolation: MigrationIsolation,
  resources: readonly OperationResource[], conflicts: readonly OperationReceipt[], inputDigest?: string): boolean {
  const proof = issued.get(isolation);
  issued.delete(isolation);
  return proof?.owner === owner && (inputDigest === undefined || isolation.digest === inputDigest) &&
    proof.claims === claimsDigest(resources) && unchanged(conflicts, proof.receipt);
}
