import { randomUUID } from 'node:crypto';
import type { LiveEditBus, LiveSelectionPeer, LiveSelectionSignal } from '../types.js';
import { checkedSelection, sameVersion, type SelectionIndex } from './selection.js';
import { DIGEST, UUID, type liveEditChannels } from './channels.js';

// An active owner renews its full snapshot. No discovery loop, client
// heartbeat or persistent presence record is needed.
export const SELECTION_LEASE_MS = 30_000;
export const MAX_SELECTIONS = 1024;
const SKEW_MS = 2_000;

export interface SelectionCallbacks {
  /** Ask the owner to revalidate and publish only its local subscriptions. */
  refresh(document: string): void;
  /** Recompute authorized views, without echoing foreign selections. */
  changed(document: string): void;
}
interface Entry { author: string; selection: LiveSelectionPeer }
interface Snapshot {
  sequence: number;
  expires: number;
  retainUntil: number;
  entries: readonly Entry[];
}
interface Mirror {
  index: SelectionIndex;
  opened: number;
  origins: Map<string, Snapshot>;
  denied: Map<string, number>;
  active: boolean;
  renewal?: NodeJS.Timeout;
  expiry?: NodeJS.Timeout;
  publishing?: symbol;
  pending?: boolean;
}

function unchanged(a: readonly Entry[], b: readonly Entry[]): boolean {
  // All positions have already been checked against the same immutable index.
  return a.length === b.length && a.every(({ author, selection }, i) => {
    const other = b[i]!;
    return author === other.author && selection.id === other.selection.id &&
      selection.anchor === other.selection.anchor && selection.head === other.selection.head;
  });
}

/** One server incarnation owns one stream per document. A higher sequence
 * supersedes the entire prior snapshot, including removals. The timestamp
 * bounds the lifetime of delayed frames even after an owner's abrupt exit. */
export class SelectionBridge {
  private readonly origin = randomUUID();
  private readonly listener: { unsubscribe(): void };
  private readonly rooms = new Map<string, Mirror>();
  private sequence = 0;

  constructor(
    private readonly bus: LiveEditBus, private readonly channels: ReturnType<typeof liveEditChannels>,
    private readonly callbacks: SelectionCallbacks, private readonly failed: () => void,
  ) {
    this.listener = bus.subscribeToChannel(channels.presence, ({ data }) => {
      if (data?.type === 'join' || data?.type === 'snapshot') this.receive(data);
    });
  }

  join(document: string, index: SelectionIndex): void {
    if (this.rooms.get(document)?.index === index) return;
    this.leave(document);
    this.rooms.set(document, {
      index, opened: Date.now(), origins: new Map(), denied: new Map(), active: false,
    });
    void this.send(document);
  }

  leave(document: string): void {
    const room = this.rooms.get(document);
    if (!room) return;
    this.rooms.delete(document);
    clearTimeout(room.renewal);
    clearTimeout(room.expiry);
    if (room.active) void this.send(document, []);
  }

  dispose(): void {
    this.listener.unsubscribe();
    for (const document of this.rooms.keys()) this.leave(document);
  }

  private async send(document: string, entries?: readonly Entry[]): Promise<void> {
    const header = {
      corpus: this.channels.corpus, origin: this.origin, document, sequence: ++this.sequence, issuedAt: Date.now(),
    };
    try {
      await this.bus.publish(this.channels.presence, entries
        ? { ...header, type: 'snapshot', entries }
        : { ...header, type: 'join' });
    } catch { this.failed(); }
  }

  publish(document: string, entries: readonly Entry[]): void {
    const room = this.rooms.get(document);
    if (!room || (!room.active && !entries.length)) return;
    // Do not accumulate publications or retain a queued authorization grant
    // behind a slow bus. Withdrawals always supersede outstanding sends.
    if (entries.length && room.publishing) { room.pending = true; return; }
    clearTimeout(room.renewal);
    room.active = entries.length > 0;
    room.pending = false;
    if (!room.active) {
      room.publishing = undefined;
      void this.send(document, []);
      return;
    }
    const attempt = room.publishing = Symbol();
    room.renewal = setTimeout(() => {
      // A transport failure can leave an unresolved send. The next lease
      // uses a higher sequence and a fresh authorization check.
      if (room.publishing === attempt) {
        room.publishing = undefined;
        this.failed();
      }
      this.callbacks.refresh(document);
    }, SELECTION_LEASE_MS / 3).unref();
    void this.send(document, entries).finally(() => {
      if (room.publishing !== attempt) return;
      room.publishing = undefined;
      if (room.pending && this.rooms.get(document) === room) this.callbacks.refresh(document);
    });
  }

  remote(document: string): Entry[] {
    const room = this.rooms.get(document);
    const now = Date.now();
    if (!room) return [];
    const visible: Entry[] = [];
    for (const { expires, entries } of room.origins.values())
      if (expires > now) visible.push(...entries);
    return visible;
  }

  revoke(author: string, document?: string): void {
    for (const [path, room] of this.rooms) {
      if (document !== undefined && path !== document) continue;
      const now = Date.now();
      // A global revocation storm must not allocate an unbounded user list.
      // Fence the entire earlier window when the per-document limit is hit.
      if (room.denied.size >= MAX_SELECTIONS) {
        room.opened = now + SKEW_MS;
        room.denied.clear();
      }
      room.denied.set(author, now + SKEW_MS);
      let changed = false;
      for (const snapshot of room.origins.values()) {
        const filtered = snapshot.entries.filter(mark => mark.author !== author);
        if (filtered.length !== snapshot.entries.length) {
          snapshot.entries = filtered;
          changed = true;
        }
      }
      this.expire(path, room);
      if (changed) this.callbacks.changed(path);
    }
  }

  private receive(signal: LiveSelectionSignal): void {
    const { origin, document, sequence, issuedAt } = signal;
    const now = Date.now();
    const room = this.rooms.get(document);
    if (!room || signal.corpus !== this.channels.corpus || origin === this.origin ||
      typeof origin !== 'string' || !UUID.test(origin) || !Number.isSafeInteger(sequence) || sequence <= 0 ||
      !Number.isSafeInteger(issuedAt) || issuedAt + SELECTION_LEASE_MS <= now || issuedAt > now + SKEW_MS) return;
    if (signal.type === 'join') {
      if (room.active) this.callbacks.refresh(document);
      return;
    }
    const previous = room.origins.get(origin);
    if (issuedAt < room.opened || sequence <= (previous?.sequence ?? 0) ||
      (!previous && room.origins.size >= MAX_SELECTIONS) ||
      !Array.isArray(signal.entries) || signal.entries.length > MAX_SELECTIONS) return;
    const entries: Entry[] = [];
    const ids = new Set<string>();
    try {
      for (const entry of signal.entries) {
        const { author, selection: { id, ...raw } } = entry;
        if (typeof author !== 'string' || !DIGEST.test(author) ||
          typeof id !== 'string' || !UUID.test(id) || ids.has(id)) return;
        ids.add(id);
        const selection = checkedSelection(raw);
        if (issuedAt <= (room.denied.get(author) ?? 0) || !sameVersion(room.index, selection)) continue;
        room.index.validate(selection);
        entries.push({ author, selection: { id, ...selection } });
      }
    } catch { return; } // Reject malformed frames atomically.
    let count = entries.length;
    for (const [source, snapshot] of room.origins)
      if (source !== origin) count += snapshot.entries.length;
    if (count > MAX_SELECTIONS) return;
    // A writer's clock can step backwards. Keep the high-water mark until
    // every older packet within the clock-skew allowance is also too old.
    room.origins.set(origin, {
      sequence, expires: issuedAt + SELECTION_LEASE_MS, retainUntil: now + SELECTION_LEASE_MS + SKEW_MS, entries,
    });
    this.expire(document, room);
    if ((previous?.entries.length && previous.expires <= now) || !unchanged(previous?.entries ?? [], entries))
      this.callbacks.changed(document);
  }

  /** One deadline per room, including empty snapshots which fence replays. */
  private expire(document: string, room: Mirror): void {
    clearTimeout(room.expiry);
    const now = Date.now();
    let next = Infinity;
    let changed = false;
    for (const [origin, snapshot] of room.origins) {
      if (snapshot.entries.length && snapshot.expires <= now) {
        snapshot.entries = [];
        changed = true;
      }
      if (snapshot.retainUntil <= now) {
        room.origins.delete(origin);
      } else next = Math.min(next, snapshot.entries.length ? snapshot.expires : snapshot.retainUntil);
    }
    for (const [author, cutoff] of room.denied) {
      const expires = cutoff + SELECTION_LEASE_MS;
      if (expires <= now) room.denied.delete(author);
      else next = Math.min(next, expires);
    }
    if (next < Infinity)
      room.expiry = setTimeout(() => this.expire(document, room), next - now).unref();
    if (changed) this.callbacks.changed(document);
  }
}
