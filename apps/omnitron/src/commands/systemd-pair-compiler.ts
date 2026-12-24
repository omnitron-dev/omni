import { createHash } from 'node:crypto';
import fs, { type BigIntStats } from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { readProcessLifetime } from '@omnitron-dev/common/process-identity';
import type { RuntimeApplicationChild, RuntimeCompilerIdentity as Compiler } from '../shared/dto/runtime-update.js';
import { serviceReadFlags } from './service-record.js';
import { OWNER_SYSTEMD_UNIT, SYSTEMD_UNIT } from './service-units.js';

const digest = /^[0-9a-f]{64}$/;
const maxBytes = 64 * 1024 * 1024;
const directory = fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NONBLOCK;
const identity = (stat: BigIntStats) => [stat.dev, stat.ino];
const metadata = (stat: BigIntStats) => [stat.dev, stat.ino, stat.uid, stat.gid, stat.mode, stat.nlink,
  stat.size, stat.ctimeNs, stat.mtimeNs];

function proc(file: string, limit: number) {
  const fd = fs.openSync(file, serviceReadFlags);
  try {
    if (!fs.fstatSync(fd).isFile()) throw Error('Invalid compiler process record');
    const data = Buffer.alloc(limit + 1);
    let length = 0;
    for (;;) {
      const count = fs.readSync(fd, data, length, data.length - length, null);
      if (!count) return data.subarray(0, length);
      length += count;
      if (length > limit) throw Error('Oversized compiler process record');
    }
  } finally { fs.closeSync(fd); }
}

function credentials(pid: number, group: string) {
  const root = '/proc/' + pid;
  const life = readProcessLifetime(pid);
  if (life.state !== 'alive' || !proc(root + '/cgroup', 4096).equals(Buffer.from('0::' + group + '\n')))
    throw Error('Expected a live process in the reviewed service cgroup');
  const lines = proc(root + '/status', 64 * 1024).toString('utf8').split('\n');
  const field = (name: string, count = 1) => {
    const rows = lines.filter(line => line.startsWith(name + ':'));
    const parts = rows[0]?.slice(name.length + 1).trim().split(/\s+/);
    if (rows.length !== 1 || !parts || parts.length !== count || !/^[1-9]\d{0,9}$/.test(parts[0]!) ||
        parts.some(value => value !== parts[0])) throw Error('Unexpected compiler process credentials');
    return Number(parts[0]);
  };
  if (field('Pid') !== pid || field('Tgid') !== pid) throw Error('Expected the compiler process leader');
  return { lifetime: life.identity, parent: field('PPid'), uid: field('Uid', 4), gid: field('Gid', 4),
    namespace: identity(fs.statSync(root + '/ns/mnt', { bigint: true })),
    root: identity(fs.statSync(root + '/root', { bigint: true })) };
}

// Resolve the reviewed name in the parent's mount view, one directory descriptor
// at a time. Never open the account-supplied final component for reading.
function namedBinary(parentPid: number, uid: bigint, file: string, provisioned = false) {
  let fd = fs.openSync('/proc/' + parentPid + '/root', directory);
  try {
    const parts = path.dirname(file).slice(1).split('/');
    for (const [index, part] of parts.entries()) {
      const child = fs.openSync('/proc/self/fd/' + fd + '/' + part, directory | fs.constants.O_NOFOLLOW);
      fs.closeSync(fd);
      fd = child;
      const stat = fs.fstatSync(fd, { bigint: true });
      // A separately provisioned project may use an ACL on the root-owned
      // project directory. The native directory and all its entries must
      // remain administrator owned and non-writable by group and others.
      const projectRoot = provisioned && index === parts.length - 3 && stat.gid === 0n;
      if (!stat.isDirectory() || (stat.uid !== 0n && stat.uid !== uid) ||
          (stat.mode & (projectRoot ? 0o002n : 0o022n)))
        throw Error('Untrusted directory in the compiler or application path');
    }
    const parent = '/proc/self/fd/' + fd;
    const name = '/' + path.basename(file);
    const stat = fs.lstatSync(parent + name, { bigint: true });
    if (!stat.isFile() || stat.nlink !== 1n || stat.uid !== uid || !(stat.mode & 0o100n) ||
        (stat.mode & 0o6022n) || stat.size <= 0n || stat.size > BigInt(maxBytes))
      throw Error('Invalid sealed compiler executable');
    // procfs may render a bind mount differently from the unit's absolute argv.
    return { path: fs.readlinkSync(parent) + name, metadata: metadata(stat) };
  } finally { fs.closeSync(fd); }
}

function verifyBytes(exe: string, expected: bigint[], sha256: string) {
  // This magic link names the kernel's executing image. It must be the same
  // regular file observed above before even a single byte is hashed.
  const fd = fs.openSync(exe, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | fs.constants.O_NOCTTY);
  try {
    const start = fs.fstatSync(fd, { bigint: true });
    if (!start.isFile() || !isDeepStrictEqual(metadata(start), expected))
      throw Error('Compiler executable differs from the reviewed file');
    const hash = createHash('sha256');
    const buffer = Buffer.alloc(64 * 1024);
    const size = Number(start.size);
    for (let offset = 0; offset < size;) {
      const length = fs.readSync(fd, buffer, 0, Math.min(buffer.length, size - offset), offset);
      if (!length) throw Error('Incomplete compiler executable');
      hash.update(buffer.subarray(0, length));
      offset += length;
    }
    if (hash.digest('hex') !== sha256 || !isDeepStrictEqual(metadata(fs.fstatSync(fd, { bigint: true })), expected))
      throw Error('Compiler executable changed during native attestation');
  } finally { fs.closeSync(fd); }
}

/** Bind one compiler to the live process and release of the specified role.
 * The backend shares its guardian's cgroup but has its own PID and selection.
 * The caller checks the complete, exact cgroup membership. */
export function attestPairCompiler(home: string, parentPid: number, artifact: string, group: string, evidence: Compiler,
  role: 'owner' | 'backend' = 'owner'): void {
  const unit = role === 'owner' ? OWNER_SYSTEMD_UNIT : role === 'backend' ? SYSTEMD_UNIT : undefined;
  if (process.platform !== 'linux' || process.getuid?.() !== 0 || process.geteuid?.() !== 0 ||
      !evidence || typeof evidence !== 'object' || !Number.isSafeInteger(parentPid) || parentPid <= 1 ||
      !Number.isSafeInteger(evidence.pid) || evidence.pid <= 1 || evidence.pid === parentPid ||
      !Number.isSafeInteger(evidence.packageIndex) || evidence.packageIndex < 1 || evidence.packageIndex > 200_000 ||
      typeof evidence.lifetime !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}:\d{1,20}$/.test(evidence.lifetime) ||
      typeof evidence.version !== 'string' || !/^\d{1,9}\.\d{1,9}\.\d{1,9}$/.test(evidence.version) ||
      typeof evidence.sha256 !== 'string' || !digest.test(evidence.sha256) ||
      typeof artifact !== 'string' || !digest.test(artifact) ||
      typeof home !== 'string' || !/^\/[a-zA-Z0-9._/-]{1,2048}$/.test(home) || path.resolve(home) !== home ||
      typeof group !== 'string' || !group.startsWith('/') || path.resolve(group) !== group ||
      path.basename(group) !== unit) throw Error('Invalid Linux service compiler binding');

  const file = path.join(home, 'runtime/releases', artifact, 'packages', String(evidence.packageIndex), 'bin/esbuild');
  const argv = Buffer.from([file, '--service=' + evidence.version, '--ping', ''].join('\0'));
  const child = '/proc/' + evidence.pid;
  const observe = () => {
    const parent = credentials(parentPid, group);
    const compiler = credentials(evidence.pid, group);
    if (compiler.parent !== parentPid || compiler.lifetime !== evidence.lifetime ||
        compiler.uid !== parent.uid || compiler.gid !== parent.gid ||
        !isDeepStrictEqual(compiler.namespace, parent.namespace) || !isDeepStrictEqual(compiler.root, parent.root) ||
        !proc(child + '/cmdline', argv.length).equals(argv))
      throw Error('Compiler ownership, lifetime, mount view or arguments differ');
    const binary = namedBinary(parentPid, BigInt(parent.uid), file);
    if (fs.readlinkSync(child + '/exe') !== binary.path ||
        !isDeepStrictEqual(metadata(fs.statSync(child + '/exe', { bigint: true })), binary.metadata))
      throw Error('Compiler image differs from the installed service release');
    return { parent, compiler, binary };
  };
  const before = observe();
  verifyBytes(child + '/exe', before.binary.metadata, evidence.sha256);
  if (!isDeepStrictEqual(before, observe())) throw Error('Parent or compiler changed during native attestation');
}

/** A classic application may supervise one native executable in its own
 * process group. An exact digest of the arguments is recorded, never argv. */
export function attestApplicationChild(home: string, ownerPid: number, group: string, evidence: RuntimeApplicationChild) {
  const { parentPid, pid, executable } = evidence;
  if (process.platform !== 'linux' || process.getuid?.() !== 0 || process.geteuid?.() !== 0 ||
      ![ownerPid, parentPid, pid].every(id => Number.isSafeInteger(id) && id > 1) ||
      new Set([ownerPid, parentPid, pid]).size !== 3 || path.basename(group) !== OWNER_SYSTEMD_UNIT ||
      !/^\/[a-zA-Z0-9._/-]{1,2048}$/.test(executable) || path.resolve(executable) !== executable)
    throw Error('Invalid native application child binding');
  const provisioned = !executable.startsWith(path.join(home, 'releases/.installed') + '/');
  const exe = '/proc/' + pid + '/exe';
  const stamp = (id: number) => {
    const stat = proc('/proc/' + id + '/stat', 8192).toString('utf8');
    const close = stat.lastIndexOf(')');
    const fields = stat.slice(close + 2).split(' ');
    if (!stat.startsWith(id + ' (') || close < 3 || fields[2] !== String(parentPid) || fields[3] !== String(parentPid))
      throw Error('Native process group or session differs');
  };
  const observe = () => {
    const owner = credentials(ownerPid, group), parent = credentials(parentPid, group), child = credentials(pid, group);
    const command = proc('/proc/' + pid + '/cmdline', 65536);
    const prefix = Buffer.from(executable + '\0');
    const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
    if (parent.parent !== ownerPid || child.parent !== parentPid || parent.lifetime !== evidence.parentLifetime ||
        child.lifetime !== evidence.lifetime || [parent, child].some(item =>
          item.uid !== owner.uid || item.gid !== owner.gid || !isDeepStrictEqual(item.namespace, owner.namespace) ||
          !isDeepStrictEqual(item.root, owner.root)) ||
        !command.subarray(0, prefix.length).equals(prefix) || command.at(-1) !== 0 ||
        sha(command) !== evidence.commandSha256 || sha(command.subarray(prefix.length)) !== evidence.argumentsSha256)
      throw Error('Application ancestry, credentials, lifetime or arguments changed');
    stamp(parentPid);
    stamp(pid);
    const binary = namedBinary(parentPid, provisioned ? 0n : BigInt(owner.uid), executable, provisioned);
    if (fs.readlinkSync(exe) !== binary.path || !isDeepStrictEqual(metadata(fs.statSync(exe, { bigint: true })), binary.metadata))
      throw Error('Native application image differs from its reviewed file');
    return { owner, parent, child, binary };
  };
  const before = observe();
  verifyBytes(exe, before.binary.metadata, evidence.sha256);
  if (!isDeepStrictEqual(before, observe())) throw Error('Application child changed during native attestation');
}
