import { isAuthError } from '@omnitron-dev/netron-browser/middleware';
import { createResearchQuoteMapper, split } from '../research/changes.js';
import { compareVersions } from './source-input.js';
import {
  extendChanges,
  planMerge,
  type ResearchMergeDecisions,
  type ResearchMergePlan,
  type ReviewOrigin,
} from './merge.js';
import type { ResearchSignal, ResearchSubscription } from './live-transport.js';
import { ResearchDiscussions, type ResearchDiscussionTransport } from './discussions.js';
import { ResearchSuggestions, type ResearchSuggestionTransport } from './suggestions.js';
import { ResearchNotifications, type ResearchNotificationTransport } from './notifications.js';
import { ResearchWorkflow, type ResearchWorkflowState, type ResearchWorkflowTransport } from './workflow.js';
import { hasInbox, ResearchInbox, type ResearchInboxTransport } from './research-inbox.js';
import type { ResearchDraft, ResearchDraftStore } from './drafts.js';
import { DraftJournal, type DraftStatus } from './draft-journal.js';
import { draftCapacity } from './draft-snapshot.js';
import {
  formulaCheckpoint,
  loadFormula,
  rebaseFormula,
  validFormulaInput,
  validFormulaRange,
  type FormulaState,
  type FormulaTarget,
} from './formula-source.js';
import {
  verifiedSize,
  validPage,
  validRevision,
  type ResearchHistoryTransport,
  type ResearchHistoricalRevision,
  type ResearchRevisionPage,
  type ResearchRestoreResult,
} from './revisions.js';
import { PeerSelections, validSelection, type ResearchLivePeer, type ResearchSelection } from './presence.js';

export interface ResearchEdit {
  /** Offsets are in the unmodified UTF-16 source before this operation. */
  readonly from: number;
  readonly to: number;
  readonly patch: string;
}

export interface ResearchEditRequest extends ResearchEdit {
  readonly mode: 'range';
  readonly docId: string;
  readonly operationId: string;
  readonly baseRevision: number;
  readonly baseHash: string;
}

interface Version {
  revision: number;
  hash: string;
}
export interface ResearchEditEvent extends ResearchEdit, Version {
  /** The server only reveals operation identifiers belonging to this actor. */
  operationId: string | null;
}
export interface ResearchEditCursor {
  docId: string;
  afterRevision: number;
  afterHash: string;
  limit?: number;
}

/** Structural subset of the authorized Titan Lumen RPC service. */
export interface ResearchEditTransport
  extends
    Partial<ResearchHistoryTransport>,
    Partial<ResearchDiscussionTransport>,
    Partial<ResearchSuggestionTransport>,
    Partial<ResearchNotificationTransport>,
    Partial<ResearchWorkflowTransport>,
    Partial<ResearchInboxTransport> {
  watch?(
    docId: string,
    signal: (event: ResearchSignal) => void,
    onPeers?: (peers: readonly ResearchLivePeer[]) => void
  ): ResearchSubscription;
  getEditableDocument(
    path: string
  ): Promise<({ docId: string; content: string; limits?: ResearchEditLimits } & Version) | null>;
  saveLiveEdit(edit: ResearchEditRequest): Promise<{
    success: boolean;
    revision: number;
    hash?: string;
    content?: string;
    conflict?: boolean;
    workflowBlocked?: boolean;
  }>;
  readLiveEdits(cursor: ResearchEditCursor): Promise<{
    docId: string;
    changes: readonly ResearchEditEvent[];
    more: boolean;
    reset?: boolean;
  }>;
}

export interface ResearchEditLimits {
  readonly maxPatchBytes: number;
  readonly maxDocumentBytes: number;
}

export interface ResearchCollaborationState {
  readonly connection: 'manual' | 'connecting' | 'live' | 'disconnected';
  readonly storage: DraftStatus;
  readonly merged?: string;
  readonly status: 'loading' | 'ready' | 'offline' | 'conflict' | 'rejected' | 'invalid' | 'denied' | 'missing';
  readonly revision?: number;
  /** Opaque key for selections on the committed source, scoped by document and hash. */
  readonly revisionId?: string;
  readonly hash?: string;
  /** A failed refresh must never discard a pending manual review. */
  readonly reviewError?: 'invalid' | 'offline';
  readonly limits?: ResearchEditLimits;
  readonly readOnly: boolean;
  /** Null is an explicit opt-out by the host. Failed checks keep the current draft read-only. */
  readonly workflow?: ResearchWorkflowState | null;
  readonly workflowError?: boolean;
  readonly inputError?: 'patchLimit' | 'documentLimit' | 'invalidInput' | 'draftLimit';
  readonly source?: string;
  readonly pending: number;
  readonly syncing: boolean;
  /** Only present during explicit conflict resolution. */
  readonly remote?: string;
  readonly mergePlan?: ResearchMergePlan;
  readonly decisions?: ResearchMergeDecisions;
}
export interface ResearchCommit {
  /** Scoped to this document. Use the same revision in ResearchDocument.selection. */
  readonly before: string;
  readonly after: string;
  readonly edit: ResearchEdit;
  readonly mapQuote: ReturnType<typeof createResearchQuoteMapper>;
}
export interface ResearchCollaborationOptions {
  docId: string;
  transport: ResearchEditTransport;
  /** Explicitly opt in to offline content for this authenticated principal. */
  draftStore?: ResearchDraftStore;
  /** Called only for verified, contiguous operations. A reset breaks quote continuity. */
  onCommit?: (commit: ResearchCommit) => void;
  /** Optional diagnostics for host listeners. Listener errors do not affect delivery. */
  onListenerError?: (error: unknown) => void;
}

interface Canonical extends Version {
  content: string;
}
interface Queued extends ResearchEdit {
  operationId: string;
}

class InvalidStream extends Error {}
function check(value: unknown): asserts value {
  if (!value) throw new InvalidStream('Invalid document revision');
}

function validText(text: string) {
  return typeof text === 'string' && !/[\uD800-\uDFFF]/u.test(text);
}

const encoder = new TextEncoder();
const bytes = (text: string) => encoder.encode(text).byteLength;

function apply(source: string, edit: ResearchEdit) {
  const { from, to, patch } = edit;
  check(Number.isSafeInteger(from) && Number.isSafeInteger(to) && from >= 0 && to >= from && to <= source.length);
  check(!split(source, from) && !split(source, to) && validText(patch) && !patch.includes('\0'));
  const result = source.slice(0, from) + patch + source.slice(to);
  check(!split(result, from) && !split(result, from + patch.length));
  return result;
}

async function verifyRevision(current: Canonical) {
  const size = await verifiedSize(current);
  check(size !== undefined);
  return size;
}

const delta = (edit: ResearchEdit) => edit.patch.length - (edit.to - edit.from);
const shift = <T extends ResearchEdit>(edit: T, offset: number): T => ({
  ...edit,
  from: edit.from + offset,
  to: edit.to + offset,
});

// Move the remote operation through the local queue in order. Each local
// range is relative to the result of the preceding local ranges. At the
// same insertion point the committed operation goes first.
function rebase(queue: readonly Queued[], remote: ResearchEdit) {
  let incoming = remote;
  const pending: Queued[] = [];
  for (const local of queue) {
    if (incoming.to <= local.from) pending.push(shift(local, delta(incoming)));
    else if (local.to <= incoming.from) {
      pending.push(local);
      incoming = shift(incoming, delta(local));
    } else return undefined;
  }
  return { pending, incoming };
}

/** One session per document and authenticated principal. The host owns the
 * transport and the optional private draft slot. Multiple views may attach. */
export class ResearchCollaboration {
  readonly docId: string;
  readonly sessionId = crypto.randomUUID();
  private readonly rpc: ResearchEditTransport;
  readonly discussions?: ResearchDiscussions;
  readonly suggestions?: ResearchSuggestions;
  readonly notifications?: ResearchNotifications;
  readonly workflow?: ResearchWorkflow;
  readonly inbox?: ResearchInbox;
  private policy?: ResearchWorkflowState | null;
  private policyDirty = true;
  private policyError = false;
  private readonly onCommit?: ResearchCollaborationOptions['onCommit'];
  private readonly onListenerError?: ResearchCollaborationOptions['onListenerError'];
  private base?: Canonical;
  private draft?: string;
  private draftBytes = 0;
  private limits?: ResearchEditLimits;
  private inputError?: ResearchCollaborationState['inputError'];
  private queue: Queued[] = [];
  private queuedBytes = 0;
  private sent?: string;
  private merged?: string;
  private origin?: ReviewOrigin;
  private mergePlan?: ResearchMergePlan;
  private decisions?: ResearchMergeDecisions;
  private readonly journal?: DraftJournal;
  private formula?: FormulaState;
  private restoration?: Promise<void>;
  private connection: ResearchCollaborationState['connection'] = 'manual';
  private subscription?: ResearchSubscription;
  private views = 0;
  private autoSend = 0;
  private syncOnReconnect = false;
  private submitting = false;
  private restoring?: { operationId: string; revision: number; hash: string; confirmed: boolean };
  private catchUp = false;
  private flight?: Promise<void>;
  private status: ResearchCollaborationState['status'] = 'loading';
  private reviewError?: ResearchCollaborationState['reviewError'];
  private state: ResearchCollaborationState = {
    status: 'loading',
    pending: 0,
    syncing: false,
    readOnly: true,
    connection: 'manual',
    storage: 'disabled',
  };
  private readonly observers = new Set<() => void>();
  private readonly peers = new PeerSelections();
  /** Independent of the document snapshot. Cursor movement never triggers a log read. */
  getPeerSelections = this.peers.get;
  subscribePeerSelections = (listener: () => void) => this.peers.subscribe(() => this.notify(listener));

  /** Positions are absolute UTF-16 offsets in the current source. Unsent text
   * stays private until it has an acknowledged revision everyone can read. */
  updateSelection(selection: ResearchSelection | null, expectedSource?: string): boolean {
    if (!this.subscription?.select || this.connection !== 'live' || this.closed()) return false;
    if (!selection) {
      this.subscription.select(null);
      return true;
    }
    if (
      !this.base ||
      this.status !== 'ready' ||
      this.queue.length ||
      expectedSource !== this.draft ||
      !validSelection(this.base.content, selection)
    )
      return false;
    const { revision, hash } = this.base;
    this.subscription.select({ anchor: selection.anchor, head: selection.head, revision, hash });
    return true;
  }

  private projectPeers() {
    this.peers.project(this.connection === 'live' && this.status === 'ready' ? this.base : undefined, this.queue);
  }
  private readonly remoteObservers = new Set<(edit: ResearchEdit, oldSource: string) => void>();

  constructor({ docId, transport, onCommit, onListenerError, draftStore }: ResearchCollaborationOptions) {
    if (!docId) throw Error('Missing document ID');
    this.docId = docId;
    this.rpc = transport;
    const notify = (listener: () => void) => this.notify(listener);
    if (transport.listLiveDiscussions && transport.getLiveDiscussion && transport.writeLiveDiscussion)
      this.discussions = new ResearchDiscussions(this, transport as ResearchDiscussionTransport, notify);
    if (transport.listLiveSuggestions && transport.writeLiveSuggestion)
      this.suggestions = new ResearchSuggestions(this, transport as ResearchSuggestionTransport, notify);
    if (
      this.discussions &&
      transport.listLiveMentionTargets &&
      transport.listLiveNotifications &&
      transport.markLiveNotificationRead
    )
      this.notifications = new ResearchNotifications(this, transport as ResearchNotificationTransport, notify);
    if (transport.getLiveWorkflow || transport.writeLiveWorkflow || transport.listLiveWorkflow) {
      if (
        !transport.getLiveWorkflow ||
        !transport.writeLiveWorkflow ||
        !transport.listLiveWorkflow ||
        !transport.getPublishedDocument
      )
        throw new Error('Incomplete editorial workflow transport');
      this.workflow = new ResearchWorkflow(this, transport as ResearchWorkflowTransport, notify);
    }
    if (hasInbox(transport)) this.inbox = new ResearchInbox(transport);
    this.onCommit = onCommit;
    this.onListenerError = onListenerError;
    if (draftStore) {
      if (draftStore.scope.docId !== docId) throw new Error('Draft belongs to another document');
      this.journal = new DraftJournal(
        draftStore,
        () => this.publish(),
        () => this.close('denied', false)
      );
    }
  }

  /** Listen before reading the head. A reconnect catches up from the last
   * verified cursor. Idle editors do not make document requests. */
  connect = (autoSave = true) => {
    if (this.closed()) return () => {};
    this.views++;
    if (autoSave) this.autoSend++;
    if (this.views === 1) {
      if (this.rpc.watch) {
        this.connection = 'connecting';
        this.publish();
        const subscription = this.rpc.watch(this.docId, this.signal, (peers) => {
          if (!this.views || this.closed() || this.connection === 'disconnected') return;
          this.peers.receive(peers);
          this.projectPeers();
        });
        if (this.closed()) subscription.close();
        else this.subscription = subscription;
        // The host opted in to offline access. A stalled socket handshake must
        // not block opening a verified local draft, or start an early RPC.
        if (this.journal && !this.closed() && !this.base && !this.flight)
          void this.restoreOnce().then(() => {
            if (!this.closed() && !this.flight) this.publish();
          });
      } else void this.synchronize(autoSave);
    }
    let detached = false;
    return () => {
      if (detached) return;
      detached = true;
      if (autoSave) this.autoSend--;
      if (--this.views === 0) this.detach();
    };
  };

  private detach() {
    this.subscription?.close();
    this.subscription = undefined;
    this.connection = 'manual';
    this.peers.receive([]);
    this.projectPeers();
    this.syncOnReconnect = false;
    this.catchUp = false;
  }

  private signal = (event: ResearchSignal) => {
    if (this.closed() || !this.views) return;
    if (event === 'denied') {
      this.revoke();
      return;
    }
    if (event === 'disconnected') {
      this.peers.receive([]);
      this.syncOnReconnect = false;
      this.connection = 'disconnected';
      if (this.reviewing()) this.reviewError = 'offline';
      else if (this.status !== 'invalid') this.status = 'offline';
      this.publish();
      if (!this.flight && !this.base) void this.synchronize(false);
      return;
    }
    if (event === 'ready') this.connection = 'live';
    if (this.connection !== 'live') return;
    if (event === 'discussions' || event === 'notifications' || event === 'suggestions') {
      this[event]?.invalidate();
      return;
    }
    if (event === 'workflow' || event === 'ready') this.policyDirty = true;
    if (event === 'ready') this.refreshReview();
    const submit = this.autoSend > 0 || this.syncOnReconnect;
    this.syncOnReconnect = false;
    if (this.flight) {
      this.catchUp = true;
      this.submitting ||= submit;
    } else void this.synchronize(submit);
  };

  private refreshReview() {
    this.discussions?.invalidate();
    this.suggestions?.invalidate();
    this.notifications?.invalidate();
    this.inbox?.invalidate();
  }

  async refreshWorkflow() {
    if (!this.workflow || this.closed()) return;
    this.policyDirty = true;
    if (this.flight) await this.flight;
    if (!this.paused() && this.policyDirty) await this.synchronize(false);
  }

  refresh = () => {
    this.policyDirty = true;
    if (this.connection === 'disconnected') {
      this.syncOnReconnect = true;
      this.subscription?.reconnect();
    } else if (this.connection !== 'connecting') {
      this.refreshReview();
      void this.synchronize();
    }
  };

  getSnapshot = () => this.state;
  get hasHistory() {
    return !!(this.rpc.listLiveRevisions && this.rpc.getLiveRevision && this.rpc.restoreLiveRevision);
  }

  private async historyRead<T>(read: () => Promise<T>) {
    if (!this.hasHistory || this.paused() || !this.base) throw Error('History unavailable');
    try {
      const result = await read();
      if (this.paused()) throw Error('History closed');
      return result;
    } catch (error) {
      if (isAuthError(error)) this.revoke();
      throw error;
    }
  }

  listRevisions(beforeRevision?: number, limit = 20): Promise<ResearchRevisionPage> {
    return this.historyRead(async () => {
      check(Number.isSafeInteger(limit) && limit > 0 && limit <= 50);
      check(beforeRevision === undefined || (Number.isSafeInteger(beforeRevision) && beforeRevision > 0));
      const page = await this.rpc.listLiveRevisions!({
        docId: this.docId,
        ...(beforeRevision !== undefined && { beforeRevision }),
        limit,
      });
      check(validPage(page, this.docId, limit, beforeRevision));
      return page;
    });
  }

  getRevision(revision: number): Promise<ResearchHistoricalRevision | null> {
    return this.historyRead(async () => {
      check(Number.isSafeInteger(revision) && revision >= 0);
      const item = await this.rpc.getLiveRevision!({ docId: this.docId, revision });
      if (item === null) return null;
      check(validRevision(item) && item.docId === this.docId && item.revision === revision);
      const snapshot = Object.freeze({ ...item });
      check((await verifyRevision(snapshot)) === snapshot.byteLength);
      return snapshot;
    });
  }

  /** Serialize restoration with normal cursor delivery. A lost acknowledgement
   * is reconciled through the same ordered log and never causes a second write. */
  async restoreRevision(
    target: ResearchHistoricalRevision,
    reviewed: ResearchCollaborationState
  ): Promise<ResearchRestoreResult> {
    const base = this.base;
    if (
      !base ||
      !this.hasHistory ||
      !this.authorizedToEdit() ||
      this.paused() ||
      this.flight ||
      this.queue.length ||
      this.status !== 'ready' ||
      target.docId !== this.docId ||
      !validRevision(target) ||
      target.revision >= base.revision ||
      (this.limits && target.byteLength > this.limits.maxDocumentBytes)
    )
      return 'blocked';
    if (this.key(base) !== reviewed.revisionId || reviewed.pending || reviewed.source !== base.content) return 'stale';
    const snapshot = { ...target };
    const pending = (this.restoring = {
      operationId: crypto.randomUUID(),
      revision: base.revision + 1,
      hash: snapshot.hash,
      confirmed: false,
    });
    this.submitting = false;
    let outcome: ResearchRestoreResult = 'unknown';
    this.flight = Promise.resolve()
      .then(async () => {
        check((await verifyRevision(snapshot)) === snapshot.byteLength);
        if (this.paused()) return;
        try {
          const response = await this.rpc.restoreLiveRevision!({
            docId: this.docId,
            revision: snapshot.revision,
            hash: snapshot.hash,
            operationId: pending.operationId,
            baseRevision: base.revision,
            baseHash: base.hash,
          });
          if (this.closed()) return;
          if (response?.success === true) {
            check(
              response.revision === pending.revision &&
                response.hash === snapshot.hash &&
                response.content === snapshot.content
            );
            await this.accept({
              revision: response.revision,
              hash: snapshot.hash,
              operationId: pending.operationId,
              from: 0,
              to: base.content.length,
              patch: snapshot.content,
            });
            await this.reconcileWorkflow();
            return;
          }
          if (response?.success === false) {
            this.policyDirty = true;
            outcome = response.conflict ? 'stale' : 'rejected';
          }
        } catch (error) {
          if (isAuthError(error) || error instanceof InvalidStream) throw error;
        }
        if (!this.paused()) await this.exchange();
      })
      .catch((error: unknown) => {
        if (this.closed()) return;
        if (isAuthError(error)) this.revoke();
        else this.status = error instanceof InvalidStream ? 'invalid' : 'offline';
      })
      .finally(() => {
        this.restoring = undefined;
        this.completeFlight();
      });
    this.publish();
    await this.flight;
    return pending.confirmed && !this.closed() ? 'restored' : outcome;
  }
  subscribe = (listener: () => void) => {
    this.observers.add(listener);
    return () => {
      this.observers.delete(listener);
    };
  };
  /** Rebased remote changes in current draft coordinates, for editor selections. */
  observeRemoteEdit = (listener: (edit: ResearchEdit, oldSource: string) => void) => {
    this.remoteObservers.add(listener);
    return () => {
      this.remoteObservers.delete(listener);
    };
  };

  private notify(listener: () => void) {
    try {
      listener();
    } catch (error) {
      if (this.onListenerError) {
        try {
          this.onListenerError(error);
        } catch {
          /* Diagnostics must not interrupt the next listener. */
        }
      }
    }
  }

  private key({ revision, hash }: Version) {
    return JSON.stringify([this.docId, revision, hash]);
  }

  isCurrentRevision(revision: number, hash: string) {
    return this.base?.revision === revision && this.base.hash === hash;
  }

  private reviewing() {
    return this.status === 'conflict' || this.status === 'rejected';
  }

  private publish() {
    this.state = Object.freeze({
      connection: this.connection,
      storage: this.journal?.status ?? 'disabled',
      merged: this.merged,
      mergePlan: this.mergePlan,
      decisions: this.decisions,
      status: this.status,
      source: this.draft,
      revision: this.base?.revision,
      revisionId: this.base && this.key(this.base),
      hash: this.base?.hash,
      remote: this.reviewing() ? this.base?.content : undefined,
      reviewError: this.reviewError,
      limits: this.limits,
      inputError: this.inputError,
      readOnly: !this.editable(),
      workflow: this.policy,
      workflowError: this.policyError,
      pending: this.queue.length,
      syncing: !!this.flight && !this.closed(),
    });
    this.projectPeers();
    for (const notify of this.observers) this.notify(notify);
  }

  private closed() {
    return this.status === 'denied' || this.status === 'missing';
  }

  private paused() {
    return this.closed() || this.connection === 'disconnected' || this.connection === 'connecting';
  }

  private authorizedToEdit() {
    if (!this.workflow) return true;
    if (this.policyError) return false;
    // An offline slot can be edited locally until the first handshake. Delivery
    // always checks the server before attempting to send the queue.
    if (this.policy === undefined) return this.status === 'offline';
    return this.policy === null || this.policy.capabilities.edit;
  }

  private async reconcileWorkflow() {
    if (!this.workflow || this.paused() || !this.base) return;
    if (
      !this.policyDirty &&
      !this.policyError &&
      (this.policy === null || (this.policy && this.isCurrentRevision(this.policy.headRevision, this.policy.headHash)))
    )
      return;
    this.policyDirty = false;
    try {
      const next = await this.workflow.load();
      if (this.paused()) return;
      // A handoff to an older writer must not silently unlock a reviewed draft.
      if (
        (this.policy && !next) ||
        (next &&
          (!this.isCurrentRevision(next.headRevision, next.headHash) ||
            (this.policy && next.version < this.policy.version)))
      ) {
        this.policyError = true;
        return;
      }
      this.policyError = false;
      this.policy = next;
    } catch (error) {
      if (isAuthError(error)) throw error;
      if (!this.closed()) this.policyError = true;
    }
  }

  private editable() {
    return (
      !this.restoring &&
      this.authorizedToEdit() &&
      this.draft !== undefined &&
      (this.status === 'ready' || this.status === 'offline') &&
      (!this.limits || this.draftBytes <= this.limits.maxDocumentBytes)
    );
  }

  /** Invoke immediately on logout, principal change or an access revocation. */
  revoke = () => this.close('denied');

  private close(status: 'denied' | 'missing', purge = true) {
    if (this.closed()) return;
    this.detach();
    this.base = undefined;
    this.policy = undefined;
    this.policyError = false;
    this.decisions = undefined;
    this.merged = undefined;
    this.origin = this.mergePlan = undefined;
    this.draft = undefined;
    this.formula = undefined;
    this.limits = this.inputError = undefined;
    this.draftBytes = 0;
    this.queue = [];
    this.queuedBytes = 0;
    this.sent = undefined;
    this.reviewError = undefined;
    this.status = status;
    this.journal?.close(purge);
    this.publish();
  }

  /** Await the newest durable slot operation before explicitly closing its store. */
  async flushDraft() {
    await this.journal?.flush();
    return this.journal?.status;
  }

  /** Private author input. It never appears in a live edit or presence signal. */
  getFormulaDraft = () => this.formula;

  openFormulaDraft(target: FormulaTarget): boolean {
    if (!this.editable() || this.formula || target.source !== this.draft || !validFormulaRange(target.source, target))
      return false;
    this.formula = Object.freeze({ target: Object.freeze({ ...target }), value: target.initial });
    this.persist();
    this.publish();
    return true;
  }

  /** Passing undefined dismisses only the exact draft that is still visible.
   * A delayed input from a detached field cannot resurrect a canceled draft. */
  updateFormulaDraft(target: FormulaTarget, value?: string): boolean {
    const current = this.formula;
    if (!current || current.target !== target || this.closed()) return false;
    if (value === undefined) this.formula = undefined;
    else {
      if (current.stale || !this.editable() || target.source !== this.draft || !validFormulaInput(value)) return false;
      if (value === current.value) return true;
      this.formula = Object.freeze({ ...current, value });
    }
    this.persist();
    this.publish();
    return true;
  }

  /** Only contiguous, verified edits may carry an interval to a new source. */
  private moveFormula(edit?: ResearchEdit, before?: string) {
    const current = this.formula;
    if (!current || current.stale || this.draft === undefined) return;
    const target = edit && before !== undefined && rebaseFormula(current.target, edit, before, this.draft);
    if (target && validFormulaRange(this.draft, target))
      this.formula = Object.freeze({ target: Object.freeze(target), value: current.value });
    else this.formula = loadFormula({ ...formulaCheckpoint(current), range: null }, '');
  }

  /** Preserve the human merge independently of the original local draft. */
  updateMerge(value: string | undefined, decisions?: ResearchMergeDecisions): boolean {
    if (!this.reviewing()) return false;
    if (
      decisions &&
      (!this.mergePlan ||
        decisions.revision !== this.base?.revision ||
        decisions.choices.length !== this.mergePlan.conflicts.length ||
        value === undefined ||
        value !== this.mergePlan.compose(decisions.choices))
    )
      return false;
    if (value !== undefined && (!validText(value) || value.includes('\0'))) this.inputError = 'invalidInput';
    else if (value !== undefined && this.journal && bytes(value) > draftCapacity.maxBytes)
      this.inputError = 'draftLimit';
    else {
      this.inputError = undefined;
      this.merged = value;
      this.decisions =
        decisions && Object.freeze({ revision: decisions.revision, choices: Object.freeze([...decisions.choices]) });
      this.persist();
      this.publish();
      return true;
    }
    this.publish();
    return false;
  }

  private persist() {
    if (!this.journal || !this.base || this.draft === undefined) return;
    const review = this.status === 'rejected' || this.status === 'conflict' ? this.status : undefined;
    this.journal.write(
      this.queue.length || this.formula
        ? {
            base: this.base,
            draft: this.draft,
            queue: this.queue.slice(),
            sent: this.sent,
            review,
            origin: this.origin,
            decisions: this.decisions,
            merged: this.merged,
            limits: this.limits,
            ...(this.formula && { formula: formulaCheckpoint(this.formula) }),
          }
        : undefined
    );
  }

  private async restoreOnce() {
    const opening = (this.restoration ??= this.restore());
    try {
      await opening;
      return true;
    } catch {
      if (opening === this.restoration) this.restoration = undefined;
      if (!this.closed()) this.status = 'invalid';
      return false;
    }
  }

  private async restore() {
    const saved: ResearchDraft | undefined = await this.journal!.load();
    if (!saved || this.closed()) return;
    await verifyRevision(saved.base);
    if (saved.origin) await verifyRevision(saved.origin);
    if (this.closed()) return;
    check(
      (saved.queue.length || (saved.formula && !saved.review && saved.base.content === saved.draft)) &&
        (saved.sent === undefined || saved.sent === saved.queue[0]?.operationId)
    );
    if (!saved.review || saved.origin) {
      let source = saved.origin?.content ?? saved.base.content;
      for (const edit of saved.queue) source = apply(source, edit);
      check(source === saved.draft);
    }
    const formula = saved.formula && loadFormula(saved.formula, saved.draft);
    this.base = saved.base;
    this.limits = saved.limits;
    this.draft = saved.draft;
    this.formula = formula;
    this.draftBytes = bytes(saved.draft);
    this.queue = saved.queue.slice();
    this.queuedBytes = this.queue.reduce((total, item) => total + bytes(item.patch), 0);
    this.sent = saved.sent;
    this.merged = saved.merged;
    if (saved.origin) {
      this.origin = saved.origin;
      this.mergePlan = planMerge(saved.origin, saved.draft, saved.queue, saved.base.content);
      check(this.mergePlan);
    }
    if (saved.decisions) {
      if (saved.decisions.revision === saved.base.revision && this.mergePlan) {
        check(
          saved.decisions.choices.length === this.mergePlan.conflicts.length &&
            this.mergePlan.compose(saved.decisions.choices) === saved.merged
        );
      }
      this.decisions = Object.freeze({
        revision: saved.decisions.revision,
        choices: Object.freeze([...saved.decisions.choices]),
      });
    }
    this.status = saved.review ?? 'offline';
    if (saved.review) this.reviewError = 'offline';
  }

  private prepare(edit: ResearchEdit, expected: string, size: number) {
    const { from, to, patch } = edit;
    try {
      const draft = apply(expected, edit);
      const added = bytes(patch);
      const total = size - bytes(expected.slice(from, to)) + added;
      const last = this.queue.at(-1);
      const replacing = this.reviewing();
      // Never change a request with an unknown outcome. A contiguous typing
      // run consumes one slot, including when that is the final free slot.
      const append =
        !replacing &&
        last &&
        last.operationId !== this.sent &&
        last.from === last.to &&
        from === to &&
        from === last.from + last.patch.length &&
        (!this.limits || bytes(last.patch) + added <= this.limits.maxPatchBytes)
          ? last
          : undefined;
      if (this.limits && added > this.limits.maxPatchBytes) this.inputError = 'patchLimit';
      else if (this.limits && total > this.limits.maxDocumentBytes) this.inputError = 'documentLimit';
      else if (
        this.journal &&
        (total > draftCapacity.maxBytes ||
          (replacing ? 0 : this.queuedBytes) + added > draftCapacity.maxBytes ||
          (!replacing && !append && this.queue.length >= draftCapacity.maxEdits))
      )
        this.inputError = 'draftLimit';
      else {
        this.inputError = undefined;
        return { draft, total, added, append };
      }
    } catch (error) {
      if (!(error instanceof InvalidStream)) throw error;
      this.inputError = 'invalidInput';
    }
    this.publish();
    return undefined;
  }

  /** Submit an exact local operation against a rendered snapshot. Reject stale UI callbacks. */
  canEdit(edit: ResearchEdit, expected: string): boolean {
    return this.draft === expected && this.editable() && !!this.prepare(edit, expected, this.draftBytes);
  }

  edit(edit: ResearchEdit, expected: string, appliedFormula?: FormulaTarget): boolean {
    if (this.draft !== expected || !this.editable()) return false;
    if (appliedFormula && (this.formula?.target !== appliedFormula || this.formula.stale)) return false;
    const { from, to, patch } = edit;
    const input = this.prepare(edit, expected, this.draftBytes);
    if (!input) return false;
    if (from === to && !patch.length) {
      this.publish();
      return true;
    }
    this.queuedBytes += input.added;
    if (input.append) {
      this.queue[this.queue.length - 1] = { ...input.append, patch: input.append.patch + patch };
    } else {
      this.queue.push({ from, to, patch, operationId: crypto.randomUUID() });
    }
    this.draft = input.draft;
    this.draftBytes = input.total;
    // Applying an equation and dismissing its dialog share one checkpoint.
    if (appliedFormula) this.formula = undefined;
    else this.moveFormula(edit, expected);
    this.persist();
    this.publish();
    return true;
  }

  /** Reconcile against the exact reviewed revision. A remote change invalidates the decision. */
  resolve(reviewed: ResearchCollaborationState, merged: string): boolean {
    if (
      !this.reviewing() ||
      this.reviewError ||
      this.flight ||
      (!this.authorizedToEdit() && merged !== this.base?.content)
    )
      return false;
    if (
      !this.base ||
      reviewed.revisionId !== this.key(this.base) ||
      reviewed.source !== this.draft ||
      reviewed.remote !== this.state.remote
    )
      return false;
    const source = this.base.content;
    if (
      this.decisions &&
      merged !== source &&
      (this.decisions.revision !== this.base.revision || this.decisions.choices.includes(null))
    )
      return false;
    const [change] = compareVersions(source, merged);
    const edit = change && {
      from: change.fromA,
      to: change.toA,
      patch: merged.slice(change.fromB, change.toB),
    };
    const size = bytes(source);
    const input = edit && this.prepare(edit, source, size);
    if (edit && !input) return false;
    this.draft = merged;
    this.moveFormula();
    this.draftBytes = input?.total ?? size;
    this.inputError = this.limits && this.draftBytes > this.limits.maxDocumentBytes ? 'documentLimit' : undefined;
    this.queue = edit ? [{ ...edit, operationId: crypto.randomUUID() }] : [];
    this.queuedBytes = input?.added ?? 0;
    this.decisions = undefined;
    this.merged = undefined;
    this.origin = this.mergePlan = undefined;
    this.sent = undefined;
    this.status = 'ready';
    this.persist();
    this.publish();
    return true;
  }

  /** Read from a durable cursor, then write only against the confirmed head. */
  synchronize = (send = true): Promise<void> => {
    if (this.closed()) return Promise.resolve();
    if (this.flight) {
      this.submitting ||= send;
      return this.flight;
    }
    this.submitting = send;
    this.flight = Promise.resolve()
      .then(async () => {
        if (this.closed() || (this.journal && !this.base && !(await this.restoreOnce()))) return;
        if (!this.paused()) await this.exchange();
      })
      .catch((error: unknown) => {
        if (this.closed()) return;
        if (isAuthError(error)) this.revoke();
        else {
          const reason = error instanceof InvalidStream ? 'invalid' : 'offline';
          if (this.reviewing()) this.reviewError = reason;
          else if (this.status !== 'invalid') this.status = reason;
        }
      })
      .finally(() => this.completeFlight());
    this.publish();
    return this.flight;
  };

  private completeFlight() {
    this.flight = undefined;
    if (this.connection === 'disconnected' && !this.closed()) {
      if (this.reviewing()) this.reviewError = 'offline';
      else if (this.status !== 'invalid') this.status = 'offline';
    }
    this.publish();
    if (this.catchUp && !this.closed()) {
      this.catchUp = false;
      void this.synchronize(this.autoSend > 0 || this.submitting);
    }
  }

  private async reset() {
    const current = await this.rpc.getEditableDocument(this.docId);
    if (this.closed()) return;
    if (current === null) {
      this.close('missing');
      return;
    }
    check(current.docId === this.docId);
    const base = { content: current.content, revision: current.revision, hash: current.hash };
    const limits = current.limits && Object.freeze({ ...current.limits });
    check(
      limits === undefined ||
        (limits &&
          Number.isSafeInteger(limits.maxDocumentBytes) &&
          limits.maxDocumentBytes > 0 &&
          Number.isSafeInteger(limits.maxPatchBytes) &&
          limits.maxPatchBytes > 0)
    );
    const size = await verifyRevision(base);
    if (this.closed()) return;
    check(!this.base || base.revision >= this.base.revision);
    // A cursor reset offers no evidence of interval continuity, even if a
    // later revision happens to contain the same formula in the same place.
    this.moveFormula();
    this.base = base;
    this.origin = this.mergePlan = undefined;
    this.limits = limits;
    this.inputError = undefined;
    this.reviewError = undefined;
    if (this.queue.length) {
      this.status = 'conflict';
      this.sent = undefined;
      this.persist();
    } else {
      this.draft = base.content;
      this.draftBytes = size;
      this.inputError = limits && size > limits.maxDocumentBytes ? 'documentLimit' : undefined;
      this.status = 'ready';
      if (this.formula) this.persist();
    }
    await this.reconcileWorkflow();
  }

  private async accept(event: ResearchEditEvent) {
    const previous = this.base!;
    const { revision, hash, from, to, patch, operationId } = event;
    check(revision === previous.revision + 1 && (operationId === null || typeof operationId === 'string'));
    const edit = { from, to, patch };
    const next = { content: apply(previous.content, edit), revision, hash };
    const size = await verifyRevision(next);
    if (this.closed()) return;
    if (this.restoring && this.restoring.operationId === operationId) {
      check(this.restoring.revision === revision && this.restoring.hash === hash);
      this.restoring.confirmed = true;
    }
    const local = this.queue[0];
    const previousDraft = this.draft!;
    let remote: ResearchEdit | undefined;
    if (local && operationId === local.operationId) {
      check(this.sent === operationId && from === local.from && to === local.to && patch === local.patch);
      this.queue.shift();
      this.queuedBytes -= bytes(local.patch);
    } else if (!this.reviewing()) {
      const result = rebase(this.queue, edit);
      if (!result) {
        this.status = 'conflict';
        if (this.queue.length <= draftCapacity.maxEdits) this.origin = { ...previous, changes: [] };
      } else {
        try {
          const draft = this.queue.length ? apply(previousDraft, result.incoming) : next.content;
          const total = this.queue.length ? bytes(draft) : size;
          // An individually valid pair can exceed the document budget together.
          if (this.queue.length && this.limits && total > this.limits.maxDocumentBytes) this.status = 'conflict';
          else {
            this.draft = draft;
            this.draftBytes = total;
            this.inputError = this.limits && total > this.limits.maxDocumentBytes ? 'documentLimit' : undefined;
            remote = result.incoming;
            this.queue = result.pending;
          }
        } catch (error) {
          // Disjoint edits can form a CRLF across their shared boundary.
          if (!(error instanceof InvalidStream)) throw error;
          this.status = 'conflict';
        }
      }
    }
    if (this.origin) {
      const changes = extendChanges(this.origin.changes, edit);
      this.origin = changes.length <= draftCapacity.maxEdits ? { ...this.origin, changes } : undefined;
      this.mergePlan = this.origin && planMerge(this.origin, this.draft!, this.queue, next.content);
    }
    this.base = next;
    this.sent = undefined;
    if (this.reviewing()) this.moveFormula();
    else if (remote) this.moveFormula(remote, previousDraft);
    if (!this.reviewing()) this.status = 'ready';
    this.persist();
    if (remote)
      for (const observer of this.remoteObservers) {
        if (this.closed()) return;
        this.notify(() => observer(remote, previousDraft));
      }
    this.publish();
    if (this.onCommit && !this.closed()) {
      const before = this.key(previous),
        after = this.key(next);
      const mapQuote = createResearchQuoteMapper(
        { revision: before, source: previous.content },
        { revision: after, source: next.content },
        [{ fromA: from, toA: to, fromB: from, toB: from + patch.length }]
      );
      this.notify(() => this.onCommit?.({ before, after, edit, mapQuote }));
    }
  }

  private async exchange() {
    if (this.closed()) return;
    if (!this.base) {
      await this.reset();
      return;
    }
    let contested = false;
    // Bound a single turn under contention, or while catching up after a long absence.
    for (let turn = 0; turn < 16 && !this.closed(); turn++) {
      const { revision, hash } = this.base;
      const page = await this.rpc.readLiveEdits({
        docId: this.docId,
        afterRevision: revision,
        afterHash: hash,
        limit: 32,
      });
      if (this.paused()) return;
      check(
        page?.docId === this.docId &&
          Array.isArray(page.changes) &&
          page.changes.length <= 32 &&
          typeof page.more === 'boolean' &&
          (!page.more || page.changes.length > 0)
      );
      check(page.reset === undefined || typeof page.reset === 'boolean');
      if (page.reset) {
        check(!page.more && !page.changes.length);
        await this.reset();
        return;
      }
      // A compare-and-set refusal requires a new head before the next write.
      if (contested && !page.changes.length) throw new Error('Waiting for the committed revision');
      contested = false;
      for (const change of page.changes) {
        if (this.closed()) return;
        check(change);
        await this.accept(change);
      }
      if (this.closed()) return;
      if (page.more) {
        if (turn === 15 && this.views) this.catchUp = true;
        continue;
      }
      await this.reconcileWorkflow();
      if (this.paused()) return;
      // A successful commit may have left a stale checkpoint if IndexedDB
      // failed while clearing it. A retry cannot require another local edit.
      if (this.journal?.status === 'error' && (!this.queue.length || this.reviewing() || !this.submitting))
        this.persist();
      if (this.reviewing()) {
        this.reviewError = undefined;
        return;
      }
      this.status = 'ready';
      const local = this.queue[0];
      if (
        !this.submitting ||
        !local ||
        this.paused() ||
        !this.authorizedToEdit() ||
        (this.workflow && this.policyDirty)
      )
        return;
      const request: ResearchEditRequest = {
        ...local,
        docId: this.docId,
        mode: 'range',
        baseRevision: this.base.revision,
        baseHash: this.base.hash,
      };
      this.sent = request.operationId;
      if (this.journal) {
        this.persist();
        if (!(await this.journal.confirmSent(request.operationId)) || this.paused()) return;
      }
      const ack = await this.rpc.saveLiveEdit(request);
      if (this.closed()) return;
      if (!ack?.success) {
        if (ack?.workflowBlocked && this.workflow) {
          this.sent = undefined;
          this.persist();
          this.policyDirty = true;
          await this.reconcileWorkflow();
          if (!this.closed() && this.authorizedToEdit()) this.policyError = true;
          return;
        }
        if (ack?.conflict === true) {
          contested = true;
          continue;
        }
        this.status = 'rejected';
        this.sent = undefined;
        this.persist();
        return;
      }
      check(ack.content === apply(this.base.content, request) && ack.hash);
      await this.accept({ ...request, revision: ack.revision, hash: ack.hash });
      if (!this.queue.length) {
        await this.reconcileWorkflow();
        return;
      }
      if (turn === 15 && this.views) this.catchUp = true;
    }
  }
}
