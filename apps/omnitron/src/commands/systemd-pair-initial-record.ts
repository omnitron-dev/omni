import { createHash } from 'node:crypto';
import { rootlessSocket } from '../daemon/initial-docker.js';
import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { readOwnedServiceBytes, serviceReadFlags } from './service-record.js';
import { LAUNCHD_LABEL, OWNER_LAUNCHD_LABEL, OWNER_SYSTEMD_UNIT, renderSystemdUnit, SYSTEMD_UNIT } from './service-units.js';

export const initialHash = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex');
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const serial = z.string().regex(/^(0|[1-9]\d{0,19})$/);
const identity = z.tuple([serial, serial, serial]);
const physical = z.string().max(512).refine(p => /^\/[a-zA-Z0-9._/-]+$/.test(p) && p !== '/' && path.resolve(p) === p);
const id = z.int().positive().max(4294967294);
const publication = z.strictObject({
  phase: z.literal('published'), review: digest, operation: z.literal('initial-system-plan'), protocol: z.literal(1),
  actor: z.strictObject({ uid: id, gid: id, username: z.string().regex(/^[a-z_][a-z0-9_.-]{0,63}$/), homedir: physical }),
  instanceHome: physical, instance: identity, registry: identity,
  selection: z.strictObject({ protocol: z.literal(1), revision: z.literal(1), current: digest, previous: z.null(),
    bootstrap: digest, selectedAt: z.iso.datetime({ precision: 3 }) }),
  config: digest, launcher: digest, record: digest, ownerUnit: digest, backendUnit: digest,
});
export type InitialPublication = z.infer<typeof publication>;

// Require the compact .data object in the publisher's field order. Re-encoding
// rejects duplicate keys, noncanonical JSON, invalid UTF-8 and alternate base64.
export function parseInitialPublication(encoded: string): InitialPublication {
  try {
    if (typeof encoded === 'string' && encoded.length <= 8192 && /^[a-zA-Z0-9_-]+$/.test(encoded)) {
      const value = publication.parse(JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')));
      const { phase, review, ...evidence } = value;
      if (phase === 'published' && Buffer.from(JSON.stringify(value)).toString('base64url') === encoded &&
          value.actor.username !== 'root' && value.instanceHome === path.join(value.actor.homedir, '.omnitron') &&
          value.selection.current === value.selection.bootstrap && initialHash(JSON.stringify(evidence)) === review)
        return value;
    }
  } catch { /* Neither raw input nor parser diagnostics belong in operator output. */ }
  throw Error('Expected the exact published first supervision review');
}

// Never install bytes supplied by the service account. Match both hashes to
// one pair rendered here, including the installer's finite search path policy.
export function initialUnits(plan: InitialPublication) {
  const root = path.join(plan.instanceHome, 'runtime/releases', plan.selection.current);
  const defaults = ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin'];
  for (const first of defaults) {
    const render = (role: 'owner' | 'backend') => renderSystemdUnit({
      scope: 'system', identity: { user: plan.actor.username, home: plan.actor.homedir },
      execPath: root + '/node', entryPath: root + '/packages/0/dist/daemon/managed-entry.js',
      args: [role], nodeArgs: [], workdir: root + '/packages/0', stderrLog: '',
      environment: { OMNITRON_HOME: plan.instanceHome }, path: [...new Set([root, first, ...defaults])].join(':'),
      ...(role === 'owner' ? { restart: false, forceKill: false } : {}),
    });
    const owner = render('owner'), backend = render('backend');
    if (initialHash(owner) === plan.ownerUnit && initialHash(backend) === plan.backendUnit) return { owner, backend };
  }
  throw Error('The initial pair does not match both administrator-rendered units');
}

type Stamp = ReturnType<typeof objectId>;
const objectId = (info: fs.BigIntStats) => [info.dev, info.ino, info.birthtimeNs].map(String);
const identityStamp = (info: fs.BigIntStats) => [...objectId(info), String(info.ctimeNs), String(info.size)];
const exists = (name: string) => !!fs.lstatSync(name, { throwIfNoEntry: false });
const refuse = () => Error('The dedicated account, private plan or its initial publication has changed');

export function checkInitialConfig(plan: InitialPublication, bytes: Buffer, file: Stamp, intent?: Buffer) {
  const { protocol, actor, instanceHome, instance, registry, selection, config, launcher } = plan;
  if (initialHash(bytes) !== config) throw refuse();
  const policy = { role: 'slave', initialized: true, initializedAt: selection.selectedAt, executionHost: { enabled: true } };
  if (intent) {
    const data = { operation: 'initialize-system-slave', protocol, actor, instanceHome, instance, registry, selection, config, launcher, policy };
    const review = initialHash(JSON.stringify(data));
    if (!bytes.equals(Buffer.from(JSON.stringify(policy, null, 2) + '\n')) ||
        !intent.equals(Buffer.from(JSON.stringify({ protocol, review, file })))) throw refuse();
  }
  let settings;
  try { settings = JSON.parse(bytes.toString()) as { role?: string; initialized?: boolean; executionHost?: { enabled?: boolean; directory?: string } }; }
  catch { throw refuse(); }
  if (settings?.role !== 'slave' || settings.initialized !== true || settings.executionHost?.enabled !== true ||
      (settings.executionHost.directory !== undefined && settings.executionHost.directory !== instanceHome + '/execution')) throw refuse();
}

export function checkInitialIntent(plan: InitialPublication, active: Buffer, bytes: Buffer, file: Stamp, execution: Stamp) {
  const expected = { protocol: 1, review: plan.review, file, execution };
  if (!bytes.equals(Buffer.from(JSON.stringify(expected))) || initialHash(active) !== plan.record) throw refuse();
  let record;
  try { record = JSON.parse(active.toString()) as { environment?: Record<string, unknown> }; }
  catch { throw refuse(); }
  const home = plan.instanceHome, artifact = plan.selection.current;
  const environment = record?.environment;
  if (!active.equals(Buffer.from(JSON.stringify(record))) || environment?.['OMNITRON_HOME'] !== home ||
    environment['HOME'] !== plan.actor.homedir ||
    (environment['OMNITRON_SOCKET'] !== undefined && environment['OMNITRON_SOCKET'] !== home + '/daemon.sock') ||
    Object.entries(environment).some(([key, value]) => key === 'DOCKER_HOST'
      ? value !== 'unix:///run/user/' + plan.actor.uid + '/docker.sock'
      : !/^(OMNITRON_|LANG$|LC_|PATH$|HOME$|TMPDIR$)/.test(key) || /[=\0]/.test(key) || typeof value !== 'string' || value.includes('\0')) ||
    !isDeepStrictEqual(record, {
      protocol: 1, instanceHome: home, directory: path.join(home, 'execution'), scope: 'system',
      cwd: path.join(home, 'runtime/releases', artifact, 'packages/0'), environment,
      owner: { label: OWNER_LAUNCHD_LABEL, unit: OWNER_SYSTEMD_UNIT, artifact },
      backend: { label: LAUNCHD_LABEL, unit: SYSTEMD_UNIT, artifact },
    })) throw refuse();
  return environment['DOCKER_HOST'];
}

// No SQLite connection, code import, command or bus lookup in the login's
// environment. Walk each private directory by descriptor, never by a user link.
export function initialRecordAnchor(plan: InitialPublication): string {
  const uid = BigInt(plan.actor.uid), open: number[] = [], anchors: string[][] = [];
  const descend = (file: string, user: bigint, privateDir = false) => {
    const fd = fs.openSync(file, serviceReadFlags | fs.constants.O_DIRECTORY);
    open.push(fd);
    const stat = fs.fstatSync(fd, { bigint: true });
    if (stat.uid !== user || stat.mode & (privateDir ? 0o077n : 0o022n)) throw refuse();
    if (user === uid) anchors.push(identityStamp(stat));
    return '/proc/self/fd/' + fd;
  };
  const owned = (file: string, privateFile = true) => {
    const s = fs.lstatSync(file, { bigint: true });
    if (!s.isFile() || s.nlink !== 1n || s.uid !== uid || s.mode & (privateFile ? 0o077n : 0o022n)) throw refuse();
    anchors.push(identityStamp(s));
    return s;
  };
  const read = (file: string, expected?: string) => {
    const before = owned(file);
    const data = readOwnedServiceBytes(file, Number(uid), 1024 * 1024, true);
    if ((expected && initialHash(data) !== expected) ||
        !isDeepStrictEqual(identityStamp(before), identityStamp(fs.lstatSync(file, { bigint: true })))) throw refuse();
    return data;
  };
  try {
    let login = '';
    const parts = plan.actor.homedir.slice(1).split('/');
    for (const [index, part] of parts.entries()) login = descend(login + '/' + part, index + 1 === parts.length ? uid : 0n);

    // The publisher queried its own manager. Recheck the corresponding files
    // as well, without connecting an administrator process to a user bus.
    let user: string | undefined = login;
    for (const part of ['.config', 'systemd', 'user']) {
      if (!exists(user + '/' + part)) { user = undefined; break; }
      user = descend(user + '/' + part, uid);
    }
    if (user) {
      const wants = exists(user + '/default.target.wants') && descend(user + '/default.target.wants', uid);
      for (const name of [OWNER_SYSTEMD_UNIT, SYSTEMD_UNIT])
        if (exists(user + '/' + name) || exists(user + '/' + name + '.d') || wants && exists(wants + '/' + name)) throw refuse();
    }

    const home = descend(login + '/.omnitron', uid, true), runtime = descend(home + '/runtime', uid, true);
    if (exists(runtime + '/policy')) descend(runtime + '/policy', uid, true);
    const execution = descend(home + '/execution', uid, true), prepared = descend(runtime + '/supervision-plan', uid, true);
    const identify = (directory: string) => objectId(fs.statSync(directory, { bigint: true }));
    if (!isDeepStrictEqual(identify(home), plan.instance) ||
        !isDeepStrictEqual(objectId(owned(runtime + '/state.db')), plan.registry) ||
        fs.readdirSync(execution).length || exists(runtime + '/.initial-supervision-pending') ||
        fs.readdirSync(home).some(name => !['config.json', 'logs', 'runtime', 'execution'].includes(name)) ||
        fs.readdirSync(runtime).some(name => !['bin', 'releases', 'policy', 'supervision-plan', 'supervision.json',
          'initial-slave.json', 'initial-supervision.json', 'state.db', 'state.db-wal', 'state.db-shm', 'state.db-journal'].includes(name)) ||
        !isDeepStrictEqual(fs.readdirSync(prepared).sort(), ['backend.unit', 'owner.unit', 'supervision.json'])) throw refuse();
    for (const suffix of ['-wal', '-shm', '-journal']) if (exists(runtime + '/state.db' + suffix)) owned(runtime + '/state.db' + suffix);
    const config = home + '/config.json', init = runtime + '/initial-slave.json';
    checkInitialConfig(plan, read(config), objectId(owned(config)), exists(init) ? read(init) : undefined);
    const launcher = descend(runtime + '/bin', uid, true) + '/omnitron';
    const target = plan.instanceHome + '/runtime/releases/' + plan.selection.current;
    if (!(fs.lstatSync(launcher).mode & 0o100) || read(launcher, plan.launcher).toString() !==
        "#!/bin/sh\nexport OMNITRON_HOME='" + plan.instanceHome + "'\nexec '" + target + "/node' '" +
          target + "/packages/0/dist/cli/installed.js' \"$@\"\n") throw refuse();
    const record = read(runtime + '/supervision.json', plan.record);
    if (!read(prepared + '/supervision.json', plan.record).equals(record)) throw refuse();
    read(prepared + '/owner.unit', plan.ownerUnit);
    read(prepared + '/backend.unit', plan.backendUnit);
    const dockerHost = checkInitialIntent(plan, record, read(runtime + '/initial-supervision.json'),
      objectId(owned(runtime + '/supervision.json')), identify(execution));
    if (exists(init)) {
      const endpoint = rootlessSocket(plan.actor.uid);
      if (endpoint?.host !== dockerHost) throw refuse();
      if (endpoint) anchors.push(identityStamp(endpoint.stat));
    } else if (dockerHost) throw refuse();
    const releases = descend(runtime + '/releases', uid, true);
    if (!isDeepStrictEqual(fs.readdirSync(releases), [plan.selection.current])) throw refuse();
    const release = descend(releases + '/' + plan.selection.current, uid);
    if (!(owned(release + '/node', false).mode & 0o100n)) throw refuse();
    const dist = descend(descend(descend(release + '/packages', uid) + '/0', uid) + '/dist', uid);
    owned(descend(dist + '/daemon', uid) + '/managed-entry.js', false);
    return initialHash(JSON.stringify(anchors));
  } finally { for (const fd of open.reverse()) fs.closeSync(fd); }
}
