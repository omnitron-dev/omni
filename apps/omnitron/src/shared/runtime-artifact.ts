import fs from 'node:fs/promises';
import { constants, type BigIntStats } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

export interface RuntimeArtifact {
  protocol: 1;
  sha256: string;
  platform: string;
  arch: string;
  nodeVersion: string;
  packages: number;
}

type Metadata = readonly [size: bigint, ...identity: bigint[]];
type RuntimeSnapshot = Map<string, Metadata>;
const metadata = (stat: BigIntStats): Metadata => [stat.size, stat.dev, stat.ino, stat.mode, stat.uid, stat.gid,
  stat.nlink, stat.mtimeNs, stat.ctimeNs];
const same = (before: Metadata, after: Metadata): boolean => before.every((value, index) => value === after[index]);
const AUDIT_CONCURRENCY = 16;
const SMALL_FILE_BYTES = 256n * 1024n;
const PREFETCH_BYTES = SMALL_FILE_BYTES * BigInt(AUDIT_CONCURRENCY);
const PREFETCH_ENTRIES = 32 * AUDIT_CONCURRENCY;

/** A failed audit must settle its other filesystem operations before its caller can clean up or retry. */
async function settle<T>(pending: Promise<T>[]): Promise<T[]> {
  const results = await Promise.allSettled(pending);
  const failed = results.find(result => result.status === 'rejected');
  if (failed?.status === 'rejected') throw failed.reason;
  return results.map(result => (result as PromiseFulfilledResult<T>).value);
}

interface RuntimeEntry {
  relative: string;
  absolute: string;
  stat: BigIntStats;
  before: Metadata;
  children?: string[];
  link?: string;
  receive?: ((sha256: string) => void) | undefined;
}

// Let the next sibling start as soon as any reader finishes its metadata,
// without changing traversal order or admitting children until the whole
// window is valid. On failure, drain readers and report the earliest name.
async function inspectFrontier(names: string[], inspect: (name: string) => Promise<RuntimeEntry>) {
  if (names.length <= AUDIT_CONCURRENCY) return settle(names.map(inspect));
  const entries = new Array<RuntimeEntry>(names.length);
  const errors = new Map<number, unknown>();
  let cursor = 0;
  await settle(Array.from({ length: AUDIT_CONCURRENCY }, async () => {
    while (!errors.size && cursor < names.length) {
      const index = cursor++;
      try { entries[index] = await inspect(names[index]!); }
      catch (error) { errors.set(index, error); }
    }
  }));
  if (errors.size) throw errors.get(Math.min(...errors.keys()));
  return entries;
}

// Keep the original batches for error order and freshness checks, but let
// free readers advance past a pending small file. A window ends on a batch
// boundary and retains at most the former 4 MiB of small-file payload.
async function prefetch(
  ordered: RuntimeEntry[], offset: number, read: (entry: RuntimeEntry) => Promise<Buffer | undefined>,
) {
  let end = offset, size = 0n;
  const jobs: number[] = [];
  while (end < ordered.length && end - offset < PREFETCH_ENTRIES) {
    const next = Math.min(end + AUDIT_CONCURRENCY, ordered.length);
    const prior = jobs.length;
    for (let i = end; i < next; i++) {
      const entry = ordered[i]!;
      if (!entry.stat.isFile() || entry.relative === 'RUNTIME.json' || entry.stat.size > SMALL_FILE_BYTES) continue;
      size += entry.stat.size;
      jobs.push(i);
    }
    if (size > PREFETCH_BYTES) {
      jobs.length = prior;
      break;
    }
    end = next;
  }
  const buffers = new Map<number, Buffer>();
  const errors = new Map<number, unknown>();
  let cursor = 0;
  await settle(Array.from({ length: Math.min(jobs.length, AUDIT_CONCURRENCY) }, async () => {
    while (!errors.size && cursor < jobs.length) {
      const index = jobs[cursor++]!;
      try {
        const buffer = await read(ordered[index]!);
        if (buffer === undefined) throw Error('Expected a buffered runtime file');
        buffers.set(index, buffer);
      } catch (error) {
        // All earlier jobs have already started. Drain them before selecting
        // the earliest failed batch, including earlier large-file checks.
        errors.set(index, error);
      }
    }
  }));
  return { end, buffers, errors };
}

// Additional read-only policy evaluated inside the existing byte audit.
// A regular file may request an independent digest over the same chunks.
type EntryAudit = (relative: string, stat: Readonly<BigIntStats>, link?: string) => ((sha256: string) => void) | undefined;

/** Protocol 1 uses this prefix for regular-file bytes and this complete record for a link. */
export function runtimeDigestRecord(relative: string, entry: { mode: number } | { link: string }): string {
  return 'link' in entry ? `link\0${relative}\0${entry.link}\0` : `file\0${relative}\0${entry.mode & 0o111}\0`;
}

/** The same walk owns byte admission and subsequent metadata freshness checks. */
async function inspectTree(root: string, unchangedSince?: number, check?: RuntimeSnapshot | 'before-final-snapshot',
  audit?: EntryAudit): Promise<{ sha256: string; entries: RuntimeSnapshot }> {
  const expected = check instanceof Map ? check : undefined;
  const digest = createHash('sha256'), entries: RuntimeSnapshot = new Map();
  const deadline = unchangedSince === undefined ? undefined : BigInt(Math.trunc(unchangedSince * 1_000_000));
  const inventory = new Map<string, RuntimeEntry>(), pending = [''];
  let files = 0;
  const inspect = async (relative: string): Promise<RuntimeEntry> => {
    const absolute = path.join(root, relative);
    const stat = await fs.lstat(absolute, { bigint: true }), before = metadata(stat);
    if (deadline !== undefined && stat.ctimeNs > deadline) throw new Error(`Runtime entry changed after process startup: ${relative || '.'}`);
    if (process.getuid && stat.uid !== BigInt(process.getuid())) throw new Error(`Runtime entry belongs to another user: ${relative || '.'}`);
    if (expected && (!expected.has(relative) || !same(expected.get(relative)!, before)))
      throw new Error(`Runtime entry changed after verification: ${relative || '.'}`);
    const entry: RuntimeEntry = { relative, absolute, stat, before };
    if (audit && !stat.isSymbolicLink()) entry.receive = audit(relative, Object.freeze(stat));
    if (stat.isSymbolicLink()) {
      const target = await fs.readlink(absolute);
      if (audit) audit(relative, Object.freeze(stat), target);
      const real = await fs.realpath(absolute);
      if (!real.startsWith(root + path.sep)) throw new Error(`Runtime dependency escapes its release: ${relative}`);
      entry.link = target;
    } else if (stat.isDirectory()) {
      if ((stat.mode & 0o022n) !== 0n) throw new Error(`Runtime directory is writable by other users: ${relative || '.'}`);
      entry.children = (await fs.readdir(absolute)).sort().map(name => path.join(relative, name));
    } else if (stat.isFile()) {
      if (relative !== 'RUNTIME.json' && ++files > 200_000) throw new Error('Runtime exceeds file audit capacity');
      if ((stat.mode & 0o022n) !== 0n) throw new Error(`Runtime file is writable by other users: ${relative}`);
    } else throw new Error(`Unsupported runtime file: ${relative}`);
    return entry;
  };

  // Only a bounded frontier performs I/O. Hash order is independent of completion order.
  // Keep the previous scheduling boundary for caller-provided policy callbacks.
  const window = audit ? AUDIT_CONCURRENCY : PREFETCH_ENTRIES;
  for (let offset = 0; offset < pending.length;) {
    const next = pending.slice(offset, offset + window);
    offset += next.length;
    const batch = await inspectFrontier(next, inspect);
    for (const entry of batch) {
      // A freshness walk needs the full set of names and identities, but
      // only directories and links need another structural check at the end.
      if (!expected || !entry.stat.isFile()) inventory.set(entry.relative, entry);
      entries.set(entry.relative, entry.before);
      for (const child of entry.children ?? []) pending.push(child);
    }
  }
  if (expected && entries.size !== expected.size) throw new Error('Runtime inventory changed after verification');

  const recheck = async (entry: RuntimeEntry): Promise<void> => {
    if (!same(entry.before, metadata(await fs.lstat(entry.absolute, { bigint: true }))))
      throw new Error(`Runtime entry changed during verification: ${entry.relative || '.'}`);
  };
  if (!expected) {
    // Protocol 1 is depth-first name order, not a sort of complete paths (a/x precedes a-x).
    const ordered: RuntimeEntry[] = [], stack = [''];
    while (stack.length) {
      const entry = inventory.get(stack.pop()!)!;
      if (entry.children) {
        for (let index = entry.children.length - 1; index >= 0; index--) stack.push(entry.children[index]!);
      }
      else ordered.push(entry);
    }
    const read = async (entry: RuntimeEntry, small: boolean): Promise<Buffer | undefined> => {
      const handle = await fs.open(entry.absolute, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        if (!same(entry.before, metadata(await handle.stat({ bigint: true }))))
          throw new Error(`Runtime entry changed while opening: ${entry.relative}`);
        if (small) {
          // Bound memory even if the file grows; the post-read metadata check rejects any growth.
          const buffer = Buffer.allocUnsafe(Number(entry.stat.size));
          let length = 0;
          while (length < buffer.length) {
            const { bytesRead } = await handle.read(buffer, length, buffer.length - length, null);
            if (!bytesRead) break;
            length += bytesRead;
          }
          if (BigInt(length) !== entry.stat.size) throw new Error(`Runtime entry changed while reading: ${entry.relative}`);
          entry.receive?.(createHash('sha256').update(buffer).digest('hex'));
          return buffer.subarray(0, length);
        }
        let length = 0;
        const separate = entry.receive && createHash('sha256');
        for await (const chunk of handle.createReadStream({ autoClose: false, highWaterMark: 1024 * 1024,
          end: Number(entry.stat.size) - 1 })) {
          digest.update(chunk); separate?.update(chunk); length += chunk.length;
        }
        if (BigInt(length) !== entry.stat.size) throw new Error(`Runtime entry changed while reading: ${entry.relative}`);
        if (separate) entry.receive!(separate.digest('hex'));
      } finally { await handle.close(); }
      return undefined;
    };
    for (let offset = 0; offset < ordered.length;) {
      const { end, buffers, errors } = await prefetch(ordered, offset, entry => read(entry, true));
      for (; offset < end; offset += AUDIT_CONCURRENCY) {
        const batch = ordered.slice(offset, offset + AUDIT_CONCURRENCY);
        for (let index = offset; index < offset + batch.length; index++) {
          if (errors.has(index)) throw errors.get(index);
        }
        for (const [index, entry] of batch.entries()) {
          if (entry.relative === 'RUNTIME.json') continue;
          if (entry.link !== undefined) digest.update(runtimeDigestRecord(entry.relative, { link: entry.link }));
          else {
            digest.update(runtimeDigestRecord(entry.relative, { mode: Number(entry.stat.mode) }));
            const buffer = buffers.get(offset + index);
            if (buffer !== undefined) digest.update(buffer);
            else await read(entry, false);
            digest.update('\0');
          }
        }
        // The sealed reader checks all names after the last byte, including
        // early files modified while later batches were being read. Standalone
        // digests and producers still check each batch before returning/writing.
        if (check !== 'before-final-snapshot') await settle(batch.map(recheck));
      }
    }
  }
  // Metadata-only files finish at lstat; links and directories must remain stable through the whole walk.
  const structural = [...inventory.values()].filter(entry => !entry.stat.isFile());
  for (let offset = 0; offset < structural.length; offset += AUDIT_CONCURRENCY)
    await settle(structural.slice(offset, offset + AUDIT_CONCURRENCY).map(recheck));
  return { sha256: digest.digest('hex'), entries };
}

/** Hash bytes and relative links; no dependency may escape the immutable release. */
export async function runtimeArtifactDigest(root: string, unchangedSince?: number): Promise<string> {
  return (await inspectTree(await fs.realpath(root), unchangedSince)).sha256;
}

/** Inspect a sealed build for distribution without executing its Node binary. */
export async function readRuntimeManifest(root: string): Promise<RuntimeArtifact> {
  const manifestFile = path.join(root, 'RUNTIME.json');
  const stat = await fs.lstat(manifestFile);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 16_384 || (stat.mode & 0o022) !== 0 ||
      (process.getuid && stat.uid !== process.getuid())) throw new Error('Runtime manifest must be a bounded regular file owned by this user');
  const manifest = JSON.parse(await fs.readFile(manifestFile, 'utf8')) as RuntimeArtifact;
  if (manifest.protocol !== 1 || !/^[a-f0-9]{64}$/.test(manifest.sha256)) throw new Error('Invalid runtime manifest');
  return manifest;
}

/** Produce the protocol-1 manifest in a new, private build directory.
 * Take the same bytes + freshness proof as the reader without hashing all
 * packages twice. No proof crosses the process boundary to the installer. */
export async function sealRuntimeArtifact(root: string, packages: number): Promise<RuntimeArtifact> {
  if (!Number.isSafeInteger(packages) || packages < 1) throw Error('Invalid runtime package count');
  const directory = await fs.lstat(root, { bigint: true });
  if (!directory.isDirectory() || (directory.mode & 0o022n) !== 0n ||
      (process.getuid && directory.uid !== BigInt(process.getuid())))
    throw Error('Runtime sealing requires a directory controlled by the producer');
  root = await fs.realpath(root);
  // Reserve the name before the walk. This keeps the root directory's ctime
  // in the proof and prevents overwriting any existing file or link.
  const name = 'RUNTIME.json';
  const handle = await fs.open(path.join(root, name), 'wx', 0o600);
  try {
    const current = await fs.lstat(root, { bigint: true });
    if (current.dev !== directory.dev || current.ino !== directory.ino)
      throw Error('Runtime directory changed during sealing');
    const initial = await handle.stat({ bigint: true });
    const { sha256, entries } = await inspectTree(root);
    const reserved = entries.get(name);
    if (initial.nlink !== 1n || !reserved || !same(reserved, metadata(initial)) ||
        !same(reserved, metadata(await handle.stat({ bigint: true }))))
      throw Error('Runtime manifest changed during sealing');
    const manifest: RuntimeArtifact = { protocol: 1, sha256, platform: process.platform,
      arch: process.arch, nodeVersion: process.version, packages };
    await handle.writeFile(JSON.stringify(manifest) + '\n');
    // Only the contents of the reserved inode may have changed. Verify the
    // installed name and every entry against the original byte walk.
    const written = await handle.stat({ bigint: true });
    if (written.uid !== initial.uid || written.gid !== initial.gid || written.mode !== initial.mode ||
        written.nlink !== 1n || !isDeepStrictEqual(await readRuntimeManifest(root), manifest))
      throw Error('Runtime manifest changed during sealing');
    entries.set(name, metadata(written));
    await inspectTree(root, undefined, entries);
    return manifest;
  } finally { await handle.close(); }
}

/** A process-local proof can be reused only while the complete filesystem snapshot stays unchanged.
 * Extra reads run after matching the digest and before the final snapshot.
 * Keep them side-effect free and consume their results only once inspection succeeds. */
export async function inspectRuntimeArtifact(root: string, expectedHash?: string, unchangedSince?: number,
  readDetails?: (directory: string) => Promise<void>, audit?: EntryAudit): Promise<{
  manifest: RuntimeArtifact; copyBytes: (blockSize: bigint) => bigint; assertUnchanged: () => Promise<void>;
}> {
  root = await fs.realpath(root);
  const manifestBefore = metadata(await fs.lstat(path.join(root, 'RUNTIME.json'), { bigint: true }));
  const manifest = await readRuntimeManifest(root);
  if (manifest.platform !== process.platform || manifest.arch !== process.arch ||
      (expectedHash && expectedHash !== manifest.sha256)) throw new Error('Runtime manifest does not match this release or host');
  const inspected = await inspectTree(root, unchangedSince, 'before-final-snapshot', audit);
  const manifestAfter = inspected.entries.get('RUNTIME.json');
  if (!manifestAfter || !same(manifestBefore, manifestAfter)) throw new Error('Runtime manifest changed during verification');
  if (inspected.sha256 !== manifest.sha256) throw new Error('Runtime files or dependencies changed after sealing; activation is refused');
  let valid = true;
  const assertUnchanged = async () => {
    if (!valid) throw new Error('Runtime verification was invalidated by a filesystem change');
    try {
      if (await fs.realpath(root) !== root) throw new Error('Runtime directory changed after verification');
      await inspectTree(root, unchangedSince, inspected.entries);
    } catch (error) { valid = false; throw error; }
  };
  // One final check covers changes during hashing and any subsequent reads.
  if (readDetails) await readDetails(root);
  await assertUnchanged();
  // Count the actual entries already inspected, including directories, links
  // and the manifest. A clone may fall back to a full copy on another volume.
  const copyBytes = (blockSize: bigint) => {
    if (blockSize <= 0n) throw Error('Invalid runtime destination block size');
    let blocks = 0n;
    for (const [size] of inspected.entries.values())
      blocks += size > 0n ? (size + blockSize - 1n) / blockSize : 1n;
    return blocks * blockSize;
  };
  return { manifest: Object.freeze(manifest), copyBytes, assertUnchanged };
}

export async function verifyRuntimeArtifact(root: string, expectedHash?: string, unchangedSince?: number): Promise<RuntimeArtifact> {
  return (await inspectRuntimeArtifact(root, expectedHash, unchangedSince)).manifest;
}
