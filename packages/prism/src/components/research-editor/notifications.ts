import { ReviewChannel, check, positive, text, time, type Page } from './review-channel.js';

export interface ResearchMention {
  readonly userId: string;
  readonly from: number;
  readonly to: number;
}
export interface ResearchNotification {
  readonly id: number;
  readonly threadId: number;
  readonly version: number;
  readonly kind: 'mention' | 'reply';
  readonly author: string;
  readonly body: string;
  readonly read: boolean;
  readonly createdAt: number;
}
export interface ResearchNotificationPage extends Page {
  readonly notifications: readonly ResearchNotification[];
}
export interface ResearchMentionTargets extends Page {
  readonly targets: readonly { readonly userId: string }[];
}
type Filter = { beforeId?: number; limit?: number; unreadOnly?: boolean };
export interface ResearchNotificationTransport {
  listLiveMentionTargets(input: { docId: string; query?: string; limit?: number }): Promise<ResearchMentionTargets>;
  listLiveNotifications(input: { docId: string } & Filter): Promise<ResearchNotificationPage>;
  markLiveNotificationRead(input: { docId: string; id: number }): Promise<{ success: boolean }>;
}

const userName = (s: string) => text(s, 256) && !s.startsWith('@') && !/[\s\p{Cc}\p{Cf}]/u.test(s);
export const mentionBoundary = (prefix: string) => !/[\p{L}\p{M}\p{N}@_.+-]$/u.test(prefix);
export function validMentions(body: string, mentions?: readonly ResearchMention[]) {
  if (mentions === undefined) return true;
  if (!Array.isArray(mentions) || mentions.length > 16) return false;
  let end = 0;
  for (const item of mentions) {
    if (
      !item ||
      !userName(item.userId) ||
      !Number.isSafeInteger(item.from) ||
      item.from < end ||
      !positive(item.to) ||
      item.to > body.length ||
      !mentionBoundary(body.slice(0, item.from)) ||
      /^\.?[\p{L}\p{M}\p{N}@_+-]/u.test(body.slice(item.to)) ||
      body.slice(item.from, item.to) !== '@' + item.userId
    )
      return false;
    end = item.to;
  }
  return true;
}
export class ResearchNotifications extends ReviewChannel<ResearchNotificationTransport> {
  async targets(query = '', limit = 8): Promise<ResearchMentionTargets> {
    const current = this.current();
    check(
      positive(limit) &&
        limit <= 50 &&
        typeof query === 'string' &&
        query.length <= 256 &&
        !/[\p{Cc}\p{Cf}\uD800-\uDFFF]/u.test(query)
    );
    const page = await this.request(() => this.rpc.listLiveMentionTargets({ docId: this.session.docId, query, limit }));
    this.page(page, current);
    check(
      Array.isArray(page.targets) &&
        page.targets.length <= limit &&
        page.targets.every(
          (candidate) =>
            candidate && userName(candidate.userId) && candidate.userId.toLowerCase().includes(query.toLowerCase())
        ) &&
        new Set(page.targets.map((item) => item.userId)).size === page.targets.length
    );
    return page;
  }
  async list({ unreadOnly, beforeId, limit = 20 }: Filter = {}): Promise<ResearchNotificationPage> {
    const requested = this.online();
    check(positive(limit) && limit <= 50 && (beforeId === undefined || positive(beforeId)));
    const page = await this.request(() =>
      this.rpc.listLiveNotifications({
        docId: this.session.docId,
        limit,
        ...(beforeId !== undefined && { beforeId }),
        ...(unreadOnly !== undefined && { unreadOnly }),
      })
    );
    // An inbox entry addresses an immutable message, independent of local unsaved edits.
    const current = this.online();
    check(
      page &&
        page.docId === this.session.docId &&
        Number.isSafeInteger(page.headRevision) &&
        page.headRevision >= (requested.revision ?? 0) &&
        (page.headRevision !== requested.revision || requested.hash === page.headHash) &&
        (page.headRevision !== current.revision || current.hash === page.headHash) &&
        typeof page.headHash === 'string' &&
        /^[0-9a-f]{64}$/.test(page.headHash) &&
        typeof page.more === 'boolean'
    );
    check(
      Array.isArray(page.notifications) &&
        page.notifications.length <= limit &&
        (!page.more || page.notifications.length > 0)
    );
    let prev = beforeId ?? Infinity;
    for (const item of page.notifications) {
      check(
        item &&
          positive(item.id) &&
          item.id < prev &&
          positive(item.threadId) &&
          positive(item.version) &&
          time(item.createdAt) &&
          (item.kind === 'mention' || (item.kind === 'reply' && item.version > 1)) &&
          typeof item.read === 'boolean' &&
          (!unreadOnly || !item.read) &&
          text(item.body, 4000) &&
          typeof item.author === 'string'
      );
      prev = item.id;
    }
    return page;
  }
  private online() {
    const state = this.session.getSnapshot();
    check(state.status === 'ready' && state.connection !== 'disconnected' && state.connection !== 'connecting');
    return state;
  }
  async markRead(id: number) {
    this.online();
    check(positive(id));
    const result = await this.request(() => this.rpc.markLiveNotificationRead({ docId: this.session.docId, id }));
    check(result && typeof result.success === 'boolean');
    this.invalidate();
    return result;
  }
}
