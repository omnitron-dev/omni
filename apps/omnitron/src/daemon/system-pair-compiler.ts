import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { readProcessLifetime } from '@omnitron-dev/common/process-identity';
import { inspectRuntimeArtifact } from '../shared/runtime-artifact.js';
import type { RuntimeUpdateIdentity } from '../shared/dto/runtime-update.js';

const positive = (value: string) => /^[1-9]\d*$/.test(value) && Number.isSafeInteger(Number(value));

/** A loader thread can spawn the compiler. Linux reports children per task. */
function extraChild(owner: number, known: ReadonlySet<number>) {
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
  if (children.size > 1) return null;
  return children.values().next().value;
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

/** Prove a direct child of this owner from the sealed dependency graph, never by its name.
 * The independent systemd fence must still reject every unaccounted cgroup member. */
export async function observePairCompiler(home: string, artifact: string, ownerPid: number,
  known: readonly number[]): Promise<RuntimeUpdateIdentity['ownerCompiler']> {
  if (process.platform !== 'linux' || !Number.isSafeInteger(ownerPid) || ownerPid <= 1 ||
      !/^[a-f0-9]{64}$/.test(artifact) || !path.isAbsolute(home)) throw Error('Invalid Linux owner binding');
  const owner = readProcessLifetime(ownerPid);
  if (owner.state !== 'alive') throw Error('Unknown system pair owner lifetime');
  const workers = new Set(known);
  // A transient helper can mask the loader. Repeat only the discovery read,
  // never a failed proof, and never select one PID out of an ambiguous set.
  let pid = extraChild(ownerPid, workers);
  for (let attempt = 0; pid === null && attempt < 3; attempt++) {
    await delay(50);
    const parent = readProcessLifetime(ownerPid);
    if (parent.state !== 'alive' || parent.identity !== owner.identity)
      throw Error('System pair owner changed during discovery');
    pid = extraChild(ownerPid, workers);
  }
  if (!pid || pid === 1 || pid === ownerPid) return undefined;
  const life = readProcessLifetime(pid);
  if (life.state !== 'alive') return undefined;
  const root = path.join(home, 'runtime/releases', artifact);
  const packages = path.join(root, 'packages');
  const executable = fs.readlinkSync('/proc/' + pid + '/exe');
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
        image.size <= 0n || image.size > 64n * 1024n * 1024n || !matchesService(ownerPid, pid, executable, version, image)) return undefined;
    const hash = createHash('sha256');
    for await (const bytes of fd.createReadStream({ autoClose: false })) hash.update(bytes);
    await seal.assertUnchanged();
    const current = readProcessLifetime(pid), parent = readProcessLifetime(ownerPid);
    if (parent.state !== 'alive' || parent.identity !== owner.identity ||
        current.state !== 'alive' || current.identity !== life.identity || extraChild(ownerPid, workers) !== pid ||
        !matchesService(ownerPid, pid, executable, version, image))
      throw Error('System pair compiler changed during observation');
    return { pid, lifetime: life.identity, packageIndex: index, version, sha256: hash.digest('hex') };
  } finally { await fd.close(); }
}
