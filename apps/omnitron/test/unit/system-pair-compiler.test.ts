import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { readProcessLifetime } from '@omnitron-dev/common/process-identity';
import { runtimeArtifactDigest } from '../../src/shared/runtime-artifact.js';
import { observeApplicationChildren } from '../../src/daemon/system-pair-children.js';
import type { RuntimeUpdateStatusObservation } from '../../src/shared/dto/runtime-update.js';
import { observePairCompilers } from '../../src/daemon/system-pair-compiler.js';

vi.mock('@omnitron-dev/common/process-identity', () => ({ readProcessLifetime: vi.fn() }));
const pause = vi.hoisted(() => vi.fn<(ms: number) => Promise<void>>());
vi.mock('node:timers/promises', async original => ({
  ...await original<typeof import('node:timers/promises')>(),
  setTimeout: pause,
}));

const owner = 81, worker = 82, pid = 83;
const born = (n: number) => '01234567-1234-4567-89ab-abcdef012345:' + n;
const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
const version = '1.9.7', dependency = '@esbuild/linux-' + process.arch;
const bytes = 'inert compiler fixture';
let home: string;
let onArguments: (() => void) | undefined;

beforeEach(() => {
  pause.mockReset().mockResolvedValue(undefined);
  Object.defineProperty(process, 'platform', { ...platform, value: 'linux' });
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pair-compiler-')));
  vi.mocked(readProcessLifetime).mockReset().mockImplementation(n => ({ state: 'alive', identity: born(n) }));
  // Use real links, inode comparisons and the runtime seal. Redirect only the test's procfs reads.
  for (const method of ['readlinkSync', 'readFileSync', 'statSync', 'readdirSync'] as const) {
    const original = fs[method];
    vi.spyOn(fs, method).mockImplementation(((file: unknown, ...args: unknown[]) => {
      if (method === 'readFileSync' && file === '/proc/' + pid + '/cmdline') onArguments?.();
      return Reflect.apply(original, fs, [typeof file === 'string' && file.startsWith('/proc/') ? home + file : file, ...args]);
    }) as typeof original);
  }
});
afterEach(() => {
  onArguments = undefined;
  vi.restoreAllMocks();
  Object.defineProperty(process, 'platform', platform);
  fs.rmSync(home, { recursive: true, force: true });
});

function write(file: string, text: string) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, text, { mode: 0o600 });
}

async function fixture(change?: (packages: string) => void) {
  const releases = path.join(home, 'runtime/releases'), stage = path.join(releases, 'stage');
  const packages = path.join(stage, 'packages');
  write(packages + '/0/package.json', '{}');
  write(packages + '/1/package.json', JSON.stringify({ name: 'esbuild', version, optionalDependencies: { [dependency]: version } }));
  write(packages + '/2/package.json', JSON.stringify({ name: dependency, version }));
  for (const index of [1, 2]) {
    const bin = packages + '/' + index + '/bin/esbuild';
    write(bin, bytes);
    fs.chmodSync(bin, 0o700);
  }
  fs.mkdirSync(packages + '/0/node_modules', { mode: 0o700 });
  fs.mkdirSync(packages + '/1/node_modules/@esbuild', { recursive: true, mode: 0o700 });
  fs.symlinkSync('../../1', packages + '/0/node_modules/esbuild');
  fs.symlinkSync('../../../2', packages + '/1/node_modules/' + dependency);
  change?.(packages);
  const artifact = await runtimeArtifactDigest(stage);
  write(stage + '/RUNTIME.json', JSON.stringify({ protocol: 1, platform: process.platform, arch: process.arch,
    packages: 3, sha256: artifact, nodeVersion: process.version }));
  const root = path.join(releases, artifact);
  fs.renameSync(stage, root);
  const binary = root + '/packages/2/bin/esbuild';
  const proc = home + '/proc/' + pid;
  const children = home + '/proc/' + owner + '/task/92/children';
  write(home + '/proc/' + owner + '/task/' + owner + '/children', worker + ' ');
  write(children, pid + ' ');
  write(proc + '/status', 'Name:\tesbuild\nPPid:\t' + owner + '\n');
  write(proc + '/cmdline', [binary, '--service=' + version, '--ping', ''].join('\0'));
  fs.symlinkSync(binary, proc + '/exe');
  return { proc, root, binary, children,
    observe: (known = [worker]) => observePairCompilers(home, artifact, owner, known) };
}

it('binds the sole extra process of a loader thread to the platform dependency of the sealed runtime', async () => {
  const { observe } = await fixture();
  await expect(observe()).resolves.toEqual([{ pid, lifetime: born(pid), version, packageIndex: 2,
    sha256: createHash('sha256').update(bytes).digest('hex') }]);
});

it('never claims a known worker or selects among multiple unaccounted children', async () => {
  const { children, observe } = await fixture();
  await expect(observe([worker, pid])).resolves.toBeUndefined();
  write(children, Array.from({ length: 17 }, (_, i) => pid + i).join(' '));
  await expect(observe()).resolves.toBeUndefined();
  write(children, '');
  await expect(observe()).resolves.toBeUndefined();
  expect(readProcessLifetime).not.toHaveBeenCalledWith(pid);
});

it('proves all direct loaders of one role in PID order, or none when any membership is wrong', async () => {
  const { proc, binary, children, observe } = await fixture();
  const other = home + '/proc/94';
  write(children, '94 ' + pid);
  write(other + '/status', 'PPid:\t' + owner + '\n');
  write(other + '/cmdline', [binary, '--service=' + version, '--ping', ''].join('\0'));
  fs.symlinkSync(binary, other + '/exe');
  const hash = createHash('sha256').update(bytes).digest('hex');
  await expect(observe()).resolves.toEqual([pid, 94].map(id =>
    ({ pid: id, lifetime: born(id), version, packageIndex: 2, sha256: hash })));
  onArguments = () => write(children, String(pid));
  await expect(observe()).rejects.toThrow(/compiler changed/);
  onArguments = undefined;
  write(children, pid + ' 94');
  fs.appendFileSync(other + '/cmdline', 'extra\0');
  await expect(observe()).resolves.toBeUndefined();
  fs.copyFileSync(proc + '/cmdline', other + '/cmdline');
  write(other + '/status', 'PPid:\t88\n');
  await expect(observe()).resolves.toBeUndefined();
});

it('rechecks ambiguous membership before proving the remaining child', async () => {
  const { children, observe } = await fixture();
  write(children, pid + ' 94 ');
  const result = observe();
  write(children, pid + ' ');
  await expect(result).resolves.toMatchObject([{ pid, lifetime: born(pid) }]);
  expect(readProcessLifetime).not.toHaveBeenCalledWith(94);
});

async function lateHelper() {
  const site = await fixture();
  onArguments = () => {
    onArguments = undefined;
    write(site.children, pid + ' 94');
  };
  return site;
}

it('waits for a late helper to leave without adopting it or changing the compiler proof', async () => {
  const { children, observe } = await lateHelper();
  pause.mockImplementationOnce(async () => { write(children, String(pid)); });
  await expect(observe()).resolves.toEqual([{ pid, lifetime: born(pid), version, packageIndex: 2,
    sha256: createHash('sha256').update(bytes).digest('hex') }]);
  expect(pause.mock.calls).toEqual([[50]]);
  expect(readProcessLifetime).not.toHaveBeenCalledWith(94);
});

it('bounds the wait for a persistent late helper', async () => {
  const { observe } = await lateHelper();
  await expect(observe()).rejects.toThrow('compiler changed');
  expect(pause.mock.calls).toEqual([[50], [50], [50]]);
});

it('rejects a restored set if the observation resumed after the deadline', async () => {
  const { children, observe } = await lateHelper();
  const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
  pause.mockImplementationOnce(async () => {
    write(children, String(pid));
    clock.mockReturnValue(1500);
  });
  await expect(observe()).rejects.toThrow('compiler changed');
  expect(pause).toHaveBeenCalledTimes(1);
});

it.each([owner, worker, pid])('refuses PID reuse of %i while a late helper exits', async changed => {
  const { children, observe } = await lateHelper();
  pause.mockImplementationOnce(async () => {
    write(children, String(pid));
    vi.mocked(readProcessLifetime).mockImplementation(n =>
      ({ state: 'alive', identity: born(n === changed ? n + 1 : n) }));
  });
  await expect(observe()).rejects.toThrow('compiler changed');
  expect(pause).toHaveBeenCalledTimes(1);
});

it('stops waiting immediately if an original compiler disappears', async () => {
  const { children, observe } = await lateHelper();
  pause.mockImplementationOnce(async () => { write(children, '94 95'); });
  await expect(observe()).rejects.toThrow('compiler changed');
  expect(pause).toHaveBeenCalledTimes(1);
});

it('revalidates the seal after a late helper leaves', async () => {
  const { root, children, observe } = await lateHelper();
  pause.mockImplementationOnce(async () => {
    write(children, String(pid));
    write(root + '/packages/0/late.txt', 'changed');
  });
  await expect(observe()).rejects.toThrow('changed after verification');
});

it('stops discovery if the owner changes while the set is ambiguous', async () => {
  const { children, observe } = await fixture();
  write(children, pid + ' 94 ');
  const result = observe();
  vi.mocked(readProcessLifetime).mockReturnValue({ state: 'alive', identity: born(owner + 1) });
  write(children, pid + ' ');
  await expect(result).rejects.toThrow('owner changed during discovery');
  expect(readProcessLifetime).not.toHaveBeenCalledWith(pid);
});

it('rejects a byte-identical wrapper executable, different service arguments and reparenting', async () => {
  const { proc, binary, root, observe } = await fixture();
  write(proc + '/status', 'PPid:\t99\n');
  await expect(observe()).resolves.toBeUndefined();
  write(proc + '/status', 'PPid:\t' + owner + '\n');
  fs.appendFileSync(proc + '/cmdline', 'extra\0');
  await expect(observe()).resolves.toBeUndefined();
  const wrapper = root + '/packages/1/bin/esbuild';
  fs.unlinkSync(proc + '/exe');
  fs.symlinkSync(wrapper, proc + '/exe');
  write(proc + '/cmdline', [wrapper, '--service=' + version, '--ping', ''].join('\0'));
  await expect(observe()).resolves.toBeUndefined();
  expect(fs.readFileSync(binary)).toEqual(fs.readFileSync(wrapper));
});

it('requires both installed dependency edges even if the binary and its metadata are sealed', async () => {
  const { observe } = await fixture(packages => {
    const link = packages + '/1/node_modules/' + dependency;
    fs.unlinkSync(link);
    fs.symlinkSync('../../../0', link);
  });
  await expect(observe()).resolves.toBeUndefined();
});

it('rejects a sealed platform package whose version differs from the wrapper', async () => {
  const { observe } = await fixture(packages =>
    write(packages + '/2/package.json', JSON.stringify({ name: dependency, version: '2.1.2' })));
  await expect(observe()).resolves.toBeUndefined();
});

it('requires the whole owner artifact to match its reviewed digest', async () => {
  const { root, observe } = await fixture();
  write(root + '/packages/0/injected.txt', 'changed');
  await expect(observe()).rejects.toThrow('changed after sealing');
});

it('does not issue evidence if the verified tree changes while reading the running service', async () => {
  const { root, observe } = await fixture();
  onArguments = () => write(root + '/packages/0/late.txt', 'changed');
  await expect(observe()).rejects.toThrow('changed after verification');
});

it.each([owner, pid])('refuses a lifetime change of process %i during verification', async changed => {
  const { observe } = await fixture();
  let seen = 0;
  vi.mocked(readProcessLifetime).mockImplementation(n =>
    ({ state: 'alive', identity: born(n === changed && ++seen > 1 ? n + 1 : n) }));
  await expect(observe()).rejects.toThrow('compiler changed');
});

it('records only a nominated application child without exposing arguments or accepting multiple children', async () => {
  const { proc, children, binary } = await fixture();
  const name = 'one/main/service';
  write(home + '/proc/' + owner + '/task/' + owner + '/children', '');
  const apps = [{ name, generation: 'app', status: 'online', pid: owner }] as RuntimeUpdateStatusObservation['apps'];
  expect(observeApplicationChildren(apps, [])).toEqual([]);
  write(proc + '/cmdline', binary + '\0argument-that-stays-private\0');
  const proof = observeApplicationChildren(apps, [name]);
  expect(proof).toMatchObject([{ pid, lifetime: born(pid), parentPid: owner, parentLifetime: born(owner),
    handleKey: name, generation: 'app', executable: binary, sha256: createHash('sha256').update(bytes).digest('hex') }]);
  expect(JSON.stringify(proof)).not.toContain('argument-that-stays-private');
  write(children, pid + ' 98');
  expect(() => observeApplicationChildren(apps, [name])).toThrow('Ambiguous');
});
