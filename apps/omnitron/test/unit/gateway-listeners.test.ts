import { afterEach, expect, it, vi } from 'vitest';
import { drainGatewaySockets, ensureStandbySockets, standbySocketUnits, verifyExistingSockets, verifyGatewayPorts,
  verifySelectedSockets, type GatewayDrainHost, type SocketHost } from '../../src/infrastructure/gateway-listeners.js';

const binding = { container: 'f'.repeat(64), volume: 'sample-web-upstreams', offset: 10000, ports: { api: 4001, ws: 4002 } };
const roles = ['ws', 'api'];
const scope = 'sample-web';
const source = '/srv/volumes/sample-web-upstreams/_data';

it.each(['a', 'b'] as const)('pins the same socket across the return probe on %s', async slot => {
  const f = observation(slot);
  const probe = vi.fn(async () => f.replace());
  await expect(verifySelectedSockets(scope, roles, binding, slot, f.confirm, f.host, undefined, probe))
    .rejects.toThrow('Gateway socket changed');
  expect(probe).toHaveBeenCalledTimes(1);
});

it('does not probe a return with a missing listener', async () => {
  const f = observation();
  f.sockets.mockResolvedValueOnce('');
  const probe = vi.fn(async () => {});
  await expect(verifySelectedSockets(scope, roles, binding, 'a', f.confirm, f.host, undefined, probe))
    .rejects.toThrow(/listener/);
  expect(probe).not.toHaveBeenCalled();
});

it('renders only the alternate sockets and pins their independent loopback proxies', () => {
  const units = standbySocketUnits(scope, roles, binding, source);
  expect(units.map(u => u.socket)).toEqual([source + '/b/api.sock', source + '/b/ws.sock']);
  expect(units.map(u => u.next)).toEqual([14001, 14002]);
  for (const u of units) {
    expect(u.name).toBe(u.unit + '-standby');
    expect(u.socketFile).toContain('ListenStream=' + u.socket + '\n');
    expect(u.socketFile).toContain('WantedBy=sockets.target');
    expect(u.serviceFile).toContain('ExecStart=/usr/lib/systemd/systemd-socket-proxyd 127.0.0.1:' + u.next + '\n');
    expect(u.serviceFile).toContain('NoNewPrivileges=yes');
    expect(u.serviceFile).not.toContain(u.unit + '.socket');
  }
});

it.each(['relative', '/a/../vol', '/a/./vol', '/a/%u', '/a\n[Install]', '/' + 'a'.repeat(97)])(
  'rejects an unsafe or overlong socket path %s', path => {
    expect(() => standbySocketUnits(scope, roles, binding, path)).toThrow();
  });

it('rejects aliases, path or unit substitutions, port wraparound and cross-slot overlap', () => {
  for (const offset of [0, 1, -1, 65535, 1.5])
    expect(() => standbySocketUnits(scope, roles, { ...binding, offset }, source)).toThrow();
  expect(() => standbySocketUnits(scope, ['api'], binding, source)).toThrow();
  for (const names of [[], ['api', 'api'], ['api', 'api-standby'], ['ws', '../peer']])
    expect(() => standbySocketUnits(scope, names, { ...binding,
      ports: Object.fromEntries(names.map((name, i) => [name, 4100 + i])) }, source)).toThrow();
  expect(() => standbySocketUnits('foo@bar', roles, binding, source)).toThrow();
  expect(() => standbySocketUnits(scope, roles, { ...binding, container: '--help' }, source)).toThrow();
  expect(() => standbySocketUnits(scope, roles, { ...binding, volume: '../x' }, source)).toThrow();
});

const socket = (port: number) => ({ host: '127.0.0.1', port });
const topology = (offset = 0): Parameters<typeof verifyGatewayPorts>[1] => [
  [{ name: 'server', transports: { http: socket(4001 + offset), websocket: socket(4002 + offset) } }],
  [{ name: 'internal', transports: { http: socket(4003 + offset) } }],
];

it('binds reviewed ports to owner observations by app, process and transport, including private listeners', () => {
  const check = (b = topology(10000), a = topology()) => verifyGatewayPorts(binding, a, b);
  check();
  expect(() => check(topology(10001))).toThrow();
  expect(() => check(topology(10000).reverse())).toThrow();
  const passive = topology(10000);
  const child = passive[0]![0]!;
  child.transports!.http!.host = '0.0.0.0';
  expect(() => check(passive)).toThrow();
  child.transports!.http = socket(14002);
  child.transports!.websocket = socket(14001);
  expect(() => check(passive)).toThrow();
  const active = topology();
  active[1]![0]!.transports!.http!.port = 14002;
  const collision = topology(10000);
  collision[1]![0]!.transports!.http!.port = 24002;
  expect(() => check(collision, active)).toThrow();
  expect(() => verifyGatewayPorts({ ...binding, ports: { other: 4800 } }, topology(), topology(10000))).toThrow();
});

function fixture() {
  let instance = 'gateway:1', inode = 1;
  const confirm = vi.fn(async () => {});
  const verify = vi.fn<SocketHost['verify']>(async (unit, b) => (b ? 'b' : 'a') + unit.role + inode);
  const inspect = vi.fn(async () => ({ source, instance }));
  const prepare = vi.fn<SocketHost['prepare']>(async () => {});
  const start = vi.fn<SocketHost['start']>(async () => {});
  const host = { inspect, verify, prepare, start };
  const run = () => ensureStandbySockets(scope, roles, binding, confirm, host);
  const existing = () => verifyExistingSockets(scope, roles, binding, confirm, host);
  return { confirm, run, existing, host, verify, prepare, start, rotate: () => { instance = 'gateway:2'; }, replace: () => { inode++; } };
}

function observation(slot: 'a' | 'b' = 'a') {
  const state = fixture();
  const base = slot === 'a' ? source : source + '/b';
  const port = slot === 'a' ? 4001 : 14001;
  const unix = ['api', 'ws'].map((role, i) =>
    'u_str LISTEN 0 4096 ' + base + '/' + role + '.sock ' + (5200 + i) + ' * 0').join('\n');
  const tcp = [port, port + 1].map(p => 'LISTEN 0 512 127.0.0.1:' + p + ' 0.0.0.0:*').join('\n');
  const established = '\nESTAB 0 0 127.0.0.1:' + (port + 1) + ' 127.0.0.1:54000';
  const sockets = vi.fn<GatewayDrainHost['sockets']>(async args => args[0] === '-Hxan' ? unix : tcp);
  const host = { ...state.host, sockets };
  return { ...state, host, unix, tcp, established, sockets, base, port,
    verifySlot: () => verifySelectedSockets(scope, roles, binding, slot, state.confirm, host),
    drain: () => drainGatewaySockets(scope, roles, binding, slot, state.confirm, host),
  };
}

afterEach(() => { vi.useRealTimers(); });

const incumbent = [
  { app: 'sample/deployed/api', process: 'http', pid: 210, transport: 'http', host: '0.0.0.0', port: 4001 },
  { app: 'sample/deployed/api', process: 'http', pid: 210, transport: 'websocket', host: '127.0.0.1', port: 4002 },
] as const;
const legacy = ['LISTEN 0 512 0.0.0.0:4001 0.0.0.0:* users:(("node",pid=210,fd=8))',
  'LISTEN 0 512 127.0.0.1:4002 0.0.0.0:* users:(("node",pid=210,fd=10))'].join('\n');

it('checks one existing wildcard listener under an exact first-adoption PID review only', async () => {
  const f = observation();
  f.sockets.mockResolvedValueOnce(f.unix).mockResolvedValueOnce(legacy + f.established);
  await verifySelectedSockets(scope, roles, binding, 'a', f.confirm, f.host, incumbent);
  expect(f.sockets.mock.calls[1]?.[0]).toEqual(['-Htanp4', '( sport = :4001 or sport = :4002 )']);
  f.sockets.mockResolvedValueOnce(f.unix).mockResolvedValueOnce(legacy);
  await expect(f.verifySlot()).rejects.toThrow('Incomplete gateway listener');
  await expect(verifySelectedSockets(scope, roles, binding, 'b', f.confirm, f.host, incumbent)).rejects.toThrow('Initial listener');
});

it('requires the reviewed PID, loopback and shifted TCP ports for every request-only listener', async () => {
  const f = observation('b');
  const pins = incumbent.map(item => ({ ...item, port: item.port + binding.offset, host: '127.0.0.1' as const }));
  const tcp = f.tcp.split('\n').map(line => line + ' users:(("node",pid=210,fd=5))').join('\n');
  const check = () => verifySelectedSockets(scope, roles, binding, 'b', f.confirm, f.host, pins);
  f.sockets.mockResolvedValueOnce(f.unix).mockResolvedValueOnce(tcp);
  await check();
  expect(f.sockets.mock.calls[1]?.[0]).toEqual(['-Htanp4', '( sport = :14001 or sport = :14002 )']);
  f.sockets.mockResolvedValueOnce(f.unix).mockResolvedValueOnce(tcp.replace('pid=210', 'pid=209'));
  await expect(check()).rejects.toThrow('reviewed process');
  f.sockets.mockResolvedValueOnce(f.unix).mockResolvedValueOnce(tcp.replace('127.0.0.1', '0.0.0.0'));
  await expect(check()).rejects.toThrow('reviewed process');
});

it.each([legacy.replace('210', '219'), legacy.replace('0.0.0.0:', '127.0.0.1:'),
  legacy.replace('users:(("node",pid=210,fd=8))', ''), legacy.split('\n')[0]!, legacy + '\n' + legacy,
  legacy.replace('fd=8)', 'fd=8),("other",pid=300,fd=4)'),
  legacy + '\nESTAB 0 0 192.0.2.4:4001 192.0.2.9:3402'])(
  'refuses uncertain, externally connected or changed listeners before draining case %#', async text => {
    const f = observation();
    f.sockets.mockResolvedValueOnce(f.unix).mockResolvedValueOnce(text);
    await expect(drainGatewaySockets(scope, roles, binding, 'a', f.confirm, f.host, incumbent)).rejects.toThrow();
    expect(f.start).not.toHaveBeenCalled();
  });

it.each(['a', 'b'] as const)('checks the selected %s paths and listener ports with traffic present', async slot => {
  const f = observation(slot);
  f.sockets.mockResolvedValueOnce(f.unix).mockResolvedValueOnce(f.tcp + f.established);
  await f.verifySlot();
  expect(f.sockets.mock.calls).toEqual([
    [['-Hxan', '( src unix:' + f.base + '/api.sock or src unix:' + f.base + '/ws.sock )']],
    [['-Htan4', '( sport = :' + f.port + ' or sport = :' + (f.port + 1) + ' )']],
  ]);
  expect(f.verify.mock.calls.some(([, alternate]) => alternate)).toBe(slot === 'b');
  expect(f.start).not.toHaveBeenCalled();
  expect(f.prepare).not.toHaveBeenCalled();
});

it('waits for systemd accepts, Unix streams, TCP accepts and established WebSockets across quiet samples', async () => {
  vi.useFakeTimers();
  const f = observation();
  const timeWait = f.tcp + f.established.replace('ESTAB', 'TIME-WAIT');
  f.sockets.mockResolvedValueOnce(f.unix.replace('LISTEN 0', 'LISTEN 1')).mockResolvedValueOnce(f.tcp)
    .mockResolvedValueOnce(f.unix + '\nu_str ESTAB 0 0 ' + f.base + '/api.sock 234 * 57').mockResolvedValueOnce(f.tcp)
    .mockResolvedValueOnce(f.unix).mockResolvedValueOnce(f.tcp.replace('LISTEN 0', 'LISTEN 1'))
    .mockResolvedValueOnce(f.unix).mockResolvedValueOnce(timeWait)
    .mockResolvedValueOnce(f.unix).mockResolvedValueOnce(f.tcp + f.established)
    .mockResolvedValueOnce(f.unix).mockResolvedValueOnce(timeWait)
    .mockResolvedValueOnce(f.unix).mockResolvedValueOnce(timeWait)
    .mockResolvedValueOnce(f.unix).mockResolvedValueOnce(timeWait);
  const done = vi.fn();
  const work = f.drain().then(done);
  await vi.advanceTimersByTimeAsync(2999);
  expect(done).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  await work;
  expect(f.sockets).toHaveBeenCalledTimes(16);
  expect(f.start).not.toHaveBeenCalled();
  expect(f.prepare).not.toHaveBeenCalled();
});

it('rejects a persistent old WebSocket without closing the listener, enabling units or retrying past the deadline', async () => {
  vi.useFakeTimers();
  const f = observation('b');
  f.sockets.mockImplementation(async args => args[0] === '-Hxan' ? f.unix : f.tcp + f.established);
  const work = expect(f.drain()).rejects.toThrow('did not drain');
  await vi.advanceTimersByTimeAsync(60_000);
  await work;
  const reads = f.sockets.mock.calls.length;
  expect(reads).toBeGreaterThan(2);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(f.sockets).toHaveBeenCalledTimes(reads);
  expect(f.start).not.toHaveBeenCalled();
  expect(f.prepare).not.toHaveBeenCalled();
});

it('refuses truncated, swapped or missing evidence and never accepts a different socket identity', async () => {
  const f = observation();
  for (const bad of ['', f.unix.split('\n')[0]!, f.unix.replace('ws.sock', 'extra.sock'),
    f.unix + '\n' + f.unix, f.unix.replace('LISTEN 0', 'LISTEN ?')]) {
    f.sockets.mockResolvedValueOnce(bad);
    await expect(f.verifySlot()).rejects.toThrow(/listener/);
  }
  for (const bad of [f.tcp.replace('127.0.0.1', '0.0.0.0'), f.tcp.replace('4001', '14001'), '']) {
    f.sockets.mockResolvedValueOnce(f.unix).mockResolvedValueOnce(bad);
    await expect(f.verifySlot()).rejects.toThrow(/listener/);
  }
  f.confirm.mockImplementationOnce(async () => f.replace());
  await expect(f.verifySlot()).rejects.toThrow('socket changed');
  f.confirm.mockRejectedValueOnce(Error('Owner changed'));
  await expect(f.drain()).rejects.toThrow('Owner changed');
});

it('checks both socket sets without preparing or starting a unit on subsequent handoffs', async () => {
  const f = fixture();
  await f.existing();
  for (const standby of [false, true])
    expect(f.verify.mock.calls.filter(([, b]) => b === standby).map(([u]) => u.role).sort()).toEqual(['api', 'api', 'ws', 'ws']);
  for (const change of ['rotate', 'replace'] as const) {
    f.confirm.mockImplementationOnce(async () => f[change]());
    await expect(f.existing()).rejects.toThrow('changed');
  }
  f.verify.mockRejectedValueOnce(Error('socket missing'));
  await expect(f.existing()).rejects.toThrow('socket missing');
  expect(f.prepare).not.toHaveBeenCalled();
  expect(f.start).not.toHaveBeenCalled();
});

it('checks the same live mount and original sockets before preparation, start and acceptance', async () => {
  const f = fixture();
  await f.run();
  expect(f.verify.mock.calls.map(([, b]) => b)).toEqual([false, false, false, false, true, true, false, false]);
  expect(f.confirm).toHaveBeenCalledTimes(3);
  expect(f.start.mock.calls[0]?.[0]).toEqual(standbySocketUnits(scope, roles, binding, source));
  expect(f.start).toHaveBeenCalledTimes(1);
});

it('leaves preparation untouched on denial and never enables units after a container or inode change', async () => {
  const denied = fixture();
  denied.confirm.mockRejectedValueOnce(Error('owner expired'));
  await expect(denied.run()).rejects.toThrow('owner expired');
  expect(denied.prepare).not.toHaveBeenCalled();
  for (const change of ['rotate', 'replace'] as const) {
    const f = fixture();
    f.prepare.mockImplementationOnce(async () => f[change]());
    await expect(f.run()).rejects.toThrow('changed');
    expect(f.start).not.toHaveBeenCalled();
  }
});

it('refuses to accept a partial activation or lost fence, and requires a fresh full check on retry', async () => {
  const f = fixture();
  f.start.mockRejectedValueOnce(Error('partial'));
  await expect(f.run()).rejects.toThrow('partial');
  f.start.mockImplementationOnce(async () => f.replace());
  await expect(f.run()).rejects.toThrow('Serving socket changed');
  await f.run();
  expect(f.start).toHaveBeenCalledTimes(3);
});
