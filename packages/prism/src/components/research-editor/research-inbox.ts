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
  | { kind: 'workflow'; action: ResearchWorkflowAction; revision: number; version: number; docId: string }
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

/** One personal subscription per mounted center, independent of the selected
 * document. Immutable cursors never contain client-selected recipient IDs. */
export class ResearchInbox {
  private epoch = 0;
  private generation = 0;
  private access = 0;
  private consumers = 0;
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
    if (++this.consumers === 1) this.start();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (--this.consumers) return;
      this.generation++;
      this.access++;
      this.connection = 'disconnected';
      this.subscription?.close();
      this.subscription = undefined;
    };
  };
  private start() {
    const generation = ++this.generation;
    this.connection = 'connecting';
    this.invalidate();
    this.subscription = this.transport.watchInbox((event) => {
      if (generation !== this.generation || this.connection === 'denied') return;
      if (event === 'disconnected' || event === 'denied') this.access++;
      if (event === 'ready' || event === 'disconnected' || event === 'denied') this.connection = event;
      this.invalidate();
    });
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
        this.access++;
        this.connection = 'denied';
        this.invalidate();
      }
      throw error;
    }
  }
  async list(unreadOnly: boolean, before?: string): Promise<ResearchInboxPage> {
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
              ? workflowActions.includes(item.action) && Number.isSafeInteger(item.revision) && item.revision >= 0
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
