import { isAuthError } from '@omnitron-dev/netron-browser/middleware';
import { check, positive, text, time } from './review-channel.js';
import { workflowActions, type ResearchWorkflowAction } from './workflow.js';
import type { ResearchSignal, ResearchSubscription } from './live-transport.js';

export type ResearchNotificationLink = { docId: string; version: number } & (
  | { kind: 'mention' | 'reply'; threadId: number }
  | { kind: 'workflow'; action: ResearchWorkflowAction; revision: number }
);
export type ResearchInboxItem = {
  readonly id: string;
  readonly author: string;
  readonly createdAt: number;
  readonly read: boolean;
} & (
  | { kind: 'mention' | 'reply'; threadId: number; version: number; docId: string; body: string }
  | {
      kind: 'workflow';
      action: ResearchWorkflowAction;
      revision: number;
      version: number;
      docId: string;
      stageLabel?: string;
      dueAt?: number;
      reminder?: true;
      escalation?: true;
      pendingVotes?: number;
    }
);
export interface ResearchInboxPage {
  readonly items: readonly ResearchInboxItem[];
  readonly next?: string;
  readonly boundary?: string;
}
export interface ResearchInboxTransport {
  listLiveInbox(input: { unreadOnly?: boolean; limit?: number; before?: string }): Promise<ResearchInboxPage>;
  markLiveInboxRead(input: { id: string }): Promise<{ success: boolean }>;
  markLiveInboxReadThrough(input: { boundary: string; before?: string }): Promise<{ updated: number; next?: string }>;
  watchInbox(signal: (event: ResearchSignal) => void): ResearchSubscription;
}
export function hasInbox(rpc: Partial<ResearchInboxTransport>): rpc is ResearchInboxTransport {
  return !!(rpc.listLiveInbox && rpc.markLiveInboxRead && rpc.markLiveInboxReadThrough && rpc.watchInbox);
}
export const linkFor = (item: ResearchInboxItem): ResearchNotificationLink => {
  const { docId, version } = item;
  return item.kind === 'workflow'
    ? { docId, version, kind: 'workflow', action: item.action, revision: item.revision }
    : { docId, version, kind: item.kind, threadId: item.threadId };
};
const token = (value: string) => text(value, 16384);
type PendingPage = {
  version: number;
  page: Promise<ResearchInboxPage>;
  next?: Promise<ResearchInboxPage>;
};

/** One personal subscription per mounted center, independent of the selected
 * document. Immutable cursors never contain client-selected recipient IDs. */
export class ResearchInbox {
  private epoch = 0;
  private generation = 0;
  private access = 0;
  private consumers = 0;
  private pending = new Map<string, PendingPage>();
  private listeners = new Set<() => void>();
  private subscription?: ResearchSubscription;
  private connection: 'connecting' | 'ready' | 'disconnected' | 'denied' = 'connecting';
  private readonly transport: ResearchInboxTransport;
  constructor(transport: Partial<ResearchInboxTransport>) {
    if (!hasInbox(transport)) throw new Error('An inbox-enabled research transport is required');
    this.transport = transport;
  }
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  getVersion = () => this.epoch;
  get status() {
    return this.connection;
  }
  invalidate = () => {
    this.epoch++;
    for (const listener of this.listeners) listener();
  };
  connect = () => {
    if (++this.consumers === 1 && this.connection !== 'denied') this.start();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (--this.consumers) return;
      this.generation++;
      this.access++;
      if (this.connection !== 'denied') this.connection = 'disconnected';
      this.subscription?.close();
      this.subscription = undefined;
    };
  };
  private start() {
    const generation = ++this.generation;
    this.connection = 'connecting';
    this.invalidate();
    const subscription = this.transport.watchInbox((event) => {
      if (generation !== this.generation || this.connection === 'denied') return;
      if (event === 'denied') {
        this.deny();
        return;
      }
      if (event === 'disconnected') this.access++;
      if (event === 'ready' || event === 'disconnected') this.connection = event;
      this.invalidate();
    });
    if (generation !== this.generation) subscription.close();
    else this.subscription = subscription;
  }
  private deny() {
    this.generation++;
    this.access++;
    this.connection = 'denied';
    this.subscription?.close();
    this.subscription = undefined;
    this.invalidate();
  }
  retry = () => {
    if (this.connection === 'disconnected') this.subscription?.reconnect();
    else this.invalidate();
  };
  private async request<T>(invoke: () => Promise<T>) {
    const access = this.access;
    check(this.connection === 'ready');
    try {
      const result = await invoke();
      check(access === this.access && this.connection === 'ready');
      return result;
    } catch (error) {
      if (access === this.access && isAuthError(error)) {
        this.deny();
      }
      throw error;
    }
  }
  async list(unreadOnly: boolean, before?: string): Promise<ResearchInboxPage> {
    check(this.connection === 'ready' && (before === undefined || token(before)));
    const access = this.access;
    const key = JSON.stringify([access, unreadOnly, before]);
    const active = this.pending.get(key);
    // The bell and the open panel can request the same page. Fold a burst
    // of pushes during that read into one fresh read after it settles.
    if (active) {
      if (active.version === this.epoch) return active.page;
      const latest = () => {
        check(this.access === access);
        return this.list(unreadOnly, before);
      };
      return (active.next ??= active.page.then(latest, latest));
    }
    const page = this.fetchPage(unreadOnly, before).finally(() => this.pending.delete(key));
    this.pending.set(key, { version: this.epoch, page });
    return page;
  }
  private async fetchPage(unreadOnly: boolean, before?: string): Promise<ResearchInboxPage> {
    const seen = new Set<string>();
    let cursor = before;
    // A page can be empty after filtering by access. Bound automatic work
    // and expose the next cursor rather than counting inaccessible records.
    for (let pass = 0; ; pass++) {
      if (cursor !== undefined) {
        check(token(cursor) && !seen.has(cursor));
        seen.add(cursor);
      }
      const page = await this.request(() =>
        this.transport.listLiveInbox({ unreadOnly, limit: 20, ...(cursor && { before: cursor }) })
      );
      check(
        page &&
          Array.isArray(page.items) &&
          page.items.length <= 20 &&
          (page.next === undefined || (token(page.next) && !seen.has(page.next))) &&
          (page.boundary === undefined || token(page.boundary))
      );
      const ids = new Set<string>();
      for (const item of page.items) {
        check(
          item &&
            token(item.id) &&
            !ids.has(item.id) &&
            text(item.docId, 1024) &&
            positive(item.version) &&
            text(item.author, 256) &&
            time(item.createdAt) &&
            typeof item.read === 'boolean' &&
            (!unreadOnly || !item.read) &&
            (item.kind === 'workflow'
              ? workflowActions.includes(item.action) &&
                Number.isSafeInteger(item.revision) &&
                item.revision >= 0 &&
                (item.stageLabel === undefined || text(item.stageLabel, 128)) &&
                (item.dueAt === undefined || (item.stageLabel !== undefined && time(item.dueAt))) &&
                (item.reminder === undefined || item.reminder === true) &&
                (item.escalation === undefined
                  ? item.pendingVotes === undefined
                  : item.escalation === true &&
                    !item.reminder &&
                    (item.stageLabel === undefined
                      ? item.pendingVotes === undefined
                      : item.pendingVotes !== undefined &&
                        positive(item.pendingVotes) &&
                        item.pendingVotes <= 8 &&
                        item.dueAt !== undefined))
              : (item.kind === 'mention' || (item.kind === 'reply' && item.version > 1)) &&
                positive(item.threadId) &&
                text(item.body, 4000))
        );
        ids.add(item.id);
      }
      if (page.items.length || !page.next || pass >= 3) return page;
      cursor = page.next;
    }
  }
  async markRead(id: string) {
    check(token(id));
    const receipt = await this.request(() => this.transport.markLiveInboxRead({ id }));
    check(receipt?.success === true);
    this.invalidate();
  }
  async markAllRead(boundary: string) {
    check(token(boundary));
    const seen = new Set<string>();
    let before: string | undefined;
    let count = 0;
    try {
      do {
        const receipt: { updated: number; next?: string } = await this.request(() =>
          this.transport.markLiveInboxReadThrough({ boundary, ...(before && { before }) })
        );
        check(receipt && Number.isSafeInteger(receipt.updated) && receipt.updated >= 0);
        count += receipt.updated;
        before = receipt.next;
        if (before !== undefined) {
          check(token(before) && !seen.has(before));
          seen.add(before);
        }
      } while (before !== undefined);
      return count;
    } finally {
      this.invalidate();
    }
  }
}
