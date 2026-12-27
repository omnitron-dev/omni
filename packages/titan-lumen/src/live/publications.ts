import type { Kysely } from '@omnitron-dev/titan-database';
import type { AccessFilterService } from '../access/access-filter.service.js';
import { extractDocumentAccess } from '../access/access-filter.service.js';
import type { LiveEditActor, LiveEditServiceOptions } from '../types.js';
import type { DocumentState } from './live-edit.service.js';
import { asRevision } from './revisions.js';
import type { LumenAuthoringDatabase } from './schema.js';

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
      .innerJoin('lumen_workflow_events as a', join => join.onRef('a.corpus', '=', 'e.corpus').onRef('a.path', '=', 'e.path')
        .on(eb => eb('a.version', '=', eb('e.version', '-', 1))).on('a.action', '=', 'approve')
        .onRef('a.revision', '=', 'e.revision').onRef('a.hash', '=', 'e.hash')
        .onRef('a.author', '=', 'e.reviewed_by').onRef('a.reviewed_by', '=', 'e.reviewed_by')
        .onRef('a.submitted_by', '=', 'e.submitted_by'))
      .innerJoin('lumen_workflow_events as s', join => join.onRef('s.corpus', '=', 'e.corpus').onRef('s.path', '=', 'e.path')
        .on(eb => eb('s.version', '=', eb('e.version', '-', 2))).on('s.action', '=', 'submit')
        .onRef('s.revision', '=', 'e.revision').onRef('s.hash', '=', 'e.hash')
        .onRef('s.author', '=', 'e.submitted_by').onRef('s.submitted_by', '=', 'e.submitted_by'))
      .innerJoin('lumen_document_revisions as r', join => join.onRef('r.corpus', '=', 'e.corpus')
        .onRef('r.path', '=', 'e.path').onRef('r.revision', '=', 'e.revision').onRef('r.bytes', '=', 'p.bytes'))
      .innerJoin('lumen_documents as d', join => join.onRef('r.corpus', '=', 'd.corpus')
      .onRef('r.path', '=', 'd.path')).selectAll('r')
      .where(eb => eb.not(eb.exists(eb.selectFrom('lumen_workflow_events as newer').select('newer.version')
        .whereRef('newer.corpus', '=', 'e.corpus').whereRef('newer.path', '=', 'e.path')
        .where('newer.action', '=', 'publish').whereRef('newer.version', '>', 'e.version'))))
      .select(['e.created_at as publishedAt', 'e.hash as publishedHash', 'e.submitted_by', 'e.reviewed_by', 'd.origin', 'd.seed'])
      .orderBy('r.path').limit(count).execute();
    if (rows.length !== count) throw new Error('Incomplete publication history');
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
