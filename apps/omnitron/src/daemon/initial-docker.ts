import fs from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { IEcosystemConfig } from '../config/types.js';
import { readOwnedServiceBytes } from '../commands/service-record.js';

const stat = (name: string) => fs.lstatSync(name, { bigint: true, throwIfNoEntry: false });
const runtime = (uid: number) => '/run/user/' + uid;
const socket = (uid: number) => runtime(uid) + '/docker.sock';
const refusal = () => Error('The dedicated service account cannot confirm its local Docker endpoint');

// Never follow a login-supplied path or connect as root. Each parent except
// the private per-user directory belongs to the OS. A stale or foreign socket
// is not evidence that this is an empty host.
export function rootlessSocket(uid: number) {
  if (!Number.isSafeInteger(uid) || uid <= 0) throw refusal();
  for (const dir of ['/run', '/run/user', runtime(uid)]) {
    const s = stat(dir);
    if (!s) return undefined;
    const user = dir === runtime(uid);
    if (!s.isDirectory() || s.uid !== BigInt(user ? uid : 0) ||
        (user ? (s.mode & 0o7777n) !== 0o700n : s.mode & 0o022n)) throw refusal();
  }
  const s = stat(socket(uid));
  if (!s) return undefined;
  if (!s.isSocket() || s.uid !== BigInt(uid) || !(s.mode & 0o200n) || s.mode & 0o002n) throw refusal();
  return { host: 'unix://' + socket(uid), stat: s };
}

function firstSlave(home: string, uid: number) {
  const file = path.join(home, 'runtime/initial-slave.json');
  if (!stat(file)) return false;
  const record = JSON.parse(readOwnedServiceBytes(file, uid, 4096, true).toString());
  if (record?.protocol !== 1 || typeof record.review !== 'string' || !/^[0-9a-f]{64}$/.test(record.review) ||
      !Array.isArray(record.file) || record.file.length !== 3 ||
      !record.file.every((v: unknown) => typeof v === 'string' && /^\d{1,20}$/.test(v))) throw refusal();
  return true;
}

/** Only called for the initial system plan, as the service account. */
export function initialDockerHost(home: string, env: NodeJS.ProcessEnv) {
  const uid = process.getuid?.();
  if (process.platform !== 'linux' || !uid || !firstSlave(home, uid)) return undefined;
  const endpoint = rootlessSocket(uid);
  if (!endpoint) return undefined;
  if ((env['DOCKER_HOST'] && env['DOCKER_HOST'] !== endpoint.host) || env['DOCKER_CONTEXT'] ||
      env['DOCKER_CONFIG'] || (env['XDG_RUNTIME_DIR'] && env['XDG_RUNTIME_DIR'] !== runtime(uid))) throw refusal();
  return endpoint.host;
}

/** A saved, explicitly selected Docker context may not be silently replaced.
 * Read only endpoint metadata from the local CLI, never the login's credentials. */
export async function checkInitialDockerContext(host: string, home: string) {
  if (!stat(path.join(home, '.docker/config.json'))) return;
  const { ExecutionEngine } = await import('@xec-sh/core');
  const engine = new ExecutionEngine({ defaultShell: false, enableEvents: false });
  try {
    const { stdout } = await engine.execute({ command: 'docker', shell: false, adapter: 'local',
      args: ['context', 'inspect', '--format', '{{.Name}} {{(index .Endpoints "docker").Host}}'],
      timeout: 5000, maxBuffer: 4096, throwOnNonZeroExit: true });
    const [name, endpoint, ...extra] = stdout.trim().split(/\s+/);
    if (!name || extra.length || !(endpoint === host ||
        (name === 'default' && endpoint === 'unix:///var/run/docker.sock'))) throw refusal();
  } catch { throw refusal(); }
  finally { await engine.dispose(); }
}

const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const hash = (s: unknown): s is string => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s);
export const initialPairAnchor = (home: string) => path.join(home, 'runtime/initial-supervision.original');
const stamp = (s: fs.BigIntStats) => [s.dev, s.ino, s.birthtimeNs].map(String);

export function supervisionIdentity(file: string, uid: number) {
  const s = stat(file);
  if (!s?.isFile() || s.uid !== BigInt(uid) || s.nlink !== 1n || s.mode & 0o077n) throw refusal();
  return stamp(s);
}

export interface InitialPairSource {
  intent: string;
  original: string;
  first: boolean;
  source: string[];
}

// Keep the first inode as the permanent trust anchor. Each later system
// publication must also bind the current inode and exact content. Rebuilding
// a matching JSON object outside the resident transaction is insufficient.
export function initialPairSource(home: string, uid: number): InitialPairSource | undefined {
  const dir = path.join(home, 'runtime');
  const intent = path.join(dir, 'initial-supervision.json');
  if (!stat(intent) || !firstSlave(home, uid)) return undefined;
  const read = (file: string, limit = 1024 * 1024) => readOwnedServiceBytes(file, uid, limit, true);
  const record = read(intent, 4096);
  const initial = JSON.parse(record.toString());
  const execution = stat(path.join(home, 'execution'));
  if (initial?.protocol !== 1 || !hash(initial.review) || !execution?.isDirectory() ||
      execution.uid !== BigInt(uid) || execution.mode & 0o077n || !isDeepStrictEqual(initial.execution, stamp(execution)))
    throw refusal();
  const active = path.join(dir, 'supervision.json');
  const source = supervisionIdentity(active, uid);
  const first = isDeepStrictEqual(source, initial.file);
  const anchor = initialPairAnchor(home);
  const current = read(active);
  if (first) {
    if (stat(anchor)) throw refusal();
    return { intent: digest(record), original: digest(current), first, source };
  }
  if (!isDeepStrictEqual(supervisionIdentity(anchor, uid), initial.file)) throw refusal();
  const original = read(anchor);
  const receipt = JSON.parse(read(path.join(dir, 'resident-pair.json')).toString());
  const binding = { intent: digest(record), original: digest(original), first, source };
  if (receipt?.protocol !== 1 || !hash(receipt.review) || !['applied', 'restored'].includes(receipt.phase) ||
      receipt.record !== digest(current) || !isDeepStrictEqual(receipt.published, source) ||
      receipt.origin?.intent !== binding.intent || receipt.origin?.original !== binding.original) throw refusal();
  const prior = JSON.parse(original.toString()), selected = receipt.selection?.current;
  const retained = read(path.join(dir, 'resident-pair-' + receipt.review + '.original'));
  // The selector may have advanced before the resident replacement. The
  // exact retained supervisor identifies the returning pair in both flows.
  const previous = JSON.parse(retained.toString())?.owner?.artifact;
  const image = (artifact: string) => Buffer.from(JSON.stringify({ ...prior,
    owner: { ...prior.owner, artifact }, backend: { ...prior.backend, artifact },
    cwd: path.join(dir, 'releases', artifact, 'packages/0') }));
  if (!hash(selected) || prior?.scope !== 'system' || prior.instanceHome !== home ||
      prior.directory !== path.join(home, 'execution') || !hash(previous) ||
      !(receipt.origin.first === true ? retained.equals(original) && previous === prior.owner?.artifact
        : receipt.origin.first === false && retained.equals(image(previous))) ||
      (receipt.phase === 'applied' ? selected === previous || !current.equals(image(selected)) : !current.equals(retained)) ||
      !isDeepStrictEqual(supervisionIdentity(active, uid), source)) throw refusal();
  return binding;
}

/** Only the initial system pair or a confirmed successor can opt out of Docker discovery.
 * config.json itself is rewritten on first boot to persist instance auth. */
export function initialHostWithoutDocker(home: string,
  config: Pick<IEcosystemConfig, 'apps' | 'stacks' | 'project' | 'infrastructure' | 'gateway'> | null) {
  if (!config || config.apps.length || config.project || config.infrastructure || config.gateway ||
      Object.keys(config.stacks ?? {}).length) return false;
  const uid = process.getuid?.(), env = process.env;
  if (process.platform !== 'linux' || !uid || !firstSlave(home, uid) ||
      !env['HOME'] || path.join(env['HOME'], '.omnitron') !== home || !env['PATH'] ||
      Object.keys(env).some(key => key.startsWith('DOCKER_')) || rootlessSocket(uid)) return false;
  const record = JSON.parse(readOwnedServiceBytes(path.join(home, 'runtime/initial-supervision.json'), uid, 4096, true).toString());
  const active = stat(path.join(home, 'runtime/supervision.json'));
  const directory = stat(path.join(home, 'execution'));
  if (!active?.isFile() || active.uid !== BigInt(uid) || active.nlink !== 1n || active.mode & 0o077n ||
      !directory?.isDirectory() || directory.uid !== BigInt(uid) || directory.mode & 0o077n ||
      record?.protocol !== 1 || typeof record.review !== 'string' || !/^[0-9a-f]{64}$/.test(record.review) ||
      !isDeepStrictEqual(record.execution, stamp(directory))) return false;
  if (!isDeepStrictEqual(record.file, stamp(active))) {
    try {
      const pair = initialPairSource(home, uid);
      if (!pair || pair.first || !isDeepStrictEqual(pair.source, stamp(active))) return false;
    } catch { return false; }
  }
  const dirs = env['PATH'].split(':');
  if (!dirs.every(dir => path.isAbsolute(dir)) ||
      (env['XDG_RUNTIME_DIR'] && env['XDG_RUNTIME_DIR'] !== runtime(uid))) return false;
  const candidates = [
    ...dirs.flatMap(dir => [path.join(dir, 'docker'), path.join(dir, 'dockerd')]),
    '/usr/bin/docker', '/usr/local/bin/docker', '/snap/bin/docker', '/run/docker.sock', '/var/run/docker.sock',
    '/etc/docker', '/var/lib/docker', '/etc/systemd/system/docker.service', '/usr/lib/systemd/system/docker.service',
    ...['.docker', '.config/docker', '.local/share/docker', '.config/systemd/user/docker.service']
      .map(name => path.join(env['HOME']!, name)),
  ];
  return !candidates.some(name => stat(name));
}
