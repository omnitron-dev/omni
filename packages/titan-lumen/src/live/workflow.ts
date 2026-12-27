import { Errors } from '@omnitron-dev/titan/errors';
import { withTransactionRetry, type Transaction } from '@omnitron-dev/titan-database';
import type {
  LiveEditActor, LiveWorkflow, LiveWorkflowCursor, LiveWorkflowKey, LiveWorkflowPage, LiveWorkflowResult, LiveWorkflowWrite,
} from '../types.js';
import { DIGEST, sha256 } from './channels.js';
import { readableBy } from './mentions.js';
import { recordWorkflowNotifications } from './notification-center.js';
import { reservePublication } from './publication-index.js';
import { OPERATION_ID } from './range.js';
import { ReviewContext, type ReviewSource } from './review-context.js';
import { asRevision, validPath } from './revisions.js';
import type { LumenAuthoringDatabase, WorkflowRow } from './schema.js';
import { currentStatus, events, frozen, privileges, requestHash, resultingStatus, verifyDecision } from './workflow-policy.js';

type Tx = Transaction<LumenAuthoringDatabase>;
type Outcome = { result: LiveWorkflowResult; delivery?: string[] };
const conflict: Outcome = { result: { success: false, conflict: true } };
class PublicationConflict extends Error {}
const MAX_VERSION = 2_147_483_647;
const RECIPIENT_LIMIT = 64;

export function validateWorkflow(input: LiveWorkflowKey, kind: 'get' | 'list' | 'write') {
  const keys = kind === 'get' ? [] : kind === 'list' ? ['beforeVersion', 'limit'] :
    ['action', 'note', 'operationId', 'version', 'baseHash', 'baseRevision'];
  if (!input || typeof input !== 'object' || Array.isArray(input) || !validPath(input.docId) ||
    Object.keys(input).some(key => key !== 'docId' && !keys.includes(key))) throw Errors.badRequest('Invalid workflow request');
  if (kind === 'list') {
    const { limit = 20, beforeVersion = MAX_VERSION } = input as LiveWorkflowCursor;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50 ||
      !Number.isSafeInteger(beforeVersion) || beforeVersion < 1 || beforeVersion > MAX_VERSION)
      throw Errors.badRequest('Invalid workflow cursor');
  } else if (kind === 'write') {
    const { action, operationId, baseRevision, baseHash, note, version } = input as LiveWorkflowWrite;
    if (typeof action !== 'string' || !Object.hasOwn(resultingStatus, action) ||
      !Number.isSafeInteger(baseRevision) || baseRevision < 0 || typeof baseHash !== 'string' || !DIGEST.test(baseHash) ||
      !Number.isSafeInteger(version) || version < 0 || version >= MAX_VERSION ||
      typeof operationId !== 'string' || !OPERATION_ID.test(operationId) ||
      (note !== undefined && (typeof note !== 'string' || note.length > 2000 || !note.trim() || !note.isWellFormed() || note.includes('\0'))) ||
      (action === 'requestChanges' && !note?.trim())) throw Errors.badRequest('Invalid workflow action or review note');
  }
}

/** The document row is the lock shared by all text and workflow writes.
 * Workflow versions count decisions independently of text revisions. */
export class Workflow extends ReviewContext {
  private async contributed(tx: Tx, since: number) {
    const { corpus, path, author } = this.session;
    const changed = await tx.selectFrom('lumen_document_revisions').select('revision')
      .where('corpus', '=', corpus).where('path', '=', path).where('author', '=', author)
      .where('revision', '>', since).limit(1).executeTakeFirst();
    if (changed) return true;
    // Accepting a proposal records the accepting editor on the resulting
    // revision. The proposer also contributed to that text.
    const proposed = await tx.selectFrom('lumen_suggestions').select('id')
      .where('corpus', '=', corpus).where('path', '=', path).where('author', '=', author)
      .where('status', '=', 'accepted').where('reviewed_revision', '>=', since).limit(1).executeTakeFirst();
    if (proposed || !since) return !!proposed;

    // A restore is credited to the person who applied it. Look up the
    // restored content by hash as well, including chains of exact restores.
    // Revision zero is a file claim and has no recorded text contributor.
    const restored = tx.selectFrom('lumen_document_ranges as r')
      .innerJoin('lumen_document_revisions as source', join => join.onRef('source.corpus', '=', 'r.corpus')
        .onRef('source.path', '=', 'r.path').onRef('source.revision', '=', 'r.restored_from'))
      .where('r.corpus', '=', corpus).where('r.path', '=', path).where('r.revision', '>', since)
      .where('r.restored_from', 'is not', null).select('source.hash');
    const participant = await tx.selectFrom('lumen_document_revisions as v')
      .leftJoin('lumen_suggestions as s', join => join.onRef('s.corpus', '=', 'v.corpus').onRef('s.path', '=', 'v.path')
        .on('s.author', '=', author).on('s.status', '=', 'accepted')
        .on(eb => eb('s.reviewed_revision', '=', eb('v.revision', '-', 1))))
      .where('v.corpus', '=', corpus).where('v.path', '=', path).where('v.hash', 'in', restored)
      .where('v.revision', '>', 0).where('v.revision', '<=', since)
      .where(eb => eb.or([eb('v.author', '=', author), eb('s.id', 'is not', null)]))
      .select('v.revision').limit(1).executeTakeFirst();
    return !!participant;
  }

  private async state(tx: Tx, source: ReviewSource): Promise<LiveWorkflow> {
    const { corpus, path, author, roles, workflow } = this.session;
    const rows = events(tx, corpus, path);
    const decisions = await rows.selectAll().limit(3).execute();
    const latest = decisions[0];
    if (latest) verifyDecision(decisions, 0);
    const status = currentStatus(latest, source.revision, source.hash);
    const published = latest && await rows.where('action', '=', 'publish').select('revision').limit(1).executeTakeFirst();
    const publishedRevision = published ? Number(published.revision) : null;
    const submittedBy = status === 'draft' ? null : latest!.submitted_by;
    const reviewedBy = status === 'draft' ? null : latest!.reviewed_by;
    const rights = privileges(workflow, roles);
    const edit = rights.author && !frozen(status);
    const review = status === 'submitted' && rights.reviewer && submittedBy !== author && !await this.contributed(tx, publishedRevision ?? 0);
    return {
      docId: path, headRevision: source.revision, headHash: source.hash, version: latest?.version ?? 0,
      status, submittedBy, reviewedBy, publishedRevision,
      capabilities: {
        edit, suggest: rights.comment, decide: edit, comment: rights.comment,
        submit: rights.author && (status === 'draft' || status === 'changesRequested'),
        approve: review, requestChanges: review, withdraw: rights.author && frozen(status),
        publish: rights.publisher && status === 'approved' && !!reviewedBy && !!submittedBy && reviewedBy !== submittedBy,
      },
    };
  }

  async get(): Promise<LiveWorkflow> {
    return this.db.transaction().setIsolationLevel('serializable').execute(async tx => this.state(tx, await this.source(tx)));
  }

  async list({ docId, beforeVersion, limit = 20 }: LiveWorkflowCursor): Promise<LiveWorkflowPage> {
    return this.db.transaction().setIsolationLevel('serializable').execute(async tx => {
      const source = await this.source(tx);
      let query = events(tx, this.session.corpus, docId);
      if (beforeVersion !== undefined) query = query.where('version', '<', beforeVersion);
      const rows = await query.selectAll().limit(limit + 2).execute();
      const hashes = new Map([[source.revision, source.hash]]);
      const count = await this.authorizePage(tx, source, [], rows.slice(0, limit).map(row => [Number(row.revision)]),
        (text, revision) => hashes.set(revision, sha256(text)));
      for (let i = 0; i < count; i++) {
        const row = rows[i]!;
        verifyDecision(rows, i);
        if (row.hash !== hashes.get(Number(row.revision))) throw new Error('Workflow history snapshot mismatch');
      }
      return { docId, more: rows.length > count, events: rows.slice(0, count).map(row => ({
        version: row.version, action: row.action, author: row.author, revision: Number(row.revision),
        hash: row.hash, note: row.note, createdAt: Number(row.created_at),
      })) };
    });
  }

  /** Never call an application directory with a DB lock held or on a
   * transaction retry. Recheck the exact head and authority after resolving. */
  private async audience(input: LiveWorkflowWrite): Promise<LiveEditActor[] | undefined> {
    const { corpus, author, workflow } = this.session;
    const resolve = workflow!.resolveRecipients;
    if (!resolve) return [];
    const state = await this.get();
    if (state.version !== input.version || state.headRevision !== input.baseRevision ||
      state.headHash !== input.baseHash || !state.capabilities[input.action]) return undefined;
    let actors: readonly LiveEditActor[];
    try {
      actors = await resolve({ corpusId: corpus, author, docId: input.docId, version: input.version + 1,
        action: input.action, revision: input.baseRevision, hash: input.baseHash, limit: RECIPIENT_LIMIT });
    } catch {
      throw Errors.unavailable('Workflow directory unavailable');
    }
    if (!Array.isArray(actors) || actors.length > RECIPIENT_LIMIT) throw Errors.unavailable('Invalid workflow directory response');
    const recipients = new Map<string, LiveEditActor>();
    for (const actor of actors) {
      if (!actor || typeof actor.userId !== 'string' || !actor.userId || actor.userId.length > 256 || actor.userId === author ||
        !actor.userId.isWellFormed() || actor.userId.includes('\0') || !Array.isArray(actor.roles) ||
        actor.roles.some((role: unknown) => typeof role !== 'string')) continue;
      recipients.set(actor.userId, { userId: actor.userId, roles: [...actor.roles] });
    }
    return [...recipients.values()];
  }

  async write(input: LiveWorkflowWrite, limits: { maxEntries: number; maxBytes: number }): Promise<Outcome> {
    const { corpus, path, author, workflow, roles } = this.session;
    const { version, operationId, baseRevision, baseHash, action, note = null } = input;
    const fingerprint = requestHash({ corpus, path, author, operation_id: operationId, version: version + 1,
      revision: baseRevision, hash: baseHash, action, note });
    const audience = await this.audience(input);
    return withTransactionRetry(this.db, async (tx): Promise<Outcome> => {
      let source = await this.source(tx, true);
      if (!source.stored) {
        if (!audience || action !== 'submit' || version !== 0 || baseRevision !== 0 || baseHash !== source.hash ||
          !privileges(workflow, roles).author) return conflict;
        source = await this.claim(tx, source);
      }
      const prior = await events(tx, corpus, path).where('author', '=', author).where('operation_id', '=', operationId)
        .selectAll().executeTakeFirst();
      if (prior) {
        if (prior.request_hash !== fingerprint || prior.version !== version + 1 || prior.hash !== baseHash ||
          prior.action !== action || Number(prior.revision) !== baseRevision) return conflict;
        let expected = source.hash;
        await this.authorizePage(tx, source, [baseRevision], [], text => { expected = sha256(text); });
        if (expected !== baseHash) throw new Error('Workflow acknowledgement snapshot mismatch');
        verifyDecision(await events(tx, corpus, path).where('version', '<=', prior.version)
          .selectAll().limit(3).execute(), 0);
        return { result: { success: true, version: prior.version, status: resultingStatus[action] } };
      }
      if (!audience || baseRevision !== source.revision || baseHash !== source.hash) return conflict;
      const state = await this.state(tx, source);
      if (state.version !== version || !state.capabilities[action]) return conflict;
      const snapshot = await tx.selectFrom('lumen_document_revisions').selectAll().where('corpus', '=', corpus)
        .where('path', '=', path).where('revision', '=', baseRevision).executeTakeFirstOrThrow();
      if (asRevision(snapshot).hash !== source.hash) throw new Error('Workflow snapshot differs from the edited document');
      const row: WorkflowRow = {
        corpus, path, author, version: version + 1, revision: baseRevision, hash: baseHash, action, note,
        operation_id: operationId, request_hash: fingerprint, created_at: Date.now(),
        submitted_by: action === 'submit' ? author : state.submittedBy,
        reviewed_by: action === 'approve' || action === 'requestChanges' ? author : action === 'publish' ? state.reviewedBy : null,
      };
      await tx.insertInto('lumen_workflow_events').values(row).execute();
      if (action === 'publish' && !await reservePublication(tx, { ...limits, corpus, path,
        version: row.version, content: snapshot.content })) throw new PublicationConflict();
      const recipients = audience.filter(readableBy(this.session, source.content)).map(actor => actor.userId);
      const delivery = await recordWorkflowNotifications(tx, { corpus, path, author, version: row.version,
        revision: baseRevision, action, createdAt: row.created_at }, recipients);
      return { result: { success: true, version: row.version, status: resultingStatus[action] }, delivery };
    }, { maxAttempts: 4, delayMs: 4, maxDelayMs: 16 }).catch(error => {
      if (error instanceof PublicationConflict) return { result: { success: false, conflict: true, publicationBlocked: true } } as const;
      throw error;
    });
  }
}
