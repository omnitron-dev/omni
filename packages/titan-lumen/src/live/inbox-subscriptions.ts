import { AsyncLocalStorage } from 'node:async_hooks';
import { Errors } from '@omnitron-dev/titan/errors';
import type { Netron, RemotePeer } from '@omnitron-dev/titan/netron';
import { hasPermission, type AuthContext } from '@omnitron-dev/titan/netron/auth';
import type { LiveEditSignal, LiveInboxItem, LiveInboxNotice } from '../types.js';
import type { LiveEditService } from './live-edit.service.js';
import { sha256 } from './channels.js';
import { itemReceipt, type ReadSignal } from './inbox-receipts.js';

export const LIVE_INBOX_TASK = 'lumen:live-inbox';
const MAX_SUBSCRIPTIONS = 1024;
const MAX_PENDING = 128;
const MAX_TRACKED = 1024;
const MAX_RECEIPTS = 4096;
type ReadChecks = Map<string, Promise<boolean>>;

interface View {
  peer: RemotePeer;
  authority: AuthContext;
  recipient: string;
  subscriptionId: string;
  busy: boolean;
  pending: Set<string>;
  reads: Map<ReadSignal, ReadChecks>;
  watched: Set<string>;
  displayed: Map<string, string>;
  assigned: Set<string>;
  refresh: boolean;
  expiresAt?: number;
  expiry?: NodeJS.Timeout;
}

/** Private event stream for a principal, independent of open editor rooms.
 * The existing subscription owner supplies its one bus connection and
 * lifecycle signals. A peer can only observe its own authenticated account. */
export class InboxSubscriptions {
  private readonly views = new Set<View>();
  private readonly detached = AsyncLocalStorage.snapshot();
  private readonly changes = new Map<string, number>();
  private sequence = 0;
  private evicted = 0;

  constructor(private readonly netron: Netron, private readonly live: LiveEditService) {}

  async subscribe(peer: RemotePeer, userId: string, subscriptionId: string) {
    const authority = this.detached(() => peer.getAuthContext());
    if (!authority || authority.userId !== userId) throw Errors.unauthorized('Inbox subscription identity changed');
    const peers = [...this.views].filter(view => view.peer === peer);
    if (peers.some(view => view.subscriptionId === subscriptionId)) throw Errors.conflict('Duplicate inbox subscription ID');
    if (peers.length >= 4 || this.views.size >= MAX_SUBSCRIPTIONS) throw Errors.tooManyRequests(1);
    const view: View = {
      peer, authority, subscriptionId, recipient: sha256(userId),
      busy: true, pending: new Set(), reads: new Map(), watched: new Set(),
      displayed: new Map(), assigned: new Set(), refresh: false,
    };
    this.views.add(view);
    try {
      await this.check(view);
      this.requireCurrent(view);
      view.busy = false;
      if (view.pending.size || view.reads.size || view.refresh) this.detached(() => void this.drain(view));
      return { subscriptionId };
    } catch (error) {
      this.remove(view);
      throw error;
    }
  }

  unsubscribe(peer: RemotePeer, userId: string, subscriptionId: string) {
    for (const view of this.views) if (view.peer === peer && view.authority.userId === userId &&
      view.subscriptionId === subscriptionId) this.remove(view);
  }

  disconnect(peerId: string) {
    for (const view of this.views)
      if (view.peer.id === peerId && this.netron.peers.get(peerId) !== view.peer) this.remove(view);
  }

  close() {
    for (const view of this.views) this.remove(view, 'closed');
  }

  /** Bind a page to the original peer and capture the signal sequence
   * BEFORE taking the database snapshot. A change during the first read
   * must not leave a restricted document or an expired assignment on screen. */
  observe(peerId: string, userId: string) {
    const views = [...this.views].filter(view => view.peer.id === peerId &&
      view.authority.userId === userId && this.current(view));
    const start = this.sequence;
    return (items: readonly LiveInboxItem[]) => {
      if (!views.length) return true;
      for (const view of views) this.requireCurrent(view);
      const receipts = items.map(itemReceipt);
      if (this.evicted > start || receipts.some(({ document, receipt }, i) =>
        (this.changes.get(document) ?? 0) > start ||
        (!items[i]!.read && (this.changes.get(views[0]!.recipient + receipt) ?? 0) > start))) return false;
      for (const view of views) {
        for (const [i, { document, receipt }] of receipts.entries()) {
          const item = items[i]!;
          view.watched.add(document);
          if (item.kind === 'workflow' && item.stageLabel) view.assigned.add(document);
          if (item.read) view.displayed.delete(receipt);
          else view.displayed.set(receipt, document);
          if (view.watched.size > MAX_TRACKED || view.displayed.size > MAX_RECEIPTS) {
            this.remove(view, 'closed');
            break;
          }
        }
      }
      return true;
    };
  }

  private changed(document: string) {
    this.changes.delete(document);
    this.changes.set(document, ++this.sequence);
    if (this.changes.size > MAX_TRACKED) {
      const [oldest, sequence] = this.changes.entries().next().value!;
      this.evicted = sequence;
      this.changes.delete(oldest);
    }
  }

  signal(signal: LiveEditSignal) {
    if (!this.views.size) return;
    if (signal.type === 'changed' || signal.type === 'workflow') this.changed(signal.document);
    else if (signal.type === 'inbox-read') for (const item of signal.items) this.changed(signal.author + item.receipt);
    else if (signal.type !== 'notifications' && signal.type !== 'denied') return;
    const checks: ReadChecks = new Map();
    for (const view of this.views) {
      if (signal.type === 'changed') {
        // Drop the watch on refresh. Only a newly authorized list response
        // can re-arm it. Later writes to a now-inaccessible file stay silent.
        if (!view.watched.delete(signal.document)) continue;
        view.assigned.delete(signal.document);
        for (const [receipt, document] of view.displayed)
          if (document === signal.document) view.displayed.delete(receipt);
        view.refresh = true;
      } else if (signal.type === 'workflow') {
        if (!view.assigned.delete(signal.document)) continue;
        view.refresh = true;
      } else {
        if (!('author' in signal) || view.recipient !== signal.author) continue;
        if (signal.type === 'denied') { this.remove(view, 'denied'); continue; }
        if (signal.type === 'inbox-read') {
          // This device has already seen these exact rows. Like a document
          // invalidation, the only information it receives is "refresh".
          let displayed = false;
          for (const { receipt, document } of signal.items)
            if (view.displayed.get(receipt) === document) { view.displayed.delete(receipt); displayed = true; }
          if (displayed) view.refresh = true;
          else view.reads.set(signal, checks);
        } else view.pending.add(signal.document);
        if (view.pending.size + view.reads.size > MAX_PENDING) { this.remove(view, 'closed'); continue; }
      }
      if (!view.busy) void this.drain(view);
    }
  }

  private async drain(view: View) {
    view.busy = true;
    try {
      while (this.views.has(view) && (view.pending.size || view.reads.size || view.refresh)) {
        const auth = await this.check(view);
        const reads = [...view.reads];
        view.reads.clear();
        const documents = [...view.pending];
        view.pending.clear();
        let deliver = view.refresh;
        view.refresh = false;
        for (const [batch, checks] of reads) {
          if (deliver) break;
          const key = JSON.stringify(auth.roles);
          let match = checks.get(key);
          if (!match) {
            match = this.live.canReceiveInboxRead(batch.items, { userId: auth.userId, roles: auth.roles });
            checks.set(key, match);
          }
          deliver = await match;
          this.requireCurrent(view);
        }
        for (const document of documents) {
          if (deliver) break;
          deliver = await this.live.canReceiveInbox(document, { userId: auth.userId, roles: auth.roles });
          this.requireCurrent(view);
        }
        if (!deliver) continue;
        // No document name, message, account, count or event ID on the wire.
        this.requireCurrent(view);
        await this.send(view, 'notifications');
      }
    } catch (error) {
      const code = (error as { code?: number })?.code;
      this.remove(view, code === 401 || code === 403 ? 'denied' : 'closed');
    } finally { view.busy = false; }
  }

  private current(view: View) {
    return this.views.has(view) && this.netron.peers.get(view.peer.id) === view.peer &&
      this.detached(() => view.peer.getAuthContext()) === view.authority;
  }

  private requireCurrent(view: View) {
    if (!this.current(view) || (view.expiresAt ?? Infinity) <= Date.now())
      throw Errors.unauthorized('Inbox subscription ended');
  }

  private async check(view: View) {
    this.requireCurrent(view);
    const manager = this.netron.authenticationManager;
    if (!manager) throw Errors.unauthorized('Inbox authority unavailable');
    const auth = await manager.revalidateContext(view.authority);
    this.requireCurrent(view);
    const acl = this.netron.authorizationManager;
    if (auth.userId !== view.authority.userId || !hasPermission(auth.permissions, 'lumen.documents.write') ||
      !this.live.canReadWorkflow(auth.roles) ||
      (acl && (!acl.canAccessMethod('Lumen', 'subscribeLiveInbox', auth) || !acl.canAccessMethod('Lumen', 'listLiveInbox', auth))))
      throw Errors.forbidden('Inbox access ended');
    const expires = Math.min(auth.token?.expiresAt?.getTime() ?? Infinity, view.authority.token?.expiresAt?.getTime() ?? Infinity);
    if (expires !== Infinity && expires !== view.expiresAt) {
      view.expiresAt = expires;
      this.requireCurrent(view);
      this.expire(view);
    }
    return auth;
  }

  private expire(view: View) {
    clearTimeout(view.expiry);
    const duration = view.expiresAt! - Date.now();
    if (!(duration > 0)) this.remove(view, 'denied');
    else view.expiry = setTimeout(() => this.expire(view), Math.min(duration, 2_147_483_647)).unref();
  }

  private remove(view: View, type?: 'closed' | 'denied') {
    const notify = type && this.current(view);
    if (!this.views.delete(view)) return;
    clearTimeout(view.expiry);
    view.pending.clear();
    view.reads.clear();
    view.watched.clear();
    view.assigned.clear();
    view.displayed.clear();
    if (type && notify) this.detached(() => void this.send(view, type).catch(() => {}));
  }

  private send(view: View, type: LiveInboxNotice['type']) {
    return view.peer.runTask(LIVE_INBOX_TASK, { subscriptionId: view.subscriptionId, type } satisfies LiveInboxNotice);
  }
}
