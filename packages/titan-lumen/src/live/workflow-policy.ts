import type { Transaction } from '@omnitron-dev/titan-database';
import type { LiveWorkflowAction, LiveWorkflowOptions, LiveWorkflowStatus } from '../types.js';
import type { LumenAuthoringDatabase, WorkflowRow } from './schema.js';
import { sha256 } from './channels.js';
import { configureStages } from './routes.js';
import { MAX_DECISIONS, stageRecord, verifyRound } from './stages.js';

export const resultingStatus: Readonly<Record<LiveWorkflowAction, LiveWorkflowStatus>> = {
  submit: 'submitted', approve: 'approved', requestChanges: 'changesRequested', publish: 'published', withdraw: 'draft', reassign: 'submitted',
};

export function workflowPolicy(input?: LiveWorkflowOptions): LiveWorkflowOptions | undefined {
  if (input === undefined) return undefined;
  const roles = (values: readonly string[]) => {
    if (!Array.isArray(values) || !values.length || [...values].some(v =>
      typeof v !== 'string' || !v.trim() || v !== v.trim() || v === 'anonymous'))
      throw new TypeError('Each Lumen workflow role set must contain authenticated roles');
    return Object.freeze([...new Set(values)]);
  };
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
    Object.keys(input).some(key => !['authorRoles', 'reviewerRoles', 'publisherRoles', 'resolveRecipients',
      'publicRead', 'stages', 'templates', 'reminderIntervalMs', 'resolveReviewers'].includes(key)) ||
    (input.publicRead !== undefined && typeof input.publicRead !== 'boolean') ||
    (input.resolveRecipients !== undefined && typeof input.resolveRecipients !== 'function'))
    throw new TypeError('Invalid Lumen workflow configuration');
  return Object.freeze({ ...input, ...configureStages(input, roles), authorRoles: roles(input.authorRoles),
    reviewerRoles: roles(input.reviewerRoles), publisherRoles: roles(input.publisherRoles) });
}

export function privileges(policy: LiveWorkflowOptions | undefined, roles: readonly string[]) {
  const has = (granted: readonly string[]) => Array.isArray(roles) && granted.some(role => roles.includes(role));
  const author = !policy || has(policy.authorRoles);
  const reviewer = !policy || has(policy.reviewerRoles);
  const publisher = !policy || has(policy.publisherRoles);
  return { author, reviewer, publisher, comment: author || reviewer, participant: author || reviewer || publisher };
}

export const frozen = (status: LiveWorkflowStatus) => status === 'submitted' || status === 'approved';

export function requestHash(row: Pick<WorkflowRow, 'corpus' | 'path' | 'author' | 'operation_id' | 'version' |
  'revision' | 'hash' | 'action' | 'note' | 'stage_record'>) {
  return sha256(JSON.stringify([row.corpus, row.path, row.author, row.operation_id, row.version - 1,
    Number(row.revision), row.hash, row.action, row.note, ...(row.stage_record == null ? [] : [row.stage_record])]));
}

function invalidDecision(): never {
  throw new Error('Lumen workflow decision integrity check failed');
}

/** Bound verification at the submission, including all earlier decisions
 * and transfers in this round even at a pagination boundary. */
export function verifyDecision(rows: WorkflowRow[], index: number, verified?: Set<number>): void {
  if (verified?.has(index)) return;
  verified?.add(index);
  const row = rows[index]!;
  if (!Object.hasOwn(resultingStatus, row.action) || !row.submitted_by || requestHash(row) !== row.request_hash) invalidDecision();
  const round = stageRecord(row.stage_record);
  if (round) verifyRound(row, rows.slice(index + 1), round);
  else if (row.action === 'reassign') invalidDecision();
  if (row.action === 'submit') {
    if (row.submitted_by !== row.author || row.reviewed_by !== null) invalidDecision();
    return;
  }
  const prior = rows[index + 1];
  if (!prior || prior.version !== row.version - 1 || Number(prior.revision) !== Number(row.revision) ||
    prior.hash !== row.hash || prior.submitted_by !== row.submitted_by) invalidDecision();
  if (round) {
    verifyDecision(rows, index + 1, verified);
    return;
  }
  if (prior.stage_record != null) invalidDecision();
  if (row.action === 'publish') {
    if (prior.action !== 'approve' || row.reviewed_by !== prior.author) invalidDecision();
  } else if (row.action === 'withdraw') {
    if (prior.action !== 'submit' && prior.action !== 'approve' && prior.action !== 'reassign') invalidDecision();
  } else if (prior.action !== 'submit' || row.reviewed_by !== row.author || row.reviewed_by === row.submitted_by) invalidDecision();
  verifyDecision(rows, index + 1, verified);
}

export function currentStatus(row: WorkflowRow | undefined, revision: number, hash: string): LiveWorkflowStatus {
  if (!row) return 'draft';
  if (!Object.hasOwn(resultingStatus, row.action)) throw new Error('Unknown workflow action');
  const status = row.action === 'approve' && stageRecord(row.stage_record)?.stages.some(stage => stage.status === 'current')
    ? 'submitted' : resultingStatus[row.action];
  if (Number(row.revision) === revision && row.hash === hash) return status;
  if (Number(row.revision) >= revision || frozen(status)) throw new Error('Workflow and document disagree');
  return 'draft';
}

export function events(tx: Transaction<LumenAuthoringDatabase>, corpus: string, path: string) {
  return tx.selectFrom('lumen_workflow_events').where('corpus', '=', corpus)
    .where('path', '=', path).orderBy('version', 'desc');
}

/** Called under the document lock, including legacy saves, restores and decisions. */
export async function editable(tx: Transaction<LumenAuthoringDatabase>, policy: LiveWorkflowOptions | undefined,
  roles: readonly string[], corpus: string, path: string, revision: number, hash: string): Promise<boolean> {
  if (!policy) return true;
  if (!privileges(policy, roles).author) return false;
  const decisions = await events(tx, corpus, path).selectAll().limit(MAX_DECISIONS).execute();
  if (decisions.length) verifyDecision(decisions, 0);
  return !frozen(currentStatus(decisions[0], revision, hash));
}
