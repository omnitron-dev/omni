import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { Errors } from '@omnitron-dev/titan/errors';
import { NETRON_EVENT_PEER_DISCONNECT, RemotePeer, type Netron } from '@omnitron-dev/titan/netron';
import { hasPermission, type AuthContext } from '@omnitron-dev/titan/netron/auth';
import type {
  LiveEditActor, LiveEditNotice, LiveEditSignal, LiveEditSubscription, LiveSelectionPeer,
  LiveSelectionResult, LiveSelectionUpdate, LumenEditableDocument,
} from '../types.js';
import type { LiveEditService } from './live-edit.service.js';
import { InboxSubscriptions } from './inbox-subscriptions.js';
import { OverviewSubscriptions, type OverviewRead } from './overview-subscriptions.js';
import type { AccessFilterService } from '../access/access-filter.service.js';
import { DIGEST, sha256 } from './channels.js';
import { parseSelection, sameVersion, SelectionIndex, type Version } from './selection.js';
import { MAX_SELECTIONS, type SelectionBridge } from './selection-bridge.js';

export const LIVE_EDIT_TASK = 'lumen:live-edit';
const MAX_PER_PEER = 16;

// Scoped to one document invalidation, never shared across commits. Only
// document projection is role-based. Each peer still revalidates its session.
type Projections = Map<string, Promise<SelectionIndex | null>>;
const REVIEW_METHOD = {
  discussions: 'listLiveDiscussions', suggestions: 'listLiveSuggestions', notifications: 'listLiveNotifications',
  workflow: 'getLiveWorkflow',
} as const;
type ReviewSignal = keyof typeof REVIEW_METHOD;

interface Room {
  document: string;
  members: Set<Subscription>;
  selections: Map<Subscription, LiveSelectionPeer>;
  index?: SelectionIndex;
  checking?: Promise<Version | null>;
  scheduled?: NodeJS.Timeout;
  broadcasting?: boolean;
  changed?: boolean;
  share?: boolean;
}

interface Subscription extends LiveEditSubscription {
  peer: RemotePeer;
  authority: AuthContext;
  author: string;
  docId: string;
  document: string;
  busy: boolean;
  pending?: Projections;
  reviews: Map<ReviewSignal, Projections>;
  expiry?: NodeJS.Timeout;
  expiresAt?: number;
  id: string;
  room: Room;
  admitted?: { index: SelectionIndex; roles: string };
  admission?: PromiseWithResolvers<void>;
  sequence: number;
  seen?: boolean;
  sending?: boolean;
  needed?: boolean;
}

function validId(id: unknown): id is string {
  return typeof id === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(id);
}

/** Only authorized Netron peers receive snapshots. A trusted server bridge
 * may relay positions separately from edit and revocation signals. */
export class LiveEditSubscriptions {
  private readonly inbox: InboxSubscriptions;
  private readonly overview: OverviewSubscriptions;
  private readonly readBatches = new Set<string>();
  private readonly routeReceipts = new Set<string>();
  private readonly peers = new Map<RemotePeer, Map<string, Subscription>>();
  private readonly rooms = new Map<string, Room>();
  private count = 0;
  private disposed = false;
  private available = true;
  private readonly stop: () => void;
  private readonly bridge?: SelectionBridge;
  // RemotePeer.getAuthContext() pins the incoming identity inside an RPC.
  // A delivery must examine the live recipient, outside the writer's frame.
  private readonly detached = AsyncLocalStorage.snapshot();

  constructor(
    private readonly netron: Netron, live: LiveEditService,
    private readonly read: (path: string, roles: readonly string[]) => Promise<LumenEditableDocument | null>,
    private readonly version: (path: string) => Promise<Version | null>,
    hostFilter?: AccessFilterService,
  ) {
    this.inbox = new InboxSubscriptions(netron, live);
    this.overview = new OverviewSubscriptions(netron, live, hostFilter);
    this.stop = live.observeLiveEdits(signal => this.detached(() => this.signal(signal)), available => {
      this.available = available;
      if (!available) this.closeAll();
    });
    this.bridge = live.connectSelections({
      refresh: document => this.detached(() => {
        const room = this.rooms.get(document);
        if (!room?.selections.size) return;
        room.share = true;
        this.schedule(room);
      }),
      changed: document => this.detached(() => {
        const room = this.rooms.get(document);
        if (room) this.notify(room);
      }),
    });
    netron.on(NETRON_EVENT_PEER_DISCONNECT, this.disconnected);
  }

  private readonly disconnected = (event: { peerId: string }) => {
    this.inbox.disconnect(event.peerId);
    this.overview.disconnect(event.peerId);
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
    this.bridge?.dispose();
    this.closeAll();
  }

  private closeAll(): void {
    this.detached(() => {
      this.inbox.close();
      this.overview.close();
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

  private subscriptionId(input: LiveEditSubscription) {
    if (!input || typeof input !== 'object' || Array.isArray(input) || !Object.hasOwn(input, 'subscriptionId') ||
      Object.keys(input).length !== 1 || !validId(input.subscriptionId))
      throw Errors.badRequest('Expected a subscription ID');
    return input.subscriptionId;
  }

  async subscribeOverview(peerId: string | undefined, userId: string, input: LiveEditSubscription) {
    if (!this.available) throw Errors.unavailable('Review notifications unavailable');
    return this.overview.subscribe(this.connection(peerId), userId, this.subscriptionId(input));
  }

  unsubscribeOverview(peerId: string | undefined, userId: string, input: LiveEditSubscription) {
    this.overview.unsubscribe(this.connection(peerId), userId, this.subscriptionId(input));
  }

  observeOverview(peerId: string | undefined, userId: string, id: string | undefined, read: OverviewRead) {
    if (!validId(id)) throw Errors.badRequest('Invalid subscription ID');
    return this.overview.observe(this.connection(peerId), userId, id, read);
  }

  async subscribeInbox(peerId: string | undefined, userId: string, input: LiveEditSubscription) {
    if (!this.available) throw Errors.unavailable('Inbox notifications unavailable');
    return this.inbox.subscribe(this.connection(peerId), userId, this.subscriptionId(input));
  }

  unsubscribeInbox(peerId: string | undefined, userId: string, input: LiveEditSubscription) {
    this.inbox.unsubscribe(this.connection(peerId), userId, this.subscriptionId(input));
  }

  observeInbox(peerId: string, userId: string) {
    return this.inbox.observe(peerId, userId);
  }

  async subscribe(
    peerId: string | undefined, userId: string, { docId, subscriptionId }: LiveEditSubscription & { docId: string },
  ): Promise<LiveEditSubscription> {
    if (!this.available) throw Errors.unavailable('Live edit notifications are unavailable');
    if (!validId(subscriptionId)) throw Errors.badRequest('Invalid subscription ID');
    const peer = this.connection(peerId);
    const authority = this.detached(() => peer.getAuthContext());
    if (!authority || authority.userId !== userId) throw Errors.unauthorized('Lumen subscription identity changed');
    const entries = this.peers.get(peer) ?? new Map<string, Subscription>();
    if (entries.has(subscriptionId)) throw Errors.conflict('This connection already uses that subscription ID');
    if (entries.size >= MAX_PER_PEER || this.count >= MAX_SELECTIONS) throw Errors.tooManyRequests(1);
    const document = sha256(docId);
    const room: Room = this.rooms.get(document) ?? { document, members: new Set(), selections: new Map() };
    const sub: Subscription = {
      peer, authority, author: sha256(userId), docId, document, subscriptionId, busy: true,
      room, id: randomUUID(), sequence: 0, reviews: new Map(),
    };
    // Install before the first await. Commits during admission coalesce into
    // one pending wake-up. The client reads its cursor again after the ACK.
    entries.set(subscriptionId, sub);
    this.peers.set(peer, entries);
    room.members.add(sub);
    this.rooms.set(document, room);
    this.count++;
    try {
      await this.check(sub);
      if (!this.active(sub)) throw Errors.forbidden('Live edit subscription ended during admission');
      sub.busy = false;
      if (sub.pending || sub.reviews.size) this.detached(() => void this.drain(sub, true));
      else this.newView(sub);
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

  async update(peerId: string | undefined, actor: LiveEditActor, input: LiveSelectionUpdate): Promise<LiveSelectionResult> {
    const selection = parseSelection(input);
    if (!validId(input.subscriptionId)) throw Errors.badRequest('Invalid subscription ID');
    const sub = this.peers.get(this.connection(peerId))?.get(input.subscriptionId);
    if (!sub || sub.authority.userId !== actor.userId)
      throw Errors.forbidden('Selection requires an active subscription');
    this.requireConnected(sub);
    const sequence = ++sub.sequence;
    // A save ACK can precede completion of the post-commit access check.
    // Join that admission without waiting on the client's changed-task ACK.
    if (!sub.admitted) await (sub.admission ??= Promise.withResolvers<void>()).promise;
    this.requireConnected(sub);
    const { room, admitted } = sub;
    if (!admitted || admitted.index !== room.index) return { success: false, conflict: true };
    if (admitted.roles !== JSON.stringify(actor.roles)) {
      try { await this.check(sub); }
      catch (error) { this.fail(sub, error); throw error; }
    }
    if (!selection) {
      if (sequence === sub.sequence) this.clear(sub);
      return { success: true };
    }
    // A client may already have synchronized a newer commit from another
    // writer. Check the actual head even when the local admission is stale.
    const matches = sameVersion(admitted.index, selection);
    if (matches) admitted.index.validate(selection);
    // Share one metadata read across a burst. A delayed response must never
    // resurrect a cursor after blur, disconnect, revocation or a newer move.
    const current = await this.current(sub);
    this.requireConnected(sub);
    if (room.index !== admitted.index) return { success: false, conflict: true };
    if (!sameVersion(admitted.index, current)) {
      this.invalidate(sub.document);
      return { success: false, conflict: true };
    }
    if (!matches) return { success: false, conflict: true };
    const previous = room.selections.get(sub);
    if (sequence === sub.sequence && (previous?.anchor !== selection.anchor || previous.head !== selection.head)) {
      room.selections.set(sub, { id: sub.id, ...selection });
      this.notify(room, sub.author);
    }
    return { success: true };
  }

  private current(sub: Subscription): Promise<Version | null> {
    const room = sub.room;
    if (!room.checking) {
      const pending = delay(12).then(() => this.version(sub.docId)).finally(() => {
        if (room.checking === pending) room.checking = undefined;
      });
      room.checking = pending;
    }
    return room.checking;
  }

  private active(sub: Subscription) {
    return this.peers.get(sub.peer)?.get(sub.subscriptionId) === sub;
  }

  private connected(sub: Subscription) {
    return this.netron.peers.get(sub.peer.id) === sub.peer && this.detached(() => sub.peer.getAuthContext()) === sub.authority;
  }

  private requireConnected(sub: Subscription): void {
    if (this.active(sub) && this.connected(sub)) return;
    this.remove(sub);
    throw Errors.forbidden('Live edit access ended');
  }

  private remove(sub: Subscription, type?: 'denied' | 'closed'): void {
    if (!this.active(sub)) return;
    sub.admission?.resolve();
    const entries = this.peers.get(sub.peer)!;
    entries.delete(sub.subscriptionId);
    if (!entries.size) this.peers.delete(sub.peer);
    sub.room.members.delete(sub);
    if (!sub.room.members.size) {
      clearTimeout(sub.room.scheduled);
      this.bridge?.leave(sub.document);
      this.rooms.delete(sub.document);
    }
    this.clear(sub);
    this.count--;
    clearTimeout(sub.expiry);
    if (type && this.connected(sub))
      void this.send(sub, type).catch(() => undefined);
  }

  private send(sub: Subscription, type: 'changed' | ReviewSignal | 'closed' | 'denied'): Promise<unknown> {
    return sub.peer.runTask(LIVE_EDIT_TASK, { subscriptionId: sub.subscriptionId, type } satisfies LiveEditNotice);
  }

  private expire(sub: Subscription, at: number): void {
    if (sub.expiry && at === sub.expiresAt && at > Date.now()) return;
    clearTimeout(sub.expiry);
    if (!this.active(sub)) return;
    sub.expiresAt = at;
    const remaining = at - Date.now();
    if (!(remaining > 0)) this.remove(sub, 'denied');
    else sub.expiry = setTimeout(() => {
      sub.expiry = undefined;
      this.expire(sub, at);
    }, Math.min(remaining, 2_147_483_647)).unref();
  }

  private async index(sub: Subscription, roles: readonly string[]): Promise<SelectionIndex | null> {
    const doc = await this.read(sub.docId, roles);
    if (!doc) return null;
    return sub.room.index && sameVersion(doc, sub.room.index) ? sub.room.index : new SelectionIndex(doc);
  }

  private async check(sub: Subscription, projections?: Projections, presence = false): Promise<AuthContext | undefined> {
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
    if (sub.room.selections.has(sub) && acl && !acl.canAccessMethod('Lumen', 'updateLiveSelection', auth)) this.clear(sub);
    const key = JSON.stringify(auth.roles);
    if (presence && sub.admitted?.roles === key && sub.admitted.index === sub.room.index) return auth;
    const allowed = projections?.get(key) ?? this.index(sub, auth.roles);
    projections?.set(key, allowed);
    const index = await allowed;
    if (!index) throw Errors.notFound('Document');
    if (!this.active(sub) || !this.connected(sub) || expires <= Date.now())
      throw Errors.unauthorized('Live edit subscription changed');
    if (sub.pending) return undefined;
    if (sub.room.index && !sameVersion(sub.room.index, index)) {
      this.invalidate(sub.document);
      return undefined;
    }
    sub.admitted = { index: sub.room.index ??= index, roles: key };
    this.bridge?.join(sub.document, sub.admitted.index);
    sub.admission?.resolve();
    sub.admission = undefined;
    return auth;
  }

  private signal(signal: LiveEditSignal): void {
    if (signal.type === 'routes') {
      // A catalogue addition affects all drafts, including other documents
      // open on peer instances. Re-authorize via the usual workflow drain.
      if (typeof signal.receipt !== 'string' || !DIGEST.test(signal.receipt) || this.routeReceipts.has(signal.receipt)) return;
      this.routeReceipts.add(signal.receipt);
      if (this.routeReceipts.size > 32) this.routeReceipts.delete(this.routeReceipts.values().next().value!);
      for (const document of this.rooms.keys()) this.review(document, 'workflow');
      return;
    }
    if (signal.type === 'inbox-read') {
      // A subscriber/bridge can replay the same committed batch. Receipts
      // are monotonic and scoped to this principal for the entire corpus.
      const key = sha256(signal.author + signal.items.map(item => item.receipt).sort().join(''));
      if (this.readBatches.has(key)) return;
      this.readBatches.add(key);
      if (this.readBatches.size > 1024) this.readBatches.delete(this.readBatches.values().next().value!);
      this.inbox.signal(signal);
      const rooms = new Set(signal.items.filter(item => item.discussion).map(item => item.document));
      for (const room of rooms) this.review(room, 'notifications', signal.author);
      return;
    }
    this.inbox.signal(signal);
    this.overview.signal(signal);
    if (signal.type === 'changed') {
      this.invalidate(signal.document);
      return;
    }
    if (signal.type === 'discussions' || signal.type === 'suggestions' || signal.type === 'notifications' || signal.type === 'workflow') {
      this.review(signal.document, signal.type, signal.type === 'notifications' ? signal.author : undefined);
      return;
    }
    if (signal.type !== 'denied') return;
    this.bridge?.revoke(signal.author, signal.document);
    for (const entries of this.peers.values()) for (const sub of entries.values()) {
      if (sub.author === signal.author && (signal.document === undefined || signal.document === sub.document))
        this.remove(sub, 'denied');
    }
  }

  private review(document: string, type: ReviewSignal, recipient?: string): void {
    const projections: Projections = new Map();
    for (const sub of this.rooms.get(document)?.members ?? []) {
      if (recipient !== undefined && recipient !== sub.author) continue;
      sub.reviews.set(type, projections);
      if (!sub.busy) void this.drain(sub);
    }
  }

  private invalidate(document: string): void {
    const room = this.rooms.get(document);
    if (!room) return;
    this.bridge?.leave(document);
    room.share = false;
    room.index = undefined;
    room.checking = undefined;
    room.selections.clear();
    const projections: Projections = new Map();
    for (const sub of room.members) {
      sub.admitted = undefined;
      sub.sequence++;
      sub.pending = projections;
      for (const type of sub.reviews.keys()) sub.reviews.set(type, projections);
      if (!sub.busy) void this.drain(sub);
    }
  }

  private fail(sub: Subscription, error: unknown): void {
    const code = (error as { code?: number })?.code;
    this.remove(sub, code === 401 || code === 403 ? 'denied' : 'closed');
  }

  /** One outstanding task. Coalesce each kind of review separately so
   * that a reply cannot suppress a suggestion or clear text selections. */
  private async drain(sub: Subscription, initial = false): Promise<void> {
    sub.busy = true;
    let refreshSelections = initial;
    try {
      while (this.active(sub) && (sub.pending || sub.reviews.size)) {
        const type = sub.pending ? 'changed' : sub.reviews.keys().next().value!;
        const projections = type === 'changed' ? sub.pending : sub.reviews.get(type);
        if (type === 'changed') { sub.pending = undefined; refreshSelections = true; }
        else sub.reviews.delete(type);
        const auth = await this.check(sub, projections);
        if (type !== 'changed' && sub.pending) sub.reviews.set(type, sub.pending);
        if (sub.pending) continue; // Recheck a newer head before signaling.
        const acl = this.netron.authorizationManager;
        if (type !== 'changed' && (!auth || (acl && !acl.canAccessMethod('Lumen', REVIEW_METHOD[type], auth)))) continue;
        if (this.active(sub) && this.connected(sub)) await this.send(sub, type);
        else this.remove(sub);
      }
    } catch (error) { this.fail(sub, error); }
    finally {
      sub.busy = false;
      if (this.active(sub)) {
        if (refreshSelections) this.newView(sub);
        else if (sub.needed) this.schedule(sub.room);
      }
    }
  }

  private clear(sub: Subscription): void {
    if (sub.room.selections.delete(sub)) this.notify(sub.room, sub.author);
  }

  private newView(sub: Subscription): void {
    if (sub.seen || sub.room.selections.size || this.bridge?.remote(sub.document).length) {
      sub.needed = true;
      this.schedule(sub.room);
    }
  }

  private notify(room: Room, author?: string): void {
    if (this.bridge && author) room.share = true;
    let needed = false;
    for (const sub of room.members) if (sub.author !== author) {
      sub.needed = true;
      needed = true;
    }
    if (needed || room.share) this.schedule(room);
  }

  /** A one-shot flush on a change. An idle room has no refresh timer. */
  private schedule(room: Room): void {
    if (this.disposed || !room.members.size) return;
    if (room.broadcasting) { room.changed = true; return; }
    room.scheduled ??= this.detached(() => setTimeout(() => void this.broadcast(room), 25).unref());
  }

  private async broadcast(room: Room): Promise<void> {
    room.scheduled = undefined;
    const index = room.index;
    if (!index || this.disposed) return;
    room.broadcasting = true;
    room.changed = false;
    const share = room.share;
    room.share = false;
    try {
      const projections: Projections = new Map();
      const members = [...room.members].filter(sub => sub.admitted?.index === index && (sub.needed || room.selections.has(sub)));
      // Reserve this batch before awaiting auth. New movements mark another
      // batch without starving recipients when validation is slower than input.
      const recipients = new Set(members.filter(sub => sub.needed && !sub.sending && !sub.busy));
      for (const sub of recipients) sub.needed = false;
      // Revalidate senders and recipients once per batch. Authorization can
      // change independently of the cursor coordinates or document revision.
      await Promise.all(members.map(async sub => {
        try { await this.check(sub, projections, true); }
        catch (error) { this.fail(sub, error); }
      }));
      if (this.disposed || index !== room.index) return;
      const current = members.filter(sub => this.active(sub) && this.connected(sub) && sub.admitted?.index === index);
      const selected = current.flatMap(sub => {
        const selection = room.selections.get(sub);
        return selection ? [{ author: sub.author, selection }] : [];
      });
      if (share) this.bridge?.publish(room.document, [...selected]);
      if (this.bridge && recipients.size) {
        const ids = new Set(selected.map(mark => mark.selection.id));
        for (const entry of this.bridge.remote(room.document)) {
          if (ids.has(entry.selection.id)) continue;
          ids.add(entry.selection.id);
          selected.push(entry);
        }
      }
      for (const sub of current) {
        if (!recipients.has(sub)) continue;
        const peers = selected.flatMap(other => other.author !== sub.author ? [other.selection] : []).slice(0, MAX_SELECTIONS);
        if (!peers.length && !sub.seen) continue;
        sub.seen = !!peers.length;
        sub.sending = true;
        // Never queue snapshots behind a slow client. Recompute the newest
        // complete view after its acknowledgement, independently of others.
        void sub.peer.runTask(LIVE_EDIT_TASK, {
          subscriptionId: sub.subscriptionId, type: 'presence', peers,
        } satisfies LiveEditNotice).catch(error => this.fail(sub, error)).finally(() => {
          sub.sending = false;
          if (sub.needed && this.active(sub)) this.schedule(room);
        });
      }
    } finally {
      room.broadcasting = false;
      if (room.changed) this.schedule(room);
    }
  }
}
