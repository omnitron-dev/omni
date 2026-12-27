import { Errors } from '@omnitron-dev/titan/errors';
import type { LiveMentionResolver, LiveWorkflowOptions } from '../types.js';
import type { Kysely, Transaction } from '@omnitron-dev/titan-database';
import { sha256 } from './channels.js';
import { asRevision, MAX_DOCUMENT_BYTES } from './revisions.js';
import type { LumenAuthoringDatabase, RevisionRow } from './schema.js';

type Tx = Transaction<LumenAuthoringDatabase>;
export type ReviewSource = { content: string; revision: number; hash: string; projected: boolean; stored: boolean };

export interface ReviewSession {
  roles: readonly string[];
  workflow?: LiveWorkflowOptions;
  corpus: string;
  path: string;
  author: string;
  postgres: boolean;
  maxDocumentBytes: number;
  maxPatchBytes: number;
  seed?: string;
  authorize: (content: string) => string;
  resolveMentionTargets?: LiveMentionResolver;
  canReadAs: (content: string, roles: readonly string[]) => boolean;
}

/** One instance per authorized RPC. No cached grants or document snapshots. */
export abstract class ReviewContext {
  protected readonly projection: 'discussion_revision' | 'suggestion_revision' = 'discussion_revision';
  constructor(protected readonly db: Kysely<LumenAuthoringDatabase>, protected readonly session: ReviewSession) {}

  protected async source(tx: Tx, lock = false): Promise<ReviewSource> {
    const { corpus, path, postgres, seed, authorize, maxDocumentBytes } = this.session;
    const head = tx.selectFrom('lumen_documents').selectAll().where('corpus', '=', corpus).where('path', '=', path);
    const row = await (postgres && lock ? head.forUpdate() : head).executeTakeFirst();
    if (row) {
      if (row[this.projection] === undefined) throw Errors.unavailable('Lumen review migration is required');
      const { content, revision, hash } = asRevision(row);
      authorize(content);
      return { content, revision, hash, stored: true, projected: row[this.projection] !== null && Number(row[this.projection]) === revision };
    }
    if (seed === undefined) throw Errors.notFound('Document');
    if (Buffer.byteLength(seed) > maxDocumentBytes || !seed.isWellFormed() || seed.includes('\0'))
      throw Errors.badRequest('Invalid review source');
    authorize(seed);
    return { content: seed, revision: 0, hash: sha256(seed), stored: false, projected: false };
  }

  /** Budget whole source snapshots before reading them. A page always has
   * room for its root, anchor, first reply and that reply's original context. */
  protected async authorizePage(tx: Tx, source: ReviewSource, required: number[], items: number[][] = [],
    verifyContext?: (content: string, revision: number) => void): Promise<number> {
    const { corpus, path, authorize } = this.session;
    const refs = new Set([...required, ...items.flat()].map(Number));
    refs.delete(source.revision);
    if (!refs.size) return items.length;
    const history = tx.selectFrom('lumen_document_revisions').where('corpus', '=', corpus).where('path', '=', path);
    const metadata = await history.select(['revision', 'bytes']).where('revision', 'in', [...refs]).execute();
    const sizes = new Map(metadata.map(row => [Number(row.revision), Number(row.bytes)]));
    if (sizes.size !== refs.size || metadata.some(row => Number(row.revision) > source.revision ||
      !Number.isSafeInteger(Number(row.bytes)) || Number(row.bytes) < 0 || Number(row.bytes) > MAX_DOCUMENT_BYTES))
      throw new Error('Lumen review history is incomplete');
    const selected = new Set<number>();
    let bytes = 0, count = 0;
    for (const group of [required, ...items]) {
      const added = [...new Set(group.map(Number))].filter(revision => revision !== source.revision && !selected.has(revision));
      bytes += added.reduce((total, revision) => total + sizes.get(revision)!, 0);
      if (bytes > 4 * MAX_DOCUMENT_BYTES) break;
      for (const revision of added) selected.add(revision);
      count++;
    }
    if (count === 0 || (items.length && count === 1)) throw new Error('Lumen review authorization budget exceeded');
    if (selected.size) {
      const snapshots = await history.selectAll().where('revision', 'in', [...selected]).execute();
      if (snapshots.length !== selected.size) throw new Error('Lumen review source is missing');
      for (const snapshot of snapshots) {
        const { content, revision } = asRevision(snapshot);
        try { authorize(content); }
        catch (error) {
          // Current access already passed. A hidden historical quote must
          // not revoke a still-authorized session or discard its local draft.
          if ((error as { code?: number }).code === 403) throw Errors.notFound('Review context');
          throw error;
        }
        verifyContext?.(content, revision);
      }
    }
    return count - 1;
  }

  /** A first review on a file claims revision zero, just as the first
   * edit does. Concurrent file claims are resolved by the same document PK. */
  protected async claim(tx: Tx, source: ReviewSource): Promise<ReviewSource> {
    const { corpus, path, author, authorize } = this.session;
    const { content, hash } = source;
    const snapshot: RevisionRow = {
      corpus, path, author, revision: 0, content, hash, bytes: Buffer.byteLength(content),
      updated: new Date().toISOString(), access: authorize(content),
    };
    const inserted = await tx.insertInto('lumen_documents').values({ ...snapshot, origin: 'disk', seed: hash })
      .onConflict(c => c.columns(['corpus', 'path']).doNothing()).returning('revision').executeTakeFirst();
    if (!inserted) return this.source(tx, true);
    await tx.insertInto('lumen_document_revisions').values(snapshot).execute();
    return { ...source, stored: true };
  }
}
