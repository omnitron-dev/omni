import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { Injectable } from '@omnitron-dev/titan';
import { Errors } from '@omnitron-dev/titan/errors';
import { withTransactionRetry, type DatabaseManager, type Kysely, type Transaction } from '@omnitron-dev/titan-database';
import { AccessFilterService, extractDocumentAccess } from '../access/access-filter.service.js';
import type {
  LiveDiscussion, LiveDiscussionCursor, LiveDiscussionKey, LiveDiscussionPage, LiveDiscussionResult, LiveDiscussionWrite,
  LiveMentionPage, LiveMentionQuery, LiveNotificationCursor, LiveNotificationKey, LiveNotificationPage,
  LiveInboxBoundary, LiveInboxCursor, LiveInboxKey, LiveInboxPage, LiveInboxReceipt,
  LiveEditActor, LiveEditCursor, LiveEditEvent, LiveEditLimits, LiveEditMode, LiveEditPage,
  LiveEditPayload, LiveEditResult, LiveEditServiceOptions, LiveEditSignal, LiveRangeEdit,
  LiveRevision, LiveRevisionKey, LiveRevisionCursor, LiveRevisionPage, LiveRevisionRestore,
  LiveSuggestionCursor, LiveSuggestionPage, LiveSuggestionResult, LiveSuggestionWrite,
  LiveWorkflow, LiveWorkflowCursor, LiveWorkflowKey, LiveWorkflowPage, LiveWorkflowResult, LiveWorkflowWrite, PublishedDocument,
  LiveReviewerQuery, LiveReviewerPage, LiveRouteCreate, LiveRouteReceipt, LiveWorkflowOptions,
  LiveReviewerSelection, LiveReviewerProposal, LiveReviewAnalytics, LiveReviewOverviewRequest,
} from '../types.js';
import type { DocumentRow, LumenAuthoringDatabase, RevisionRow } from './schema.js';
import { advanceDiscussionAnchors, Discussions, validateDiscussionPage, validateDiscussionWrite } from './discussions.js';
import { copyMentions, validateInbox } from './mentions.js';
import { Notifications } from './notifications.js';
import { editable, privileges, workflowPolicy } from './workflow-policy.js';
import { validateWorkflow, Workflow } from './workflow.js';
import { overviewFilter, reviewOverview } from './review-overview.js';
import { validateReviewers } from './reviewers.js';
import { ReviewerSelection, validateReviewerSelection } from './reviewer-selection.js';
import { reviewAnalytics } from './review-analytics.js';
import { designerFor, ReviewCatalogue, routeRequest, withSavedRoutes } from './route-catalogue.js';
import { publications } from './publications.js';
import { Inbox, validateCenter } from './inbox.js';
import { DEFAULT_REMINDER_INTERVAL, dispatchReminders, hasReminders, type ReminderScheduler } from './reminders.js';
import { ReviewBalancer } from './rebalance.js';
import { REBALANCE_INTERVAL, runRebalanceQueue } from './rebalance-queue.js';
import { itemReceipt, validRead, type ReadSignal } from './inbox-receipts.js';
import type { ReviewContext, ReviewSession } from './review-context.js';
import { advanceSuggestions, Suggestions, validateSuggestionCursor, validateSuggestionWrite } from './suggestions.js';
import { applyRange, rangeRecord, recordedChange, resetPage, validCursor, validRange } from './range.js';
import { SelectionBridge, type SelectionCallbacks } from './selection-bridge.js';
import { liveEditChannels, sha256 } from './channels.js';
import {
  asRevision, MAX_DOCUMENT_BYTES, revisionWindow, validPath, validateCursor, validateKey, validateRestore,
  type DocumentRevision,
} from './revisions.js';
export type { DocumentRevision } from './revisions.js';

export const DEFAULT_MAX_PATCH_BYTES = 262_144;
export const DEFAULT_MAX_DOCUMENT_BYTES = 2_097_152;
const MAX_CORPUS_BYTES = 64 * 1024 * 1024;
const MAX_CORPUS_ENTRIES = 10_000;
const VALID_MODES = new Set<LiveEditMode>(['append', 'replace', 'line-range', 'range']);
const PAYLOAD_KEYS = new Set(['docId', 'patch', 'baseRevision', 'baseHash', 'mode', 'startLine', 'endLine']);
const RANGE_KEYS = new Set(['docId', 'patch', 'baseRevision', 'baseHash', 'mode', 'from', 'to', 'operationId']);
type Seed = string | ((docId: string) => Promise<string | null>);
type Write = LiveEditPayload | (LiveRevisionRestore & { mode: 'restore' });

export interface DocumentState extends DocumentRevision {
  origin: 'disk' | 'created';
  seedHash: string;
}
function bounded(value: number | undefined, fallback: number, maximum: number, label: string): number {
  const resolved = value ?? fallback;
  if (!Number.isSafeInteger(resolved) || resolved < 1 || resolved > maximum)
    throw new RangeError(label + ' must be between 1 and ' + maximum);
  return resolved;
}
function asDocument(row: DocumentRow): DocumentState { return { ...asRevision(row), origin: row.origin, seedHash: row.seed }; }
function historyRow(row: DocumentRow): RevisionRow {
  const { origin: _origin, seed: _seed, discussion_revision: _threads, suggestion_revision: _suggestions, ...revision } = row;
  return revision;
}

/** Durable, corpus-scoped authoring. DatabaseManager owns every connection and transaction. */
@Injectable()
export class LiveEditService extends EventEmitter {
  private readonly options?: Readonly<LiveEditServiceOptions>;
  readonly limits: Readonly<LiveEditLimits>;
  private readonly accessFilter: AccessFilterService;
  private readonly origin = randomUUID();
  private readonly observers = new Set<(signal: LiveEditSignal) => void>();
  private readonly channels?: ReturnType<typeof liveEditChannels>;
  private readonly stopping = new AbortController();
  private stopReviewJobs?: () => void;
  private reminderRun?: Promise<number>;
  private balanceRun?: Promise<number>;

  constructor(options?: LiveEditServiceOptions, private readonly database?: DatabaseManager, accessFilter?: AccessFilterService,
    private readonly scheduler?: ReminderScheduler) {
    super();
    if (options) this.channels = liveEditChannels(options.corpusId);
    this.options = options && Object.freeze({ ...options, workflow: workflowPolicy(options.workflow) });
    if (this.options?.shareSelections !== undefined && typeof this.options.shareSelections !== 'boolean')
      throw new Error('shareSelections must be a boolean');
    if (this.options?.shareSelections && !this.options.bus)
      throw new Error('Cross-instance Lumen selections require a trusted Titan Events bus');
    this.limits = Object.freeze({
      maxPatchBytes: bounded(options?.maxPatchBytes, DEFAULT_MAX_PATCH_BYTES, MAX_DOCUMENT_BYTES, 'maxPatchBytes'),
      maxDocumentBytes: bounded(options?.maxDocumentBytes, DEFAULT_MAX_DOCUMENT_BYTES, MAX_DOCUMENT_BYTES, 'maxDocumentBytes'),
    });
    this.accessFilter = accessFilter ?? new AccessFilterService();
  }

  isEnabled(): boolean { return this.options !== undefined; }

  /** At most one interval per enabled maintenance task. Startup also
   * considers durable jobs that became due while offline. */
  async onInit(): Promise<void> {
    const policy = this.options?.workflow;
    const reminders = hasReminders(policy), balance = policy?.rebalance;
    if ((!reminders && !balance) || this.stopReviewJobs || this.stopping.signal.aborted) return;
    const scheduler = this.scheduler;
    if (!scheduler?.isRunning()) throw Errors.unavailable('Lumen review jobs require a running Titan Scheduler');
    const jobs: string[] = [];
    const add = (name: string, interval: number, run: () => Promise<number>) => {
      scheduler.addInterval(name, interval, async () => { await run(); }, { preventOverlap: true, persist: false });
      jobs.push(name);
    };
    this.stopReviewJobs = () => { for (const job of jobs.splice(0)) scheduler.deleteJob(job); };
    try {
      if (reminders) add('lumen.review.' + this.origin, policy?.reminderIntervalMs ?? DEFAULT_REMINDER_INTERVAL,
        () => this.dispatchReviewReminders());
      if (balance) add('lumen.balance.' + this.origin, balance.intervalMs ?? REBALANCE_INTERVAL,
        () => this.rebalanceReviews());
      if (reminders) await this.dispatchReviewReminders();
      if (balance) await this.rebalanceReviews();
    } catch (error) {
      this.stopReviewJobs();
      this.stopReviewJobs = undefined;
      throw error;
    }
  }

  async onDestroy(): Promise<void> {
    this.stopping.abort();
    this.stopReviewJobs?.();
    this.stopReviewJobs = undefined;
    await Promise.all([this.reminderRun, this.balanceRun]);
  }

  /** Server-only. The queue and each guarded write are shared across hosts. */
  async rebalanceReviews(): Promise<number> {
    const policy = this.options?.workflow;
    if (!policy?.rebalance || this.stopping.signal.aborted) return 0;
    if (this.balanceRun) return this.balanceRun;
    const corpus = this.options!.corpusId;
    this.balanceRun = this.connection().then(async db => runRebalanceQueue(db, corpus,
      await withSavedRoutes(db, corpus, policy), this.stopping.signal,
      async (task, actor, directoryPolicy) => {
        const worker = await this.review(ReviewBalancer, task.path, actor, undefined, directoryPolicy);
        const delivery = await worker.run(task);
        if (!delivery) return false;
        this.announceWorkflow(task.path, delivery);
        return true;
      },
      () => this.database?.logger.warn('Lumen could not rebalance a review. It will be checked again.')))
      .finally(() => { this.balanceRun = undefined; });
    return this.balanceRun;
  }

  /** Server-side maintenance entry point. Never exposed by Netron. */
  async dispatchReviewReminders(): Promise<number> {
    const policy = this.options?.workflow;
    if (!policy || !hasReminders(policy) || this.stopping.signal.aborted) return 0;
    if (this.reminderRun) return this.reminderRun;
    const signal = this.stopping.signal;
    this.reminderRun = this.connection().then(async db => dispatchReminders(db, {
      signal, policy: await withSavedRoutes(db, this.options!.corpusId, policy), corpus: this.options!.corpusId,
      postgres: this.database!.getDialect(this.options!.connectionName) === 'postgres',
      canRead: (content, roles) => this.canReadWorkflow(roles) &&
        this.accessFilter.canReadEntireDocument(content, [...roles], extractDocumentAccess(content)),
      notify: (path, recipient) => this.notifyAuthor(path, recipient),
      failed: () => this.database?.logger.warn('Could not deliver a due Lumen reminder. It will be checked again.'),
    })).finally(() => { this.reminderRun = undefined; });
    return this.reminderRun;
  }

  workflowEnabled(): boolean { return !!this.options?.workflow; }

  canReadWorkflow(roles: readonly string[]): boolean {
    return privileges(this.options?.workflow, roles).participant;
  }

  canReadReviewOverview(roles: readonly string[]): boolean {
    return !!this.options?.workflow && privileges(this.options.workflow, roles).publisher;
  }

  /** The bus carries only SHA-256(path). Resolve first claims and other
   * cache misses in one bounded, path-only pass, never via a corpus read. */
  async findReviewPaths(missing: ReadonlySet<string>, remember: (digest: string, path: string) => void) {
    const docs = (await this.connection()).selectFrom('lumen_documents').select('path')
      .where('corpus', '=', this.options!.corpusId).orderBy('path').limit(512);
    let cursor: string | undefined;
    while (missing.size) {
      this.stopping.signal.throwIfAborted();
      const rows: { path: string }[] = await (cursor ? docs.where('path', '>', cursor) : docs).execute();
      for (const { path } of rows) remember(sha256(path), path);
      if (rows.length < 512) break;
      cursor = rows.at(-1)!.path;
    }
  }

  /** Read text and latest workflow version in the same SQL snapshot.
   * An old or duplicated bus message cannot roll this marker back. */
  async reviewOverviewStamp(path: string, roles: readonly string[], hostFilter?: AccessFilterService) {
    if (!this.canReadReviewOverview(roles)) throw Errors.forbidden('A workflow publisher is required');
    const row = await (await this.connection()).selectFrom('lumen_documents as d').selectAll('d')
      .select(eb => eb.selectFrom('lumen_workflow_events as w').select('w.version')
        .whereRef('w.corpus', '=', 'd.corpus').whereRef('w.path', '=', 'd.path')
        .orderBy('w.version', 'desc').limit(1).as('version'))
      .where('d.corpus', '=', this.options!.corpusId).where('d.path', '=', path).executeTakeFirst();
    if (!row) return null;
    const { content, revision } = asRevision(row);
    return this.permitsDocument(content, roles, extractDocumentAccess(content), hostFilter)
      ? { revision, version: row.version ?? 0 } : null;
  }

  /** @internal Keep the presence channel bound to the store's corpus. */
  connectSelections(callbacks: SelectionCallbacks): SelectionBridge | undefined {
    if (!this.options?.shareSelections || !this.options.bus) return undefined;
    return new SelectionBridge(this.options.bus, this.channels!, callbacks,
      () => this.database?.logger.warn('Lumen selection delivery failed. Remote positions will expire.'));
  }

  /** Separate from the process-local full edit event. Only hashes leave this instance. */
  observeLiveEdits(notify: (signal: LiveEditSignal) => void, connection?: (available: boolean) => void): () => void {
    const bridge = this.options?.bus?.subscribeToChannel(this.channels!.edits, ({ data }) => {
      if (data && data.origin !== this.origin &&
        (data.type === 'changed' || data.type === 'discussions' || data.type === 'suggestions' ||
          data.type === 'workflow' || data.type === 'routes' || data.type === 'notifications' || data.type === 'denied' ||
          (data.type === 'inbox-read' && validRead(data)))) notify(data);
    });
    const unwatch = connection && this.options?.bus?.watchConnection?.(connection);
    this.observers.add(notify);
    return () => {
      this.observers.delete(notify);
      bridge?.unsubscribe();
      unwatch?.();
    };
  }

  private async signal(change: LiveEditSignal): Promise<void> {
    for (const notify of this.observers) notify(change);
    await this.options?.bus?.publish(this.channels!.edits, change);
  }

  /** Server-only. Call after the authorization adapter has invalidated this grant.
   * End idle sessions too, without waiting for another edit or a client poll. */
  async revokeLiveEdits(input: { userId: string; docId?: string }): Promise<void> {
    if (typeof input?.userId !== 'string' || !input.userId || (input.docId !== undefined && !validPath(input.docId)))
      throw Errors.badRequest('Invalid author or document for revocation');
    const { userId, docId } = input;
    // Invalidate peers even if storage is unavailable. Removing the queued
    // row fences a directory lookup already in progress on another host.
    await Promise.all([
      this.signal({ origin: this.origin, type: 'denied', author: sha256(userId),
        ...(docId !== undefined && { document: sha256(docId) }) }),
      (hasReminders(this.options?.workflow) || this.options?.workflow?.rebalance) &&
        this.connection().then(db => withTransactionRetry(db, async tx => {
        const corpus = this.options!.corpusId;
        if (this.options?.workflow?.rebalance) {
          const active = tx.updateTable('lumen_review_rebalance').set({ lease: null, ready_at: Date.now() })
            .where('corpus', '=', corpus).where('lease', 'is not', null);
          await (docId === undefined ? active : active.where('path', '=', docId)).execute();
        }
        // The host resolves escalation recipients only at dispatch. Discard
        // grants returned by every in-flight lookup across this revocation.
        await tx.updateTable('lumen_escalation_fences').set({ generation: randomUUID() })
          .where('corpus', '=', corpus).execute();
        const pending = tx.deleteFrom('lumen_reminder_tasks')
          .where('corpus', '=', corpus).where('recipient', '=', userId);
        return (docId === undefined ? pending : pending.where('path', '=', docId)).execute();
      }, { maxAttempts: 4, delayMs: 4, maxDelayMs: 16 })),
    ]);
  }

  private async connection(): Promise<Kysely<LumenAuthoringDatabase>> {
    if (!this.options) throw Errors.unavailable('Live editing is not configured');
    if (!this.database) throw Errors.unavailable('Live editing requires TitanDatabaseModule');
    const dialect = this.database.getDialect(this.options.connectionName);
    if (dialect !== 'postgres' && dialect !== 'sqlite')
      throw Errors.unavailable('Lumen authoring requires a configured PostgreSQL or SQLite connection');
    const pool = this.database.getPool(this.options.connectionName);
    if (dialect === 'sqlite' && pool && 'memory' in pool && pool.memory)
      throw Errors.unavailable('Durable authoring requires file-backed SQLite, not an in-memory database');
    return this.database.getConnection<LumenAuthoringDatabase>(this.options.connectionName);
  }

  validatePayload(payload: unknown): { valid: boolean; error?: string } {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return { valid: false, error: 'Payload must be an object' };
    const p = payload as Partial<LiveEditPayload>;
    const keys = p.mode === 'range' ? RANGE_KEYS : PAYLOAD_KEYS;
    if (Object.keys(p).some(key => !keys.has(key)))
      return { valid: false, error: 'Unknown edit field; identity and access come from the server and document' };
    if (!validPath(p.docId)) return { valid: false, error: 'docId must be a canonical relative .pdx, .md or .mdx path' };
    if (typeof p.patch !== 'string') return { valid: false, error: 'patch must be a string' };
    if (!p.patch.isWellFormed() || p.patch.includes('\0')) return { valid: false, error: 'patch must be well-formed Unicode without NUL' };
    if (!Number.isSafeInteger(p.baseRevision) || p.baseRevision! < 0 || p.baseRevision! >= Number.MAX_SAFE_INTEGER)
      return { valid: false, error: 'baseRevision must be a non-negative revision below Number.MAX_SAFE_INTEGER' };
    if (typeof p.baseHash !== 'string' || !/^[0-9a-f]{64}$/.test(p.baseHash)) return { valid: false, error: 'baseHash must be the SHA-256 of the editor revision' };
    if (p.mode !== undefined && !VALID_MODES.has(p.mode)) return { valid: false, error: 'mode must be append, replace, line-range, or range' };
    if (p.mode === 'range' && !validRange(p))
      return { valid: false, error: 'range requires an operationId and zero-based offsets with 0 <= from <= to' };
    if (p.mode === 'line-range' && (!Number.isSafeInteger(p.startLine) || p.startLine! < 1 ||
      !Number.isSafeInteger(p.endLine) || p.endLine! < p.startLine!))
      return { valid: false, error: 'line-range requires one-based startLine and endLine >= startLine' };
    return { valid: true };
  }

  private checkActor(actor: LiveEditActor): void {
    if (!actor || typeof actor.userId !== 'string' || !actor.userId || actor.userId.length > 256 ||
      !Array.isArray(actor.roles) || actor.roles.some(role => typeof role !== 'string'))
      throw Errors.unauthorized('An authenticated author is required');
  }

  // A host may inject a separately configured authoring service. Check
  // both grants on each source before including derived report data.
  private permitsDocument(content: string, roles: readonly string[], access: string, hostFilter?: AccessFilterService) {
    return this.accessFilter.canReadEntireDocument(content, [...roles], access) &&
      (!hostFilter || hostFilter === this.accessFilter || hostFilter.canReadEntireDocument(content, [...roles], access));
  }

  private authorize(content: string, actor: LiveEditActor, hostFilter?: AccessFilterService): string {
    this.checkActor(actor);
    const access = extractDocumentAccess(content);
    if (!this.canReadWorkflow(actor.roles) || !this.permitsDocument(content, actor.roles, access, hostFilter))
      throw Errors.forbidden('The author must have access to every section of both document versions');
    return access;
  }

  async getDocument(docId: string): Promise<DocumentState | undefined> {
    if (!validPath(docId)) throw new Error('Invalid canonical document path');
    const db = await this.connection();
    const row = await db.selectFrom('lumen_documents').selectAll().where('corpus', '=', this.options!.corpusId)
      .where('path', '=', docId).executeTakeFirst();
    return row && asDocument(row);
  }

  /** Cursor movement needs the current identity, never the entire chapter. */
  async getDocumentVersion(docId: string): Promise<Pick<DocumentState, 'revision' | 'hash'> | undefined> {
    if (!validPath(docId)) throw new Error('Invalid canonical document path');
    const db = await this.connection();
    const row = await db.selectFrom('lumen_documents').select(['revision', 'hash'])
      .where('corpus', '=', this.options!.corpusId).where('path', '=', docId).executeTakeFirst();
    return row && { revision: Number(row.revision), hash: row.hash };
  }

  /** Check size in the same snapshot before loading any document content. */
  async readCorpus(limits: { maxEntries?: number; maxBytes?: number } = {}, reader?: LiveEditActor): Promise<DocumentState[]> {
    const maxEntries = bounded(limits.maxEntries, MAX_CORPUS_ENTRIES, MAX_CORPUS_ENTRIES, 'maxEntries');
    const maxBytes = bounded(limits.maxBytes, MAX_CORPUS_BYTES, MAX_CORPUS_BYTES, 'maxBytes');
    const db = await this.connection();
    if (this.options!.workflow) return publications(db, this.options!, this.accessFilter, reader, maxEntries, maxBytes);
    return db.transaction().setIsolationLevel('serializable').execute(async transaction => {
      const sizes = await transaction.selectFrom('lumen_documents').where('corpus', '=', this.options!.corpusId)
        .select(({ fn }) => [fn.countAll().as('entries'), fn.sum('bytes').as('bytes')]).executeTakeFirstOrThrow();
      const entries = Number(sizes.entries), bytes = Number(sizes.bytes ?? 0);
      if (!Number.isSafeInteger(entries) || entries < 0 || !Number.isSafeInteger(bytes) || bytes < 0)
        throw new Error('Lumen authoring inventory metadata is invalid');
      if (entries > maxEntries || bytes > maxBytes)
        throw new Error('Lumen authoring corpus exceeds the configured inventory budget');
      const rows = await transaction.selectFrom('lumen_documents').selectAll().where('corpus', '=', this.options!.corpusId)
        .orderBy('path').limit(maxEntries).execute();
      return rows.map(asDocument);
    });
  }

  async getHistory(docId: string, actor: LiveEditActor, options: { beforeRevision?: number; limit?: number; maxBytes?: number } = {}): Promise<DocumentRevision[]> {
    if (!validPath(docId)) throw new Error('Invalid canonical document path');
    const limit = bounded(options.limit, 50, 100, 'history limit');
    const maxBytes = bounded(options.maxBytes, 8 * 1024 * 1024, MAX_CORPUS_BYTES, 'history maxBytes');
    const before = options.beforeRevision ?? Number.MAX_SAFE_INTEGER;
    if (!Number.isSafeInteger(before) || before < 1) throw new RangeError('beforeRevision must be positive');
    const db = await this.connection();
    return db.transaction().setIsolationLevel('serializable').execute(async transaction => {
      const current = await transaction.selectFrom('lumen_documents').selectAll().where('corpus', '=', this.options!.corpusId)
        .where('path', '=', docId).executeTakeFirst();
      if (!current) return [];
      asDocument(current);
      this.authorize(current.content, actor);
      const metadata = await transaction.selectFrom('lumen_document_revisions').select(['revision', 'bytes'])
        .where('corpus', '=', this.options!.corpusId).where('path', '=', docId).where('revision', '<', before)
        .orderBy('revision', 'desc').limit(limit).execute();
      if (metadata.some(row => !Number.isSafeInteger(Number(row.bytes)) || Number(row.bytes) < 0))
        throw new Error('Lumen revision history metadata is invalid');
      if (metadata.reduce((sum, row) => sum + Number(row.bytes), 0) > maxBytes)
        throw new Error('Lumen revision history exceeds the configured byte budget');
      if (!metadata.length) return [];
      const rows = await transaction.selectFrom('lumen_document_revisions').selectAll()
        .where('corpus', '=', this.options!.corpusId).where('path', '=', docId)
        .where('revision', 'in', metadata.map(row => Number(row.revision))).orderBy('revision', 'desc').execute();
      const revisions = rows.map(asRevision);
      for (const revision of revisions) this.authorize(revision.content, actor);
      return revisions;
    });
  }

  private async seed(db: Kysely<LumenAuthoringDatabase>, docId: string, source?: Seed): Promise<string | undefined> {
    if (typeof source !== 'function') return source;
    // Read a disk seed only outside a transaction. A concurrently claimed
    // database document takes precedence in the transaction itself.
    const stored = await db.selectFrom('lumen_documents').select('revision')
      .where('corpus', '=', this.options!.corpusId).where('path', '=', docId).executeTakeFirst();
    return stored ? undefined : await source(docId) ?? undefined;
  }

  private async versions(request: LiveRevisionCursor | LiveRevisionKey, actor: LiveEditActor, source?: Seed) {
    const { docId } = request;
    const db = await this.connection();
    const corpus = this.options!.corpusId;
    const seed = await this.seed(db, docId, source);
    return db.transaction().setIsolationLevel('serializable').execute(async tx => {
      const row = await tx.selectFrom('lumen_documents').selectAll().where('corpus', '=', corpus)
        .where('path', '=', docId).executeTakeFirst();
      if (!row) {
        if (seed === undefined) return null;
        this.authorize(seed, actor);
        const headHash = sha256(seed);
        const initial: LiveRevision = { docId, content: seed, byteLength: Buffer.byteLength(seed), revision: 0,
          hash: headHash, updatedAt: 0, author: null, restoredFrom: null };
        return { docId, headRevision: 0, headHash, revisions: 'revision' in request && request.revision !== 0 ? [] : [initial] };
      }
      const head = asDocument(row);
      this.authorize(head.content, actor);
      const revisions = await revisionWindow(tx, corpus, head, request, text => this.authorize(text, actor));
      return { docId, headRevision: head.revision, headHash: head.hash, revisions };
    });
  }

  async listLiveRevisions(cursor: LiveRevisionCursor, actor: LiveEditActor, seed?: Seed): Promise<LiveRevisionPage> {
    validateCursor(cursor);
    const page = await this.versions({ ...cursor }, actor, seed);
    if (!page) throw Errors.notFound('Document');
    const revisions = page.revisions.map(({ content: _content, docId: _docId, ...summary }) => summary);
    return { ...page, revisions, more: (revisions.at(-1)?.revision ?? 0) > 0 };
  }

  async getLiveRevision(key: LiveRevisionKey, actor: LiveEditActor, seed?: Seed): Promise<LiveRevision | null> {
    validateKey(key);
    return (await this.versions({ ...key }, actor, seed))?.revisions[0] ?? null;
  }

  private async review<T extends ReviewContext>(
    Store: new (db: Kysely<LumenAuthoringDatabase>, session: ReviewSession) => T,
    path: string, actor: LiveEditActor, source?: Seed, workflow = this.options?.workflow, hostFilter?: AccessFilterService,
  ): Promise<T> {
    const db = await this.connection();
    return new Store(db, {
      corpus: this.options!.corpusId, path, author: actor?.userId, roles: actor?.roles, workflow,
      postgres: this.database!.getDialect(this.options!.connectionName) === 'postgres',
      ...this.limits, seed: await this.seed(db, path, source),
      authorize: text => this.authorize(text, actor, hostFilter),
      resolveMentionTargets: this.options!.resolveMentionTargets,
      canReadAs: (content, roles) => this.canReadWorkflow(roles) &&
        this.accessFilter.canReadEntireDocument(content, [...roles], extractDocumentAccess(content)),
    });
  }

  async getPublishedDocument(docId: string, reader?: LiveEditActor): Promise<PublishedDocument | null> {
    if (!this.options?.workflow || !validPath(docId)) return null;
    const [snapshot] = await publications(await this.connection(), this.options, this.accessFilter, reader, 1, MAX_DOCUMENT_BYTES, docId);
    if (!snapshot) return null;
    const { revision, hash, content, publishedAt } = snapshot;
    return { docId, revision, hash, content, publishedAt };
  }

  private async currentPolicy(): Promise<LiveWorkflowOptions> {
    const policy = this.options!.workflow!;
    if (!policy.routeDesigner) return policy;
    return withSavedRoutes(await this.connection(), this.options!.corpusId, policy);
  }

  async createLiveReviewTemplate(input: LiveRouteCreate, actor: LiveEditActor, seed?: Seed): Promise<LiveRouteReceipt> {
    const request = routeRequest(input, this.options?.workflow);
    const store = await this.review(ReviewCatalogue, request.docId, actor, seed);
    const receipt = await store.create(request);
    if (receipt.success) void this.signal({ origin: this.origin, type: 'routes', receipt: sha256(receipt.templateId) })
      .catch(() => this.database!.logger.warn('A saved review template could not publish its invalidation'));
    return receipt;
  }

  async getLiveWorkflow(input: LiveWorkflowKey, actor: LiveEditActor, seed?: Seed): Promise<LiveWorkflow | null> {
    validateWorkflow(input, 'get');
    if (!this.options?.workflow) return null;
    const path = input.docId;
    const policy = await this.currentPolicy();
    const state = await (await this.review(Workflow, path, actor, seed, policy)).get();
    const designer = state.capabilities.submit && designerFor(policy, actor.roles);
    return { ...state, ...(designer && { designer }), reviewTools: {
      analytics: true,
      ...(state.capabilities.submit && state.stages && policy.resolveReviewers && { autoAssign: true as const }),
      ...(privileges(policy, actor.roles).publisher && { overview: true as const }),
      ...(designer && { branching: true as const, nestedBranching: true as const }),
    } };
  }

  async suggestLiveReviewers(input: LiveReviewerSelection, actor: LiveEditActor, seed?: Seed): Promise<LiveReviewerProposal> {
    validateReviewerSelection(input);
    if (!this.options?.workflow?.resolveReviewers) throw Errors.notFound('Reviewer directory');
    const request = { ...input };
    const selection = await this.review(ReviewerSelection, request.docId, actor, seed, await this.currentPolicy());
    return selection.suggest(request);
  }

  async getLiveReviewOverview(input: LiveReviewOverviewRequest, actor: LiveEditActor, hostFilter?: AccessFilterService,
    onVisible?: (documentHash: string, path: string, revision: number, version: number) => void,
    onDeadline?: (dueAt: number) => void, readSignal?: AbortSignal) {
    const filter = overviewFilter(input);
    this.checkActor(actor);
    if (!this.options?.workflow || !privileges(this.options.workflow, actor.roles).publisher)
      throw Errors.forbidden('A workflow publisher is required');
    const roles = [...actor.roles], userId = actor.userId;
    const signal = readSignal ? AbortSignal.any([this.stopping.signal, readSignal]) : this.stopping.signal;
    signal.throwIfAborted();
    const db = await this.connection();
    signal.throwIfAborted();
    return reviewOverview(db, this.options.corpusId, userId, await this.currentPolicy(), text =>
      this.permitsDocument(text, roles, extractDocumentAccess(text), hostFilter), signal, filter, onVisible, onDeadline);
  }

  async getLiveReviewAnalytics(input: LiveWorkflowKey & { beforeVersion?: number }, actor: LiveEditActor, seed?: Seed,
    hostFilter?: AccessFilterService): Promise<LiveReviewAnalytics> {
    validateWorkflow(input, 'list');
    if ('limit' in input) throw Errors.badRequest('Invalid analytics request');
    const { docId, beforeVersion } = input;
    // Include the boundary submission to reject cursors in the middle of a round.
    if (!this.options?.workflow) throw Errors.notFound('Workflow');
    const history = await this.review(Workflow, docId, actor, seed, await this.currentPolicy(), hostFilter);
    const page = await history.list({ docId, limit: 50,
      ...(beforeVersion !== undefined && { beforeVersion: beforeVersion + 1 }) }, 'rounds');
    return reviewAnalytics(page, beforeVersion);
  }

  async listLiveReviewers(input: LiveReviewerQuery, actor: LiveEditActor, seed?: Seed): Promise<LiveReviewerPage> {
    validateReviewers(input);
    if (!this.options?.workflow?.stages && !this.options?.workflow?.templates) throw Errors.notFound('Reviewer directory');
    const request = { ...input };
    return (await this.review(Workflow, request.docId, actor, seed, await this.currentPolicy())).reviewers(request);
  }

  async listLiveWorkflow(input: LiveWorkflowCursor, actor: LiveEditActor, seed?: Seed): Promise<LiveWorkflowPage> {
    validateWorkflow(input, 'list');
    if (!this.options?.workflow) throw Errors.notFound('Workflow');
    const request = { ...input };
    return (await this.review(Workflow, request.docId, actor, seed, await this.currentPolicy())).list(request);
  }

  async writeLiveWorkflow(input: LiveWorkflowWrite, actor: LiveEditActor, seed?: Seed,
    limits: { maxEntries?: number; maxBytes?: number } = {}): Promise<LiveWorkflowResult> {
    validateWorkflow(input, 'write');
    if (!this.options?.workflow) throw Errors.notFound('Workflow');
    const request = { ...input, ...(input.reviewerIds && { reviewerIds: [...input.reviewerIds] }) };
    const store = await this.review(Workflow, request.docId, actor, seed, await this.currentPolicy());
    const { result, delivery } = await store.write(request, {
      maxEntries: bounded(limits.maxEntries, MAX_CORPUS_ENTRIES, MAX_CORPUS_ENTRIES, 'maxEntries'),
      maxBytes: bounded(limits.maxBytes, MAX_CORPUS_BYTES, MAX_CORPUS_BYTES, 'maxBytes'),
    });
    if (delivery) this.announceWorkflow(request.docId, delivery);
    return result;
  }

  private announceWorkflow(path: string, delivery: readonly string[]) {
    void this.signal({ origin: this.origin, type: 'workflow', document: sha256(path) })
      .catch(error => this.database!.logger.error({ error }, 'A committed Lumen workflow action could not publish its invalidation'));
    for (const userId of delivery) void this.notifyAuthor(path, userId);
  }

  async listLiveSuggestions(cursor: LiveSuggestionCursor, actor: LiveEditActor, seed?: Seed): Promise<LiveSuggestionPage> {
    validateSuggestionCursor(cursor);
    const request = { ...cursor };
    return (await this.review(Suggestions, request.docId, actor, seed)).list(request);
  }

  async writeLiveSuggestion(input: LiveSuggestionWrite, actor: LiveEditActor, seed?: Seed): Promise<LiveSuggestionResult> {
    validateSuggestionWrite(input);
    const rights = privileges(this.options?.workflow, actor?.roles);
    if (!(input.action === 'propose' ? rights.comment : rights.author)) return { success: false, conflict: true };
    const request = { ...input };
    const store = await this.review(Suggestions, request.docId, actor, seed);
    const { result, changed, event } = await store.write(request, (tx, edit) => this.editTransaction(edit, actor)(tx));
    if (event) this.notifyEdit(event);
    if (changed) void this.signal({ origin: this.origin, type: 'suggestions', document: sha256(request.docId) })
      .catch(error => this.database!.logger.error({ error }, 'A committed Lumen suggestion could not publish its invalidation'));
    return result;
  }

  async listLiveDiscussions(cursor: LiveDiscussionCursor, actor: LiveEditActor, seed?: Seed): Promise<LiveDiscussionPage> {
    validateDiscussionPage(cursor, false);
    const request = { ...cursor };
    return (await this.review(Discussions, request.docId, actor, seed)).list(request);
  }

  async getLiveDiscussion(key: LiveDiscussionKey, actor: LiveEditActor, seed?: Seed): Promise<LiveDiscussion | null> {
    validateDiscussionPage(key, true);
    const request = { ...key };
    return (await this.review(Discussions, request.docId, actor, seed)).get(request);
  }

  async writeLiveDiscussion(input: LiveDiscussionWrite, actor: LiveEditActor, seed?: Seed): Promise<LiveDiscussionResult> {
    validateDiscussionWrite(input);
    if (!privileges(this.options?.workflow, actor?.roles).comment) return { success: false, conflict: true };
    const request = { ...input };
    if ((request.action === 'create' || request.action === 'reply') && request.mentions !== undefined) {
      const mentions = copyMentions(request.body, request.mentions);
      if (mentions.length) request.mentions = mentions;
      else delete request.mentions;
    }
    const store = await this.review(Discussions, request.docId, actor, seed);
    const { result, changed, delivery } = await store.write(request);
    if (changed) void this.signal({ origin: this.origin, type: 'discussions', document: sha256(request.docId) })
      .catch(error => this.database!.logger.error({ error }, 'A committed Lumen discussion could not publish its invalidation'));
    if (delivery && result.success)
      await store.notify(result.id, result.version, recipient => this.notifyAuthor(request.docId, recipient))
        .catch(error => this.database!.logger.error({ error }, 'Could not dispatch committed Lumen notifications'));
    return result;
  }

  private async notifyAuthor(docId: string, recipient: string) {
    await this.signal({ origin: this.origin, type: 'notifications', document: sha256(docId), author: sha256(recipient) })
      .catch(error => this.database!.logger.error({ error }, 'Could not publish a private Lumen invalidation'));
  }

  async listLiveMentionTargets(input: LiveMentionQuery, actor: LiveEditActor, seed?: Seed): Promise<LiveMentionPage> {
    validateInbox(input, 'targets');
    if (!privileges(this.options?.workflow, actor?.roles).comment) throw Errors.notFound('Mention targets');
    const request = { ...input };
    return (await this.review(Notifications, request.docId, actor, seed)).targets(request);
  }

  async listLiveNotifications(input: LiveNotificationCursor, actor: LiveEditActor, seed?: Seed): Promise<LiveNotificationPage> {
    validateInbox(input, 'list');
    const request = { ...input };
    return (await this.review(Notifications, request.docId, actor, seed)).list(request);
  }

  async markLiveNotificationRead(input: LiveNotificationKey, actor: LiveEditActor, seed?: Seed): Promise<{ success: boolean }> {
    validateInbox(input, 'read');
    const request = { ...input };
    const recipient = actor?.userId;
    const { success, changed } = await (await this.review(Notifications, request.docId, actor, seed)).mark(request);
    if (changed) await this.notifyRead(recipient, [changed]);
    return { success };
  }

  private async notifyRead(recipient: string, items: ReadSignal['items']) {
    if (!items.length) return;
    await this.signal({ origin: this.origin, type: 'inbox-read', author: sha256(recipient), items })
      .catch(error => this.database!.logger.error({ error }, 'Could not publish a private Lumen read receipt'));
  }

  private async inbox(actor: LiveEditActor): Promise<Inbox> {
    if (!actor || typeof actor.userId !== 'string' || !actor.userId || actor.userId.length > 256 ||
      !Array.isArray(actor.roles) || actor.roles.some(role => typeof role !== 'string'))
      throw Errors.unauthorized('An authenticated inbox owner is required');
    const current = { userId: actor.userId, roles: [...actor.roles] };
    if (!this.canReadWorkflow(current.roles)) throw Errors.forbidden('Inbox access ended');
    const db = await this.connection();
    return new Inbox(db, {
      corpus: this.options!.corpusId, recipient: current.userId,
      postgres: this.database!.getDialect(this.options!.connectionName) === 'postgres',
      workflow: this.options!.workflow && await this.currentPolicy(), roles: current.roles,
      authorize: content => this.authorize(content, current),
    });
  }

  async listLiveInbox(input: LiveInboxCursor, actor: LiveEditActor): Promise<LiveInboxPage> {
    validateCenter(input, 'list');
    const request = { ...input };
    return (await this.inbox(actor)).list(request);
  }

  /** @internal Check a private invalidation without disclosing its path to the peer. */
  async canReceiveInbox(documentHash: string, actor: LiveEditActor) {
    return (await (await this.inbox(actor)).list({ documentHash, limit: 1 })).items.length > 0;
  }

  /** @internal Unobserved pages require an independently authorized match. */
  async canReceiveInboxRead(items: ReadSignal['items'], actor: LiveEditActor) {
    const readDocuments = [...new Set(items.map(item => item.document))];
    const expected = new Set(items.map(item => item.receipt));
    const page = await (await this.inbox(actor)).list({ readDocuments, limit: 50 });
    return page.items.some(item => expected.has(itemReceipt(item).receipt));
  }

  private async markInbox(input: LiveInboxKey | LiveInboxBoundary, actor: LiveEditActor) {
    const recipient = actor?.userId;
    const result = await (await this.inbox(actor)).mark(input);
    await this.notifyRead(recipient, result.changed);
    return result;
  }

  async markLiveInboxRead(input: LiveInboxKey, actor: LiveEditActor): Promise<{ success: boolean }> {
    validateCenter(input, 'read');
    const { success } = await this.markInbox({ id: input.id }, actor);
    return { success };
  }

  async markLiveInboxReadThrough(input: LiveInboxBoundary, actor: LiveEditActor): Promise<LiveInboxReceipt> {
    validateCenter(input, 'through');
    const { updated, next } = await this.markInbox({ boundary: input.boundary, before: input.before }, actor);
    return { updated, ...(next && { next }) };
  }

  /** A page observes one snapshot. A missing DB document is handled by the
   * published service, which alone can verify the current revision-zero file. */
  async readLiveEdits(cursor: LiveEditCursor, actor: LiveEditActor): Promise<LiveEditPage | undefined> {
    if (!validCursor(cursor) || !validPath(cursor.docId)) throw Errors.badRequest('Invalid edit cursor');
    const { docId, afterRevision, afterHash, limit = 32 } = cursor;
    const db = await this.connection();
    const corpus = this.options!.corpusId;
    return db.transaction().setIsolationLevel('serializable').execute(async transaction => {
      const row = await transaction.selectFrom('lumen_documents').selectAll()
        .where('corpus', '=', corpus).where('path', '=', docId).executeTakeFirst();
      if (!row) return undefined;
      const current = asDocument(row);
      this.authorize(current.content, actor);
      if (afterRevision >= current.revision) {
        if (afterRevision !== current.revision || afterHash !== current.hash) return resetPage(docId);
        return { docId, changes: [], more: false };
      }

      // Budget snapshots before reading the content. Leave room for the base
      // plus at least one maximum-size edit even on large documents.
      const revisions = transaction.selectFrom('lumen_document_revisions')
        .where('corpus', '=', corpus).where('path', '=', docId)
        .where('revision', '>=', afterRevision).where('revision', '<=', current.revision)
        .orderBy('revision');
      const metadata = await revisions.select(['revision', 'bytes']).limit(limit + 1).execute();
      let bytes = 0, count = 0;
      for (const meta of metadata) {
        const size = Number(meta.bytes);
        if (Number(meta.revision) !== afterRevision + count) return resetPage(docId);
        if (!Number.isSafeInteger(size) || size < 0 || size > MAX_DOCUMENT_BYTES)
          throw new Error('Lumen edit history metadata is invalid');
        if (count > 0) {
          bytes += size;
          if (bytes > MAX_DOCUMENT_BYTES) break;
        }
        count++;
      }
      if (count < 2) return resetPage(docId);
      const end = afterRevision + count - 1;
      const ranges = await transaction.selectFrom('lumen_document_ranges').selectAll()
        .where('corpus', '=', corpus).where('path', '=', docId)
        .where('revision', '>', afterRevision).where('revision', '<=', end)
        .orderBy('revision').execute();
      if (ranges.length !== count - 1) return resetPage(docId);
      const snapshots = (await revisions.selectAll().limit(count).execute()).map(asRevision);
      if (snapshots.length !== count) return resetPage(docId);
      if (end === current.revision && snapshots.at(-1)!.hash !== current.hash)
        throw new Error('Lumen current revision and history disagree');
      for (const snapshot of snapshots) {
        if (snapshot.content !== current.content) this.authorize(snapshot.content, actor);
      }
      if (snapshots[0]!.hash !== afterHash) return resetPage(docId);
      const changes = ranges.map((record, index) =>
        recordedChange(snapshots[index]!, snapshots[index + 1]!, record, actor.userId));
      return { docId, changes, more: end < current.revision };
    });
  }

  /** The head is already authorized. Recheck both historical versions before
   * returning a lost ACK, including after a change of roles or server restart. */
  private async replay(
    transaction: Transaction<LumenAuthoringDatabase>, payload: LiveRangeEdit, actor: LiveEditActor,
    current: DocumentRow, restoredFrom?: number,
  ): Promise<LiveEditResult | undefined> {
    const corpus = this.options!.corpusId, path = payload.docId, author = actor.userId;
    if (current.suggestion_revision != null) {
      // Acceptance records a real range, but only its decision can replay
      // that operation ID. A direct save must not impersonate the reviewer.
      const review = await transaction.selectFrom('lumen_suggestion_actions').select('revision')
        .where('corpus', '=', corpus).where('path', '=', path).where('author', '=', author)
        .where('operation_id', '=', payload.operationId).executeTakeFirst();
      if (review) return { success: false, revision: payload.baseRevision, conflict: true, error: 'Operation ID already used for a suggestion' };
    }
    const record = await transaction.selectFrom('lumen_document_ranges').selectAll()
      .where('corpus', '=', corpus).where('path', '=', path).where('author', '=', author)
      .where('operation_id', '=', payload.operationId).executeTakeFirst();
    if (!record) return undefined;
    if (record.request_hash !== rangeRecord(corpus, author, payload, restoredFrom).request_hash)
      return { success: false, revision: payload.baseRevision, error: 'Operation ID already used for a different edit' };
    const pair = await transaction.selectFrom('lumen_document_revisions').selectAll()
      .where('corpus', '=', corpus).where('path', '=', path)
      .where('revision', 'in', [payload.baseRevision, payload.baseRevision + 1]).orderBy('revision').execute();
    if (pair.length !== 2) throw new Error('Missing Lumen edit history');
    const before = asRevision(pair[0]!), after = asRevision(pair[1]!);
    this.authorize(before.content, actor);
    this.authorize(after.content, actor);
    recordedChange(before, after, record, actor.userId);
    return { success: true, revision: after.revision, hash: after.hash, content: after.content };
  }

  private async conflict(transaction: Transaction<LumenAuthoringDatabase>, payload: LiveEditPayload, actor: LiveEditActor, restoredFrom?: number): Promise<LiveEditResult> {
    const current = await transaction.selectFrom('lumen_documents').selectAll().where('corpus', '=', this.options!.corpusId)
      .where('path', '=', payload.docId).executeTakeFirst();
    if (current) {
      asDocument(current);
      this.authorize(current.content, actor);
      if (payload.mode === 'range') {
        const ack = await this.replay(transaction, payload, actor, current, restoredFrom);
        if (ack) return ack;
      }
    }
    return { success: false, conflict: true, revision: Number(current?.revision ?? 0), error: 'Document revision changed; reload before editing' };
  }

  async applyEdit(payload: LiveEditPayload, actor: LiveEditActor, seed?: Seed): Promise<LiveEditResult> {
    const validation = this.validatePayload(payload);
    if (!validation.valid) return { success: false, revision: 0, error: validation.error };
    const { maxPatchBytes } = this.limits;
    if (Buffer.byteLength(payload.patch) > maxPatchBytes)
      return { success: false, revision: payload.baseRevision, error: 'Patch exceeds ' + maxPatchBytes + ' bytes' };
    return this.write({ ...payload }, actor, seed);
  }

  async restoreLiveRevision(input: LiveRevisionRestore, actor: LiveEditActor): Promise<LiveEditResult> {
    validateRestore(input);
    return this.write({ ...input, mode: 'restore' }, actor);
  }

  private async write(request: Write, actor: LiveEditActor, seed?: Seed): Promise<LiveEditResult> {
    const db = await this.connection();
    const initialContent = await this.seed(db, request.docId, seed);
    const { event, ...result } = await withTransactionRetry(db, this.editTransaction(request, actor, initialContent),
      { maxAttempts: 4, delayMs: 4, maxDelayMs: 16 });
    if (event) this.notifyEdit(event);
    return result;
  }

  /** Direct saves and accepted suggestions use the same transaction body.
   * The caller owns commit, retry and post-commit delivery. */
  private editTransaction(request: Write, actor: LiveEditActor, initialContent?: string) {
    const { maxDocumentBytes } = this.limits;
    return async (transaction: Transaction<LumenAuthoringDatabase>): Promise<LiveEditResult & { event?: LiveEditEvent }> => {
      const head = transaction.selectFrom('lumen_documents').selectAll().where('corpus', '=', this.options!.corpusId)
        .where('path', '=', request.docId);
      const lock = this.database!.getDialect(this.options!.connectionName) === 'postgres';
      const existing = await (lock ? head.forUpdate() : head).executeTakeFirst();
      const current = existing && asDocument(existing);
      const content = current?.content ?? initialContent ?? '';
      const sourceBytes = current?.byteLength ?? Buffer.byteLength(content);
      if (sourceBytes > maxDocumentBytes)
        return { success: false, revision: request.baseRevision, error: 'Source document exceeds ' + maxDocumentBytes + ' bytes' };
      if (!content.isWellFormed() || content.includes('\0')) throw Errors.badRequest('Document requires well-formed Unicode without NUL');
      const oldAccess = this.authorize(content, actor);
      if (this.options!.workflow && request.baseRevision === (current?.revision ?? 0) &&
        !await editable(transaction, this.options!.workflow, actor.roles, this.options!.corpusId,
          request.docId, request.baseRevision, current?.hash ?? sha256(content)))
        return { success: false, conflict: true, workflowBlocked: true, revision: request.baseRevision,
          error: 'Editing is unavailable under the current document workflow' };
      let payload: LiveEditPayload, restoredFrom: number | undefined, restoredAccess: string | undefined;
      if (request.mode === 'restore') {
        if (!current) throw Errors.notFound('Document');
        const source = await transaction.selectFrom('lumen_document_revisions').selectAll()
          .where('corpus', '=', this.options!.corpusId).where('path', '=', request.docId)
          .where('revision', '=', request.revision).executeTakeFirst();
        if (!source) throw Errors.notFound('Document revision');
        const target = asRevision(source);
        if (target.byteLength > maxDocumentBytes)
          return { success: false, revision: request.baseRevision, error: 'Historical document exceeds ' + maxDocumentBytes + ' bytes' };
        restoredAccess = this.authorize(target.content, actor);
        if (target.hash !== request.hash)
          return { success: false, revision: current.revision, conflict: true, error: 'Historical revision hash mismatch' };
        restoredFrom = target.revision;
        payload = { docId: request.docId, mode: 'range', from: 0, to: content.length, patch: target.content,
          operationId: request.operationId, baseRevision: request.baseRevision, baseHash: request.baseHash };
      } else payload = request;
      if (payload.baseRevision !== (current?.revision ?? 0) || payload.baseHash !== (current?.hash ?? sha256(content)))
        return this.conflict(transaction, payload, actor, restoredFrom);
      const mode = payload.mode ?? 'append';
      let next: string;
      if (payload.mode === 'range') {
        if (existing) {
          const receipt = await this.replay(transaction, payload, actor, existing, restoredFrom);
          if (receipt) return receipt;
        }
        const target = applyRange(content, payload);
        if (target === undefined)
          return { success: false, revision: payload.baseRevision, error: 'Range is outside the document or splits a Unicode character or CRLF' };
        next = target;
      } else if (payload.mode === 'replace') next = payload.patch;
      else if (payload.mode === 'line-range') {
        const lines = content.split('\n');
        if (payload.startLine! > lines.length || payload.endLine! > lines.length)
          return { success: false, revision: payload.baseRevision, error: 'Line range is outside the current document' };
        // One replacement string preserves embedded newlines without a call
        // argument per line, even at the full patch budget.
        lines.splice(payload.startLine! - 1, payload.endLine! - payload.startLine! + 1, payload.patch);
        next = lines.join('\n');
      } else next = payload.patch === '' ? content : content ? content + '\n' + payload.patch : payload.patch;
      const bytes = Buffer.byteLength(next);
      if (bytes > maxDocumentBytes) return { success: false, revision: payload.baseRevision, error: 'Document exceeds ' + maxDocumentBytes + ' bytes' };
      const access = restoredAccess ?? this.authorize(next, actor);
      if (existing && next === content && mode !== 'range')
        return { success: true, revision: Number(existing.revision), hash: existing.hash, content };
      const row: DocumentRow = {
        corpus: this.options!.corpusId, path: payload.docId, revision: payload.baseRevision + 1,
        content: next, bytes, hash: sha256(next), access, updated: new Date().toISOString(), author: actor.userId,
        origin: existing?.origin ?? (initialContent === undefined ? 'created' : 'disk'), seed: existing?.seed ?? sha256(content),
      };
      if (existing) {
        if (existing.discussion_revision != null) row.discussion_revision = row.revision;
        if (existing.suggestion_revision != null) row.suggestion_revision = row.revision;
        const updated = await transaction.updateTable('lumen_documents').set(row).where('corpus', '=', row.corpus)
          .where('path', '=', row.path).where('revision', '=', payload.baseRevision).where('hash', '=', payload.baseHash)
          .returning('revision').executeTakeFirst();
        if (!updated) return this.conflict(transaction, payload, actor, restoredFrom);
        const exact = payload.mode === 'range' && restoredFrom === undefined ? payload : undefined;
        await advanceDiscussionAnchors(transaction, existing, exact);
        await advanceSuggestions(transaction, existing, exact);
      } else {
        const inserted = await transaction.insertInto('lumen_documents').values(row)
          .onConflict(conflict => conflict.columns(['corpus', 'path']).doNothing()).returning('revision').executeTakeFirst();
        if (!inserted) return this.conflict(transaction, payload, actor);
        await transaction.insertInto('lumen_document_revisions').values({
          ...historyRow(row), revision: 0, content, access: oldAccess, bytes: sourceBytes, hash: row.seed,
        }).execute();
      }
      await transaction.insertInto('lumen_document_revisions').values(historyRow(row)).execute();
      if (payload.mode === 'range')
        await transaction.insertInto('lumen_document_ranges').values(rangeRecord(row.corpus, row.author, payload, restoredFrom)).execute();
      return { success: true, revision: row.revision, hash: row.hash, content: row.content,
        event: { docId: row.path, revision: row.revision, hash: row.hash, patch: payload.patch, author: actor.userId, mode, access,
          ...(payload.mode === 'range' && { from: payload.from, to: payload.to }) } };
    };
  }

  private notifyEdit(event: LiveEditEvent): void {
    // Notification failure cannot undo a durable commit or pretend it did not occur.
    void this.signal({ origin: this.origin, type: 'changed', document: sha256(event.docId) })
      .catch(error => this.database!.logger.error({ error }, 'A committed Lumen edit could not publish its invalidation'));
    try { this.emit('live-edit', event); }
    catch (error) { this.database!.logger.error({ error, docId: event.docId, revision: event.revision }, 'A committed Lumen edit could not notify a listener'); }
  }
}
