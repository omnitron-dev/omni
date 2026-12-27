import { AsyncLocalStorage } from 'node:async_hooks';
import { Errors } from '@omnitron-dev/titan/errors';
import { NETRON_EVENT_PEER_DISCONNECT, RemotePeer, type Netron } from '@omnitron-dev/titan/netron';
import { hasPermission, type AuthContext } from '@omnitron-dev/titan/netron/auth';
import type { LiveEditNotice, LiveEditSignal, LiveEditSubscription } from '../types.js';
import { sha256, type LiveEditService } from './live-edit.service.js';

export const LIVE_EDIT_TASK = 'lumen:live-edit';
const MAX_PER_PEER = 16;
const MAX_SUBSCRIPTIONS = 1024;

// Scoped to one document invalidation, never shared across commits. Only
// document projection is role-based. Each peer still revalidates its session.
type Projections = Map<string, Promise<boolean>>;

interface Subscription extends LiveEditSubscription {
  peer: RemotePeer;
  authority: AuthContext;
  author: string;
  docId: string;
  document: string;
  busy: boolean;
  pending?: Projections;
  expiry?: NodeJS.Timeout;
}

function validId(id: unknown): id is string {
  return typeof id === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(id);
}

/** Each push is a wake-up for the authorized cursor RPC. Never put the
 * document identifier, a revision or an edit on Netron's shared emitter. */
export class LiveEditSubscriptions {
  private readonly peers = new Map<RemotePeer, Map<string, Subscription>>();
  private count = 0;
  private disposed = false;
  private readonly stop: () => void;
  // RemotePeer.getAuthContext() pins the incoming identity inside an RPC.
  // A delivery must examine the live recipient, outside the writer's frame.
  private readonly detached = AsyncLocalStorage.snapshot();

  constructor(
    private readonly netron: Netron, live: LiveEditService,
    private readonly canRead: (path: string, roles: readonly string[]) => Promise<boolean>,
  ) {
    this.stop = live.observeLiveEdits(signal => this.detached(() => this.signal(signal)));
    netron.on(NETRON_EVENT_PEER_DISCONNECT, this.disconnected);
  }

  private readonly disconnected = (event: { peerId: string }) => {
    for (const [peer, entries] of this.peers) {
      if (peer.id === event.peerId && this.netron.peers.get(peer.id) !== peer)
        for (const sub of entries.values()) this.remove(sub);
    }
  };

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.netron.off(NETRON_EVENT_PEER_DISCONNECT, this.disconnected);
    this.stop();
    this.detached(() => {
      for (const entries of this.peers.values())
        for (const sub of entries.values()) this.remove(sub, 'closed');
    });
  }

  private connection(peerId: string | undefined): RemotePeer {
    if (this.disposed) throw Errors.unavailable('Lumen subscriptions are closed');
    const peer = peerId && this.netron.peers.get(peerId);
    if (!(peer instanceof RemotePeer) || peer.transportName !== 'websocket')
      throw Errors.badRequest('Live edit subscriptions require an authenticated Netron WebSocket');
    return peer;
  }

  async subscribe(
    peerId: string | undefined, userId: string, { docId, subscriptionId }: LiveEditSubscription & { docId: string },
  ): Promise<LiveEditSubscription> {
    if (!validId(subscriptionId)) throw Errors.badRequest('Invalid subscription ID');
    const peer = this.connection(peerId);
    const authority = this.detached(() => peer.getAuthContext());
    if (!authority || authority.userId !== userId) throw Errors.unauthorized('Lumen subscription identity changed');
    const entries = this.peers.get(peer) ?? new Map<string, Subscription>();
    if (entries.has(subscriptionId)) throw Errors.conflict('This connection already uses that subscription ID');
    if (entries.size >= MAX_PER_PEER || this.count >= MAX_SUBSCRIPTIONS) throw Errors.tooManyRequests(1);
    const sub: Subscription = {
      peer, authority, author: sha256(userId), docId, document: sha256(docId), subscriptionId,
      busy: true,
    };
    // Install before the first await. Commits during admission coalesce into
    // one pending wake-up. The client reads its cursor again after the ACK.
    entries.set(subscriptionId, sub);
    this.peers.set(peer, entries);
    this.count++;
    try {
      await this.check(sub);
      if (!this.active(sub)) throw Errors.forbidden('Live edit subscription ended during admission');
      sub.busy = false;
      if (sub.pending) this.detached(() => void this.drain(sub));
      return { subscriptionId };
    } catch (error) {
      this.remove(sub);
      throw error;
    }
  }

  unsubscribe(peerId: string | undefined, userId: string, subscriptionId: string): void {
    if (!validId(subscriptionId)) throw Errors.badRequest('Invalid subscription ID');
    const sub = this.peers.get(this.connection(peerId))?.get(subscriptionId);
    if (sub?.authority.userId === userId) this.remove(sub);
  }

  private active(sub: Subscription) {
    return this.peers.get(sub.peer)?.get(sub.subscriptionId) === sub;
  }

  private connected(sub: Subscription) {
    return this.netron.peers.get(sub.peer.id) === sub.peer && this.detached(() => sub.peer.getAuthContext()) === sub.authority;
  }

  private remove(sub: Subscription, type?: 'denied' | 'closed'): void {
    if (!this.active(sub)) return;
    const entries = this.peers.get(sub.peer)!;
    entries.delete(sub.subscriptionId);
    if (!entries.size) this.peers.delete(sub.peer);
    this.count--;
    clearTimeout(sub.expiry);
    if (type && this.connected(sub))
      void this.send(sub, type).catch(() => undefined);
  }

  private send(sub: Subscription, type: LiveEditNotice['type']): Promise<unknown> {
    return sub.peer.runTask(LIVE_EDIT_TASK, { subscriptionId: sub.subscriptionId, type } satisfies LiveEditNotice);
  }

  private expire(sub: Subscription, at: number): void {
    clearTimeout(sub.expiry);
    if (!this.active(sub)) return;
    const delay = at - Date.now();
    if (!(delay > 0)) this.remove(sub, 'denied');
    else sub.expiry = setTimeout(() => this.expire(sub, at), Math.min(delay, 2_147_483_647)).unref();
  }

  private async check(sub: Subscription, projections?: Projections): Promise<void> {
    const manager = this.netron.authenticationManager;
    if (!manager || !this.connected(sub)) throw Errors.unauthorized('No current subscription authority');
    const auth = await manager.revalidateContext(sub.authority);
    const acl = this.netron.authorizationManager;
    if (auth.userId !== sub.authority.userId || !hasPermission(auth.permissions, 'lumen.documents.write') ||
      (acl && (!acl.canAccessMethod('Lumen', 'subscribeLiveEdits', auth) || !acl.canAccessMethod('Lumen', 'readLiveEdits', auth))))
      throw Errors.forbidden('Live edit access ended');
    const expires = Math.min(auth.token?.expiresAt?.getTime() ?? Infinity, sub.authority.token?.expiresAt?.getTime() ?? Infinity);
    if (expires !== Infinity) this.expire(sub, expires);
    if (!this.active(sub) || !this.connected(sub)) throw Errors.unauthorized('Live edit subscription changed');
    const key = JSON.stringify(auth.roles);
    const allowed = projections?.get(key) ?? this.canRead(sub.docId, auth.roles);
    projections?.set(key, allowed);
    if (!await allowed) throw Errors.notFound('Document');
    if (!this.active(sub) || !this.connected(sub) || expires <= Date.now())
      throw Errors.unauthorized('Live edit subscription changed');
  }

  private signal(signal: LiveEditSignal): void {
    const projections: Projections = new Map();
    for (const entries of this.peers.values()) for (const sub of entries.values()) {
      if (signal.type === 'denied') {
        if (sub.author === signal.author && (signal.document === undefined || signal.document === sub.document))
          this.remove(sub, 'denied');
      } else if (signal.type === 'changed' && sub.document === signal.document) {
        sub.pending = projections;
        if (!sub.busy) void this.drain(sub);
      }
    }
  }

  /** At most one outstanding task and one pending wake-up per subscriber. */
  private async drain(sub: Subscription): Promise<void> {
    sub.busy = true;
    try {
      while (this.active(sub) && sub.pending) {
        const projections = sub.pending;
        sub.pending = undefined;
        await this.check(sub, projections);
        if (sub.pending) continue; // Recheck a newer head before signaling.
        if (this.active(sub) && this.connected(sub)) await this.send(sub, 'changed');
        else this.remove(sub);
      }
    } catch (error) {
      const code = (error as { code?: number })?.code;
      this.remove(sub, code === 401 || code === 403 ? 'denied' : 'closed');
    } finally { sub.busy = false; }
  }
}
