import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { readProcessLifetime } from '@omnitron-dev/common/process-identity';
import { inspectRuntimeArtifact } from '../shared/runtime-artifact.js';
import { isDeepStrictEqual } from 'node:util';
import { maxRoleCompilers } from '../shared/system-pair-compilers.js';
import type { RuntimeCompilerIdentity } from '../shared/dto/runtime-update.js';

const positive = (value: string) => /^[1-9]\d*$/.test(value) && Number.isSafeInteger(Number(value));

/** A loader thread can spawn the compiler. Linux reports children per task. */
export function extraChildren(owner: number, known: ReadonlySet<number>) {
  const directory = '/proc/' + owner + '/task';
  const children = new Set<number>();
  for (const tid of fs.readdirSync(directory)) {
    if (!positive(tid)) return undefined;
    const file = path.join(directory, tid, 'children');
    let text: string;
    try { text = fs.readFileSync(file, 'utf8').trim(); }
    catch (error) {
      // Loader threads may finish while the task directory is being enumerated.
      if (tid !== String(owner) && (error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw error;
    }
    if (!text) continue;
    for (const item of text.split(/\s+/)) {
      if (!positive(item)) return undefined;
      const pid = Number(item);
      if (!known.has(pid)) children.add(pid);
    }
  }
  return [...children].sort((a, b) => a - b);
}

function packageIndex(packages: string, directory: string) {
  const name = path.relative(packages, directory);
  return positive(name) ? Number(name) : undefined;
}

function metadata(directory: string) {
  const file = path.join(directory, 'package.json');
  if (fs.realpathSync(file) !== file) throw Error('Expected physical compiler metadata');
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > 1024 * 1024) throw Error('Invalid compiler metadata');
    return JSON.parse(fs.readFileSync(fd, 'utf8')) as {
      name?: string; version?: string; optionalDependencies?: Record<string, string>;
    };
  } finally { fs.closeSync(fd); }
}

function matchesService(owner: number, pid: number, executable: string, version: string, binary: fs.BigIntStats) {
  const proc = '/proc/' + pid;
  if (fs.readlinkSync(proc + '/exe') !== executable) return false;
  const image = fs.statSync(proc + '/exe', { bigint: true });
  const status = fs.readFileSync(proc + '/status', 'utf8').split('\n');
  const parent = status.filter(line => line.startsWith('PPid:'));
  const args = Buffer.from([executable, '--service=' + version, '--ping', ''].join('\0'));
  return image.dev === binary.dev && image.ino === binary.ino && parent.length === 1 &&
    parent[0]!.slice(5).trim() === String(owner) && fs.readFileSync(proc + '/cmdline').equals(args);
}

/** Prove all direct compiler children of this role from the sealed dependency graph, never by its name.
 * The independent systemd fence must still reject every unaccounted cgroup member. */
export async function observePairCompilers(home: string, artifact: string, ownerPid: number,
  known: readonly number[]): Promise<RuntimeCompilerIdentity[] | undefined> {
  if (process.platform !== 'linux' || !Number.isSafeInteger(ownerPid) || ownerPid <= 1 ||
      !/^[a-f0-9]{64}$/.test(artifact) || !path.isAbsolute(home)) throw Error('Invalid Linux owner binding');
  const owner = readProcessLifetime(ownerPid);
  if (owner.state !== 'alive') throw Error('Unknown system pair owner lifetime');
  const workers = new Set(known);
  // Re-sample a multi-child set before committing to expensive proofs. A short
  // lived helper may exit, but we must never select only the children we like.
  let pids = extraChildren(ownerPid, workers);
  for (let attempt = 0; pids && pids.length > 1 && attempt < 3; attempt++) {
    await delay(50);
    const parent = readProcessLifetime(ownerPid);
    if (parent.state !== 'alive' || parent.identity !== owner.identity)
      throw Error('System pair owner changed during discovery');
    const next = extraChildren(ownerPid, workers);
    if (isDeepStrictEqual(pids, next)) break;
    pids = next;
  }
  if (!pids?.length || pids.length > maxRoleCompilers || pids.includes(1) || pids.includes(ownerPid)) return undefined;
  const children = pids.map(pid => ({ pid, life: readProcessLifetime(pid) }));
  const root = path.join(home, 'runtime/releases', artifact);
  const packages = path.join(root, 'packages');
  const executable = fs.readlinkSync('/proc/' + pids[0] + '/exe');
  const directory = path.dirname(path.dirname(executable));
  const index = packageIndex(packages, directory);
  if (!index || index > 200_000 || executable !== path.join(packages, String(index), 'bin/esbuild') ||
      fs.realpathSync(executable) !== executable) return undefined;

  const seal = await inspectRuntimeArtifact(root, artifact);
  const wrapper = fs.realpathSync(path.join(packages, '0/node_modules/esbuild'));
  const dependency = '@esbuild/linux-' + process.arch;
  const wrapperIndex = packageIndex(packages, wrapper);
  if (!wrapperIndex || wrapperIndex === index || !Number.isSafeInteger(seal.manifest.packages) ||
      Math.max(index, wrapperIndex) >= seal.manifest.packages ||
      fs.realpathSync(path.join(wrapper, 'node_modules', dependency)) !== directory) return undefined;
  const shim = metadata(wrapper);
  const { name, version } = metadata(directory);
  if (name !== dependency || typeof version !== 'string' || !/^\d{1,9}\.\d{1,9}\.\d{1,9}$/.test(version) ||
      shim.name !== 'esbuild' || shim.version !== version || shim.optionalDependencies?.[dependency] !== version) return undefined;

  const fd = await fs.promises.open(executable, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const image = await fd.stat({ bigint: true });
    if (!image.isFile() || image.nlink !== 1n || !(image.mode & 0o100n) || (image.mode & 0o6022n) ||
        image.size <= 0n || image.size > 64n * 1024n * 1024n || children.some(({ pid, life }) =>
          life.state !== 'alive' || !matchesService(ownerPid, pid, executable, version, image))) return undefined;
    const hash = createHash('sha256');
    for await (const bytes of fd.createReadStream({ autoClose: false })) hash.update(bytes);
    await seal.assertUnchanged();
    let observed = extraChildren(ownerPid, workers);
    // A metrics query can spawn a helper while the seal is being checked.
    // Wait only for additions to disappear. Never replace the proved PID set.
    if (!isDeepStrictEqual(observed, pids)) {
      const deadline = performance.now() + 1500;
      const original = [{ pid: ownerPid, life: owner }, ...children,
        ...known.map(pid => ({ pid, life: readProcessLifetime(pid) }))];
      const unchanged = () => original.every(({ pid, life }) => {
        const current = readProcessLifetime(pid);
        return life.state === 'alive' && current.state === 'alive' && current.identity === life.identity;
      });
      for (let attempt = 0; attempt < 3; attempt++) {
        const members = new Set(observed);
        if (members.size <= pids.length || !pids.every(pid => members.has(pid)) ||
            !unchanged() || performance.now() >= deadline)
          throw Error('System pair compiler changed during observation');
        await delay(50);
        observed = extraChildren(ownerPid, workers);
        if (!unchanged() || performance.now() >= deadline)
          throw Error('System pair compiler changed during observation');
        if (isDeepStrictEqual(observed, pids)) break;
      }
      if (!isDeepStrictEqual(observed, pids)) throw Error('System pair compiler changed during observation');
      await seal.assertUnchanged();
      observed = extraChildren(ownerPid, workers);
      if (!unchanged()) throw Error('System pair compiler changed during observation');
    }
    const parent = readProcessLifetime(ownerPid);
    if (parent.state !== 'alive' || parent.identity !== owner.identity ||
        !isDeepStrictEqual(observed, pids))
      throw Error('System pair compiler changed during observation');
    const sha256 = hash.digest('hex');
    return children.map(({ pid, life }) => {
      const current = readProcessLifetime(pid);
      if (life.state !== 'alive' || current.state !== 'alive' || current.identity !== life.identity ||
          !matchesService(ownerPid, pid, executable, version, image))
        throw Error('System pair compiler changed during observation');
      return { pid, lifetime: life.identity, packageIndex: index, version, sha256 };
    });
  } finally { await fd.close(); }
}
