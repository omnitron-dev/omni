import { snapshot, verifyBase, type ResearchDraft } from './draft-snapshot.js';
export type { ResearchDraft } from './draft-snapshot.js';

export interface ResearchDraftScope {
  readonly userId: string;
  readonly corpusId: string;
  readonly docId: string;
  /** Unique per active editor. Reuse this key to recover that editor's work. */
  readonly slotId: string;
}

export interface ResearchDraftInfo {
  readonly slotId: string;
  readonly updatedAt: number;
  readonly revision: number;
  readonly pending: number;
  readonly review?: ResearchDraft['review'];
  readonly hasFormula?: boolean;
}

export interface ResearchDraftStore {
  readonly scope: ResearchDraftScope;
  load(): Promise<ResearchDraft | undefined>;
  save(value: ResearchDraft): Promise<void>;
  /** Clear just this editor's copy, for example after its last confirmed edit. */
  clear(): Promise<void>;
  /** Clear all slots for this user, corpus and document and fence prior writers. */
  revoke(): Promise<void>;
  onRevoke(listener: () => void): () => void;
  /** Release the connection after already submitted work, keeping saved data. */
  close(): void;
}

export class ResearchDraftRevokedError extends Error {
  readonly code = 'draft_revoked';
  constructor() {
    super('Access to this research draft was revoked');
  }
}

export class ResearchDraftConflictError extends Error {
  readonly code = 'draft_conflict';
  constructor() {
    super('Another editor has modified this research draft');
  }
}

type DocumentScope = Omit<ResearchDraftScope, 'slotId'>;
type Entry = ResearchDraftInfo & { stamp: string };
const name = 'omnitron.prism.research-drafts';

function identifier(value: string, max: number) {
  if (typeof value !== 'string' || value.length > max || !value.trim() || /[\0\uD800-\uDFFF]/u.test(value))
    throw new TypeError('Invalid research draft scope');
  return value;
}

function documentKey(scope: DocumentScope) {
  return [identifier(scope.userId, 256), identifier(scope.corpusId, 128), identifier(scope.docId, 4096)];
}

// IndexedDB orders every string before an array. Exclude the three-part
// document generation key and include all four-part keys for that document.
function slots(key: string[]) {
  return IDBKeyRange.bound(key, [...key, []], true, true);
}

function connect() {
  return new Promise<IDBDatabase>((resolve, reject) => {
    if (!globalThis.indexedDB) throw new Error('IndexedDB is unavailable');
    const opening = indexedDB.open(name, 1);
    let blocked = false;
    opening.onblocked = () => {
      blocked = true;
      reject(new Error('Another editor is blocking the draft database upgrade'));
    };
    opening.onerror = () => reject(opening.error);
    opening.onupgradeneeded = () => {
      opening.result.createObjectStore('metadata');
      opening.result.createObjectStore('drafts');
    };
    opening.onsuccess = () => {
      const db = opening.result;
      if (blocked) db.close();
      else {
        db.onversionchange = () => db.close();
        resolve(db);
      }
    };
  });
}

function result<T>(request: IDBRequest<T>) {
  return new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

// The callback awaits only IDB requests. Hashing and other asynchronous work
// must happen outside the transaction or browsers can commit it prematurely.
async function atomic<T>(
  db: IDBDatabase,
  mode: 'readonly' | 'readwrite',
  work: (metadata: IDBObjectStore, drafts: IDBObjectStore) => Promise<T>
) {
  const tx = db.transaction(['metadata', 'drafts'], mode, { durability: 'strict' });
  const done = new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new Error('Draft transaction aborted'));
  });
  try {
    const value = await work(tx.objectStore('metadata'), tx.objectStore('drafts'));
    await done;
    return value;
  } catch (error) {
    try {
      tx.abort();
    } catch {
      /* Already finished or aborted by IndexedDB. */
    }
    await done.catch(() => undefined);
    throw error;
  }
}

/** Discover recoverable slots without loading document text or edit payloads. */
export async function listResearchDrafts(scope: DocumentScope): Promise<ResearchDraftInfo[]> {
  const key = documentKey(scope);
  const db = await connect();
  try {
    const entries: Entry[] = await atomic(db, 'readonly', (metadata) => result(metadata.getAll(slots(key))));
    return entries
      .map(({ slotId, updatedAt, revision, pending, review, hasFormula }) => ({
        slotId,
        updatedAt,
        revision,
        pending,
        ...(review && { review }),
        ...(hasFormula && { hasFormula: true }),
      }))
      .sort((a, b) => b.updatedAt - a.updatedAt);
  } finally {
    db.close();
  }
}

export async function openResearchDraft(input: ResearchDraftScope): Promise<ResearchDraftStore> {
  const owner = documentKey(input);
  const slotId = identifier(input.slotId, 256);
  const scope = Object.freeze({ userId: owner[0]!, corpusId: owner[1]!, docId: owner[2]!, slotId });
  const key = [...owner, slotId];
  const db = await connect();
  let epoch: string;
  let channel: BroadcastChannel | undefined;
  try {
    epoch = await atomic(db, 'readwrite', async (metadata) => {
      const existing = await result(metadata.get(owner));
      if (existing !== undefined) return existing;
      const id = crypto.randomUUID();
      await result(metadata.add(id, owner));
      return id;
    });
    if (typeof BroadcastChannel === 'function') channel = new BroadcastChannel(name);
  } catch (error) {
    db.close();
    throw error;
  }

  const listeners = new Set<() => void>();
  let closed = false;
  let revoked = false;
  let stamp: string | undefined;
  let tail = Promise.resolve();

  function invalidate() {
    if (revoked) return;
    revoked = true;
    for (const notify of listeners) {
      try {
        notify();
      } catch {
        /* One listener cannot prevent erasure or another listener's notification. */
      }
    }
    listeners.clear();
  }

  if (channel)
    channel.onmessage = (event) => {
      if (event.data === epoch) invalidate();
    };

  function active() {
    if (revoked) throw new ResearchDraftRevokedError();
  }

  async function checkEpoch(metadata: IDBObjectStore) {
    if ((await result(metadata.get(owner))) !== epoch) invalidate();
    active();
  }

  function schedule<T>(work: () => Promise<T>): Promise<T> {
    if (closed) return Promise.reject(new Error('Draft store is closed'));
    const next = tail.then(work);
    tail = next.then(
      () => undefined,
      () => undefined
    );
    return next;
  }

  function write(value?: ResearchDraft) {
    return schedule(async () => {
      active();
      if (value) await verifyBase(value);
      const next = await atomic(db, 'readwrite', async (metadata, drafts) => {
        await checkEpoch(metadata);
        const previous: Entry | undefined = await result(metadata.get(key));
        if (previous?.stamp !== stamp) throw new ResearchDraftConflictError();
        if (!value) {
          await result(drafts.delete(key));
          await result(metadata.delete(key));
          return undefined;
        }
        const entry: Entry = {
          stamp: crypto.randomUUID(),
          slotId,
          updatedAt: Date.now(),
          revision: value.base.revision,
          pending: value.queue.length,
          review: value.review,
          ...(value.formula && { hasFormula: true }),
        };
        await result(drafts.put(value, key));
        await result(metadata.put(entry, key));
        return entry.stamp;
      });
      stamp = next;
      active();
    });
  }

  return {
    scope,
    load() {
      return schedule(async () => {
        active();
        const saved = await atomic(db, 'readonly', async (metadata, drafts) => {
          await checkEpoch(metadata);
          const entry: Entry | undefined = await result(metadata.get(key));
          const value: ResearchDraft | undefined = await result(drafts.get(key));
          if (!!entry !== !!value) throw new Error('Incomplete research draft');
          return { entry, value };
        });
        const copy = saved.value && snapshot(saved.value);
        if (copy) {
          await verifyBase(copy);
          await atomic(db, 'readonly', checkEpoch);
        }
        active();
        stamp = saved.entry?.stamp;
        return copy;
      });
    },
    async save(value) {
      active();
      return write(snapshot(value));
    },
    clear: () => write(),
    revoke() {
      const erased = schedule(async () => {
        const changed = await atomic(db, 'readwrite', async (metadata, drafts) => {
          if ((await result(metadata.get(owner))) !== epoch) return false;
          await result(metadata.put(crypto.randomUUID(), owner));
          await result(metadata.delete(slots(owner)));
          await result(drafts.delete(slots(owner)));
          return true;
        });
        if (changed) channel?.postMessage(epoch);
      });
      invalidate();
      return erased;
    },
    onRevoke(listener) {
      if (!closed) {
        listeners.add(listener);
        if (revoked)
          queueMicrotask(() => {
            if (listeners.delete(listener)) listener();
          });
      }
      return () => listeners.delete(listener);
    },
    close() {
      if (closed) return;
      closed = true;
      listeners.clear();
      void tail.then(() => {
        channel?.close();
        db.close();
      });
    },
  };
}
