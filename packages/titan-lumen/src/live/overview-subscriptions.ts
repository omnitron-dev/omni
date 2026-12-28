import { AsyncLocalStorage } from 'node:async_hooks';
import { Errors } from '@omnitron-dev/titan/errors';
import type { Netron, RemotePeer } from '@omnitron-dev/titan/netron';
import { hasPermission, type AuthContext } from '@omnitron-dev/titan/netron/auth';
import type { LiveEditSignal, LiveReviewOverview, LiveReviewOverviewNotice } from '../types.js';
import type { AccessFilterService } from '../access/access-filter.service.js';
import { DIGEST, sha256 } from './channels.js';
import type { LiveEditService } from './live-edit.service.js';

export const LIVE_REVIEW_OVERVIEW_TASK = 'lumen:review-overview';
const MAX_DOCUMENTS = 10_000;
const MAX_VIEWS = 128;
const MAX_TIMEOUT = 2_147_483_647;

export type OverviewRead = (
  visible: (hash: string, path: string, revision: number, version: number) => void,
  deadline: (dueAt: number) => void,
  signal: AbortSignal,
) => Promise<LiveReviewOverview>;

type Stamp = NonNullable<Awaited<ReturnType<LiveEditService['reviewOverviewStamp']>>>;

// A projection can be shared only for this specific invalidation and role set.
interface Change {
  checks: Map<string, Promise<Stamp | null>>;
  paths?: Promise<Map<string, string>>;
}
interface Observation {
  changed: Set<string>;
  cancel: AbortController;
}
interface View {
  peer: RemotePeer;
  authority: AuthContext;
  recipient: string;
  subscriptionId: string;
  roles: string[];
  busy: boolean;
  pending: Map<string, Change>;
  inFlight?: Map<string, Change>;
  revoked: Set<string>;
  visible: Map<string, Stamp>;
  reading?: Observation;
  scheduled?: NodeJS.Timeout;
  dueAt?: number;
  deadline?: NodeJS.Timeout;
  expiresAt?: number;
  expiry?: NodeJS.Timeout;
}

/** The report and its deadline belong to one publisher's view, independently
 * of open document rooms and other report filters on the same connection. */
export class OverviewSubscriptions {
  private readonly views = new Set<View>();
  private readonly paths = new Map<string, string>();
  private readonly detached = AsyncLocalStorage.snapshot();

  constructor(private readonly netron: Netron, private readonly live: LiveEditService,
    private readonly hostFilter?: AccessFilterService) {}

  private find(peer: RemotePeer, userId: string, subscriptionId: string) {
    return [...this.views].find(v => v.peer === peer && v.authority.userId === userId && v.subscriptionId === subscriptionId);
  }

  async subscribe(peer: RemotePeer, userId: string, subscriptionId: string) {
    const authority = this.detached(() => peer.getAuthContext());
    if (!authority || authority.userId !== userId) throw Errors.unauthorized('Report identity changed');
    const peers = [...this.views].filter(view => view.peer === peer);
    if (peers.some(view => view.subscriptionId === subscriptionId)) throw Errors.conflict('Duplicate report subscription ID');
    if (peers.length >= 4 || this.views.size >= MAX_VIEWS) throw Errors.tooManyRequests(1);
    const view: View = {
      peer, authority, subscriptionId, recipient: sha256(userId), roles: [...authority.roles],
      busy: true, pending: new Map(), visible: new Map(), revoked: new Set(),
    };
    // Install before admission so a commit during revalidation cannot be lost.
    this.views.add(view);
    try {
      await this.check(view);
      this.requireCurrent(view);
      view.busy = false;
      this.schedule(view);
      return { subscriptionId };
    } catch (error) {
      this.remove(view);
      throw error;
    }
  }

  unsubscribe(peer: RemotePeer, userId: string, id: string) {
    const view = this.find(peer, userId, id);
    if (view) this.remove(view);
  }

  disconnect(peerId: string) {
    for (const view of this.views) if (view.peer.id === peerId && !this.current(view)) this.remove(view);
  }

  close() {
    for (const view of this.views) this.remove(view, 'closed');
  }

  private remember(hash: string, path: string) {
    this.paths.set(hash, path);
    if (this.paths.size > MAX_DOCUMENTS) this.paths.delete(this.paths.keys().next().value!);
  }

  async observe(peer: RemotePeer, userId: string, id: string, read: OverviewRead) {
    const view = this.find(peer, userId, id);
    if (!view) throw Errors.forbidden('An active report subscription is required');
    if (view.reading) throw Errors.conflict('A read is in progress for this report');
    const capture: Observation = { changed: new Set(), cancel: new AbortController() };
    view.reading = capture;
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        await this.check(view);
        capture.changed.clear();
        const visible = new Map<string, Stamp>();
        let deadline: number | undefined;
        const report = await read((hash, path, revision, version) => {
          capture.cancel.signal.throwIfAborted();
          if (view.revoked.has(hash)) throw Errors.forbidden('Review access ended');
          if (visible.size >= MAX_DOCUMENTS) throw Errors.tooManyRequests(1);
          this.remember(hash, path);
          visible.set(hash, { revision, version });
        }, dueAt => { deadline = dueAt; }, capture.cancel.signal);
        // Delivery may lag the transaction. A duplicate signal or one the
        // snapshot already reflects must not force a second corpus read.
        const checked = new Map<string, Change>();
        for (const hash of [...capture.changed]) if (visible.has(hash)) {
          this.requireCurrent(view);
          const change = view.pending.get(hash)!;
          const path = this.paths.get(hash);
          const seen = visible.get(hash)!;
          const current = path && await this.project(view, path, change);
          if (current && current.revision === seen.revision && current.version === seen.version) checked.set(hash, change);
        }
        await this.check(view);
        this.requireCurrent(view);
        if ([...view.revoked].some(hash => visible.has(hash))) throw Errors.forbidden('Review access ended');
        if ([...capture.changed].some(hash => visible.has(hash) && checked.get(hash) !== view.pending.get(hash))) continue;
        view.visible = visible;
        this.deadline(view, deadline);
        return report;
      }
      throw Errors.conflict('Review state changed while reading the report');
    } catch (error) {
      const code = (error as { code?: number })?.code;
      if (code === 401 || code === 403) this.remove(view, 'denied');
      throw error;
    } finally {
      view.reading = undefined;
      for (const hash of view.revoked) if (!view.pending.has(hash) && !view.inFlight?.has(hash)) view.revoked.delete(hash);
      this.schedule(view);
    }
  }

  signal(signal: LiveEditSignal) {
    if (!this.views.size) return;
    if (signal.type === 'denied') {
      for (const view of this.views) if (view.recipient === signal.author) {
        if (!signal.document || view.visible.has(signal.document)) this.remove(view, 'denied');
        else if (view.reading || view.pending.has(signal.document) || view.inFlight?.has(signal.document)) {
          view.revoked.add(signal.document);
          if (view.revoked.size > MAX_DOCUMENTS) this.remove(view, 'closed');
        }
      }
      return;
    }
    // A first discussion or suggestion can claim a file and add it to the
    // denominator. Later comments on an existing document are immaterial.
    const claim = signal.type === 'discussions' || signal.type === 'suggestions';
    if (!claim && signal.type !== 'changed' && signal.type !== 'workflow') return;
    const { document } = signal;
    if (!document || !DIGEST.test(document)) return;
    const change: Change = { checks: new Map() };
    for (const view of this.views) {
      if (claim && view.visible.has(document)) continue;
      view.pending.set(document, change);
      view.reading?.changed.add(document);
      if (view.pending.size > MAX_DOCUMENTS) this.remove(view, 'closed');
      else this.schedule(view);
    }
  }

  private deadline(view: View, dueAt?: number) {
    clearTimeout(view.deadline);
    view.dueAt = dueAt;
    if (dueAt === undefined) return;
    // A decision at exactly dueAt is on time. Wake only for the first
    // overdue millisecond. Long delays are split to respect Node's limit.
    const remaining = dueAt + 1 - Date.now();
    if (remaining <= 0) this.schedule(view);
    else view.deadline = this.detached(() => setTimeout(() =>
      this.deadline(view, dueAt), Math.min(remaining, MAX_TIMEOUT)).unref());
  }

  private schedule(view: View) {
    if (view.busy || view.reading || view.scheduled || !this.views.has(view) ||
      (!view.pending.size && (view.dueAt ?? Infinity) >= Date.now())) return;
    view.scheduled = this.detached(() => setTimeout(() => void this.drain(view), 25).unref());
  }

  private project(view: View, path: string, change: Change) {
    const key = JSON.stringify(view.roles);
    const promise = change.checks.get(key) ?? this.live.reviewOverviewStamp(path, view.roles, this.hostFilter);
    change.checks.set(key, promise);
    return promise;
  }

  // Unknown paths (including first claims) share one path-only scan across
  // all connected publishers. The digest never needs to be reversed by SQL.
  private resolvePaths(batch: Map<string, Change>) {
    const missing = new Set<string>();
    for (const [hash, change] of batch) if (!change.paths && !this.paths.has(hash)) missing.add(hash);
    if (!missing.size) return undefined;
    const found = new Map<string, string>();
    const lookup = this.live.findReviewPaths(missing, (hash, path) => {
      this.remember(hash, path);
      if (missing.delete(hash)) found.set(hash, path);
    }).then(() => found);
    for (const hash of missing) batch.get(hash)!.paths = lookup;
    return lookup;
  }

  private async drain(view: View) {
    view.scheduled = undefined;
    if (view.reading) return;
    view.busy = true;
    try {
      await this.check(view);
      if (view.reading) return;
      const batch = view.inFlight = view.pending;
      view.pending = new Map();
      await this.resolvePaths(batch);
      this.requireCurrent(view);
      const versions = new Map<string, Stamp | null>();
      for (const [hash, change] of batch) {
        if (view.pending.has(hash)) continue;
        const path = this.paths.get(hash) ?? (await change.paths)?.get(hash);
        versions.set(hash, path ? await this.project(view, path, change) : null);
        this.requireCurrent(view);
      }
      await this.check(view);
      this.requireCurrent(view);
      if (view.reading) {
        for (const [hash, change] of batch) if (!view.pending.has(hash)) view.pending.set(hash, change);
        return;
      }
      let refresh = (view.dueAt ?? Infinity) < Date.now();
      if (refresh) this.deadline(view);
      for (const [hash, stamp] of versions) {
        if (view.pending.has(hash)) continue;
        if (view.revoked.delete(hash) && stamp !== null) throw Errors.forbidden('Review access ended');
        if (stamp === null) {
          // Invalidate the former contribution once. Later activity in a
          // document hidden from this publisher causes no task.
          if (view.visible.delete(hash)) refresh = true;
        } else {
          // A plain autosave has passed the same current-head access check.
          // Submitted revisions are immutable. Only membership or a change
          // in workflow version can change this document's contribution.
          if (view.visible.get(hash)?.version !== stamp.version) refresh = true;
          view.visible.set(hash, stamp);
        }
      }
      if (view.visible.size > MAX_DOCUMENTS) this.remove(view, 'closed');
      else if (refresh) await this.send(view, 'overview');
    } catch (error) {
      const code = (error as { code?: number })?.code;
      this.remove(view, code === 401 || code === 403 ? 'denied' : 'closed');
    } finally {
      view.inFlight = undefined;
      view.busy = false;
      this.schedule(view);
    }
  }

  private current(view: View) {
    return this.views.has(view) && this.netron.peers.get(view.peer.id) === view.peer &&
      this.detached(() => view.peer.getAuthContext()) === view.authority;
  }

  private requireCurrent(view: View) {
    if (!this.current(view) || (view.expiresAt ?? Infinity) <= Date.now())
      throw Errors.unauthorized('Report subscription ended');
  }

  private async check(view: View) {
    this.requireCurrent(view);
    const manager = this.netron.authenticationManager;
    if (!manager) throw Errors.unauthorized('Report authority unavailable');
    const auth = await manager.revalidateContext(view.authority);
    this.requireCurrent(view);
    const acl = this.netron.authorizationManager;
    if (auth.userId !== view.authority.userId || !hasPermission(auth.permissions, 'lumen.documents.write') ||
      !this.live.canReadReviewOverview(auth.roles) || JSON.stringify(view.roles) !== JSON.stringify(auth.roles) ||
      (acl && (!acl.canAccessMethod('Lumen', 'subscribeLiveReviewOverview', auth) ||
        !acl.canAccessMethod('Lumen', 'getLiveReviewOverview', auth))))
      throw Errors.forbidden('Report access ended');
    const expires = Math.min(auth.token?.expiresAt?.getTime() ?? Infinity, view.authority.token?.expiresAt?.getTime() ?? Infinity);
    if (expires !== Infinity && expires !== view.expiresAt) {
      view.expiresAt = expires;
      this.expire(view);
    }
  }

  private expire(view: View) {
    clearTimeout(view.expiry);
    const remaining = view.expiresAt! - Date.now();
    if (!(remaining > 0)) this.remove(view, 'denied');
    else view.expiry = this.detached(() => setTimeout(() => this.expire(view), Math.min(remaining, MAX_TIMEOUT)).unref());
  }

  private remove(view: View, type?: 'denied' | 'closed') {
    const notify = type && this.current(view);
    if (!this.views.delete(view)) return;
    // Cancel only this observation. A later view can reuse the same public ID.
    view.reading?.cancel.abort(Errors.unauthorized('Report subscription ended'));
    clearTimeout(view.scheduled);
    clearTimeout(view.expiry);
    clearTimeout(view.deadline);
    view.pending.clear();
    view.visible.clear();
    view.revoked.clear();
    if (!this.views.size) this.paths.clear();
    if (notify && type) this.detached(() => void this.send(view, type).catch(() => {}));
  }

  private send(view: View, type: LiveReviewOverviewNotice['type']) {
    return view.peer.runTask(LIVE_REVIEW_OVERVIEW_TASK, { subscriptionId: view.subscriptionId, type } satisfies LiveReviewOverviewNotice);
  }
}
