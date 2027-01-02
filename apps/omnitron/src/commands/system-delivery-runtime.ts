import { createHash } from 'node:crypto';
import { constants, lstatSync, type BigIntStats } from 'node:fs';
import fs from 'node:fs/promises';
import { arch, platform, userInfo } from 'node:os';
import path from 'node:path';

import { assertFrozenDirectory, extractFrozenArchive } from '../release/frozen-installation.js';
import { inspectRuntimeArtifact } from '../shared/runtime-artifact.js';
import { readOwnedServiceBytes, serviceReadFlags } from './service-record.js';

interface Operator {
  operator: string;
  operatorDigest: string;
  archiveSha256: string;
  bytes: number;
  builds: readonly { node: string; arch: string }[];
}

async function checkStage(stage: string, operator: Operator, installing: boolean): Promise<number> {
  const uid = process.getuid?.();
  if (platform() !== 'linux' || arch() !== 'x64' || userInfo().uid !== 0 || uid === undefined || uid !== process.geteuid?.())
    throw Error('Operator delivery requires a Linux x64 administrator');
  if (!/^[0-9a-f]{40}$/.test(operator.operator) || !/^[0-9a-f]{64}$/.test(operator.operatorDigest) ||
      !/^[0-9a-f]{64}$/.test(operator.archiveSha256) || !Number.isSafeInteger(operator.bytes) ||
      operator.bytes < 1 || operator.bytes > 2 ** 31 || ![2, 3].includes(operator.builds.length))
    throw Error('Incomplete operator delivery proof');
  const stat = await fs.lstat(stage), mode = stat.mode & 0o7777;
  if (!stat.isDirectory() || stat.uid !== uid || await fs.realpath(stage) !== stage ||
      (mode !== 0o700 && (installing || mode !== 0o755))) throw Error('Unexpected operator staging directory');
  return uid;
}

const same = (a: BigIntStats, b: BigIntStats) => a.dev === b.dev && a.ino === b.ino && a.ctimeNs === b.ctimeNs &&
  a.size === b.size && a.mode === b.mode && a.nlink === b.nlink && a.uid === b.uid;

async function hashFile(file: string, uid: number, mode: number, limit: number) {
  const stat = await fs.lstat(file, { bigint: true });
  if (!stat.isFile() || stat.nlink !== 1n || stat.uid !== BigInt(uid) || (stat.mode & 0o7777n) !== BigInt(mode) ||
      stat.size < 1n || stat.size > BigInt(limit) || await fs.realpath(file) !== file)
    throw Error('Unexpected operator file owner, type, size or permissions');
  const handle = await fs.open(file, serviceReadFlags);
  try {
    if (!same(stat, await handle.stat({ bigint: true }))) throw Error('Operator file changed before reading');
    const hash = createHash('sha256');
    let bytes = 0;
    for await (const chunk of handle.createReadStream({ autoClose: false, end: Number(stat.size) - 1 })) {
      bytes += chunk.length;
      hash.update(chunk);
    }
    if (BigInt(bytes) !== stat.size || !same(stat, await handle.stat({ bigint: true })) ||
        !same(stat, await fs.lstat(file, { bigint: true }))) throw Error('Operator file changed while reading');
    return { bytes, sha256: hash.digest('hex'), stat };
  } finally { await handle.close(); }
}

// Native archives contain 0644 | sealed execute bits. A restrictive umask may
// remove read access during extraction. Never follow a dependency link to chmod.
function operatorEntries(root: string, uid: number) {
  let entries = 0, bytes = 0n;
  const manifest = path.join(root, 'RUNTIME.json');
  return (file: string, stat: Readonly<BigIntStats>, link?: string) => {
    if (stat.uid !== BigInt(uid) || ++entries > 200_001 || (file === root && !stat.isDirectory()))
      throw Error('Invalid operator tree root, owner or size');
    if (stat.isSymbolicLink()) {
      if (!link || stat.nlink !== 1n || path.isAbsolute(link) ||
          !path.resolve(path.dirname(file), link).startsWith(root + path.sep))
        throw Error('Invalid operator dependency link');
      return undefined;
    }
    const directory = stat.isDirectory(), mode = Number(stat.mode & 0o7777n);
    if ((!directory && (!stat.isFile() || stat.nlink !== 1n || stat.size > 268_435_456n ||
        (bytes += stat.size) > 2n ** 31n)) || (mode & 0o7022))
      throw Error('Invalid operator tree entry');
    if (file === manifest && (mode & 0o111)) throw Error('Executable operator manifest');
    const expected = directory ? 0o755 : 0o644 | (mode & 0o111);
    return mode !== expected ? expected : undefined;
  };
}

async function normalizeTree(root: string, uid: number) {
  const pending = [root], check = operatorEntries(root, uid);
  while (pending.length) {
    const file = pending.pop()!;
    const stat = await fs.lstat(file, { bigint: true });
    const expected = check(file, stat, stat.isSymbolicLink() ? await fs.readlink(file) : undefined);
    const directory = stat.isDirectory();
    if (expected !== undefined) {
      const handle = await fs.open(file, serviceReadFlags | (directory ? constants.O_DIRECTORY : 0));
      try {
        const current = await handle.stat({ bigint: true });
        if (current.dev !== stat.dev || current.ino !== stat.ino || current.mode !== stat.mode || current.uid !== BigInt(uid))
          throw Error('Operator entry changed before setting permissions');
        await handle.chmod(expected);
      } finally { await handle.close(); }
    }
    if (directory) for (const child of await fs.readdir(file)) pending.push(path.join(file, child));
  }
}

async function checkRuntime(root: string, operator: Operator, uid: number, installing: boolean) {
  if (installing) await normalizeTree(root, uid);
  const check = operatorEntries(root, uid);
  let sealed: { bytes: number; sha256: string; identity: Readonly<BigIntStats> } | undefined;
  if (await fs.realpath(root) !== root) throw Error('Unexpected operator runtime path');
  // The native verifier binds platform and architecture to this host. The
  // wrapper's Node version need not be the version used in the rehearsal.
  const { manifest } = await inspectRuntimeArtifact(root, operator.operatorDigest, undefined, undefined, (name, stat, link) => {
    if (check(path.join(root, name), stat, link) !== undefined) throw Error('Unexpected installed operator permissions');
    if (name !== 'node') return undefined;
    if (!stat.isFile() || !stat.size || (stat.mode & 0o7777n) !== 0o744n) throw Error('Invalid operator Node');
    return digest => { sealed = { bytes: Number(stat.size), sha256: digest, identity: stat }; };
  });
  if (!sealed) throw Error('Missing sealed operator Node');
  if (!/^v\d+\.\d+\.\d+$/.test(manifest.nodeVersion) ||
      operator.builds.some(build => build.node !== manifest.nodeVersion || build.arch !== 'x64'))
    throw Error('Operator differs from the rehearsed Linux builds');
  const packages = path.join(root, 'packages'), dist = path.join(packages, '0/dist');
  const build = path.join(dist, 'BUILD.json'), cli = path.join(dist, 'cli/omnitron.js');
  for (const file of [build, cli]) {
    if (await fs.realpath(file) !== file || !(await fs.lstat(file)).isFile())
      throw Error('Operator requires physical build and CLI files');
  }
  const names = await fs.readdir(packages);
  if (names.length !== manifest.packages || names.some(name => !/^(0|[1-9]\d*)$/.test(name) || Number(name) >= names.length))
    throw Error('Invalid operator package count');
  const stamp = JSON.parse(readOwnedServiceBytes(build, uid, 16_384).toString('utf8'));
  if (stamp.dirty !== false || stamp.commit !== operator.operator) throw Error('Unexpected operator build stamp');
  const file = path.join(root, 'node');
  if (await fs.realpath(file) !== file || !same(sealed.identity, await fs.lstat(file, { bigint: true })))
    throw Error('Operator Node changed during verification');
  return sealed;
}

/** The final identity check must run in the same turn as the caller's effect. */
export async function verifyOperatorArchive(archive: string, operator: Operator, uid: number) {
  const input = await hashFile(archive, uid, 0o600, operator.bytes);
  if (input.bytes !== operator.bytes || input.sha256 !== operator.archiveSha256)
    throw Error('Operator archive differs from the reviewed delivery');
  return () => {
    if (!same(input.stat, lstatSync(archive, { bigint: true }))) throw Error('Operator archive changed during extraction or retention');
  };
}

/** The caller owns the private stage and any cleanup of an incomplete delivery. */
export async function installOperatorRuntime(stage: string, archive: string, operator: Operator): Promise<void> {
  const uid = await checkStage(stage, operator, true);
  const root = path.join(stage, 'runtime'), node = path.join(stage, 'node');
  await assertFrozenDirectory(path.dirname(archive));
  const unchanged = await verifyOperatorArchive(archive, operator, uid);
  if (await fs.lstat(node).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  })) throw Error('Operator Node destination already exists');
  await fs.mkdir(root, { mode: 0o700 });
  await extractFrozenArchive(archive, root);
  unchanged();
  const sealed = await checkRuntime(root, operator, uid, true);
  await fs.copyFile(path.join(root, 'node'), node, constants.COPYFILE_EXCL);
  const copy = await fs.open(node, serviceReadFlags);
  try { await copy.chmod(0o755); } finally { await copy.close(); }
  if ((await hashFile(node, uid, 0o755, sealed.bytes)).sha256 !== sealed.sha256)
    throw Error('Shared Node differs from the sealed operator');
}

export async function verifyOperatorRuntime(stage: string, operator: Operator): Promise<void> {
  const uid = await checkStage(stage, operator, false);
  const sealed = await checkRuntime(path.join(stage, 'runtime'), operator, uid, false);
  if ((await hashFile(path.join(stage, 'node'), uid, 0o755, sealed.bytes)).sha256 !== sealed.sha256)
    throw Error('Shared Node differs from the sealed operator');
}
