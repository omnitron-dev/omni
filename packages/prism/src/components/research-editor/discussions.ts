import { isAuthError } from '@omnitron-dev/netron-browser/middleware';
import type { ResearchCollaboration, ResearchCollaborationState } from './collaboration.js';
import { validSelection } from './presence.js';

export interface ResearchReply {
  readonly id: number;
  readonly author: string;
  readonly createdAt: number;
  readonly body: string;
}
export interface ResearchThread extends ResearchReply {
  readonly version: number;
  readonly updatedAt: number;
  readonly resolved: boolean;
  readonly replyCount: number;
  readonly quote: string;
  readonly from: number | null;
  readonly to: number | null;
  readonly anchorRevision: number;
  readonly detached: boolean;
}
interface Page {
  readonly docId: string;
  readonly headRevision: number;
  readonly headHash: string;
  readonly more: boolean;
}
export interface ResearchDiscussionPage extends Page {
  readonly threads: readonly ResearchThread[];
}
export interface ResearchDiscussionDetail extends Page {
  readonly thread: ResearchThread;
  readonly replies: readonly ResearchReply[];
}
export interface ResearchAnchor {
  readonly from: number;
  readonly to: number;
  readonly quote: string;
  readonly baseRevision: number;
  readonly baseHash: string;
}
type Existing = { id: number; version: number };
export type ResearchDiscussionChange = (
  | ({ action: 'create'; body: string } & ResearchAnchor)
  | ({ action: 'reply'; body: string } & Existing)
  | ({ action: 'resolve' | 'reopen' } & Existing)
  | ({ action: 'reattach' } & Existing & ResearchAnchor)
) & { operationId: string };
export type ResearchDiscussionResult =
  { success: true; id: number; version: number } | { success: false; conflict: true };
type List = { beforeId?: number; status?: 'open' | 'resolved'; limit?: number };
export interface ResearchDiscussionTransport {
  listLiveDiscussions(input: { docId: string } & List): Promise<ResearchDiscussionPage>;
  getLiveDiscussion(input: {
    docId: string;
    id: number;
    afterId?: number;
    limit?: number;
  }): Promise<ResearchDiscussionDetail | null>;
  writeLiveDiscussion(input: ResearchDiscussionChange & { docId: string }): Promise<ResearchDiscussionResult>;
}

function check(condition: unknown): asserts condition {
  if (!condition) throw new Error('Invalid or stale discussion');
}
const positive = (n: number) => Number.isSafeInteger(n) && n > 0;
const time = (n: number) => Number.isSafeInteger(n) && n >= 0 && n <= 8.64e15;
const text = (value: string, limit: number) =>
  typeof value === 'string' &&
  value.length <= limit &&
  !!value.trim() &&
  !/[\uD800-\uDFFF]/u.test(value) &&
  !value.includes('\0');
export const validComment = (value: string) => text(value, 4000);
function message(reply: ResearchReply) {
  check(
    reply && positive(reply.id) && typeof reply.author === 'string' && time(reply.createdAt) && text(reply.body, 4000)
  );
}

/** Only anchor an acknowledged, exact range. No searching by quote. */
export function researchAnchor(
  state: ResearchCollaborationState,
  from: number,
  to: number
): ResearchAnchor | undefined {
  const { source, hash, revision } = state;
  if (
    state.status !== 'ready' ||
    state.pending ||
    source === undefined ||
    hash === undefined ||
    revision === undefined ||
    from >= to ||
    to - from > 4096 ||
    !validSelection(source, { anchor: from, head: to })
  )
    return undefined;
  const quote = source.slice(from, to);
  if (!quote.trim()) return undefined;
  return { from, to, baseRevision: revision, baseHash: hash, quote };
}
function thread(item: ResearchThread, state: ResearchCollaborationState) {
  message(item);
  check(
    positive(item.version) &&
      time(item.updatedAt) &&
      typeof item.resolved === 'boolean' &&
      Number.isSafeInteger(item.replyCount) &&
      item.replyCount >= 0 &&
      text(item.quote, 4096) &&
      Number.isSafeInteger(item.anchorRevision) &&
      item.anchorRevision >= 0 &&
      item.anchorRevision <= state.revision!
  );
  if (item.detached === true) check(item.from === null && item.to === null);
  else
    check(
      item.detached === false &&
        item.anchorRevision === state.revision &&
        item.from !== null &&
        item.to !== null &&
        researchAnchor(state, item.from, item.to)?.quote === item.quote
    );
}

/** Shares the authenticated document lifetime, not the document edit queue. */
export class ResearchDiscussions {
  private epoch = 0;
  private readonly listeners = new Set<() => void>();
  constructor(
    private readonly session: ResearchCollaboration,
    private readonly rpc: ResearchDiscussionTransport,
    private readonly notify: (listener: () => void) => void
  ) {}
  getVersion = () => this.epoch;
  subscribe = (callback: () => void) => {
    this.listeners.add(callback);
    return () => {
      this.listeners.delete(callback);
    };
  };
  invalidate() {
    this.epoch++;
    for (const callback of this.listeners) this.notify(callback);
  }
  anchor(from: number, to: number) {
    return researchAnchor(this.session.getSnapshot(), from, to);
  }

  private current() {
    const state = this.session.getSnapshot();
    check(
      state.status === 'ready' &&
        !state.pending &&
        state.revisionId !== undefined &&
        state.connection !== 'disconnected' &&
        state.connection !== 'connecting'
    );
    return state;
  }
  private async request<T>(fn: () => Promise<T>) {
    try {
      return await fn();
    } catch (error) {
      if (isAuthError(error)) this.session.revoke();
      throw error;
    }
  }
  private page(page: Page, expected: ResearchCollaborationState) {
    const state = this.current();
    check(
      page &&
        page.docId === this.session.docId &&
        state.revisionId === expected.revisionId &&
        page.headRevision === state.revision &&
        page.headHash === state.hash &&
        typeof page.more === 'boolean'
    );
  }
  async list({ status, beforeId, limit = 20 }: List = {}): Promise<ResearchDiscussionPage> {
    const state = this.current();
    check(positive(limit) && limit <= 50 && (beforeId === undefined || positive(beforeId)));
    const page = await this.request(() =>
      this.rpc.listLiveDiscussions({
        docId: this.session.docId,
        ...(beforeId !== undefined && { beforeId }),
        ...(status && { status }),
        limit,
      })
    );
    this.page(page, state);
    check(Array.isArray(page.threads) && page.threads.length <= limit && (!page.more || page.threads.length > 0));
    let cursor = beforeId ?? Infinity;
    for (const item of page.threads) {
      thread(item, state);
      check(item.id < cursor && (!status || item.resolved === (status === 'resolved')));
      cursor = item.id;
    }
    return page;
  }
  async get(id: number, afterId?: number, limit = 20): Promise<ResearchDiscussionDetail | null> {
    const state = this.current();
    check(positive(id) && positive(limit) && limit <= 50 && (afterId === undefined || positive(afterId)));
    const page = await this.request(() =>
      this.rpc.getLiveDiscussion({ docId: this.session.docId, id, ...(afterId !== undefined && { afterId }), limit })
    );
    if (page === null) {
      this.current();
      return null;
    }
    this.page(page, state);
    thread(page.thread, state);
    check(
      page.thread.id === id &&
        Array.isArray(page.replies) &&
        page.replies.length <= limit &&
        (!page.more || page.replies.length > 0)
    );
    let cursor = afterId ?? 0;
    for (const item of page.replies) {
      message(item);
      check(item.id > cursor);
      cursor = item.id;
    }
    return page;
  }
  /** Reuse the exact change, including its operationId, after an uncertain response. */
  async write(change: ResearchDiscussionChange): Promise<ResearchDiscussionResult> {
    this.current();
    check(typeof change.operationId === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(change.operationId));
    if ('body' in change) check(validComment(change.body));
    if ('id' in change) check(positive(change.id) && positive(change.version));
    if ('quote' in change) {
      const { baseRevision, baseHash, quote, from, to } = change;
      check(text(quote, 4096) && positive(to) && Number.isSafeInteger(from) && from >= 0 && to - from === quote.length);
      if (this.session.isCurrentRevision(baseRevision, baseHash)) check(this.anchor(from, to)?.quote === quote);
    }
    const result = await this.request(() => this.rpc.writeLiveDiscussion({ ...change, docId: this.session.docId }));
    const state = this.session.getSnapshot();
    check(state.status !== 'denied' && state.status !== 'missing');
    check(
      result &&
        (result.success === true
          ? positive(result.id) && positive(result.version) && (!('id' in change) || change.id === result.id)
          : result.success === false && result.conflict === true)
    );
    this.invalidate();
    return result;
  }
}
