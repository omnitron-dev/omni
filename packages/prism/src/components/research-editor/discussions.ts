import type { ResearchCollaborationState } from './collaboration.js';
import {
  ReviewChannel,
  check,
  positive,
  time,
  text,
  researchAnchor,
  operationId,
  type ResearchAnchor,
  type Page,
} from './review-channel.js';
import { validMentions, type ResearchMention } from './notifications.js';
export type { ResearchAnchor } from './review-channel.js';

export interface ResearchReply {
  readonly id: number;
  readonly author: string;
  readonly createdAt: number;
  readonly body: string;
  readonly mentions?: readonly ResearchMention[];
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
export interface ResearchDiscussionPage extends Page {
  readonly threads: readonly ResearchThread[];
}
export interface ResearchDiscussionDetail extends Page {
  readonly thread: ResearchThread;
  readonly replies: readonly ResearchReply[];
}
type Existing = { id: number; version: number };
export type ResearchDiscussionChange = (
  | ({ action: 'create'; body: string; mentions?: readonly ResearchMention[] } & ResearchAnchor)
  | ({ action: 'reply'; body: string; mentions?: readonly ResearchMention[] } & Existing)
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

export const validComment = (value: string) => text(value, 4000);
function message(reply: ResearchReply) {
  check(
    reply &&
      positive(reply.id) &&
      typeof reply.author === 'string' &&
      time(reply.createdAt) &&
      validComment(reply.body) &&
      validMentions(reply.body, reply.mentions)
  );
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
export class ResearchDiscussions extends ReviewChannel<ResearchDiscussionTransport> {
  anchor(from: number, to: number) {
    return researchAnchor(this.session.getSnapshot(), from, to);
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
    check(operationId(change.operationId));
    if ('body' in change) check(validComment(change.body) && validMentions(change.body, change.mentions));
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
