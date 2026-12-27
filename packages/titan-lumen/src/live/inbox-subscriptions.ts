import { AsyncLocalStorage } from 'node:async_hooks';
import { Errors } from '@omnitron-dev/titan/errors';
import type { Netron, RemotePeer } from '@omnitron-dev/titan/netron';
import { hasPermission, type AuthContext } from '@omnitron-dev/titan/netron/auth';
import type { LiveEditSignal, LiveInboxNotice } from '../types.js';
import type { LiveEditService } from './live-edit.service.js';
import { sha256 } from './channels.js';

export const LIVE_INBOX_TASK = 'lumen:live-inbox';
const MAX_SUBSCRIPTIONS = 1024;
const MAX_PENDING = 128;
const MAX_TRACKED = 1024;

interface View {
  peer: RemotePeer;
  authority: AuthContext;
  recipient: string;
  subscriptionId: string;
  busy: boolean;
  pending: Set<string>;
  watched: Set<string>;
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

  constructor(private readonly netron: Netron, private readonly live: LiveEditService) {}

  async subscribe(peer: RemotePeer, userId: string, subscriptionId: string) {
    const authority = this.detached(() => peer.getAuthContext());
    if (!authority || authority.userId !== userId) throw Errors.unauthorized('Inbox subscription identity changed');
    const peers = [...this.views].filter(view => view.peer === peer);
    if (peers.some(view => view.subscriptionId === subscriptionId)) throw Errors.conflict('Duplicate inbox subscription ID');
    if (peers.length >= 4 || this.views.size >= MAX_SUBSCRIPTIONS) throw Errors.tooManyRequests(1);
    const view: View = {
      peer, authority, subscriptionId, recipient: sha256(userId),
      busy: true, pending: new Set(), watched: new Set(), refresh: false,
    };
    this.views.add(view);
    try {
      await this.check(view);
      this.requireCurrent(view);
      view.busy = false;
      if (view.pending.size || view.refresh) this.detached(() => void this.drain(view));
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

  /** A later change to the access rules of a displayed document must also
   * remove it from the inbox, even when there is no new private delivery. */
  observe(peerId: string, userId: string, documents: readonly string[]) {
    for (const view of this.views) {
      if (view.peer.id !== peerId || view.authority.userId !== userId || !this.current(view)) continue;
      for (const path of documents) {
        view.watched.add(sha256(path));
        if (view.watched.size > MAX_TRACKED) { this.remove(view, 'closed'); break; }
      }
    }
  }

  signal(signal: LiveEditSignal) {
    if (signal.type !== 'notifications' && signal.type !== 'denied' && signal.type !== 'changed') return;
    for (const view of this.views) {
      if (signal.type === 'changed') {
        // Drop the watch on refresh. Only a newly authorized list response
        // can re-arm it. Later writes to a now-inaccessible file stay silent.
        if (!view.watched.delete(signal.document)) continue;
        view.refresh = true;
      } else {
        if (!('author' in signal) || view.recipient !== signal.author) continue;
        if (signal.type === 'denied') { this.remove(view, 'denied'); continue; }
        view.pending.add(signal.document);
        if (view.pending.size > MAX_PENDING) { this.remove(view, 'closed'); continue; }
      }
      if (!view.busy) void this.drain(view);
    }
  }

  private async drain(view: View) {
    view.busy = true;
    try {
      while (this.views.has(view) && (view.pending.size || view.refresh)) {
        const auth = await this.check(view);
        const documents = [...view.pending];
        view.pending.clear();
        let deliver = view.refresh;
        view.refresh = false;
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
    view.watched.clear();
    if (type && notify) this.detached(() => void this.send(view, type).catch(() => {}));
  }

  private send(view: View, type: LiveInboxNotice['type']) {
    return view.peer.runTask(LIVE_INBOX_TASK, { subscriptionId: view.subscriptionId, type } satisfies LiveInboxNotice);
  }
}
