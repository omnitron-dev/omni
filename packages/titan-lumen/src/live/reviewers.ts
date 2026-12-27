import { Errors } from '@omnitron-dev/titan/errors';
import type { Transaction } from '@omnitron-dev/titan-database';
import type { LiveEditActor, LiveReviewerQuery } from '../types.js';
import type { ReviewSession } from './review-context.js';
import { validPath } from './revisions.js';
import type { LumenAuthoringDatabase } from './schema.js';
import { matchesRoles, reviewerId, route, stageId } from './routes.js';

export function validateReviewers(input: LiveReviewerQuery) {
  if (!input || typeof input !== 'object' || Array.isArray(input) || !validPath(input.docId) ||
    !stageId(input.stageId) || (input.templateId !== undefined && !stageId(input.templateId)) ||
    (input.purpose !== undefined && input.purpose !== 'delegate') ||
    Object.keys(input).some(k => !['docId', 'stageId', 'templateId', 'query', 'limit', 'purpose'].includes(k)) ||
    (input.query !== undefined && (typeof input.query !== 'string' || input.query.length > 256 ||
      !input.query.isWellFormed() || /[\p{Cc}\p{Cf}]/u.test(input.query))) ||
    (input.limit !== undefined && (!Number.isSafeInteger(input.limit) || input.limit < 1 || input.limit > 50)))
    throw Errors.badRequest('Invalid reviewer query');
}

/** Exact checks are server-side lookups, even when the client presented a
 * previously valid directory result. Never accept roles from the wire. */
export async function directory(session: Pick<ReviewSession, 'corpus' | 'path' | 'author' | 'workflow'>,
  stage: string, query: string, limit: number, userId?: string, templateId?: string, purpose?: 'delegate') {
  const { corpus, path: docId, author, workflow } = session;
  if (!workflow?.resolveReviewers || !route(workflow, templateId)?.some(s => s.id === stage))
    throw Errors.notFound('Reviewer directory');
  let raw: readonly LiveEditActor[];
  try {
    raw = await workflow.resolveReviewers({ corpusId: corpus, docId, stageId: stage, author, query, limit,
      ...(purpose && { purpose }), ...(templateId && { templateId }), ...(userId && { userIds: [userId] }) });
  } catch { throw Errors.unavailable('Reviewer directory unavailable'); }
  if (!Array.isArray(raw) || raw.length > limit) throw Errors.unavailable('Invalid reviewer directory response');
  const found = new Map<string, LiveEditActor>();
  for (const candidate of raw) {
    if (!candidate || !reviewerId(candidate.userId) || !Array.isArray(candidate.roles) ||
      candidate.roles.some((role: unknown) => typeof role !== 'string') ||
      !matchesRoles(workflow, stage, candidate.roles, templateId) ||
      (userId ? candidate.userId !== userId : !candidate.userId.toLowerCase().includes(query.toLowerCase()))) continue;
    found.set(candidate.userId, { userId: candidate.userId, roles: [...candidate.roles] });
  }
  return [...found.values()];
}

/** At most three queries for the whole result page, including the proposer
 * behind accepted edits and contributors to restored versions. */
export async function contributors(tx: Transaction<LumenAuthoringDatabase>, { corpus, path }: ReviewSession,
  since: number, authors: readonly string[]) {
  const excluded = new Set<string>();
  if (!authors.length) return excluded;
  const changed = await tx.selectFrom('lumen_document_revisions').distinct().select('author')
    .where('corpus', '=', corpus).where('path', '=', path).where('author', 'in', authors)
    .where('revision', '>', since).execute();
  for (const row of changed) excluded.add(row.author);
  if (excluded.size === authors.length) return excluded;
  const proposed = await tx.selectFrom('lumen_suggestions').distinct().select('author')
    .where('corpus', '=', corpus).where('path', '=', path).where('author', 'in', authors)
    .where('status', '=', 'accepted').where('reviewed_revision', '>=', since).execute();
  for (const row of proposed) excluded.add(row.author);
  if (!since || excluded.size === authors.length) return excluded;
  const restored = tx.selectFrom('lumen_document_ranges as r')
    .innerJoin('lumen_document_revisions as source', join => join.onRef('source.corpus', '=', 'r.corpus')
      .onRef('source.path', '=', 'r.path').onRef('source.revision', '=', 'r.restored_from'))
    .where('r.corpus', '=', corpus).where('r.path', '=', path).where('r.revision', '>', since)
    .where('r.restored_from', 'is not', null).select('source.hash');
  const restoredAuthors = await tx.selectFrom('lumen_document_revisions as v')
    .leftJoin('lumen_suggestions as s', join => join.onRef('s.corpus', '=', 'v.corpus').onRef('s.path', '=', 'v.path')
      .on('s.author', 'in', authors).on('s.status', '=', 'accepted')
      .on(eb => eb('s.reviewed_revision', '=', eb('v.revision', '-', 1))))
    .where('v.corpus', '=', corpus).where('v.path', '=', path).where('v.hash', 'in', restored)
    .where('v.revision', '>', 0).where('v.revision', '<=', since)
    .where(eb => eb.or([eb('v.author', 'in', authors), eb('s.id', 'is not', null)]))
    .distinct().select(['v.author', 's.author as proposer']).execute();
  for (const row of restoredAuthors) {
    if (authors.includes(row.author)) excluded.add(row.author);
    if (row.proposer) excluded.add(row.proposer);
  }
  return excluded;
}
