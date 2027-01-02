import fs from 'node:fs';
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

/** Only an untouched, published system pair can opt out of Docker discovery.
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
  const stamp = (s: fs.BigIntStats) => [s.dev, s.ino, s.birthtimeNs].map(String);
  if (!active?.isFile() || active.uid !== BigInt(uid) || active.nlink !== 1n || active.mode & 0o077n ||
      !directory?.isDirectory() || directory.uid !== BigInt(uid) || directory.mode & 0o077n ||
      record?.protocol !== 1 || typeof record.review !== 'string' || !/^[0-9a-f]{64}$/.test(record.review) ||
      !isDeepStrictEqual(record.file, stamp(active)) || !isDeepStrictEqual(record.execution, stamp(directory))) return false;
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
