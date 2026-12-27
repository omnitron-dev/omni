import type { Kysely, Transaction } from '@omnitron-dev/titan-database';
import type { AccessFilterService } from '../access/access-filter.service.js';
import { extractDocumentAccess } from '../access/access-filter.service.js';
import type { LiveEditActor, LiveEditServiceOptions } from '../types.js';
import type { DocumentState } from './live-edit.service.js';
import { asRevision } from './revisions.js';
import type { LumenAuthoringDatabase, WorkflowRow } from './schema.js';
import { verifyDecision } from './workflow-policy.js';
import { MAX_DECISIONS } from './stages.js';

/** A publication may have multiple approvals and transfers. Read bounded,
 * indexed ranges in batches and verify the complete decisions under the
 * same snapshot as the text, including pre-assignment publications. */
async function verifyPublications(tx: Transaction<LumenAuthoringDatabase>, corpus: string,
  copies: readonly { path: string; publishedVersion: number }[]) {
  for (let offset = 0; offset < copies.length; offset += 32) {
    const batch = copies.slice(offset, offset + 32);
    const rows = await tx.selectFrom('lumen_workflow_events').selectAll().where('corpus', '=', corpus)
      .where(eb => eb.or(batch.map(copy => eb.and([eb('path', '=', copy.path),
        eb('version', '>', copy.publishedVersion - MAX_DECISIONS), eb('version', '<=', copy.publishedVersion)]))))
      .orderBy('version', 'desc').execute();
    const decisions = new Map<string, WorkflowRow[]>();
    for (const row of rows) {
      if (!decisions.has(row.path)) decisions.set(row.path, []);
      decisions.get(row.path)!.push(row);
    }
    for (const copy of batch) {
      const chain = decisions.get(copy.path);
      if (!chain || chain[0]?.version !== copy.publishedVersion) throw new Error('Incomplete publication history');
      try { verifyDecision(chain, 0); }
      catch { throw new Error('Incomplete publication history'); }
    }
  }
}

/** Materialize only the most recent published revision of each path.
 * A newer draft is never selected, even for the original author. */
export async function publications(db: Kysely<LumenAuthoringDatabase>, options: LiveEditServiceOptions,
  filter: AccessFilterService, reader: LiveEditActor | undefined, maxEntries: number, maxBytes: number, path?: string
): Promise<(DocumentState & { publishedAt: number })[]> {
  if (!options.workflow || (!options.workflow.publicRead && !reader?.userId)) return [];
  const roles = reader?.userId ? [...reader.roles] : ['anonymous'];
  return db.transaction().setIsolationLevel('serializable').execute(async tx => {
    let published = tx.selectFrom('lumen_publications').where('corpus', '=', options.corpusId);
    if (path) published = published.where('path', '=', path);
    const sizes = await published.select(({ fn }) => [fn.countAll().as('count'), fn.sum('bytes').as('bytes')])
      .executeTakeFirstOrThrow();
    const count = Number(sizes.count), bytes = Number(sizes.bytes ?? 0);
    if (!Number.isSafeInteger(count) || count < 0 || !Number.isSafeInteger(bytes) || bytes < 0 ||
      count > maxEntries || bytes > maxBytes) throw new Error('Lumen publication inventory exceeds its budget');
    if (!count) return [];
    const rows = await tx.selectFrom(published.selectAll().as('p'))
      .innerJoin('lumen_workflow_events as e', join => join.onRef('e.corpus', '=', 'p.corpus').onRef('e.path', '=', 'p.path')
        .onRef('e.version', '=', 'p.version').on('e.action', '=', 'publish'))
      .innerJoin('lumen_document_revisions as r', join => join.onRef('r.corpus', '=', 'e.corpus')
        .onRef('r.path', '=', 'e.path').onRef('r.revision', '=', 'e.revision').onRef('r.bytes', '=', 'p.bytes'))
      .innerJoin('lumen_documents as d', join => join.onRef('r.corpus', '=', 'd.corpus')
      .onRef('r.path', '=', 'd.path')).selectAll('r')
      .where(eb => eb.not(eb.exists(eb.selectFrom('lumen_workflow_events as newer').select('newer.version')
        .whereRef('newer.corpus', '=', 'e.corpus').whereRef('newer.path', '=', 'e.path')
        .where('newer.action', '=', 'publish').whereRef('newer.version', '>', 'e.version'))))
      .select(['e.version as publishedVersion', 'e.created_at as publishedAt', 'e.hash as publishedHash',
        'e.submitted_by', 'e.reviewed_by', 'd.origin', 'd.seed'])
      .orderBy('r.path').limit(count).execute();
    if (rows.length !== count) throw new Error('Incomplete publication history');
    await verifyPublications(tx, options.corpusId, rows);
    const documents = [];
    for (const row of rows) {
      const snapshot = asRevision(row);
      if (row.publishedHash !== snapshot.hash || !row.submitted_by || !row.reviewed_by || row.reviewed_by === row.submitted_by)
        throw new Error('Lumen publication integrity check failed');
      if (filter.canReadEntireDocument(snapshot.content, roles, extractDocumentAccess(snapshot.content)))
        documents.push({ ...snapshot, origin: row.origin, seedHash: row.seed, publishedAt: Number(row.publishedAt) });
    }
    return documents;
  });
}
