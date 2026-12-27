import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { ExecutionEngine } from '@xec-sh/core';
import { gatewayLuaModule } from './gateway-lua-pair.js';

type Worker = { pid: number; start: string };

/** PID numbers are relative to the container, except Docker's State.Pid.
 * Linux birth ticks stay strings so a journal round-trip is lossless. */
export interface GatewayWorkers {
  id: string;
  startedAt: string;
  masterPid: number;
  masterStart: string;
  workers: Worker[];
  file: string;
  sha256: string;
  configSha256: string;
}

/** The sole failure proving that no HUP was sent AND the old group is intact. */
export class GatewayValidationRefused extends Error {}

const binary = '/usr/local/openresty/bin/openresty';
const conf = '/usr/local/openresty/nginx/conf';
const root = '/etc/nginx/lua';
const hash = (s: unknown): s is string => typeof s === 'string' && /^[0-9a-f]{64}$/.test(s);
// Forward and reverse reviews can inspect the same container concurrently.
// A signal requires exclusive access through the end of the drain proof.
const inFlight = new Map<string, { readers: number; writer: boolean }>();
const inspectFormat = [
  '{{.Id}}', '{{.State.StartedAt}}', '{{.State.Pid}}', '{{.State.Status}}', '{{.State.Health.Status}}',
  '{{index .Config.Labels "omnitron.managed"}}', '{{index .Config.Labels "omnitron.service"}}',
  '{{range .Mounts}}{{if eq .Destination "/etc/nginx/lua"}}{{.Type}} {{.RW}}{{end}}{{end}}',
].join('\n');

function processLine(line: string, pid: number) {
  // /proc/pid/cmdline (nginx sets a single process title), followed by
  // /proc/pid/stat. Require parent, state and starttime (field 22).
  const fields = line.split(/\0+/);
  const title = fields[0]?.trimEnd(), stat = fields[1]?.split(' ');
  if (fields.length !== 2 || !stat || stat[0] !== String(pid) ||
      !/^\((?:nginx|openresty)\)$/.test(stat[1] ?? '') || !/^[RSD]$/.test(stat[2] ?? '') ||
      stat[3] !== (pid === 1 ? '0' : '1') || !/^[1-9]\d*$/.test(stat[21] ?? ''))
    throw Error('Cannot identify an OpenResty process');
  if (pid === 1 ? title !== 'nginx: master process ' + binary + ' -g daemon off;'
    : title !== 'nginx: worker process' && title !== 'nginx: worker process is shutting down')
    throw Error('Unexpected gateway process title');
  return { pid, start: stat[21]!, draining: title === 'nginx: worker process is shutting down' };
}

class Gateway {
  private readonly engine: ExecutionEngine;
  private readonly until = performance.now() + 60_000;

  constructor(readonly id: string, readonly file: string, readonly sha256: string) {
    try {
      this.engine = new ExecutionEngine({ defaultShell: false, enableEvents: false, quiet: true,
        preferLocal: false, retry: { retries: 0 } });
    } catch { throw Error('Gateway command engine unavailable'); }
  }
  async close() {
    try { await this.engine.dispose(); }
    catch { throw Error('Gateway command cleanup unconfirmed'); }
  }

  private remaining() {
    const time = Math.ceil(this.until - performance.now());
    if (time <= 0) throw Error('Gateway worker observation deadline expired');
    return time;
  }

  private async invoke(args: string[]) {
    const timeout = Math.min(8_000, this.remaining());
    const deadline = performance.now() + timeout;
    const signal = AbortSignal.timeout(timeout);
    const maxBuffer = 512 * 1024;
    let result;
    try {
      result = await this.engine.execute({ adapter: 'local', command: 'docker', args, shell: false,
        signal, timeout: 0, maxBuffer, nothrow: true });
    } catch { throw Error('Gateway command outcome is unknown'); }
    this.remaining();
    if (performance.now() >= deadline || signal.aborted || result.signal ||
        Buffer.byteLength(result.stdout) >= maxBuffer || Buffer.byteLength(result.stderr) >= maxBuffer)
      throw Error('Unconfirmed gateway command response');
    return result;
  }

  private async read(...args: string[]) {
    const result = await this.invoke(args);
    if (result.exitCode !== 0 || result.stderr.trim()) throw Error('Gateway inspection failed');
    return result.stdout.trimEnd();
  }

  private async inspect() {
    // Do not request Config.Env, health logs, or the rendered configuration.
    const data = await this.read('inspect', '--type=container', '--format', inspectFormat, this.id);
    const [id, startedAt, pid, ...state] = data.split('\n');
    const masterPid = Number(pid);
    if (id !== this.id || !startedAt || !Number.isFinite(Date.parse(startedAt)) ||
        !Number.isSafeInteger(masterPid) || masterPid <= 0 ||
        !isDeepStrictEqual(state, ['running', 'healthy', 'true', 'gateway', 'bind false']))
      throw Error('Expected the same healthy managed gateway with read-only Lua');
    return { id, startedAt, masterPid };
  }

  private async contents() {
    const path = root + '/' + this.file.slice(4);
    if ((await this.read('exec', this.id, '/bin/busybox', 'readlink', '-f', path)) !== path)
      throw Error('Gateway Lua file was redirected');
    const files = [path, ...['nginx.conf', 'mime.types', 'listen-unix.conf', 'portal-frontend.conf', 'portal-upstream.conf']
      .map(name => conf + '/' + name)];
    const rows = (await this.read('exec', this.id, '/bin/busybox', 'sha256sum', ...files)).split('\n');
    if (rows.length !== files.length || rows.some((line, i) => !hash(line.slice(0, 64)) || line.slice(64) !== '  ' + files[i]) ||
        rows[0]!.slice(0, 64) !== this.sha256)
      throw Error('Gateway mounted Lua or rendered configuration cannot be confirmed');
    return createHash('sha256').update(rows.slice(1).join('\n')).digest('hex');
  }

  async snapshot() {
    const state = await this.inspect();
    const exe = await this.read('exec', this.id, '/bin/busybox', 'readlink', '/proc/1/exe');
    if (exe !== '/usr/local/openresty/nginx/sbin/nginx' && exe !== binary)
      throw Error('Gateway PID 1 is not OpenResty');
    const configSha256 = await this.contents();
    const children = async () => {
      const raw = await this.read('exec', this.id, '/bin/cat', '/proc/1/task/1/children');
      const ids = raw.split(/\s+/).map(Number).sort((a, b) => a - b);
      if (!ids.length || ids.length > 512 || ids.some(pid => !Number.isSafeInteger(pid) || pid < 2) ||
          new Set(ids).size !== ids.length) throw Error('Invalid gateway worker inventory');
      return ids;
    };
    const pids = await children();
    const ids = [1, ...pids];
    const raw = await this.invoke(['exec', this.id, '/bin/cat', ...ids.flatMap(pid =>
      ['/proc/' + pid + '/cmdline', '/proc/' + pid + '/stat'])]);
    // An old worker can exit between enumeration and reading its proc file.
    // Never use a partial observation as evidence of its departure.
    const next = await children();
    if (!isDeepStrictEqual(state, await this.inspect())) throw Error('Gateway container changed during inspection');
    if (!isDeepStrictEqual(next, pids)) return null;
    const rows = raw.stdout.trimEnd().split('\n');
    if (raw.exitCode !== 0 || raw.stderr.trim() || rows.length !== ids.length)
      throw Error('Cannot read the complete gateway process inventory');
    const [master, ...group] = rows.map((line, i) => processLine(line, ids[i]!));
    if (!master || group.some(p => BigInt(p.start) < BigInt(master.start))) throw Error('Invalid gateway worker lifetime');
    const workers = group.map(({ pid, start }) => ({ pid, start }));
    const receipt: GatewayWorkers = { ...state, masterStart: master.start, workers, file: this.file, sha256: this.sha256, configSha256 };
    return { receipt, draining: group.filter(p => p.draining).map(p => p.pid) };
  }

  async current() {
    const sample = await this.snapshot();
    if (!sample || sample.draining.length) throw Error('Gateway worker group is not stable');
    return sample.receipt;
  }

  async validate(expected: GatewayWorkers) {
    const check = await this.invoke(['exec', this.id, binary, '-t', '-g', 'daemon off;']);
    if (!isDeepStrictEqual(await this.current(), expected)) throw Error('Gateway changed during validation');
    const last = check.stderr.trimEnd().split('\n').at(-1);
    const message = 'nginx: configuration file ' + conf + '/nginx.conf test ';
    if (check.exitCode === 1 && last === message + 'failed')
      throw new GatewayValidationRefused('OpenResty rejected the new configuration before reload');
    if (check.exitCode !== 0 || last !== message + 'is successful') throw Error('Unconfirmed OpenResty validation');
  }

  async reload(prior: GatewayWorkers) {
    // One dispatch. A timeout, transport failure or late acknowledgement
    // needs a fresh operator observation, never another implicit signal.
    const reply = await this.invoke(['kill', '--signal=HUP', this.id]);
    if (reply.exitCode !== 0 || reply.stdout.trim() !== this.id || reply.stderr.trim())
      throw Error('Gateway reload acknowledgement is unknown');
    const previous = new Map(prior.workers.map(w => [w.pid, w.start]));
    const replacing = new Map<number, string>();
    const latest = prior.workers.reduce((max, w) => BigInt(w.start) > max ? BigInt(w.start) : max, 0n);
    let complete: GatewayWorkers | undefined;
    for (;;) {
      await new Promise<void>(resolve => setTimeout(resolve, 300));
      const sample = await this.snapshot();
      if (!sample) {
        if (complete) throw Error('Gateway changed after worker replacement');
        continue;
      }
      const { receipt, draining } = sample;
      const { workers } = receipt;
      if (!isDeepStrictEqual(receipt, { ...prior, workers })) throw Error('Gateway master or configuration changed');
      const seen = new Set(workers.map(w => w.pid));
      for (const [pid] of replacing) if (!seen.has(pid)) throw Error('Replacement worker disappeared');
      for (const { pid, start } of workers) {
        if (previous.has(pid)) {
          if (start !== previous.get(pid)) throw Error('Gateway reused an old worker PID');
        } else {
          if (draining.includes(pid) || BigInt(start) <= latest || (replacing.has(pid) && replacing.get(pid) !== start))
            throw Error('Unexpected replacement worker identity');
          replacing.set(pid, start);
        }
      }
      if (replacing.size > previous.size) throw Error('Unexpected gateway worker count');
      if (workers.length === previous.size && replacing.size === previous.size) {
        if (complete && isDeepStrictEqual(receipt, complete)) return receipt;
        complete = receipt;
      } else if (complete) throw Error('Gateway changed after worker replacement');
    }
  }
}

async function withGateway(id: string, file: string, sha256: string, mode: 'observe' | 'reload',
  operation: (gateway: Gateway) => Promise<GatewayWorkers>) {
  if (!hash(id) || !hash(sha256) || typeof file !== 'string' || !gatewayLuaModule.test(file))
    throw Error('Invalid gateway ID, Lua path or checksum');
  const active = inFlight.get(id) ?? { readers: 0, writer: false };
  if (active.writer || (mode === 'reload' && active.readers > 0))
    throw Error('Conflicting gateway observation or reload already in progress');
  if (mode === 'reload') active.writer = true;
  else active.readers++;
  inFlight.set(id, active);
  try {
    const gateway = new Gateway(id, file, sha256);
    try { return await operation(gateway); } finally { await gateway.close(); }
  } finally {
    if (mode === 'reload') active.writer = false;
    else active.readers--;
    if (!active.writer && !active.readers) inFlight.delete(id);
  }
}

export async function observeGateway(id: string, file: string, sha256: string): Promise<GatewayWorkers> {
  return withGateway(id, file, sha256, 'observe', async gateway => {
    const before = await gateway.current();
    await new Promise<void>(resolve => setTimeout(resolve, 300));
    if (!isDeepStrictEqual(await gateway.current(), before)) throw Error('Gateway changed between observations');
    return before;
  });
}

export async function reloadGateway(id: string, file: string, sha256: string, before: GatewayWorkers): Promise<GatewayWorkers> {
  return withGateway(id, file, sha256, 'reload', async gateway => {
    let expected: GatewayWorkers;
    try { expected = structuredClone(before); }
    catch { throw Error('Invalid gateway observation'); }
    if (!hash(expected.sha256) || expected.sha256 === sha256) throw Error('Expected an explicit Lua version change');
    expected.sha256 = sha256;
    if (!isDeepStrictEqual(await gateway.current(), expected)) throw Error('The observed gateway workers changed before reload');
    await gateway.validate(expected);
    return gateway.reload(expected);
  });
}

/** A developer checkout already exposes the target file to the container.
 * The source comes from the approved declaration, never a synthetic worker
 * observation. Persist dispatch intent only after a successful config test. */
export async function reloadMountedGateway(before: GatewayWorkers, verify: () => Promise<void>, record: () => Promise<void>) {
  const expected = structuredClone(before);
  return withGateway(expected.id, expected.file, expected.sha256, 'reload', async gateway => {
    if (!isDeepStrictEqual(await gateway.current(), expected)) throw Error('Gateway changed before checkout validation');
    await gateway.validate(expected);
    await verify();
    if (!isDeepStrictEqual(await gateway.current(), expected)) throw Error('Gateway changed before checkout reload');
    await record();
    if (!isDeepStrictEqual(await gateway.current(), expected)) throw Error('Gateway changed after checkout dispatch was recorded');
    return gateway.reload(expected);
  });
}
