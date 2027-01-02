// Local trusted scheduler component. Export only the two ID operations returned
// by bindStorageJob to application callers. No SQL, ticket or callback RPC.
import { createHash, createHmac } from 'node:crypto';
import fs, { closeSync, lstatSync, openSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
import { isDeepStrictEqual as same } from 'node:util';
import { checkPolicy, identifier as id, positive as validSize, roleOf, storageRecoveryDigest, storageSuccessor, storageTopology, storageUuid } from './storage-job-policy.js';
import type { IOmnitronInfraService } from './dto/services.js';
import type { StorageCommitReceipt, StorageDeclineRelease, StorageRecovery, StorageRecoveryPermit, StorageStatus } from './dto/storage.js';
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
  /** Optional reviewed operation. Both digests are retained and bound to the business version. */
  evidence?: { proofSha256: string; review: string };
  volumes: StorageJobEntry['volumes'];
  scratchBytes?: number;
}
/** The original intent never obtained approval in this journal. This is
 * neither a controller settlement nor an application rollback receipt. */
export interface StorageUnapprovedDecline {
  readonly state: 'declined-unapproved';
  readonly key: Readonly<StorageJobKey>;
  readonly proofSha256: string;
  readonly review: string;
}
/** Private reconciliation input. Never a permit, receipt, or authorization to retry. */
export interface StorageObligation extends StorageJobEntry {
  state: 'ready' | 'started';
  submitted: boolean;
  proofSha256: string;
  review: string;
  deadlineMs: number;
  policy: StorageJobPolicy;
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
export interface StorageCommitReadOptions {
  authority: Pick<IOmnitronInfraService, 'storageStatus'>;
  key: Readonly<StorageJobKey>;
  approval: Readonly<StorageApproval>;
  /** Explicitly named current grant after loss of the original owner. */
  successor?: string;
}
export interface StorageDeclineOptions {
  authority: Pick<IOmnitronInfraService, 'observeStorage' | 'storageStatus' | 'settleStorage'>;
  key: Readonly<StorageJobKey>;
  approval: Readonly<StorageApproval>;
  /** Required on every read and withdrawal after approval-won, from the saved acknowledgement. */
  release?: Readonly<StorageDeclineRelease>;
}
/** Trusted operator only. The receiver must already have durably excluded
 * the old writer. Read the independent fence by the original business key. */
export interface StorageRecoveryOptions extends Omit<StorageDeclineOptions, 'release'> {
  successor: string;
  /** Original, independently persisted assignment for a replacement receiver session. */
  permit?: StorageRecoveryPermit;
  readFence(key: Readonly<StorageJobKey>): Promise<StorageRecovery | undefined>;
}
export interface TrustedJournal {
  readonly journal: StorageJobJournal;
  approve(input: Readonly<StorageApproval>): StorageJobKey;
  /** Derive the refusal identity before acquiring the controller guard. No decision is written. */
  unapprovedKey(input: Readonly<StorageApproval>): Readonly<StorageJobKey>;
  /** Compete with approve for a never-used ID. Requires both evidence digests.
   * The scheduler must guard current ownership and the original journal. */
  declineUnapproved(input: Readonly<StorageApproval>): StorageUnapprovedDecline | undefined;
  /** Only this read may resolve a lost pre-approval decline response. */
  readUnapprovedDecline(input: Readonly<StorageApproval>): StorageUnapprovedDecline | undefined;
  /** Read only. A false result or error must never trigger automatic approval. */
  matchesApproval(input: Readonly<StorageApproval>, key: Readonly<StorageJobKey>): boolean;
  /** Local claim history, including expired claims. Neither dispatch marker proves the business outcome. */
  readClaim(
    key: Readonly<StorageJobKey>,
    approval: Readonly<StorageApproval>
  ): Readonly<{ deadlineMs: number; dispatched: boolean }> | undefined;
  /** Read a retained ordinary settlement without consuming it or claiming work. */
  readCommitted(
    options: StorageCommitReadOptions
  ): Promise<Readonly<StorageCommitReceipt & { proofSha256: string; review: string }> | undefined>;
  /** Read an unresolved, evidenced obligation without issuing, claiming or settling it. */
  readObligation(
    id: string,
    authority: Pick<IOmnitronInfraService, 'storageStatus' | 'observeStorage'>
  ): Promise<StorageObligation | undefined>;
  /** Permanently prevent dispatch before acknowledging an unused approval. */
  declineReady(options: StorageDeclineOptions): Promise<boolean>;
  /** True only after reading back the successor's exact committed receipt. */
  recoverCommitted(options: StorageRecoveryOptions): Promise<boolean>;
  capacity(): Readonly<StorageJournalCapacity>;
  close(): void;
}

type Row = {
  revision: number;
  inputs: string;
  evidence?: NonNullable<StorageApproval['evidence']>;
  sizes: number[];
  scratch: number | null;
  version: string;
  // Only null is claimable. False fences even a worker with the previous reader.
  expires: string | null | false;
  unapproved?: true;
  dispatched: boolean;
  outcome: StorageJobReceipt['outcome'] | null;
  settling: boolean | 'recovery';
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
      ...(input.retainCommit === true ? ['retainCommit'] : []),
    ])
  );
  const { project, stack, job, expectedOwner: owner } = input;
  checkPolicy(input);
  const pins = Array.from(input.destinations, (d) => {
    check(exact(d, ['service', 'role', 'containerId', 'startedAt', 'mount', 'maxBytes']));
    const { service, role, containerId, startedAt, mount, maxBytes } = d;
    return { service, role, containerId, startedAt, mount, maxBytes };
  });
  // Bind the opt-in to both the journal seal and the job version. Keep the
  // canonical bytes of existing policies unchanged.
  return { project, stack, job, owner, pins, scratch, ...(input.retainCommit && { retainCommit: true as const }) };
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
  // 32 bounded destinations with safe-integer peaks fit in 882 ASCII bytes,
  // even with a 27-character ISO expiry and the emergency claim marker.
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
  const { project, stack, job, owner, pins, scratch, retainCommit } = policy;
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

  const version = (businessId: string, r: Pick<Row, 'revision' | 'inputs' | 'sizes' | 'scratch' | 'evidence' | 'unapproved'>) => {
    const fields = [policyHash, businessId, r.revision, r.inputs, r.sizes, r.scratch];
    // A reader that knows only v1/v2 must reject the ID on rollback, even
    // though the terminal row occupies the same authenticated journal slot.
    if (r.unapproved) {
      check(r.evidence);
      return digest(['storage-job/declined-unapproved/1', ...fields, r.evidence.proofSha256, r.evidence.review]);
    }
    return r.evidence
      ? digest(['storage-job/2', ...fields, r.evidence.proofSha256, r.evidence.review])
      : digest(['storage-job/1', ...fields]);
  };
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
    // Only v2 records reserve two extra digests at insertion. They still fit
    // within a single local SQLite cell. Legacy rows never grow or change version.
    const bytes = r.evidence ? rowBytes + 192 : rowBytes;
    const record = JSON.stringify(r).padEnd(bytes, ' ');
    check(Buffer.byteLength(record) === bytes);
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
    const reviewed = !!input && Object.hasOwn(input, 'evidence');
    check(
      exact(input, [
        'id',
        'revision',
        'subjectHash',
        'sourceHash',
        'cursorHash',
        'intentHash',
        ...(reviewed ? ['evidence'] : []),
        'volumes',
        ...(scratch === undefined ? [] : ['scratchBytes']),
      ])
    );
    const { id: businessId, revision, subjectHash, sourceHash, cursorHash, intentHash, volumes, scratchBytes } = input;
    const evidence = reviewed ? input.evidence : undefined;
    if (reviewed) {
      check(evidence && exact(evidence, ['proofSha256', 'review']) && sha(evidence.proofSha256) && sha(evidence.review));
    }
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
    const base = {
      revision, inputs, sizes, scratch: scratchBytes ?? null,
      ...(evidence && { evidence: { proofSha256: evidence.proofSha256, review: evidence.review } }),
    };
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
  function matchedRow(input: Readonly<StorageApproval>, key: Readonly<StorageJobKey>): Row | undefined {
    const pinned = verifiedKey(key);
    if (!pinned) return undefined;
    let expected: ReturnType<typeof envelope>;
    try {
      expected = envelope(input);
    } catch {
      return undefined;
    }
    const { businessId, row } = expected;
    if (!same(pinned, keyOf(businessId, row))) return undefined;
    return transaction(false, () => {
      const actual = read(businessId).row;
      if (!actual || actual.unapproved || !same(keyOf(businessId, actual), pinned) || actual.inputs !== row.inputs ||
          !same(actual.evidence, row.evidence) || !same(actual.sizes, row.sizes) || actual.scratch !== row.scratch)
        return undefined;
      return actual;
    });
  }
  function matchesApproval(input: Readonly<StorageApproval>, key: Readonly<StorageJobKey>): boolean {
    return matchedRow(input, key) !== undefined;
  }
  const readClaim: TrustedJournal['readClaim'] = (key, approval) => {
    // Read the claim from the same authenticated snapshot as its approval.
    // A live worker can still dispatch after a false marker was observed.
    const row = matchedRow(approval, key);
    if (!row?.evidence || typeof row.expires !== 'string') return undefined;
    const deadlineMs = Date.parse(row.expires);
    if (!Number.isFinite(deadlineMs) || new Date(deadlineMs).toISOString() !== row.expires ||
        typeof row.dispatched !== 'boolean') return undefined;
    return Object.freeze({ deadlineMs, dispatched: row.dispatched });
  };
  function capacity() {
    return transaction(false, () => capacityOf(count()));
  }
  // The absent-ID decision and quota admission share one writer transaction.
  // Never create a claimable intermediate row for an unapproved intent.
  function register(businessId: string, row: Row) {
    return transaction(true, () => {
      const item = read(businessId);
      if (item.row) return false;
      const used = count();
      if (used >= limit) throw new StorageJournalFullError('limit');
      requireSpace();
      save(item.slot, item.prefix, row, true);
      check(
        db.prepare("UPDATE seals SET tag=? WHERE prefix='count'").run(sign('count', limit, used + 1)).changes === 1
      );
      check(count() === used + 1);
      requireSpace();
      return true;
    });
  }
  function approve(input: Readonly<StorageApproval>): StorageJobKey {
    const { businessId, row } = envelope(input);
    if (!register(businessId, row)) throw Error('Storage ID was already approved or declined');
    return keyOf(businessId, row);
  }
  function declinedIntent(input: Readonly<StorageApproval>) {
    const { businessId, row } = envelope(input);
    check(row.evidence);
    row.expires = false;
    row.unapproved = true;
    row.version = version(businessId, row);
    const result: StorageUnapprovedDecline = Object.freeze({
      state: 'declined-unapproved', key: keyOf(businessId, row), ...row.evidence,
    });
    return { businessId, row, result };
  }
  function declineUnapproved(input: Readonly<StorageApproval>) {
    const { businessId, row, result } = declinedIntent(input);
    return register(businessId, row) ? result : undefined;
  }
  function readUnapprovedDecline(input: Readonly<StorageApproval>) {
    let expected: ReturnType<typeof declinedIntent>;
    try {
      expected = declinedIntent(input);
    } catch {
      return undefined;
    }
    const { businessId, row, result } = expected;
    return transaction(false, () => same(read(businessId).row, row) ? result : undefined);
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
  const withdrawal = (key: Readonly<StorageJobKey>) => sign('withdraw-ready/1', key.version);
  const withdrawalDigest = (key: Readonly<StorageJobKey>) => createHash('sha256').update(withdrawal(key)).digest('hex');
  function entryOf(businessId: string, row: Row): StorageJobEntry {
    return {
      key: keyOf(businessId, row),
      state: row.expires === null ? 'ready' : row.expires === false ? 'withdrawn' : 'started',
      volumes: pins.map(({ maxBytes, ...pin }, i) => ({ ...pin, bytes: row.sizes[i]! })),
      ...(row.scratch === null ? {} : { scratchBytes: row.scratch }),
    };
  }
  const journal: StorageJobJournal = {
    ...(retainCommit && { retainCommit }),
    hasCommitEvidence(input) {
      if (!retainCommit) return false;
      const key = verifiedKey(input);
      if (!key) return false;
      return transaction(false, () => {
        const { row } = read(key.id);
        return !!row?.evidence && !row.unapproved && row.expires !== false && same(key, keyOf(key.id, row)) &&
          sha(row.evidence.proofSha256) && sha(row.evidence.review);
      });
    },
    withdrawalDigest,
    async resolve(businessId) {
      if (!id(businessId)) return undefined;
      return transaction(false, () => {
        const { row } = read(businessId);
        if (!row || row.unapproved) return undefined;
        if (row.expires === null) requireSpace();
        return entryOf(businessId, row);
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
  async function observe(authority: Pick<IOmnitronInfraService, 'observeStorage'>, expected: string, current: StorageStatus) {
    const snapshot = await authority.observeStorage();
    const now = Date.now();
    if (snapshot.owner !== expected || !id(snapshot.id) || snapshot.gaps.length || snapshot.writeVerified !== false ||
        (current.outstanding && storageTopology({ ...snapshot, owner }) !== current.outstandingTopology) ||
        !(Date.parse(snapshot.measuredAt) <= now && now < Date.parse(snapshot.expiresAt))) return undefined;
    const uses = snapshot.volumes.flatMap(v => v.uses);
    for (const pin of pins) {
      const found = uses.filter(u => u.project === project && u.stack === stack && roleOf(pin, u));
      if (found.length !== 1 || found[0]!.containerId !== pin.containerId ||
          found[0]!.startedAt !== pin.startedAt || found[0]!.mount !== pin.mount) return undefined;
    }
    return snapshot;
  }

  const readCommitted: TrustedJournal['readCommitted'] = async input => {
    if (!retainCommit) return undefined;
    try {
      const { authority, successor } = input;
      const key = verifiedKey(input.key);
      if (!key || (successor !== undefined && !storageSuccessor(owner, successor))) return undefined;
      const row = matchedRow(input.approval, key);
      if (!row?.evidence || typeof row.expires !== 'string' || new Date(row.expires).toISOString() !== row.expires ||
          row.dispatched !== true || row.settling !== true || row.outcome !== 'committed' || row.rollback !== false)
        return undefined;

      // Read the independent transaction directly. journal.receipt can write
      // a newly observed outcome and is deliberately not used by this reader.
      const effect = { ...key, outcome: 'committed' as const };
      const matchesEffect = async () => {
        const proof = await readReceipt(key);
        return exact(proof, Object.keys(effect)) && same(proof, effect);
      };
      const confirmation: StorageCommitReceipt = { key, outcome: 'committed', settledRevision: key.revision + 1,
        ...(successor && { successor }) };
      // The controller checks the current grant on both exact-key lookups.
      // A new observation here could supersede another job's settlement sample.
      const status = () => authority.storageStatus({ project, stack, job, commitKey: key,
        ...(successor && { commitSuccessor: successor }) });
      // A later reservation or settlement is independent. Its ticket and
      // topology are not proof of the earlier effect, even under the same ID.
      const confirms = (s: StorageStatus) => {
        const { commitReceipt, outstanding: ticket, revision, recovered } = s;
        if (!Number.isSafeInteger(revision) || revision < confirmation.settledRevision ||
            !id(s.lastCommitted) || (revision === confirmation.settledRevision && s.lastCommitted !== key.id) ||
            typeof s.submitted !== 'boolean' || !commitReceipt ||
            !exact(commitReceipt, Object.keys(confirmation)) || !same(verifiedKey(commitReceipt.key), key) ||
            !same(commitReceipt, confirmation)) return false;
        if (recovered !== undefined && (ticket !== undefined || recovered.id === key.id ||
            recovered.id !== s.lastCommitted || recovered.revision !== revision - 1 ||
            recovered.project !== project || recovered.stack !== stack || recovered.job !== job ||
            recovered.outcome !== 'committed' || !sha(recovered.version) || !sha(recovered.fenceDigest) ||
            !storageSuccessor(recovered.owner, recovered.successor) ||
            (recovered.permitDigest !== undefined && !sha(recovered.permitDigest)))) return false;
        if (s.declined !== undefined && (ticket !== undefined || recovered !== undefined || s.declined.id === key.id ||
            !id(s.declined.id) || s.declined.revision !== revision - 1 || s.declined.project !== project ||
            s.declined.stack !== stack || s.declined.job !== job || !sha(s.declined.version) ||
            !sha(s.declined.withdrawalDigest) || revision === confirmation.settledRevision)) return false;
        if (ticket === undefined) return !s.submitted;
        return id(ticket.batch) && ticket.batch !== key.id && id(ticket.token) &&
          ticket.project === project && ticket.stack === stack && ticket.job === job &&
          (ticket.owner === owner || (successor !== undefined && ticket.owner === successor)) &&
          ticket.revision === revision && Number.isFinite(Date.parse(ticket.expiresAt));
      };
      if (!await matchesEffect()) return undefined;
      const before = await status();
      if (!confirms(before)) return undefined;
      const { revision, lastCommitted } = before;
      if (!await matchesEffect()) return undefined;
      const after = await status();
      if (!confirms(after) || after.revision < revision ||
          (after.revision === revision && after.lastCommitted !== lastCommitted) || input.successor !== successor ||
          !same(verifiedKey(input.key), key) || !same(matchedRow(input.approval, key), row)) return undefined;
      return Object.freeze({ ...confirmation, ...row.evidence });
    } catch {
      // Missing or malformed proofs never authorize replay, settlement or ACK.
      return undefined;
    }
  };

  const readObligation: TrustedJournal['readObligation'] = async (businessId, authority) => {
    if (!id(businessId)) return undefined;
    const load = () => transaction(false, () => read(businessId).row);
    const row = load();
    if (!row?.evidence || row.expires === false) return undefined;
    const entry = entryOf(businessId, row);
    const { key } = entry;
    const scope = { project, stack, job };
    const current = structuredClone(await authority.storageStatus(scope));
    const { outstanding: ticket, submitted } = current;
    if (!ticket || typeof submitted !== 'boolean' || !id(ticket.token) || current.revision !== key.revision ||
        current.lastCommitted === businessId || current.recovered !== undefined || current.declined !== undefined ||
        current.outstandingRetainCommit !== retainCommit ||
        current.outstandingVersionDigest !== createHash('sha256').update(key.version).digest('hex') ||
        current.withdrawalDigest !== withdrawalDigest(key) ||
        !same(ticket, { ...scope, batch: businessId, revision: key.revision, owner, token: ticket.token,
          expiresAt: ticket.expiresAt, observedSettlement: true })) return undefined;
    // Before claim, only the owner has the original deadline. Once claimed
    // both stores must agree. Expiry never erases or renews this debt.
    const deadlineMs = Date.parse(ticket.expiresAt);
    if (!Number.isFinite(deadlineMs) || new Date(deadlineMs).toISOString() !== ticket.expiresAt ||
        (row.expires !== null && (!submitted || ticket.expiresAt !== row.expires))) return undefined;
    const sample = await observe(authority, owner, current);
    if (!sample || (retainCommit && sample.commitReceipts !== true) ||
        !same(await authority.storageStatus(scope), current) || !same(load(), row)) return undefined;
    return {
      ...entry, state: row.expires === null ? 'ready' : 'started', submitted, deadlineMs,
      proofSha256: row.evidence.proofSha256, review: row.evidence.review,
      policy: { ...scope, expectedOwner: owner, destinations: structuredClone(pins),
        ...(retainCommit && { retainCommit }),
        ...(scratch === undefined ? {} : { maxScratchBytes: scratch }) },
    };
  };

  function released(s: StorageStatus) {
    return s.submitted === false && s.outstanding === undefined && s.withdrawalDigest === undefined &&
      s.outstandingTopology === undefined && s.outstandingVersionDigest === undefined;
  }

  async function declineReady({ authority, approval, key: input, release: saved }: StorageDeclineOptions): Promise<boolean> {
    const key = verifiedKey(input);
    if (!key || !matchesApproval(approval, key)) return false;
    // Pin the independent acknowledgement before any callbacks. Two mutually
    // consistent owner reads alone cannot authenticate the original attempt.
    if (saved !== undefined) {
      if (!exact(saved, ['lastDeclineGuard', 'declineAfterMs']) || !validSize(saved.declineAfterMs) ||
          !exact(saved.lastDeclineGuard, ['id', 'owner', 'revision', 'versionDigest', 'topology', 'attemptId',
            'guardId', 'result', 'receiptDigest'])) return false;
      const pin = saved.lastDeclineGuard;
      if (pin.result !== 'approval-won' || pin.owner !== key.owner || pin.id !== key.id || pin.revision !== key.revision ||
          !storageUuid(pin.attemptId) || !storageUuid(pin.guardId) || pin.guardId === pin.attemptId ||
          !sha(pin.receiptDigest) || !sha(pin.topology) || !approval.evidence ||
          pin.versionDigest !== createHash('sha256').update(declinedIntent(approval).result.key.version).digest('hex')) return false;
    }
    const release = structuredClone(saved);
    const scope = { project, stack, job };
    const readStatus = () => authority.storageStatus({ ...scope, declineId: key.id });
    const matchesRelease = (s: StorageStatus, floor: number) => {
      const scopedCheck = s.declineCheck;
      if (!scopedCheck || s.declineGuard !== undefined || s.recoveryPermitDigest !== undefined ||
          s.recoveryAcquiredMs !== undefined || !Number.isSafeInteger(scopedCheck.sampledAfterMs) ||
          scopedCheck.sampledAfterMs < floor || !same(scopedCheck, { id: key.id, released: release !== undefined,
            sampledAfterMs: scopedCheck.sampledAfterMs })) return false;
      const { lastDeclineGuard, declineAfterMs } = s;
      return release ? same(release, { lastDeclineGuard, declineAfterMs })
        : lastDeclineGuard === undefined && declineAfterMs === undefined;
    };
    const expected = { ...key, withdrawalDigest: withdrawalDigest(key) };
    const confirmed = (s: StorageStatus) => s.revision === key.revision + 1 && s.lastCommitted !== key.id &&
      (s.lastCommitted === undefined || id(s.lastCommitted)) && released(s) &&
      s.recovered === undefined && same(s.declined, expected);
    const state = transaction(false, () => read(key.id).row?.expires);
    if (state !== null && state !== false) return false;
    const current = structuredClone(await readStatus());
    if (!current.declineCheck || !matchesRelease(current, release?.declineAfterMs ?? 0)) return false;
    const floor = current.declineCheck.sampledAfterMs;
    const readConfirmation = async () => {
      const status = await readStatus();
      return matchesRelease(status, floor) && confirmed(status) && await readReceipt(key) === undefined;
    };
    const { outstanding: ticket, submitted } = current;
    // A read while the one decline request is still in flight must not
    // supersede its observation by starting another inventory scan.
    if ((state === false && !confirmed(current)) || current.lastCommitted === key.id ||
        await readReceipt(key) !== undefined) return false;
    const snapshot = await observe(authority, owner, current);
    if (snapshot?.readyDecline !== true || (release && release.lastDeclineGuard.topology !== storageTopology(snapshot))) return false;
    // After a lost reply this is strictly a read. A missing request cannot
    // be distinguished from one that is still in transit.
    if (state === false) return readConfirmation();
    // An observation shared with an earlier reader can predate release.
    // Compare only owner timestamps before consuming the one withdrawal.
    if (!(Date.parse(snapshot.measuredAt) > floor)) return false;
    if (current.revision !== key.revision || typeof submitted !== 'boolean' ||
        (ticket === undefined ? !released(current) : !ticket || !id(ticket.token) || !Number.isFinite(Date.parse(ticket.expiresAt)) ||
          current.outstandingVersionDigest !== createHash('sha256').update(key.version).digest('hex') ||
          current.withdrawalDigest !== expected.withdrawalDigest ||
          !same(ticket, { ...scope, owner, batch: key.id, revision: key.revision, token: ticket.token,
            expiresAt: ticket.expiresAt, observedSettlement: true }))) return false;
    // Inventory and owner reads can outlive a late application acknowledgement.
    // Check it again immediately before competing with claim on the ready row.
    if (await readReceipt(key) !== undefined || !same(await readStatus(), current) ||
        !matchesApproval(approval, key) ||
        !update(key, row => {
          if (row.expires !== null || row.dispatched || row.outcome !== null || row.settling || row.rollback) return false;
          row.expires = false;
          return true;
        })) return false;
    // Only the durable CAS winner can disclose this proof to the controller.
    await authority.settleStorage({ outcome: 'declined-ready', key, proof: withdrawal(key), snapshot: snapshot.id,
      submitted, ...(ticket && { ticket }), ...(release && { release: structuredClone(release) }) });
    return readConfirmation();
  }

  async function recoverCommitted({ authority, successor, approval, readFence, key: input, permit }: StorageRecoveryOptions): Promise<boolean> {
    const key = verifiedKey(input);
    if (!key || !storageSuccessor(owner, successor) || !matchesApproval(approval, key)) return false;
    const permitDigest = permit === undefined ? undefined : storageRecoveryDigest(permit);
    if (permit !== undefined && (!permitDigest || !same(permit.key, key) || permit.successor !== successor ||
        !same(approval.evidence, { proofSha256: permit.proofSha256, review: permit.review }))) return false;
    const measured = permit && Date.parse(permit.measuredAt);
    const expires = permit && Date.parse(permit.expiresAt);
    const acquisitionSample = permit?.snapshotId;
    const scope = { project, stack, job };
    const evidence = Object.freeze({ ...key, outcome: 'committed' as const });
    const recovery = structuredClone(await readFence(key));
    if (!recovery || !sha(recovery.fenceDigest) ||
        !same(recovery, { ...evidence, successor, fenceDigest: recovery.fenceDigest,
          ...(permitDigest && { permitDigest }) }) ||
        !same(await receipt(key), evidence)) return false;

    const current = structuredClone(await authority.storageStatus(scope));
    const ticket = current.outstanding;
    // The request can spend time in transit. Comparing with measuredAt
    // alone can burn the journal CAS on a sample older than the guard.
    const assignedAt = current.recoveryAcquiredMs;
    if (current.recoveryPermitDigest !== permitDigest || (permitDigest === undefined ? assignedAt !== undefined :
        assignedAt === undefined || !validSize(assignedAt) || assignedAt < measured! || assignedAt >= expires!)) return false;
    const confirmed = (status: typeof current) => status.revision === key.revision + 1 &&
      released(status) && status.declined === undefined && status.lastCommitted === key.id &&
      status.recoveryPermitDigest === permitDigest && status.recoveryAcquiredMs === assignedAt && same(status.recovered, recovery);
    const claimed = () => transaction(false, () => read(key.id).row?.settling === 'recovery');
    if (!ticket) {
      if (!confirmed(current) || !claimed() || !(await observe(authority, successor, current))) return false;
      return confirmed(await authority.storageStatus(scope));
    }
    // The winning settlement depends on its observation remaining current.
    // A competing reader may resume on either side of an asynchronous lookup.
    if (current.submitted !== true || current.revision !== key.revision || current.lastCommitted === key.id ||
        current.outstandingVersionDigest !== createHash('sha256').update(key.version).digest('hex') || !id(ticket.token) ||
        !same(ticket, { ...scope, owner, batch: key.id, revision: key.revision, token: ticket.token,
          expiresAt: ticket.expiresAt, observedSettlement: true }) ||
        claimed()) return false;
    const first = await observe(authority, successor, current);
    if (!first || !(Date.parse(first.measuredAt) > Date.parse(ticket.expiresAt))) return false;

    // The normal settlement might already have been claimed before a crash.
    // A separate durable CAS allows one recovery, including across processes.
    // Complete all application reads before consuming that one attempt.
    if (!same(await readFence(key), recovery) || !same(await receipt(key), evidence) ||
        !matchesApproval(approval, key) || !same(await authority.storageStatus(scope), current) || claimed()) return false;
    const snapshot = await observe(authority, successor, current);
    if (!snapshot || snapshot.id === first.id || snapshot.id === acquisitionSample ||
        !(Date.parse(snapshot.measuredAt) > Math.max(assignedAt ?? 0, Date.parse(ticket.expiresAt))) ||
        !update(key, r => {
          if (r.settling === 'recovery' || r.expires !== ticket.expiresAt || !r.dispatched || r.outcome !== 'committed') return false;
          r.settling = 'recovery';
          return true;
        })) return false;
    await authority.settleStorage({ ticket, outcome: 'committed', snapshot: snapshot.id, recovery });
    return confirmed(await authority.storageStatus(scope));
  }
  return Object.freeze({ journal: Object.freeze(journal), approve,
    unapprovedKey: (input: Readonly<StorageApproval>) => declinedIntent(input).result.key,
    declineUnapproved, readUnapprovedDecline,
    matchesApproval, readClaim, readCommitted, readObligation,
    declineReady, recoverCommitted, capacity, close });
}
