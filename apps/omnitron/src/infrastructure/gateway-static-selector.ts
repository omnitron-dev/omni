import { createHash, randomUUID } from 'node:crypto';
import { access, chmod, constants, lstat, mkdir, mkdtemp, open, opendir, readFile, readlink, realpath, rename, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { withKernelFileLock } from '@xec-sh/ops/utils/file-lock';
import { readPrivateRecord, writePrivateRecord } from '../daemon/execution-journal.js';
import { releaseTreeDigest } from '../release/runtime-provenance.js';

const build = /^[a-f0-9]{16}$/;
const tree = /^[a-f0-9]{64}$/;
const current = /^current-[a-zA-Z0-9][a-zA-Z0-9_.-]{0,126}-[a-zA-Z0-9][a-zA-Z0-9_.-]{0,126}$/;

export interface DirectGatewayOptions {
  check?: boolean;
  previous?: string;
  targetBuild?: string;
  sourceGeneration?: string;
  sourceTree?: string;
  targetTree?: string;
}

function selection(digest: string | undefined, options: DirectGatewayOptions) {
  const { check, previous, targetBuild, sourceTree, targetTree, sourceGeneration } = options;
  if ([previous, targetBuild, sourceTree, targetTree, sourceGeneration].every(value => value === undefined)) {
    if (!!check === (digest !== undefined)) throw Error('Specify exactly one build or --check');
    return undefined;
  }
  if (digest !== undefined || !!check === (previous !== undefined) ||
      (check ? sourceGeneration !== undefined : !sourceGeneration || !tree.test(sourceGeneration)) ||
      !targetBuild || !build.test(targetBuild) || (previous !== undefined && !build.test(previous)) ||
      !sourceTree || !tree.test(sourceTree) || !targetTree || !tree.test(targetTree) ||
      sourceTree === targetTree || previous === targetBuild)
    throw Error('Specify --target-build, --source-tree, --target-tree and either --check or both --previous and --source-generation');
  return { previous, digest: targetBuild, sourceTree, targetTree, sourceGeneration };
}

async function optional<T>(read: () => Promise<T>) {
  try { return await read(); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

async function directory(path: string) {
  const st = await lstat(path);
  if (!st.isDirectory() || (st.mode & 0o022) !== 0 || (st.uid !== 0 && st.uid !== process.getuid?.()) ||
      await realpath(path) !== path) throw Error('Unsafe gateway build directory');
  return st;
}

async function verifyBuild(path: string, expected: string, freshlyExtracted = false) {
  const stat = await directory(path);
  const publisher = stat.uid === 0 ? 'administrator' : 'service';
  if ((stat.mode & 0o005) !== 0o005) throw Error('Private gateway directory');
  const { archiveEntries } = await import('../release/portable-archive.js');
  for await (const entry of archiveEntries(path)) {
    if (entry.link || entry.relative === '.omnitron-release.json' || entry.relative === '.artifact-sha256')
      throw Error('Gateway content cannot contain links or reserved release records');
    const item = await lstat(entry.file);
    const required = entry.directory ? 0o005 : 0o004;
    if ((item.mode & required) !== required) {
      // A restrictive umask must not make the newly extracted public
      // bundle unreadable to nginx. Never repair an already published tree.
      if (!freshlyExtracted || item.uid !== stat.uid || !(item.isDirectory() || (item.isFile() && item.nlink === 1)))
        throw Error('Public gateway content requires readable files and traversable directories');
      await chmod(entry.file, entry.directory || item.mode & 0o111 ? 0o755 : 0o644);
    }
  }
  if (await releaseTreeDigest(path, true, false, [], async () => false, publisher) !== expected)
    throw Error('Gateway static tree differs from release');
}

// A matching destination alone cannot prove which build it replaced. Bind the
// durable pair to the staged link itself, whose identity survives rename.
async function linkIdentity(path: string) {
  const stat = await lstat(path, { bigint: true });
  if (!stat.isSymbolicLink() || stat.nlink !== 1n) throw Error('Invalid gateway selector');
  return [stat.dev, stat.ino, stat.birthtimeNs, stat.mtimeNs].join(':');
}

// The publisher must be able to replace the link and open its parent for fsync.
// Check the receiver's actual access without creating a probe or taking the lock.
async function reviewPublicationAccess(root: string, locks: string, file: string) {
  await access(root, constants.R_OK | constants.W_OK | constants.X_OK);
  const parent = await optional(() => lstat(locks));
  if (!parent) return;
  if (!parent.isDirectory() || (parent.mode & 0o077) || parent.uid !== process.getuid?.())
    throw Error('Unsafe gateway lock directory');
  const lock = await optional(() => lstat(file));
  if (!lock) {
    await access(locks, constants.W_OK | constants.X_OK);
    return;
  }
  if (!lock.isFile() || lock.nlink !== 1 || (lock.mode & 0o022) || lock.uid !== process.getuid?.())
    throw Error('Unsafe gateway lock file');
  await access(file, constants.R_OK | constants.W_OK);
}

export function gatewayUploadPath(root: string, upload: string) {
  if (typeof upload !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(upload))
    throw Error('Invalid gateway upload');
  return join(root, '.gateway-locks', 'gateway-' + upload + '.tar.gz');
}

/** Read-only inspection on the managed recipient.
 * The old receiver rejected a root-owned archive before entering its cleanup block.
 * Never open it for writing or use it as the source of another publication. */
export async function inspectGatewayRefusal(root: string, link: string, archive: string, bytes: number,
  legacy?: { startedAt: string; finishedAt: string }) {
  const uid = process.getuid?.(), gid = process.getgid?.();
  if (!uid || !gid || uid !== process.geteuid?.() || gid !== process.getegid?.() ||
      !current.test(link) || link.length > 230 || !tree.test(archive) || !Number.isSafeInteger(bytes) || bytes < 1)
    throw Error('Invalid gateway refusal input');
  const locks = root + '/.gateway-locks', selected = root + '/' + link;
  const dest = root + '/' + archive.slice(0, 16);
  const snapshot = async () => {
    const base = await directory(root), parent = await lstat(locks);
    if (base.uid !== uid || (base.mode & 0o005) !== 0o005 ||
        !parent.isDirectory() || parent.uid !== uid || parent.gid !== gid || (parent.mode & 0o7777) !== 0o700)
      throw Error('Unverified gateway publication root');
    await reviewPublicationAccess(root, locks, join(locks, 'prepare-static.lock'));
    if (await optional(() => lstat(dest)) || await optional(() => lstat(dest + '.delivered')))
      throw Error('Gateway build already present or partially published');
    const generation = await linkIdentity(selected), previous = await readlink(selected);
    if (!build.test(previous) || previous === archive.slice(0, 16))
      throw Error('Unverified direct gateway selector');
    const active = await directory(join(root, previous));
    return [base.dev, base.ino, parent.dev, parent.ino, previous, generation, active.dev, active.ino].join(':');
  };
  const initial = await snapshot();
  let rejected: string | undefined;
  if (legacy) {
    const start = Date.parse(legacy.startedAt), end = Date.parse(legacy.finishedAt);
    if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || new Date(start).toISOString() !== legacy.startedAt ||
        new Date(end).toISOString() !== legacy.finishedAt) throw Error('Invalid gateway rejection interval');
    const identity = (st: import('node:fs').BigIntStats) =>
      [st.dev, st.ino, st.uid, st.gid, st.mode, st.nlink, st.size, st.ctimeNs, st.mtimeNs].join(':');
    for await (const entry of await opendir(locks)) {
      if (!/^gateway-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}\.tar\.gz$/.test(entry.name)) continue;
      const file = locks + '/' + entry.name, st = await lstat(file, { bigint: true });
      if (st.ctimeMs < start || st.ctimeMs > end) continue;
      if (rejected || !st.isFile() || st.uid !== 0n || st.gid !== 0n || st.nlink !== 1n ||
          (st.mode & 0o7777n) !== 0o644n || st.size !== BigInt(bytes) || st.mtimeMs < start || st.mtimeMs > end ||
          await realpath(file) !== file) throw Error('Ambiguous or unsafe gateway rejection');
      const fd = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        if (identity(await fd.stat({ bigint: true })) !== identity(st)) throw Error('Gateway upload changed');
        const sum = createHash('sha256');
        for await (const chunk of fd.createReadStream({ autoClose: false, end: bytes - 1 })) sum.update(chunk);
        if (sum.digest('hex') !== archive || identity(await lstat(file, { bigint: true })) !== identity(st))
          throw Error('Rejected gateway archive differs from the publication');
        rejected = entry.name + ':' + identity(st);
      } finally { await fd.close(); }
    }
    if (!rejected) throw Error('Missing original gateway rejection');
  }
  if (await snapshot() !== initial) throw Error('Direct gateway selection changed');
  return createHash('sha256').update(JSON.stringify([initial, archive, bytes, rejected])).digest('hex');
}

/** The receiver has no target path argument. An existing ID is either
 * verified in place or refused, including any incomplete older publication. */
export async function stageGatewayBuild(root: string, archive: string, expected: string, upload?: string) {
  if (!tree.test(archive) || !tree.test(expected)) throw Error('Invalid gateway archive or tree digest');
  const file = upload === undefined ? undefined : gatewayUploadPath(root, upload);
  const digest = archive.slice(0, 16);
  const result = { digest, archive, tree: expected };
  const destination = join(root, digest), marker = destination + '.delivered';
  const locks = join(root, '.gateway-locks'), lock = join(locks, 'prepare-static.lock');
  if (((await directory(root)).mode & 0o005) !== 0o005) throw Error('Gateway root must be publicly traversable');
  await reviewPublicationAccess(root, locks, lock);
  await mkdir(locks, { mode: 0o700, recursive: true });
  return withKernelFileLock(lock, async () => {
    const { sha256File } = await import('../release/portable-archive.js');
    const existing = await optional(() => lstat(destination));
    const delivery = await optional(() => lstat(marker));
    if (existing || delivery) {
      if (!existing || !delivery?.isFile() || delivery.size !== digest.length || delivery.nlink !== 1 ||
          (delivery.mode & 0o022) || delivery.uid !== existing.uid || await readFile(marker, 'utf8') !== digest)
        throw Error('Refusing an incomplete or untrusted gateway build');
      await verifyBuild(destination, expected);
      return { ...result, ready: true };
    }
    if (!file) return { ...result, ready: false, upload: randomUUID() };
    const stat = await lstat(file);
    if (!stat.isFile() || stat.uid !== process.getuid?.() || stat.nlink !== 1 || stat.mode & 0o022 ||
        await realpath(file) !== file) throw Error('Unsafe gateway upload');
    const staged = await mkdtemp(join(locks, 'tree-'));
    try {
      if (await sha256File(file) !== archive) throw Error('Gateway archive digest changed');
      const { extractFrozenArchive } = await import('../release/frozen-installation.js');
      await extractFrozenArchive(file, staged);
      await chmod(staged, 0o755);
      await verifyBuild(staged, expected, true);
      // Exclusive creation is the no-clobber boundary. Rename may only
      // replace our own empty reservation under the host and staging locks.
      await mkdir(destination, { mode: 0o700 });
      await rename(staged, destination);
      await writeFile(marker, digest, { flag: 'wx', mode: 0o644 });
      const parent = await open(root, 'r');
      try { await parent.sync(); } finally { await parent.close(); }
      return { ...result, ready: true };
    } finally {
      await rm(staged, { recursive: true, force: true });
      const remaining = await optional(() => lstat(file));
      if (remaining && remaining.dev === stat.dev && remaining.ino === stat.ino && remaining.nlink === 1)
        await unlink(file);
    }
  });
}

/** The same lock as GatewayHandoff.adopt. A partial adoption owns the link too:
 * seeing the old direct symlink is insufficient when the live slot is already published. */
export async function selectDirectGatewayBuild(root: string, link: string, positional?: string,
  options: DirectGatewayOptions = { check: positional === undefined }) {
  if (!current.test(link) || link.length > 230 || (positional !== undefined && !build.test(positional)))
    throw Error('Invalid gateway selector or build');
  const pair = selection(positional, options);
  const digest = pair?.digest ?? positional;
  const suffix = link.slice('current-'.length);
  const live = 'live-' + suffix, path = join(root, link);
  const locks = join(root, '.gateway-locks'), file = join(locks, live + '.lock');
  const inspect = async () => {
    const previous = await optional(() => readlink(path));
    if ((previous !== undefined && !build.test(previous)) ||
        (pair && await optional(() => lstat(join(root, '.' + live + '.json')))) ||
        await optional(() => lstat(join(root, live))) || await optional(() => lstat(join(root, 'routes-' + suffix))))
      throw Error('This gateway is reserved for generation handoff. Direct publication refused');
    return previous;
  };
  const receipt = file + '.pair';
  const verifyPair = async (review: NonNullable<ReturnType<typeof selection>>, selected: string | undefined) => {
    const previous = review.previous ?? selected;
    if (!previous || previous === review.digest || (selected !== previous && selected !== review.digest))
      throw Error('Gateway source selection differs from review');
    const identity = await linkIdentity(path);
    const generation = createHash('sha256').update(identity).digest('hex');
    const result = { mode: 'direct' as const, link, ...review, previous, sourceGeneration: review.sourceGeneration ?? generation };
    if (selected === review.digest) {
      const saved = await readPrivateRecord<typeof result & { identity: string }>(receipt);
      if (saved?.identity !== identity || saved.mode !== result.mode || saved.link !== link ||
          saved.previous !== previous || saved.digest !== review.digest || saved.sourceGeneration !== result.sourceGeneration ||
          saved.sourceTree !== review.sourceTree || saved.targetTree !== review.targetTree)
        throw Error('Gateway selection has no matching pair receipt');
    } else if (result.sourceGeneration !== generation) throw Error('Gateway source generation differs from review');
    await verifyBuild(join(root, previous), review.sourceTree);
    await verifyBuild(join(root, review.digest), review.targetTree);
    if (await inspect() !== selected || await linkIdentity(path) !== identity)
      throw Error('Gateway selection changed during verification');
    return { result, identity };
  };
  if (options.check) {
    if (pair) {
      await directory(root);
      await reviewPublicationAccess(root, locks, file);
      if (await optional(() => lstat(locks))) await access(locks, constants.W_OK | constants.X_OK);
      return (await verifyPair(pair, await inspect())).result;
    }
    if (await optional(() => lstat(root))) {
      await directory(root);
      await inspect();
      await reviewPublicationAccess(root, locks, file);
    }
    return { link, mode: 'direct' as const };
  }
  if (!digest) throw Error('Missing gateway build');
  await directory(root);
  if (pair) await reviewPublicationAccess(root, locks, file);
  await mkdir(locks, { recursive: true, mode: 0o700 });
  return withKernelFileLock(file, async () => {
    await directory(root);
    const previous = await inspect();
    const verified = pair && await verifyPair(pair, previous);
    if (!verified) await directory(join(root, digest));
    let identity = verified?.identity;
    if (previous !== digest) {
      const temp = join(root, '.' + randomUUID());
      await symlink(digest, temp);
      try {
        if (verified) {
          identity = await linkIdentity(temp);
          await writePrivateRecord(receipt, { ...verified.result, identity });
          if (await inspect() !== previous || await linkIdentity(path) !== verified.identity)
            throw Error('Gateway source selection changed before publication');
        }
        await rename(temp, path);
      }
      finally { await optional(() => unlink(temp)); }
    }
    const dir = await open(root, 'r');
    try { await dir.sync(); } finally { await dir.close(); }
    if (await inspect() !== digest || (identity && await linkIdentity(path) !== identity))
      throw Error('Gateway selection could not be confirmed');
    return verified?.result ?? { link, digest, mode: 'direct' as const };
  });
}
