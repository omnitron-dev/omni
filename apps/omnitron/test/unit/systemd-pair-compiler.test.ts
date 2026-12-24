import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { attestApplicationChild, attestPairCompiler } from '../../src/commands/systemd-pair-compiler.js';

const kernel = vi.hoisted(() => ({
  openSync: vi.fn(), closeSync: vi.fn(), readSync: vi.fn(), statSync: vi.fn(), fstatSync: vi.fn(),
  lstatSync: vi.fn(), readlinkSync: vi.fn(), readProcessLifetime: vi.fn(),
}));
vi.mock('@omnitron-dev/common/process-identity', () => ({ readProcessLifetime: kernel.readProcessLifetime }));
vi.mock('node:fs', async original => {
  const { constants } = await original<typeof import('node:fs')>();
  return { constants, default: { constants, ...kernel } };
});

const home = '/srv/instance', group = '/system.slice/omnitron-owner.service';
const owner = 42, compiler = 55;
const artifact = 'a'.repeat(64), image = Buffer.alloc(67_777, 95);
const file = home + '/runtime/releases/' + artifact + '/packages/8/bin/esbuild';
const guardian = 44, backend = 45, daemon = '/system.slice/omnitron-daemon.service';
const active = 'c'.repeat(64), backendFile = file.replace(artifact, active);
const exe = '/proc/55/exe';
const life = (pid: number) => '86ad2e11-d70a-46b6-86b5-32ba6321aa29:' + pid;
const evidence = { pid: compiler, lifetime: life(compiler), packageIndex: 8, version: '0.27.5',
  sha256: createHash('sha256').update(image).digest('hex') };
const check = () => attestPairCompiler(home, owner, artifact, group, evidence);
const checkBackend = () => attestPairCompiler(home, backend, active, daemon, evidence, 'backend');
const credentials = (pid: number, parent: number) => 'Tgid:\t' + pid + '\nPid:\t' + pid + '\nPPid:\t' + parent +
  '\nUid:\t901\t901\t901\t901\nGid:\t902\t902\t902\t902\n';

const handles = new Map<number, { name: string; offset: number; dir: boolean }>();
const records = new Map<string, string>();
const model = () => ({
  uid: 901n, mode: 0o100755n, size: BigInt(image.length), links: 1n, device: 123n,
  named: 501n, running: 501n, opened: 501n, ctime: 12n, namespace: 410n, root: 1n,
  parentLife: life(owner), childLife: life(compiler), symlink: false, writable: false,
  parentPid: owner, expectedFile: file, mount: '', link: file, content: image, afterRead: () => {},
});
let state: ReturnType<typeof model>;

function useBackend() {
  Object.assign(state, { parentPid: backend, parentLife: life(backend), expectedFile: backendFile, link: backendFile });
  records.set('/proc/45/status', credentials(backend, guardian));
  records.set('/proc/55/status', credentials(compiler, backend));
  records.set('/proc/45/cgroup', '0::' + daemon + '\n');
  records.set('/proc/55/cgroup', '0::' + daemon + '\n');
  records.set('/proc/55/cmdline', backendFile + '\0--service=0.27.5\0--ping\0');
}

beforeEach(() => {
  vi.stubGlobal('process', Object.create(process, {
    platform: { value: 'linux' }, getuid: { value: () => 0 }, geteuid: { value: () => 0 },
  }));
  state = model();
  records.clear();
  for (const [pid, parent] of [[owner, 1], [compiler, owner]] as const) {
    records.set('/proc/' + pid + '/status', credentials(pid, parent));
    records.set('/proc/' + pid + '/cgroup', '0::' + group + '\n');
  }
  records.set('/proc/55/cmdline', file + '\0--service=0.27.5\0--ping\0');
  kernel.readProcessLifetime.mockImplementation((pid: number) => ({
    state: 'alive', identity: pid === state.parentPid ? state.parentLife : state.childLife,
  }));
  const binary = (ino: bigint) => ({ dev: state.device, ino, size: state.size, mode: state.mode, nlink: state.links,
    uid: state.uid, gid: 902n, ctimeNs: state.ctime, mtimeNs: 8n, isFile: () => !state.symlink });
  // Only the verified parent's root may start a directory walk. Resolve
  // /proc/self/fd references against this test's open descriptor table.
  const anchored = (name: string) => {
    const match = /^\/proc\/self\/fd\/(\d+)(?:\/([^/]+))?$/.exec(name);
    if (!match) throw Error('Missing descriptor anchor');
    const current = handles.get(Number(match[1]));
    if (!current?.dir) throw Error('Closed descriptor');
    return path.join(current.name, match[2] ?? '');
  };
  let next = 10;
  kernel.openSync.mockImplementation((name: string, flags: number) => {
    const dir = !!(flags & constants.O_DIRECTORY);
    if (dir && name === '/proc/' + state.parentPid + '/root') name = '/';
    else if (dir) {
      expect(flags & constants.O_NOFOLLOW).toBeTruthy();
      name = anchored(name);
    } else if (name !== exe && !records.has(name)) throw Error('Unexpected privileged read');
    handles.set(++next, { name, offset: 0, dir });
    return next;
  });
  kernel.closeSync.mockImplementation((fd: number) => {
    if (!handles.delete(fd)) throw Error('Unknown descriptor');
  });
  kernel.statSync.mockImplementation((name: string) => {
    if (name === exe) return binary(state.running);
    if (name.endsWith('/ns/mnt')) return { dev: 44n, ino: name.startsWith('/proc/55/') ? state.namespace : 410n };
    if (name.endsWith('/root')) return { dev: 55n, ino: name.startsWith('/proc/55/') ? state.root : 1n };
    throw Error('Unknown proc path');
  });
  kernel.fstatSync.mockImplementation((fd: number) => {
    const handle = handles.get(fd)!;
    if (handle.dir) return { isDirectory: () => true, mode: state.writable ? 0o777n : 0o700n, uid: 901n };
    return handle.name === exe ? binary(state.opened) : { isFile: () => true };
  });
  kernel.lstatSync.mockImplementation((name: string) => {
    expect(anchored(name)).toBe(state.expectedFile);
    return binary(state.named);
  });
  kernel.readlinkSync.mockImplementation((name: string) => name === exe ? state.link : state.mount + anchored(name));
  kernel.readSync.mockImplementation((fd: number, data: Buffer, at: number, length: number, offset: number | null) => {
    const handle = handles.get(fd)!;
    const source = handle.name === exe ? state.content : Buffer.from(records.get(handle.name)!);
    const start = offset ?? handle.offset;
    const count = source.copy(data, at, start, start + Math.min(length, 8192));
    handle.offset = start + count;
    if (handle.name === exe && handle.offset === image.length) state.afterRead();
    return count;
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetAllMocks();
  expect(handles.size).toBe(0);
});

it.each(['', '/physical'])('attests the exact single image through a %s mount view', mount => {
  state.mount = mount;
  state.link = mount + file;
  check();
  expect(kernel.openSync.mock.calls.filter(([name]) => name === exe)).toHaveLength(1);
  expect(kernel.readProcessLifetime).toHaveBeenCalledTimes(4);
});

it.each(['', '/physical'])('attests the backend compiler against its own release and %s mount view', mount => {
  useBackend();
  state.mount = mount;
  state.link = mount + backendFile;
  checkBackend();
  expect(kernel.openSync.mock.calls.filter(([name]) => name === '/proc/45/root')).toHaveLength(2);
  expect(kernel.readProcessLifetime.mock.calls).toEqual([[backend], [compiler], [backend], [compiler]]);
});

it('rejects the other service unit even when the process observations agree', () => {
  expect(() => attestPairCompiler(home, owner, artifact, group, evidence, 'backend')).toThrow(/binding/);
  useBackend();
  expect(() => attestPairCompiler(home, backend, active, daemon, evidence)).toThrow(/binding/);
  expect(() => attestPairCompiler(home, backend, active, daemon, evidence, 'guardian' as 'backend')).toThrow(/binding/);
  expect(kernel.openSync).not.toHaveBeenCalled();
});

it.each([owner, guardian])('refuses a compiler parented by PID %i instead of the live backend', parent => {
  useBackend();
  records.set('/proc/55/status', credentials(compiler, parent));
  expect(checkBackend).toThrow(/ownership/);
});

it.each([backend, compiler])('rejects the wrong cgroup for backend pair member %i', pid => {
  useBackend();
  records.set('/proc/' + pid + '/cgroup', '0::' + group + '\n');
  expect(checkBackend).toThrow(/cgroup/);
});

it('requires the selected backend release in both argv and the running image', () => {
  useBackend();
  expect(() => attestPairCompiler(home, backend, artifact, daemon, evidence, 'backend')).toThrow(/arguments/);
  state.link = file;
  expect(checkBackend).toThrow(/image/);
});

it('rechecks the backend parent after reading the executable', () => {
  useBackend();
  state.afterRead = () => { records.set('/proc/55/status', credentials(compiler, guardian)); };
  expect(checkBackend).toThrow(/ownership/);
});

it.each([
  { pid: owner }, { pid: -1 }, { packageIndex: 0 }, { packageIndex: 1.5 }, { version: '0.27.5 --other' },
  { lifetime: '' }, { sha256: '0' },
])('refuses malformed admission before opening files %j', patch => {
  expect(() => attestPairCompiler(home, owner, artifact, group, { ...evidence, ...patch })).toThrow();
  expect(kernel.openSync).not.toHaveBeenCalled();
});

it.each([
  ['status', credentials(compiler, 9)], ['status', credentials(compiler, owner) + 'PPid:\t42\n'],
  ['status', credentials(compiler, owner).replace('901', '0')],
  ['status', credentials(compiler, owner).replaceAll('902', '903')],
  ['status', credentials(compiler, owner).replaceAll('901', '903')],
  ['status', credentials(compiler, owner) + 'x'.repeat(65536)],
  ['cmdline', file + '\0--service=0.27.5\0--ping\0--extra\0'],
  ['cmdline', file + '\0--service=0.27.4\0--ping\0'], ['cmdline', 'esbuild\0--service=0.27.5\0--ping\0'],
  ['cgroup', '0::' + group + '/nested\n'],
] as const)('rejects different process records in %s', (name, value) => {
  records.set('/proc/55/' + name, value);
  expect(check).toThrow();
});

it.each([
  { root: 9n }, { namespace: 9n }, { childLife: life(56) }, { link: file + ' (deleted)' }, { uid: 0n },
  { mode: 0o100777n }, { size: 67_108_865n }, { links: 2n }, { symlink: true }, { writable: true },
  { named: 502n }, { running: 502n }, { opened: 502n },
  { content: Buffer.alloc(1) }, { content: Buffer.alloc(image.length) },
])('rejects a different executable or process view %#', patch => {
  Object.assign(state, patch);
  expect(check).toThrow();
});

it.each([
  { parentLife: life(99) }, { childLife: life(99) }, { ctime: 81n }, { namespace: 801n }, { named: 991n },
])('fails closed on a change during the bounded hash %#', patch => {
  state.afterRead = () => { Object.assign(state, patch); };
  expect(check).toThrow();
});

it('verifies a native executable and both process generations without admitting a detached process', () => {
  const digest = (input: string) => createHash('sha256').update(input).digest('hex');
  const executable = home + '/releases/.installed/' + artifact + '/' + active + '-' + active + '/dist/native/fixture';
  const args = '--local\0', command = executable + '\0' + args;
  const child = { handleKey: 'one/main/example', generation: 'fixture', parentPid: owner, pid: compiler,
    parentLifetime: life(owner), lifetime: life(compiler), sha256: evidence.sha256,
    executable, commandSha256: digest(command), argumentsSha256: digest(args) };
  const host = 40;
  Object.assign(state, { link: executable, expectedFile: executable });
  records.set('/proc/40/status', credentials(host, 1));
  records.set('/proc/40/cgroup', '0::' + group + '\n');
  records.set('/proc/42/status', credentials(owner, host));
  records.set('/proc/42/stat', '42 (host) S 40 42 42 0');
  records.set('/proc/55/stat', '55 (engine) S 42 42 42 0');
  records.set('/proc/55/cmdline', command);
  const verify = () => attestApplicationChild(home, host, group, child);
  verify();
  records.set('/proc/55/stat', '55 (engine) S 42 55 55 0');
  expect(verify).toThrow('session');
  records.set('/proc/55/stat', '55 (engine) S 42 42 42 0');
  records.set('/proc/55/cmdline', command + '--other\0');
  expect(verify).toThrow('arguments');
  records.set('/proc/55/cmdline', command);
  state.running++;
  expect(verify).toThrow('image');
  state.running--;
  state.content = Buffer.alloc(image.length);
  expect(verify).toThrow('executable');
});
