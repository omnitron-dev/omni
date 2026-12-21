import { constants } from 'node:fs';
import { link, lstat, mkdir, open, realpath, unlink } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { ExecutionEngine } from '@xec-sh/core';
import { withControlDeadline } from '../daemon/private-control-client.js';
import type { AppExecutionView } from '../orchestrator/execution-contract.js';

import type { GatewaySocketBinding } from '../config/managed-handoff.js';
export type { GatewaySocketBinding } from '../config/managed-handoff.js';

const proxy = '/usr/lib/systemd/systemd-socket-proxyd';
const safe = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,62}$/;
const absolute = /^\/(?:[0-9A-Za-z_.-]+\/)*[0-9A-Za-z_.-]+$/;
const route = '/run/omnitron/upstreams';

type Topology = NonNullable<AppExecutionView['topologyProcesses']>;

/** Compare transport by app, child and protocol. A pair of equal port sets is
 * insufficient: HTTP and WS may have traded places. Include internal listeners
 * in collision checks even when they have no public gateway role. */
export function verifyGatewayPorts(binding: GatewaySocketBinding, active: Topology[], standby: Topology[]) {
  const declared = new Set(Object.values(binding.ports));
  const used = new Set<number>();
  const fail = () => { throw Error('Gateway port assignment differs from owner topology'); };
  if (!active.length || active.length !== standby.length || !Number.isSafeInteger(binding.offset) ||
      binding.offset < 1 || !declared.size || declared.size !== Object.keys(binding.ports).length) fail();
  for (const [i, group] of active.entries()) {
    const other = standby[i]!;
    const next = new Map(other.map(item => [item.name, item]));
    if (!group.length || group.length !== other.length || next.size !== group.length) fail();
    for (const child of group) {
      const candidate = next.get(child.name);
      if (!candidate || !next.delete(child.name)) throw Error('Gateway process assignment differs from owner topology');
      for (const protocol of ['http', 'websocket'] as const) {
        const a = child.transports?.[protocol], b = candidate.transports?.[protocol];
        if (!a && !b) continue;
        if (!a || !b || a.host !== '127.0.0.1' || b.host !== '127.0.0.1' ||
            (child.instances ?? 1) !== 1 || (candidate.instances ?? 1) !== 1 ||
            !Number.isSafeInteger(a.port) || a.port < 1 || b.port !== a.port + binding.offset ||
            b.port > 65535 || used.has(a.port) || used.has(b.port))
          throw Error('Gateway port assignment differs from owner topology');
        used.add(a.port);
        used.add(b.port);
        declared.delete(a.port);
      }
    }
  }
  if (declared.size) fail();
}

export function standbySocketUnits(scope: string, roles: readonly string[], binding: GatewaySocketBinding, source: string) {
  const { ports, offset, container, volume } = binding;
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,189}$/.test(scope) || !/^[0-9a-f]{64}$/.test(container) ||
      !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,254}$/.test(volume) || !Number.isSafeInteger(offset) || offset < 1 ||
      !absolute.test(source) || source.split('/').some(s => s === '.' || s === '..') ||
      roles.length < 1 || roles.length > 128 || new Set(roles).size !== roles.length ||
      roles.length !== Object.keys(ports).length) throw Error('Invalid gateway socket binding');
  const occupied = new Set<number>();
  return [...roles].sort().map(role => {
    const port = ports[role] ?? 0, next = port + offset;
    if (!safe.test(role) || !Object.hasOwn(ports, role) || !Number.isSafeInteger(port) || port < 1 ||
        next > 65535 || occupied.has(next) || occupied.has(port))
      throw Error('Invalid or overlapping gateway ports');
    occupied.add(port);
    occupied.add(next);
    const unit = 'omnitron-gateway-' + scope + '-' + role;
    const name = unit + '-standby';
    const socket = join(source, 'b', role + '.sock');
    if (roles.includes(role + '-standby') || Buffer.byteLength(socket) >= 108 || name.length + 8 > 255)
      throw Error('Ambiguous gateway unit or socket name too long');
    return { role, unit, name, original: join(source, role + '.sock'), socket, port, next,
      socketFile: ['[Socket]', 'ListenStream=' + socket, 'RemoveOnStop=yes', 'SocketMode=0666',
        '', '[Install]', 'WantedBy=sockets.target', ''].join('\n'),
      serviceFile: ['[Unit]', 'Requires=' + name + '.socket', 'After=' + name + '.socket', '',
        '[Service]', 'ExecStart=' + proxy + ' 127.0.0.1:' + next, 'NoNewPrivileges=yes', ''].join('\n') };
  });
}

type Unit = ReturnType<typeof standbySocketUnits>[number];
type State = Record<string, string>;
type Observation = { source: string; instance: string };
export interface SocketHost {
  inspect(): Promise<Observation>;
  verify(unit: Unit, standby: boolean): Promise<string>;
  prepare(units: readonly Unit[]): Promise<void>;
  start(units: readonly Unit[]): Promise<void>;
}

export interface GatewayDrainHost extends SocketHost {
  sockets(args: string[]): Promise<string>;
}

type InitialListener = import('../config/managed-handoff.js').InitialListenerBinding;

/** The fixed proxy still targets loopback. A source predating the loopback
 * requirement may also be bound on wildcard. Match every listener to one
 * reviewed PID and forbid a second ingress, even while the proxy is busy.
 * Never use a port list supplied by an RPC caller. */
async function initialSockets(host: GatewayDrainHost, bindings: readonly InitialListener[]) {
  const ports = new Map(bindings.map(binding => [binding.port, binding]));
  if (!ports.size || ports.size > 256 || ports.size !== bindings.length || bindings.some(b =>
    !Number.isSafeInteger(b.port) || b.port < 1 || b.port > 65535 ||
    !Number.isSafeInteger(b.pid) || b.pid < 1 || !['0.0.0.0', '127.0.0.1'].includes(b.host)))
    throw Error('Invalid incumbent socket binding');
  const filter = [...ports.keys()].sort((a, b) => a - b).map(n => 'sport = :' + n).join(' or ');
  const text = await host.sockets(['-Htanp4', '( ' + filter + ' )']);
  const listeners = new Set<number>();
  let busy = false;
  for (const line of text.trim().split('\n')) {
    const fields = line.trim().split(/\s+/);
    if (fields[0] === 'tcp') fields.shift();
    const [state, receive, send, local, peer, ...users] = fields;
    const port = Number(local?.split(':')[1]);
    const binding = ports.get(port);
    if (!binding || !state || !receive || !send || !/^\d+$/.test(receive) || !/^\d+$/.test(send))
      throw Error('Incomplete initial socket observation');
    if (state === 'LISTEN') {
      const owner = /^users:\(\("[^"]+",pid=(\d+),fd=\d+\)\)$/.exec(users.join(' '));
      if (local !== binding.host + ':' + port || peer !== '0.0.0.0:*' || listeners.has(port) ||
          !owner || Number(owner[1]) !== binding.pid)
        throw Error('Incumbent socket is not owned by the reviewed process');
      listeners.add(port);
      if (receive !== '0') busy = true;
    } else {
      if (local !== '127.0.0.1:' + port || !peer || !/^127\.0\.0\.1:\d+$/.test(peer))
        throw Error('Unexpected connection outside the reviewed gateway');
      if (state !== 'TIME-WAIT' || receive !== '0' || send !== '0') busy = true;
    }
  }
  if (listeners.size !== ports.size) throw Error('Missing incumbent socket owner');
  return !busy;
}

async function socketReview(scope: string, roles: readonly string[], review: GatewaySocketBinding, adapter?: SocketHost) {
  const binding = structuredClone(review);
  const host = adapter ?? systemdHost(scope, binding);
  const names = [...roles];
  const observed = await host.inspect();
  const units = standbySocketUnits(scope, names, binding, observed.source);
  const inspect = async (both = false) => {
    const current = await host.inspect();
    if (current.instance !== observed.instance || current.source !== observed.source)
      throw Error('Gateway container or private mount changed');
    const ids = [];
    for (const entry of units) ids.push(await host.verify(entry, false));
    if (both) for (const entry of units) ids.push(await host.verify(entry, true));
    return ids.join(',');
  };
  return { host, units, inspect };
}

/** Once B has served requests both slots are permanent. A return or a later
 * forward transfer may only observe the two sets, never recreate either one. */
export async function verifyExistingSockets(scope: string, roles: readonly string[], review: GatewaySocketBinding,
  confirm: () => Promise<void>, adapter?: SocketHost) {
  const { inspect } = await socketReview(scope, roles, review, adapter);
  const original = await inspect(true);
  await confirm();
  if (await inspect(true) !== original) throw Error('Gateway socket changed');
  await confirm();
}

/** Read the exact listener rows for every reviewed endpoint. Recv-Q on a
 * listening socket counts pending accepts. Send-Q there is the backlog limit.
 * Connected Unix sockets also cover a proxy which has not opened TCP yet. */
async function idle(host: GatewayDrainHost, unix: boolean, selected: readonly string[]) {
  const filter = selected.map(value => unix ? 'src unix:' + value : 'sport = :' + value).join(' or ');
  const text = await host.sockets([unix ? '-Hxan' : '-Htan4', '( ' + filter + ' )']);
  const expected = new Set(unix ? selected : selected.map(port => '127.0.0.1:' + port));
  const listeners = new Set<string>();
  let busy = false;
  for (const line of text.trim().split('\n')) {
    const fields = line.trim().split(/\s+/);
    if (fields[0] === (unix ? 'u_str' : 'tcp')) fields.shift();
    const [state, receive, send, local] = fields;
    if (fields.length !== (unix ? 7 : 5) || !local || !expected.has(local) || !state ||
        !receive || !send || !/^\d+$/.test(receive) || !/^\d+$/.test(send))
      throw Error('Incomplete gateway listener observation');
    if (state === 'LISTEN') {
      if (listeners.has(local)) throw Error('Ambiguous gateway listener');
      listeners.add(local);
      if (receive !== '0') busy = true;
    } else if (unix || state !== 'TIME-WAIT' || receive !== '0' || send !== '0') {
      busy = true;
    }
  }
  if (listeners.size !== expected.size) throw Error('Missing gateway listener');
  return !busy;
}

async function observeSlot(scope: string, roles: readonly string[], binding: GatewaySocketBinding,
  slot: 'a' | 'b', host: GatewayDrainHost, initial?: readonly InitialListener[]) {
  if (slot !== 'a' && slot !== 'b') throw Error('Invalid gateway slot');
  const { units, inspect } = await socketReview(scope, roles, binding, host);
  const alternate = slot === 'b';
  const first = await inspect(alternate);
  const paths = units.map(unit => alternate ? unit.socket : unit.original);
  const ports = units.map(unit => String(alternate ? unit.next : unit.port));
  if (initial && ((alternate && initial.some(item => item.host !== '127.0.0.1')) ||
      units.some(unit => !initial.some(item => item.port === (alternate ? unit.next : unit.port)))))
    throw Error('Initial listener review does not cover the serving ports');
  return {
    async poll() {
      const unix = await idle(host, true, paths);
      const tcp = initial ? await initialSockets(host, initial) : await idle(host, false, ports);
      return unix && tcp;
    },
    async recheck() {
      if (await inspect(alternate) !== first) throw Error('Gateway socket changed');
    },
  };
}

/** A may be the initial serving generation, with no alternate units yet. */
export async function verifySelectedSockets(scope: string, roles: readonly string[], binding: GatewaySocketBinding,
  slot: 'a' | 'b', confirm: () => Promise<void>, adapter?: GatewayDrainHost, initial?: readonly InitialListener[],
  probe?: () => Promise<void>): Promise<void> {
  const selected = await observeSlot(scope, roles, binding, slot, adapter ?? systemdHost(scope, structuredClone(binding)), initial);
  const recheck = async () => {
    await selected.poll(); // Traffic is permitted on a serving listener.
    await selected.recheck();
    await confirm();
  };
  await confirm();
  await recheck();
  if (probe) {
    // Keep the original socket identities pinned across the HTTP round trip.
    await probe();
    await recheck();
  }
}

export const gatewayDrainTimeoutMs = 60_000;

/** Called after publication while the previous generation is still serving
 * its accepted HTTP requests and WebSockets. Never close a socket to force
 * progress. A rejection here leaves the gateway exchange reversible. */
export async function drainGatewaySockets(scope: string, roles: readonly string[], binding: GatewaySocketBinding,
  slot: 'a' | 'b', confirm: () => Promise<void>, adapter?: GatewayDrainHost, initial?: readonly InitialListener[]): Promise<void> {
  const controller = new AbortController();
  const { signal } = controller;
  const drain = async () => {
    const selected = await observeSlot(scope, roles, binding, slot, adapter ?? systemdHost(scope, structuredClone(binding), signal), initial);
    let quiet = false;
    while (true) {
      signal.throwIfAborted();
      await confirm();
      const empty = await selected.poll();
      if (empty && quiet) {
        await selected.recheck();
        signal.throwIfAborted();
        await confirm();
        if (await selected.poll()) return;
        quiet = false;
      } else quiet = empty;
      await new Promise<void>(resolve => setTimeout(resolve, 500));
    }
  };
  try { await withControlDeadline(drain(), gatewayDrainTimeoutMs, 'Gateway requests did not drain before the deadline'); }
  finally { controller.abort(); }
}

/** Called under the route selector lock, before publication or worker delegation.
 * A partial install owns only B. Reconciliation must match every existing file.
 * Never restart, stop or disable a serving unit as part of recovery. */
export async function ensureStandbySockets(scope: string, roles: readonly string[], review: GatewaySocketBinding,
  confirm: () => Promise<void>, adapter?: SocketHost) {
  const { host, units, inspect } = await socketReview(scope, roles, review, adapter);
  const original = await inspect();
  await confirm();
  await host.prepare(units);
  const fence = async () => {
    if (await inspect() !== original) throw Error('Serving socket changed');
    await confirm();
  };
  await fence();
  await host.start(units);
  for (const entry of units) await host.verify(entry, true);
  await fence();
}

async function ownedDirectory(path: string) {
  const st = await lstat(path);
  if (!st.isDirectory() || st.uid !== process.getuid?.() || (st.mode & 0o022) || await realpath(path) !== path)
    throw Error('Unsafe gateway socket directory');
  return st;
}

async function existing(path: string, expected: string) {
  const file = await open(path, constants.O_NOFOLLOW | constants.O_NONBLOCK | constants.O_RDONLY)
    .catch(error => { if (error.code !== 'ENOENT') throw error; });
  if (!file) return false;
  try {
    const st = await file.stat();
    if (!st.isFile() || st.uid !== process.getuid?.() || st.nlink !== 1 || (st.mode & 0o022) ||
        st.size !== Buffer.byteLength(expected) || await file.readFile('utf8') !== expected ||
        (await lstat(path)).ino !== st.ino) throw Error('Conflicting standby unit');
    return true;
  } finally { await file.close(); }
}

async function publish(path: string, contents: string) {
  const tmp = join(dirname(path), '.pending-' + randomUUID());
  const file = await open(tmp, 'wx', 0o600);
  try {
    await file.writeFile(contents);
    await file.sync();
    await link(tmp, path);
  } finally { await file.close(); await unlink(tmp); }
}

function systemdHost(scope: string, binding: GatewaySocketBinding, deadline?: AbortSignal): GatewayDrainHost {
  const uid = process.getuid?.();
  if (process.platform !== 'linux' || !uid) throw Error('Gateway sockets require the Linux service account');
  const home = homedir();
  const files = join(home, '.config/systemd/user');
  const runDir = '/run/user/' + uid;
  const engine = new ExecutionEngine({ defaultShell: false, preferLocal: false, quiet: true, enableEvents: false, retry: { retries: 0 } });
  const execute = async (command: string, args: string[]) => {
    const signal = AbortSignal.timeout(15_000);
    const monitoring = command === '/usr/bin/ss';
    const maxBuffer = monitoring ? 4 * 1024 * 1024 : 65536;
    const result = await engine.execute({ adapter: 'local', command, args, shell: false, envMode: 'replace',
      env: { HOME: home, LC_ALL: 'C', PATH: '/usr/bin:/bin', XDG_RUNTIME_DIR: runDir,
        DBUS_SESSION_BUS_ADDRESS: 'unix:path=' + runDir + '/bus', DOCKER_HOST: 'unix://' + runDir + '/docker.sock' },
      signal: deadline ? AbortSignal.any([signal, deadline]) : signal, timeout: 0, maxBuffer, nothrow: true });
    if (result.exitCode !== 0 || (monitoring && (result.stderr.trim() || Buffer.byteLength(result.stdout) >= maxBuffer)))
      throw Error('Gateway listener operation failed: ' + command + ' ' + args[0]);
    return result.stdout.trim();
  };
  const manager = (...args: string[]) => execute('/usr/bin/systemctl', ['--user', '--no-pager', ...args]);
  const state = async (unit: string, fields: string): Promise<State> => {
    const text = await manager('show', '--all', '--property=LoadState,FragmentPath,DropInPaths,NeedDaemonReload,ActiveState,' + fields, unit);
    const data: State = Object.fromEntries(text.split('\n').map(line => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]));
    if (data['LoadState'] !== 'loaded' || data['NeedDaemonReload'] !== 'no' || data['DropInPaths'] !== '' ||
        data['FragmentPath'] !== join(files, unit)) throw Error('Gateway unit identity changed: ' + unit);
    return data;
  };
  const verifyFiles = async (entry: Unit) => {
    for (const [suffix, content] of [['.service', entry.serviceFile], ['.socket', entry.socketFile]] as const)
      if (!await existing(join(files, entry.name + suffix), content)) throw Error('Missing standby unit');
  };
  const verifyConfig = async (entry: Unit, standby: boolean) => {
    const name = standby ? entry.name : entry.unit;
    const socket = await state(name + '.socket', 'Listen,SocketMode,RemoveOnStop,Triggers,Accept,UnitFileState');
    const service = await state(name + '.service', 'ExecStart,NoNewPrivileges');
    const port = standby ? entry.next : entry.port;
    const expected = proxy + ' 127.0.0.1:' + port;
    const exec = service['ExecStart'] ?? '';
    if (socket['Listen'] !== (standby ? entry.socket : entry.original) + ' (Stream)' ||
        socket['SocketMode'] !== '0666' || socket['RemoveOnStop'] !== 'yes' || socket['Accept'] !== 'no' ||
        (standby && service['NoNewPrivileges'] !== 'yes') ||
        socket['Triggers'] !== name + '.service' || !exec.includes('path=' + proxy + ' ; argv[]=' + expected + ' ;') ||
        exec.split('argv[]=').length !== 2) throw Error('Gateway proxy differs from review: ' + name);
    if (standby) await verifyFiles(entry);
    return socket;
  };
  return {
    sockets: args => execute('/usr/bin/ss', args),
    async inspect() {
      if (!/^[0-9a-f]{64}$/.test(binding.container)) throw Error('Invalid gateway container ID');
      const description = await execute('/usr/bin/docker', ['inspect', '--type=container', '--format',
        '{{json .Id}}\n{{json .Name}}\n{{json .State.StartedAt}}\n{{json .State.Health.Status}}\n{{json .Mounts}}', binding.container]);
      const [id, name, started, health, mounts] = description.split('\n').map(line => JSON.parse(line));
      const found = mounts.filter((m: { Destination: string }) => m.Destination === route);
      if (id !== binding.container || name !== '/' + scope + '-gateway' || health !== 'healthy' || !started ||
          found.length !== 1 || found[0].RW !== false || found[0].Type !== 'volume' ||
          found[0].Name !== binding.volume) throw Error('Gateway volume or generation changed');
      const source = String(found[0].Source);
      const st = await ownedDirectory(source);
      return { source, instance: [id, started, st.dev, st.ino].join(':') };
    },
    async verify(entry, standby) {
      const socket = await verifyConfig(entry, standby);
      const st = await lstat(standby ? entry.socket : entry.original);
      if (socket['ActiveState'] !== 'active' || socket['UnitFileState'] !== 'enabled' ||
          !st.isSocket() || st.uid !== uid || (st.mode & 0o777) !== 0o666)
        throw Error('Gateway socket unavailable');
      return st.dev + ':' + st.ino;
    },
    async prepare(units) {
      await ownedDirectory(files);
      const pending: [string, string][] = [];
      for (const entry of units) {
        for (const [suffix, content] of [['.service', entry.serviceFile], ['.socket', entry.socketFile]] as const) {
          const file = join(files, entry.name + suffix);
          if (!await existing(file, content)) pending.push([file, content]);
        }
      }
      const folder = dirname(units[0]!.socket);
      await mkdir(folder, { mode: 0o755 }).catch(error => { if (error.code !== 'EEXIST') throw error; });
      const st = await ownedDirectory(folder);
      if (!(st.mode & 0o001)) throw Error('Gateway cannot traverse standby socket directory');
      for (const [file, text] of pending) await publish(file, text);
      const parent = await open(files, 'r');
      try { await parent.sync(); } finally { await parent.close(); }
    },
    async start(units) {
      await manager('daemon-reload');
      const pending: string[] = [];
      for (const entry of units) {
        const data = await verifyConfig(entry, true);
        if (data['ActiveState'] === 'active' && data['UnitFileState'] === 'enabled') continue;
        const occupied = await lstat(entry.socket).catch(error => { if (error.code !== 'ENOENT') throw error; });
        if (data['ActiveState'] !== 'inactive' || occupied) throw Error('Standby socket path is occupied');
        pending.push(entry.name + '.socket');
      }
      if (pending.length) await manager('enable', '--now', ...pending);
    },
  };
}
