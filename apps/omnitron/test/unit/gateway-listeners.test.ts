import { expect, it, vi } from 'vitest';
import { ensureStandbySockets, standbySocketUnits, verifyExistingSockets, verifyGatewayPorts, type SocketHost } from '../../src/infrastructure/gateway-listeners.js';

const binding = { container: 'f'.repeat(64), volume: 'sample-web-upstreams', offset: 10000, ports: { api: 4001, ws: 4002 } };
const roles = ['ws', 'api'];
const scope = 'sample-web';
const source = '/srv/volumes/sample-web-upstreams/_data';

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
  return { confirm, run, existing, verify, prepare, start, rotate: () => { instance = 'gateway:2'; }, replace: () => { inode++; } };
}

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
