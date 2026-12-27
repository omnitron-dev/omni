import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { GatewayValidationRefused, observeGateway, reloadGateway, reloadMountedGateway, type GatewayWorkers } from '../../src/infrastructure/gateway-reload.js';

type Command = { command: string; args: string[]; adapter: string; shell: boolean; signal: AbortSignal };
const engine = vi.hoisted(() => ({ execute: vi.fn(), dispose: vi.fn() }));
vi.mock('@xec-sh/core', () => ({
  ExecutionEngine: class {
    execute = engine.execute;
    dispose = engine.dispose;
  },
}));

const id = '1'.repeat(64), file = 'lua/example.lua', old = '2'.repeat(64), next = '3'.repeat(64);
const binary = '/usr/local/openresty/bin/openresty';
const title = 'nginx: master process ' + binary + ' -g daemon off;';
const config = '/usr/local/openresty/nginx/conf/nginx.conf';
const ok = 'nginx: configuration file ' + config + ' test is successful\n';
const failed = 'nginx: configuration file ' + config + ' test failed\n';
const output = (stdout = '', stderr = '', exitCode = 0) => ({ stdout, stderr, exitCode });
const worker = (pid: number, start = pid * 10, draining = false) => ({ pid, start, draining });
const fresh = () => [worker(31), worker(32)];

function fixture() {
  const state = {
    sha: old, conf: '4'.repeat(64), master: title, start: 99, masterPid: 12345,
    filename: '/etc/nginx/lua/example.lua', exe: '/usr/local/openresty/nginx/sbin/nginx',
    status: 'running\nhealthy\ntrue\ngateway\nbind false',
    workers: [worker(21), worker(22)], inspections: 0, hup: 0, tests: 0,
    afterSignal: () => { state.workers = fresh(); },
    onInspection: () => {}, onChildren: () => {},
    validation: () => output('', ok),
    reply: () => output(id + '\n'),
  };
  const proc = (pid: number) => {
    const current = state.workers.find(w => w.pid === pid);
    const command = pid === 1 ? state.master : 'nginx: worker process' + (current?.draining ? ' is shutting down' : '');
    return command + '\0\0' + pid + ' (openresty) S ' + (pid === 1 ? '0' : '1') + ' 0'.repeat(17) +
      ' ' + (pid === 1 ? state.start : current?.start) + ' 0 0 0\n';
  };
  engine.execute.mockImplementation(async ({ command, args, adapter, shell }: Command) => {
    expect({ command, adapter, shell }).toEqual({ command: 'docker', adapter: 'local', shell: false });
    if (args[0] === 'inspect') {
      expect(args.at(-1)).toBe(id);
      expect(args.join(' ')).not.toContain('Config.Env');
      state.inspections++;
      state.onInspection();
      return output([id, '2026-12-09T10:01:02.123456Z', state.masterPid, state.status, ''].join('\n'));
    }
    if (args[0] === 'kill') {
      expect(args).toEqual(['kill', '--signal=HUP', id]);
      state.hup++;
      state.afterSignal();
      return state.reply();
    }
    expect(args.slice(0, 2)).toEqual(['exec', id]);
    if (args[2] === binary) {
      expect(args.slice(3)).toEqual(['-t', '-g', 'daemon off;']);
      state.tests++;
      return state.validation();
    }
    if (args[2] === '/bin/busybox') {
      if (args[3] === 'readlink') return output((args[4] === '-f' ? state.filename : state.exe) + '\n');
      expect(args[3]).toBe('sha256sum');
      expect(args[4]).toBe('/etc/nginx/lua/example.lua');
      return output(args.slice(4).map((path, i) => (i ? state.conf : state.sha) + '  ' + path + '\n').join(''));
    }
    expect(args[2]).toBe('/bin/cat');
    if (args[3] === '/proc/1/task/1/children') {
      state.onChildren();
      return output(state.workers.map(w => w.pid).join(' ') + ' ');
    }
    const ids = [1, ...state.workers.map(w => w.pid)].sort((a, b) => a - b);
    expect(args.slice(3)).toEqual(ids.flatMap(pid => ['/proc/' + pid + '/cmdline', '/proc/' + pid + '/stat']));
    return output(ids.map(proc).join(''));
  });
  return state;
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); vi.resetAllMocks(); });

async function settle<T>(promise: Promise<T>): Promise<T> {
  // Install the rejection handler before advancing the simulated clock.
  const done = promise.then(value => ({ value }), (error: unknown) => ({ error }));
  await vi.advanceTimersByTimeAsync(61_000);
  const result = await done;
  if ('error' in result) throw result.error;
  return result.value;
}

async function mounted() {
  const state = fixture();
  const before: GatewayWorkers = JSON.parse(JSON.stringify(await settle(observeGateway(id, file, old))));
  state.sha = next;
  return { state, before, reload: () => settle(reloadGateway(id, file, next, before)) };
}

async function checkout() {
  const state = fixture();
  state.sha = next;
  const before = await settle(observeGateway(id, file, next));
  const phases: string[] = [];
  state.validation = () => { phases.push('validate'); return output('', ok); };
  const verify = vi.fn(async () => { await new Promise(resolve => setTimeout(resolve, 1)); phases.push('verify'); });
  const record = vi.fn(async () => { await new Promise(resolve => setTimeout(resolve, 1)); phases.push('record'); });
  state.afterSignal = () => { phases.push('signal'); state.workers = fresh(); };
  return { state, before, phases, verify, record, reload: () => settle(reloadMountedGateway(before, verify, record)) };
}

it('reloads an already mounted checkout SHA only after validation, fresh verification and durable intent', async () => {
  const { before, phases, reload } = await checkout();
  expect(before.sha256).toBe(next);
  const after = await reload();
  expect(phases).toEqual(['validate', 'verify', 'record', 'signal']);
  expect(after).toEqual({ ...before, workers: [{ pid: 31, start: '310' }, { pid: 32, start: '320' }] });
  expect(before.workers).toEqual([{ pid: 21, start: '210' }, { pid: 22, start: '220' }]);
});

it('leaves the checkout untouched when OpenResty rejects validation or the reviewed SHA changes', async () => {
  const { state, verify, record, reload } = await checkout();
  state.validation = () => output('', failed, 1);
  await expect(reload()).rejects.toBeInstanceOf(GatewayValidationRefused);
  state.validation = () => { state.sha = old; return output('', ok); };
  await expect(reload()).rejects.toThrow('mounted Lua');
  expect(verify).not.toHaveBeenCalled();
  expect(record).not.toHaveBeenCalled();
  expect(state.hup).toBe(0);
});

it('avoids even a configuration test on a changed checkout and refuses drift while recording dispatch', async () => {
  for (const change of [{ sha: old }, { workers: fresh() }]) {
    const stale = await checkout();
    Object.assign(stale.state, change);
    await expect(stale.reload()).rejects.toThrow(/mounted Lua|changed before checkout validation/);
    expect(stale.state.tests).toBe(0);
    expect(stale.record).not.toHaveBeenCalled();
    expect(stale.state.hup).toBe(0);

    const { state, record, reload } = await checkout();
    record.mockImplementationOnce(async () => { Object.assign(state, change); });
    await expect(reload()).rejects.toThrow(/mounted Lua|changed after checkout dispatch/);
    expect(record).toHaveBeenCalledOnce();
    expect(state.hup).toBe(0);
  }
});

it('rechecks checkout bytes, master, workers and rendered configuration after verifying the source', async () => {
  for (const change of [{ sha: old }, { masterPid: 999 }, { workers: fresh() }, { conf: '9'.repeat(64) }]) {
    const { state, verify, record, reload } = await checkout();
    verify.mockImplementationOnce(async () => { Object.assign(state, change); });
    await expect(reload()).rejects.toThrow(/mounted Lua|changed/);
    expect(verify).toHaveBeenCalledOnce();
    expect(record).not.toHaveBeenCalled();
    expect(state.hup).toBe(0);
  }
});

it('never signals the mounted gateway when checkout verification or intent publication fails', async () => {
  const { state, verify, record, reload } = await checkout();
  verify.mockRejectedValueOnce(Error('checkout changed'));
  await expect(reload()).rejects.toThrow('checkout changed');
  expect(record).not.toHaveBeenCalled();
  record.mockRejectedValueOnce(Error('journal write failed'));
  await expect(reload()).rejects.toThrow('journal write failed');
  expect(record).toHaveBeenCalledOnce();
  expect(state.hup).toBe(0);
});

it('records and dispatches at most once when the checkout reload acknowledgement is lost', async () => {
  const { state, phases, reload } = await checkout();
  state.reply = () => { throw Error('lost acknowledgement'); };
  await expect(reload()).rejects.toThrow('outcome is unknown');
  expect(phases).toEqual(['validate', 'verify', 'record', 'signal']);
  expect(state.hup).toBe(1);
  expect(state.workers).toEqual(fresh());
});

it('rejects invalid IDs, checksums and all paths except one Lua basename before touching Docker', async () => {
  for (const name of ['../lua/test.lua', 'lua/dir/test.lua', 'lua/../test.lua', '/lua/test.lua', 'lua/test.sh', 'lua/$(id).lua',
    'lua/1rule.lua', 'lua/two-words.lua', 'lua/' + 'x'.repeat(129) + '.lua'])
    await expect(observeGateway(id, name, old)).rejects.toThrow('Invalid gateway');
  await expect(observeGateway(id.slice(1), file, old)).rejects.toThrow('Invalid gateway');
  await expect(observeGateway(id, file, 'X'.repeat(64))).rejects.toThrow('Invalid gateway');
  expect(engine.execute).not.toHaveBeenCalled();
});

it('uses only a stable healthy OpenResty PID 1, known child roles and the exact mounted file', async () => {
  for (const changes of [
    { status: 'running\nunhealthy\ntrue\ngateway\nbind false' }, { status: 'running\nhealthy\ntrue\ngateway\nbind true' },
    { exe: '/bin/unrelated' }, { master: 'nginx: worker process' }, { start: 999 }, { sha: next },
    { filename: '/tmp/redirected.lua' }, { workers: [] }, { workers: [worker(21), worker(21)] },
    { workers: [worker(21, 220, true)] },
  ]) {
    const state = fixture();
    Object.assign(state, changes);
    await expect(settle(observeGateway(id, file, old))).rejects.toThrow();
    expect(state.hup).toBe(0);
  }
  const state = fixture();
  state.onInspection = () => { if (state.inspections === 3) state.workers[0] = worker(21, 230); };
  await expect(settle(observeGateway(id, file, old))).rejects.toThrow('between observations');
});

it('waits for the previous workers including one draining a connection, then proves an unchanged master and all-new children', async () => {
  const { state, before, reload } = await mounted();
  state.afterSignal = () => { state.workers = [worker(22, 220, true), ...fresh()]; };
  let polls = 0;
  state.onChildren = () => { if (state.hup && ++polls === 4) state.workers = fresh(); };
  const after = await reload();
  expect(polls).toBeGreaterThanOrEqual(8);
  expect(after).toEqual({ ...before, sha256: next, workers: [{ pid: 31, start: '310' }, { pid: 32, start: '320' }] });
  expect(before.sha256).toBe(old);
  expect(state.tests).toBe(1);
  expect(state.hup).toBe(1);
  expect(engine.dispose).toHaveBeenCalledTimes(2);
  await expect(reload()).rejects.toThrow('before reload');
  expect(state.hup).toBe(1);
});

it('distinguishes a definitive pre-HUP validation refusal only with unchanged workers, master and candidate', async () => {
  const { state, reload } = await mounted();
  state.validation = () => output('', failed, 1);
  await expect(reload()).rejects.toBeInstanceOf(GatewayValidationRefused);
  for (const change of [{ masterPid: 345 }, { start: 100 }, { sha: old }, { conf: 'c'.repeat(64) }, { workers: fresh() }]) {
    const target = await mounted();
    target.state.validation = () => { Object.assign(target.state, change); return output('', failed, 1); };
    await expect(target.reload()).rejects.not.toBeInstanceOf(GatewayValidationRefused);
    expect(target.state.hup).toBe(0);
  }
  expect(state.hup).toBe(0);
});

it('never signals an unverified candidate or infers a configuration refusal from a transport error', async () => {
  for (const validation of [() => output('', 'unavailable', 1), () => output(), () => output('', failed, 125),
    () => { throw Error('lost reply'); }]) {
    const { state, reload } = await mounted();
    state.validation = validation;
    await expect(reload()).rejects.not.toBeInstanceOf(GatewayValidationRefused);
    expect(state.hup).toBe(0);
  }
});

it('does not repeat HUP on a late, lost or contradictory response even if workers have changed', async () => {
  for (const reply of [() => output('wrong\n'), () => output(id, '', 1), () => { throw Error('lost acknowledgement'); },
    () => { vi.advanceTimersByTime(8_001); return output(id); },
    () => { vi.advanceTimersByTime(61_000); return output(id); }]) {
    const { state, reload } = await mounted();
    state.reply = reply;
    await expect(reload()).rejects.not.toBeInstanceOf(GatewayValidationRefused);
    expect(state.hup).toBe(1);
  }
});

it('refuses a restarted master, a second generation, PID reuse or changed mounted bytes after signalling', async () => {
  for (const change of [{ masterPid: 777 }, { start: 101 }, { sha: old }, { conf: 'e'.repeat(64) },
    { workers: [worker(21, 900), worker(32)] }, { workers: [...fresh(), worker(33)] }, { workers: [worker(50, 210), worker(31)] }]) {
    const { state, reload } = await mounted();
    state.afterSignal = () => { state.workers = fresh(); Object.assign(state, change); };
    await expect(reload()).rejects.not.toBeInstanceOf(GatewayValidationRefused);
    expect(state.hup).toBe(1);
  }
  const { state, reload } = await mounted();
  let polls = 0;
  state.onChildren = () => { if (state.hup && ++polls === 3) state.workers = [worker(31), worker(33)]; };
  await expect(reload()).rejects.toThrow('disappeared');
});

it('neither closes a long-lived WebSocket nor accepts a mixed group at the deadline', async () => {
  const { state, reload } = await mounted();
  state.afterSignal = () => { state.workers = [worker(21, 210, true), ...fresh()]; };
  await expect(reload()).rejects.toThrow('deadline');
  expect(state.hup).toBe(1);
});

it('allows parallel reviews and rejects a reload until the final observer has released the container', async () => {
  const state = fixture();
  let release!: () => void;
  engine.dispose.mockReturnValueOnce(new Promise<void>(resolve => { release = resolve; }));
  const reviews = [observeGateway(id, file, old), observeGateway(id, file, old)];
  const first = await settle(Promise.race(reviews));
  expect(engine.dispose).toHaveBeenCalledTimes(2);
  await expect(reloadGateway(id, file, next, first)).rejects.toThrow('already in progress');
  expect(state.tests).toBe(0);
  expect(state.hup).toBe(0);
  release();
  expect(await Promise.all(reviews)).toEqual([first, first]);
  state.sha = next;
  expect((await settle(reloadGateway(id, file, next, first))).sha256).toBe(next);
  expect(state.hup).toBe(1);
});

it('excludes observers and other writers while awaiting proof that old workers have drained', async () => {
  const { state, before } = await mounted();
  const pending = reloadGateway(id, file, next, before);
  await vi.advanceTimersByTimeAsync(50);
  expect(state.hup).toBe(1);
  await expect(observeGateway(id, file, next)).rejects.toThrow('already in progress');
  await expect(reloadGateway(id, file, next, before)).rejects.toThrow('already in progress');
  const after = await settle(pending);
  expect(await settle(observeGateway(id, file, next))).toEqual(after);
  expect(state.hup).toBe(1);
});

it('keeps engine errors, endpoints and validation output private and releases locks on failure', async () => {
  const { state, before, reload } = await mounted();
  const detail = 'private-endpoint-and-module-content';
  engine.execute.mockImplementationOnce(() => { throw Error(detail); });
  await expect(observeGateway(id, file, next)).rejects.toThrow(/^Gateway command outcome is unknown$/);
  engine.dispose.mockRejectedValueOnce(Error(detail));
  await expect(reload()).rejects.toThrow(/^Gateway command cleanup unconfirmed$/);
  expect(state.hup).toBe(1);
  const current = await settle(observeGateway(id, file, next));
  expect(current.workers).not.toEqual(before.workers);
  state.sha = old;
  state.validation = () => output('', detail + '\n' + failed, 1);
  await expect(settle(reloadGateway(id, file, old, current))).rejects.toThrow(/^OpenResty rejected the new configuration before reload$/);
  expect(state.hup).toBe(1);
});
