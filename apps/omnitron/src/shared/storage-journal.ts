// Local trusted scheduler component. Export only the two ID operations returned
// by bindStorageJob to application callers. No SQL, ticket or callback RPC.
import { createHash, createHmac } from 'node:crypto';
import fs, { closeSync, lstatSync, openSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
import { isDeepStrictEqual as same } from 'node:util';
import { checkPolicy, identifier as id, positive as validSize } from './storage-job-policy.js';
import type {
  StorageJobEntry,
  StorageJobJournal,
  StorageJobKey,
  StorageJobPolicy,
  StorageJobReceipt,
} from './storage-batch.js';

export interface StorageApproval {
  id: string;
  revision: number;
  // These are derived by the producer from the authenticated principal,
  // normalized input, exact starting cursor and complete authorized operation
  // (including generation, expected record version, route, lengths and limits).
  subjectHash: string;
  sourceHash: string;
  cursorHash: string;
  intentHash: string;
  volumes: StorageJobEntry['volumes'];
  scratchBytes?: number;
}
export interface StorageJournalOptions {
  file: string;
  create?: boolean;
  /** Immutable lifetime ID budget. Counts all rows including settled ones. */
  maxEntries?: number;
  policy: StorageJobPolicy;
  /** Stable scheduler-owned 32-byte secret supplied independently of SQLite. */
  integrityKey: Uint8Array;
  execute: StorageJobJournal['execute'];
  /** Read only the committed business transaction or definitive rollback record. */
  readReceipt: StorageJobJournal['receipt'];
}
export class StorageJournalFullError extends Error {
  readonly code = 'STORAGE_JOURNAL_FULL';
  readonly reason: 'limit' | 'storage';
  constructor(reason: 'limit' | 'storage') {
    super('Storage journal does not admit new IDs');
    this.name = 'StorageJournalFullError';
    this.reason = reason;
  }
}
export interface StorageJournalCapacity {
  limit: number;
  used: number;
  remaining: number;
  maxDatabaseBytes: number;
  settlementReserveBytes: number;
  quotaBytes: number;
}
export interface TrustedJournal {
  readonly journal: StorageJobJournal;
  approve(input: Readonly<StorageApproval>): StorageJobKey;
  /** Read only. A false result or error must never trigger automatic approval. */
  matchesApproval(input: Readonly<StorageApproval>, key: Readonly<StorageJobKey>): boolean;
  capacity(): Readonly<StorageJournalCapacity>;
  close(): void;
}

type Row = {
  revision: number;
  inputs: string;
  sizes: number[];
  scratch: number | null;
  version: string;
  expires: string | null;
  dispatched: boolean;
  outcome: StorageJobReceipt['outcome'] | null;
  settling: boolean;
  rollback: boolean;
};

const sha = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{64}$/.test(v);

const digest = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
function check(ok: unknown): asserts ok {
  if (!ok) throw Error('Unverified storage journal or binding');
}
function exact(v: unknown, keys: string[]) {
  return (
    !!v &&
    typeof v === 'object' &&
    Object.getPrototypeOf(v) === Object.prototype &&
    Reflect.ownKeys(v).length === keys.length &&
    keys.every((k) => {
      const d = Object.getOwnPropertyDescriptor(v, k);
      return d?.enumerable === true && Object.hasOwn(d, 'value');
    })
  );
}
function normalize(input: StorageJobPolicy) {
  const scratch = input.maxScratchBytes;
  check(
    exact(input, [
      'project',
      'stack',
      'job',
      'expectedOwner',
      'destinations',
      ...(scratch === undefined ? [] : ['maxScratchBytes']),
    ])
  );
  const { project, stack, job, expectedOwner: owner } = input;
  checkPolicy(input);
  const pins = Array.from(input.destinations, (d) => {
    check(exact(d, ['service', 'role', 'containerId', 'startedAt', 'mount', 'maxBytes']));
    const { service, role, containerId, startedAt, mount, maxBytes } = d;
    return { service, role, containerId, startedAt, mount, maxBytes };
  });
  return { project, stack, job, owner, pins, scratch };
}
function physical(path: string, directory = false) {
  const st = lstatSync(path, { bigint: true });
  check(
    realpathSync(path) === path &&
      typeof process.getuid === 'function' &&
      st.uid === BigInt(process.getuid()) &&
      (directory
        ? st.isDirectory() && (st.mode & 0o777n) === 0o700n
        : st.isFile() && st.nlink === 1n && (st.mode & 0o777n) === 0o600n)
  );
  return String(st.dev) + '/' + String(st.ino);
}
const within = (expires: string) =>
  typeof expires === 'string' &&
  Date.parse(expires) > Date.now() &&
  new Date(Date.parse(expires)).toISOString() === expires;

/** Open one private, bounded journal. Creating a new journal is always explicit.
 * SQLite stays optional for the rest of the storage-batch entry point. */
export function openStorageJournal(options: StorageJournalOptions): TrustedJournal {
  const sqlite = process.getBuiltinModule('node:sqlite');
  if (
    typeof process.getuid !== 'function' ||
    !sqlite?.DatabaseSync ||
    typeof sqlite.DatabaseSync.prototype.enableDefensive !== 'function' ||
    typeof sqlite.StatementSync?.prototype.iterate !== 'function'
  ) {
    throw Error('The storage journal requires POSIX and node:sqlite with defensive mode. Use a compatible runtime such as Node.js 24.13.0.');
  }
  const { DatabaseSync } = sqlite;
  const { file, create = false, maxEntries = 1024, execute, readReceipt } = options;
  // 32 bounded destinations with safe-integer peaks fit in 880 ASCII bytes,
  // even with a 27-character ISO expiry and terminal rollback outcome.
  const pageBytes = 8192,
    rowBytes = 896,
    overheadPages = 32;
  check(validSize(maxEntries) && maxEntries + overheadPages <= 4294967294);
  check(
    isAbsolute(file) &&
      resolve(file) === file &&
      !file.includes('\0') &&
      typeof create === 'boolean' &&
      typeof execute === 'function' &&
      typeof readReceipt === 'function' &&
      options.integrityKey instanceof Uint8Array &&
      options.integrityKey.byteLength === 32
  );
  const policy = normalize(options.policy);
  const { project, stack, job, owner, pins, scratch } = policy;
  const policyHash = digest(['storage-policy/1', policy]);
  const parent = physical(dirname(file), true);
  for (const suffix of ['-journal', '-wal', '-shm']) {
    const side = file + suffix;
    if (lstatSync(side, { throwIfNoEntry: false })) {
      check(!create);
      physical(side);
    }
  }
  const limit = maxEntries,
    maxDatabaseBytes = (maxEntries + overheadPages) * pageBytes;
  const capacityOf = (used: number): Readonly<StorageJournalCapacity> => {
    // Budget an independent rollback journal, filesystem copy-on-write and
    // metadata. This reserve must also be protected from unrelated writers.
    const settlementReserveBytes = 2 * maxDatabaseBytes + 1024 * 1024;
    return Object.freeze({
      limit,
      used,
      remaining: limit - used,
      maxDatabaseBytes,
      settlementReserveBytes,
      quotaBytes: maxDatabaseBytes + settlementReserveBytes,
    });
  };
  function requireSpace(initial = false) {
    const { quotaBytes } = capacityOf(0);
    const free = fs.statfsSync(dirname(file), { bigint: true });
    let allocated = 0n;
    if (!initial) {
      const { blocks, size } = fs.lstatSync(file, { bigint: true });
      // st_blocks counts 512-byte units. Never credit holes or allocation
      // past EOF, and do not assume a credit when the count is unavailable.
      if (typeof blocks === 'bigint' && blocks > 0n && size > 0n && size <= BigInt(maxDatabaseBytes))
        allocated = blocks * 512n < size ? blocks * 512n : size;
    }
    if (free.bavail < 0n || free.bsize <= 0n || free.bavail * free.bsize + allocated < BigInt(quotaBytes))
      throw new StorageJournalFullError('storage');
  }
  if (create) {
    requireSpace(true);
    closeSync(openSync(file, 'wx', 0o600));
  }
  const inode = physical(file);
  const assertFile = () => check(physical(dirname(file), true) === parent && physical(file) === inode);
  const secret = Buffer.from(options.integrityKey);
  const sign = (...parts: unknown[]) =>
    createHmac('sha256', secret)
      .update(JSON.stringify(['storage-journal/1', file, parent, inode, policyHash, ...parts]))
      .digest('hex');
  const db = new DatabaseSync(file, { allowExtension: false, enableDoubleQuotedStringLiterals: false });
  const local = new Map<string, string>();
  let closed = false;
  const header = () => sign('header/2', limit, pageBytes, rowBytes);
  const count = () => {
    const n = db.prepare('SELECT count(*) AS n FROM jobs').get()?.['n'];
    check(typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 && n <= limit);
    check(db.prepare("SELECT tag FROM seals WHERE prefix='count'").get()?.['tag'] === sign('count', limit, n));
    return n;
  };
  function close() {
    if (closed) return;
    closed = true;
    local.clear();
    secret.fill(0);
    db.close();
  }
  function transaction<T>(write: boolean, body: () => T): T {
    check(!closed);
    assertFile();
    db.exec(write ? 'BEGIN IMMEDIATE' : 'BEGIN');
    try {
      assertFile();
      const result = body();
      assertFile();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK');
      throw error;
    }
  }
  // Check only the relevant partition on each read. A whole-file rollback
  // requires independent evidence from the owner and application.
  const partitionMac = (prefix: string) => createHmac('sha256', secret).update(sign('partition', prefix));
  const sealFor = (prefix: string) => {
    const mac = partitionMac(prefix);
    for (const item of db
      .prepare('SELECT slot,tag FROM jobs WHERE slot>=? AND slot<? ORDER BY slot')
      .iterate(prefix, prefix + 'g')) {
      check(sha(item['slot']) && sha(item['tag']));
      mac.update(item['slot']).update(item['tag']);
    }
    return mac.digest('hex');
  };
  try {
    db.enableDefensive(true);
    db.exec(
      'PRAGMA busy_timeout=3000; PRAGMA synchronous=FULL; PRAGMA fullfsync=ON; PRAGMA trusted_schema=OFF; PRAGMA temp_store=MEMORY'
    );
    check(db.prepare('PRAGMA journal_mode').get()?.['journal_mode'] === 'delete');
    if (create) db.exec('PRAGMA page_size=' + pageBytes);
    const size = db.prepare('PRAGMA page_size').get()?.['page_size'];
    check(size === pageBytes);
    const pages = maxDatabaseBytes / size;
    check(Number.isSafeInteger(pages) && pages > 0 && pages <= 4294967294);
    check(db.prepare('PRAGMA max_page_count=' + pages).get()?.['max_page_count'] === pages);
    transaction(create, () => {
      if (create) {
        db.exec(`CREATE TABLE seals(prefix TEXT PRIMARY KEY, tag TEXT NOT NULL) STRICT, WITHOUT ROWID;
          CREATE TABLE jobs(slot TEXT PRIMARY KEY, record TEXT NOT NULL, tag TEXT NOT NULL) STRICT, WITHOUT ROWID;`);
        const put = db.prepare('INSERT INTO seals VALUES (?,?)');
        put.run('config', header());
        put.run('count', sign('count', limit, 0));
        // The jobs table was just created in this transaction. All partitions are empty.
        for (let i = 0; i < 256; i++) {
          const p = i.toString(16).padStart(2, '0');
          put.run(p, partitionMac(p).digest('hex'));
        }
      }
      check(db.prepare("SELECT tag FROM seals WHERE prefix='config'").get()?.['tag'] === header());
      count();
      check(db.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE type IN ('trigger','view')").get()?.['n'] === 0);
    });
  } catch (error) {
    close();
    throw error;
  }

  const version = (businessId: string, r: Pick<Row, 'revision' | 'inputs' | 'sizes' | 'scratch'>) =>
    digest(['storage-job/1', policyHash, businessId, r.revision, r.inputs, r.sizes, r.scratch]);
  const keyOf = (businessId: string, r: Row): StorageJobKey =>
    Object.freeze({ project, stack, job, owner, id: businessId, revision: r.revision, version: r.version });
  function verifiedKey(key: Readonly<StorageJobKey>) {
    if (
      !exact(key, ['project', 'stack', 'job', 'owner', 'id', 'revision', 'version']) ||
      !id(key.id) ||
      !sha(key.version) ||
      key.project !== project ||
      key.stack !== stack ||
      key.job !== job ||
      key.owner !== owner
    )
      return undefined;
    return Object.freeze({ ...key });
  }
  function read(businessId: string) {
    const slot = sign('slot', businessId);
    const prefix = slot.slice(0, 2);
    check(db.prepare('SELECT tag FROM seals WHERE prefix=?').get(prefix)?.['tag'] === sealFor(prefix));
    const data = db.prepare('SELECT record,tag FROM jobs WHERE slot=?').get(slot);
    if (!data) return { slot, prefix };
    check(typeof data['record'] === 'string' && sign('job', slot, data['record']) === data['tag']);
    const row = JSON.parse(data['record']) as Row;
    check(row.version === version(businessId, row));
    return { slot, prefix, row };
  }
  function save(slot: string, prefix: string, r: Row, insert = false) {
    // Persist terminal space at registration. Existing entries only update
    // equal-length cells, so a full quota cannot crowd out settlement.
    const record = JSON.stringify(r).padEnd(rowBytes, ' ');
    check(Buffer.byteLength(record) === rowBytes);
    const tag = sign('job', slot, record);
    const changed = insert
      ? db.prepare('INSERT INTO jobs VALUES (?,?,?)').run(slot, record, tag)
      : db.prepare('UPDATE jobs SET record=?,tag=? WHERE slot=?').run(record, tag, slot);
    check(changed.changes === 1);
    check(db.prepare('UPDATE seals SET tag=? WHERE prefix=?').run(sealFor(prefix), prefix).changes === 1);
  }
  function update(key: Readonly<StorageJobKey>, mutate: (r: Row) => boolean) {
    return transaction(true, () => {
      const { slot, prefix, row } = read(key.id);
      if (!row || !same(key, keyOf(key.id, row)) || !mutate(row)) return false;
      save(slot, prefix, row);
      return true;
    });
  }
  function envelope(input: Readonly<StorageApproval>) {
    check(
      exact(input, [
        'id',
        'revision',
        'subjectHash',
        'sourceHash',
        'cursorHash',
        'intentHash',
        'volumes',
        ...(scratch === undefined ? [] : ['scratchBytes']),
      ])
    );
    const { id: businessId, revision, subjectHash, sourceHash, cursorHash, intentHash, volumes, scratchBytes } = input;
    check(
      id(businessId) &&
        Number.isSafeInteger(revision) &&
        revision >= 0 &&
        Number.isSafeInteger(revision + 1) &&
        [subjectHash, sourceHash, cursorHash, intentHash].every(sha) &&
        Array.isArray(volumes) &&
        volumes.length === pins.length
    );
    check(
      scratch === undefined
        ? scratchBytes === undefined
        : scratchBytes !== undefined && validSize(scratchBytes) && scratchBytes <= scratch
    );
    const sizes = pins.map(({ maxBytes, ...pin }, i) => {
      const item = volumes[i];
      check(
        item &&
          exact(item, ['service', 'role', 'containerId', 'startedAt', 'mount', 'bytes']) &&
          same(item, { ...pin, bytes: item.bytes }) &&
          validSize(item.bytes) &&
          item.bytes <= maxBytes
      );
      return item.bytes;
    });
    const inputs = digest([subjectHash, sourceHash, cursorHash, intentHash]);
    const base = { revision, inputs, sizes, scratch: scratchBytes ?? null };
    const row: Row = {
      ...base,
      version: version(businessId, base),
      expires: null,
      dispatched: false,
      outcome: null,
      settling: false,
      rollback: false,
    };
    return { businessId, row };
  }
  function matchesApproval(input: Readonly<StorageApproval>, key: Readonly<StorageJobKey>): boolean {
    const pinned = verifiedKey(key);
    if (!pinned) return false;
    let expected: ReturnType<typeof envelope>;
    try {
      expected = envelope(input);
    } catch {
      return false;
    }
    const { businessId, row } = expected;
    if (!same(pinned, keyOf(businessId, row))) return false;
    return transaction(false, () => {
      const actual = read(businessId).row;
      return (
        !!actual &&
        same(keyOf(businessId, actual), pinned) &&
        actual.inputs === row.inputs &&
        same(actual.sizes, row.sizes) &&
        actual.scratch === row.scratch
      );
    });
  }
  function capacity() {
    return transaction(false, () => capacityOf(count()));
  }
  function approve(input: Readonly<StorageApproval>): StorageJobKey {
    const { businessId, row } = envelope(input);
    return transaction(true, () => {
      const item = read(businessId);
      if (item.row) throw Error('Storage ID was already approved');
      const used = count();
      if (used >= limit) throw new StorageJournalFullError('limit');
      requireSpace();
      save(item.slot, item.prefix, row, true);
      check(
        db.prepare("UPDATE seals SET tag=? WHERE prefix='count'").run(sign('count', limit, used + 1)).changes === 1
      );
      check(count() === used + 1);
      requireSpace();
      return keyOf(businessId, row);
    });
  }
  async function receipt(input: Readonly<StorageJobKey>): Promise<StorageJobReceipt | undefined> {
    const key = verifiedKey(input);
    if (
      !key ||
      !transaction(false, () => {
        const { row } = read(key.id);
        return row?.expires && same(key, keyOf(key.id, row));
      })
    )
      return undefined;
    // A transport reply, timeout or missing object supplies no application proof.
    const observed = await readReceipt(key);
    if (!observed || !exact(observed, [...Object.keys(key), 'outcome'])) return undefined;
    const outcome = observed.outcome;
    if ((outcome !== 'committed' && outcome !== 'rolled-back') || !same(observed, { ...key, outcome })) return undefined;
    const valid = transaction(true, () => {
      const { slot, prefix, row } = read(key.id);
      if (!row?.expires || !same(key, keyOf(key.id, row)) || (!row.dispatched && outcome === 'committed')) return false;
      if (row.outcome !== null) return row.outcome === outcome;
      // A trusted application may fence the ID as permanently rolled back
      // even if the claiming process died before dispatch.
      row.outcome = outcome;
      save(slot, prefix, row);
      return true;
    });
    return valid ? Object.freeze({ ...key, outcome }) : undefined;
  }
  const journal: StorageJobJournal = {
    async resolve(businessId) {
      if (!id(businessId)) return undefined;
      return transaction(false, () => {
        const { row } = read(businessId);
        if (!row) return undefined;
        if (row.expires === null) requireSpace();
        return {
          key: keyOf(businessId, row),
          state: row.expires === null ? 'ready' : 'started',
          volumes: pins.map(({ maxBytes, ...pin }, i) => ({ ...pin, bytes: row.sizes[i]! })),
          ...(row.scratch === null ? {} : { scratchBytes: row.scratch }),
        };
      });
    },
    async claim(input, expiresAt) {
      const key = verifiedKey(input);
      if (!key || !within(expiresAt)) return false;
      const acquired = update(key, (r) => {
        if (r.expires !== null || !within(expiresAt)) return false;
        requireSpace();
        r.expires = expiresAt;
        return true;
      });
      // Only this process/connection may enter execute. Crashes lose the
      // ability to issue the effect, never the durable fact of the claim.
      if (acquired) local.set(key.version, expiresAt);
      return acquired;
    },
    async execute(input, expiresAt) {
      const key = verifiedKey(input);
      check(key && within(expiresAt) && local.get(key.version) === expiresAt);
      check(
        update(key, (r) => {
          if (!within(expiresAt) || r.expires !== expiresAt || r.dispatched || r.outcome !== null) return false;
          local.delete(key.version);
          requireSpace();
          r.dispatched = true;
          return true;
        })
      );
      // The dispatch marker is durable. A last-moment shortage now permits
      // only reconciliation, never a second delivery with the same claim.
      requireSpace();
      check(within(expiresAt));
      await execute(key, expiresAt);
    },
    receipt,
    async claimSettlement(input) {
      if (!exact(input, ['project', 'stack', 'job', 'owner', 'id', 'revision', 'version', 'outcome'])) return false;
      const { outcome, ...candidate } = input;
      const key = verifiedKey(candidate);
      if (!key || !same(await receipt(key), { ...key, outcome })) return false;
      return update(key, (r) => {
        if (r.outcome !== outcome || r.settling) return false;
        r.settling = true;
        return true;
      });
    },
    async confirmRollback(input) {
      const key = verifiedKey(input);
      if (!key) return false;
      return update(key, (r) => {
        if (!r.settling || r.outcome !== 'rolled-back' || r.rollback) return false;
        r.rollback = true;
        return true;
      });
    },
    async rollbackConfirmation(businessId) {
      if (!id(businessId)) return undefined;
      return transaction(false, () => {
        const { row } = read(businessId);
        return row?.settling && row.outcome === 'rolled-back' && row.rollback ? keyOf(businessId, row) : undefined;
      });
    },
  };
  return Object.freeze({ journal: Object.freeze(journal), approve, matchesApproval, capacity, close });
}
