import { isAuthError } from '@omnitron-dev/netron-browser/middleware';
import { createResearchQuoteMapper, split } from '../research/changes.js';
import { compareVersions } from './source-input.js';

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
export interface ResearchEditTransport {
  getEditableDocument(
    path: string
  ): Promise<({ docId: string; content: string; limits?: ResearchEditLimits } & Version) | null>;
  saveLiveEdit(edit: ResearchEditRequest): Promise<{
    success: boolean;
    revision: number;
    hash?: string;
    content?: string;
    conflict?: boolean;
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
  readonly status: 'loading' | 'ready' | 'offline' | 'conflict' | 'rejected' | 'invalid' | 'denied' | 'missing';
  readonly revision?: number;
  /** Opaque key for selections on the committed source, scoped by document and hash. */
  readonly revisionId?: string;
  /** A failed refresh must never discard a pending manual review. */
  readonly reviewError?: 'invalid' | 'offline';
  readonly limits?: ResearchEditLimits;
  readonly readOnly: boolean;
  readonly inputError?: 'patchLimit' | 'documentLimit' | 'invalidInput';
  readonly source?: string;
  readonly pending: number;
  readonly syncing: boolean;
  /** Only present during explicit conflict resolution. */
  readonly remote?: string;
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

async function verify({ revision, hash, content }: Canonical) {
  check(Number.isSafeInteger(revision) && revision >= 0 && validText(content));
  const encoded = encoder.encode(content);
  const digest = await crypto.subtle.digest('SHA-256', encoded);
  check(hash === Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join(''));
  return encoded.byteLength;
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

/** One in-memory editing session per document and authenticated principal.
 * The caller chooses the delivery cadence and owns its Netron connection. */
export class ResearchCollaboration {
  readonly docId: string;
  readonly sessionId = crypto.randomUUID();
  private readonly rpc: ResearchEditTransport;
  private readonly onCommit?: ResearchCollaborationOptions['onCommit'];
  private readonly onListenerError?: ResearchCollaborationOptions['onListenerError'];
  private base?: Canonical;
  private draft?: string;
  private draftBytes = 0;
  private limits?: ResearchEditLimits;
  private inputError?: ResearchCollaborationState['inputError'];
  private queue: Queued[] = [];
  private sent?: string;
  private flight?: Promise<void>;
  private status: ResearchCollaborationState['status'] = 'loading';
  private reviewError?: ResearchCollaborationState['reviewError'];
  private state: ResearchCollaborationState = { status: 'loading', pending: 0, syncing: false, readOnly: true };
  private readonly observers = new Set<() => void>();
  private readonly remoteObservers = new Set<(edit: ResearchEdit, oldSource: string) => void>();

  constructor({ docId, transport, onCommit, onListenerError }: ResearchCollaborationOptions) {
    if (!docId) throw Error('Missing document ID');
    this.docId = docId;
    this.rpc = transport;
    this.onCommit = onCommit;
    this.onListenerError = onListenerError;
  }

  getSnapshot = () => this.state;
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

  private reviewing() {
    return this.status === 'conflict' || this.status === 'rejected';
  }

  private publish() {
    this.state = Object.freeze({
      status: this.status,
      source: this.draft,
      revision: this.base?.revision,
      revisionId: this.base && this.key(this.base),
      remote: this.reviewing() ? this.base?.content : undefined,
      reviewError: this.reviewError,
      limits: this.limits,
      inputError: this.inputError,
      readOnly: !this.editable(),
      pending: this.queue.length,
      syncing: !!this.flight && !this.closed(),
    });
    for (const notify of this.observers) this.notify(notify);
  }

  private closed() {
    return this.status === 'denied' || this.status === 'missing';
  }

  private editable() {
    return (
      this.draft !== undefined &&
      (this.status === 'ready' || this.status === 'offline') &&
      (!this.limits || this.draftBytes <= this.limits.maxDocumentBytes)
    );
  }

  /** Call from a session change or revocation notification, without waiting for a poll. */
  revoke = () => this.close('denied');

  private close(status: 'denied' | 'missing') {
    this.base = undefined;
    this.draft = undefined;
    this.limits = this.inputError = undefined;
    this.draftBytes = 0;
    this.queue = [];
    this.sent = undefined;
    this.reviewError = undefined;
    this.status = status;
    this.publish();
  }

  private prepare(edit: ResearchEdit, expected: string, size: number) {
    const { from, to, patch } = edit;
    try {
      const draft = apply(expected, edit);
      const added = bytes(patch);
      const total = size - bytes(expected.slice(from, to)) + added;
      if (this.limits && added > this.limits.maxPatchBytes) this.inputError = 'patchLimit';
      else if (this.limits && total > this.limits.maxDocumentBytes) this.inputError = 'documentLimit';
      else {
        this.inputError = undefined;
        return { draft, total, added };
      }
    } catch (error) {
      if (!(error instanceof InvalidStream)) throw error;
      this.inputError = 'invalidInput';
    }
    this.publish();
    return undefined;
  }

  /** Submit an exact local operation against a rendered snapshot. Reject stale UI callbacks. */
  edit(edit: ResearchEdit, expected: string): boolean {
    if (this.draft !== expected || !this.editable()) return false;
    const { from, to, patch } = edit;
    const input = this.prepare(edit, expected, this.draftBytes);
    if (!input) return false;
    if (from === to && !patch.length) {
      this.publish();
      return true;
    }
    const last = this.queue.at(-1);
    // A typing run becomes one insert. Never change a request with an unknown outcome.
    if (
      last &&
      last.operationId !== this.sent &&
      last.from === last.to &&
      from === to &&
      from === last.from + last.patch.length &&
      (!this.limits || bytes(last.patch) + input.added <= this.limits.maxPatchBytes)
    ) {
      this.queue[this.queue.length - 1] = { ...last, patch: last.patch + patch };
    } else {
      this.queue.push({ from, to, patch, operationId: crypto.randomUUID() });
    }
    this.draft = input.draft;
    this.draftBytes = input.total;
    this.publish();
    return true;
  }

  /** Reconcile against the exact reviewed revision. A remote change invalidates the decision. */
  resolve(reviewed: ResearchCollaborationState, merged: string): boolean {
    if (!this.reviewing() || this.reviewError || this.flight) return false;
    if (
      !this.base ||
      reviewed.revisionId !== this.key(this.base) ||
      reviewed.source !== this.draft ||
      reviewed.remote !== this.state.remote
    )
      return false;
    const source = this.base.content;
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
    this.draftBytes = input?.total ?? size;
    this.inputError = this.limits && this.draftBytes > this.limits.maxDocumentBytes ? 'documentLimit' : undefined;
    this.queue = edit ? [{ ...edit, operationId: crypto.randomUUID() }] : [];
    this.sent = undefined;
    this.status = 'ready';
    this.publish();
    return true;
  }

  /** Read from a durable cursor, then write only against the confirmed head. */
  synchronize = (): Promise<void> => {
    if (this.closed()) return Promise.resolve();
    if (this.flight) return this.flight;
    this.flight = Promise.resolve()
      .then(() => this.exchange())
      .catch((error: unknown) => {
        if (this.closed()) return;
        if (isAuthError(error)) this.revoke();
        else {
          const reason = error instanceof InvalidStream ? 'invalid' : 'offline';
          if (this.reviewing()) this.reviewError = reason;
          else if (this.status !== 'invalid') this.status = reason;
        }
      })
      .finally(() => {
        this.flight = undefined;
        this.publish();
      });
    this.publish();
    return this.flight;
  };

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
    const size = await verify(base);
    if (this.closed()) return;
    check(!this.base || base.revision >= this.base.revision);
    this.base = base;
    this.limits = limits;
    this.reviewError = undefined;
    if (this.queue.length) this.status = 'conflict';
    else {
      this.draft = base.content;
      this.draftBytes = size;
      this.inputError = limits && size > limits.maxDocumentBytes ? 'documentLimit' : undefined;
      this.status = 'ready';
    }
  }

  private async accept(event: ResearchEditEvent) {
    const previous = this.base!;
    const { revision, hash, from, to, patch, operationId } = event;
    check(revision === previous.revision + 1 && (operationId === null || typeof operationId === 'string'));
    const edit = { from, to, patch };
    const next = { content: apply(previous.content, edit), revision, hash };
    const size = await verify(next);
    if (this.closed()) return;
    const local = this.queue[0];
    const previousDraft = this.draft!;
    let remote: ResearchEdit | undefined;
    if (local && operationId === local.operationId) {
      check(this.sent === operationId && from === local.from && to === local.to && patch === local.patch);
      this.queue.shift();
    } else if (!this.reviewing()) {
      const result = rebase(this.queue, edit);
      if (!result) this.status = 'conflict';
      else {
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
    this.base = next;
    this.sent = undefined;
    if (!this.reviewing()) this.status = 'ready';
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
      if (this.closed()) return;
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
      if (page.more) continue;
      if (this.reviewing()) {
        this.reviewError = undefined;
        return;
      }
      this.status = 'ready';
      const local = this.queue[0];
      if (!local || this.closed()) return;
      const request: ResearchEditRequest = {
        ...local,
        docId: this.docId,
        mode: 'range',
        baseRevision: this.base.revision,
        baseHash: this.base.hash,
      };
      this.sent = request.operationId;
      const ack = await this.rpc.saveLiveEdit(request);
      if (this.closed()) return;
      if (!ack?.success) {
        if (ack?.conflict === true) {
          contested = true;
          continue;
        }
        this.status = 'rejected';
        return;
      }
      check(ack.content === apply(this.base.content, request) && ack.hash);
      await this.accept({ ...request, revision: ack.revision, hash: ack.hash });
      if (!this.queue.length) return;
    }
  }
}
