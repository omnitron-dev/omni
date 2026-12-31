import fs from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeEach, expect, it, vi } from 'vitest';
import { readSavedDaemonConfig, savedDaemonOverrides, withInstancePolicy, writeSavedDaemonConfig } from '../../src/config/saved.js';
import { storageRootReader, storageRootsCommand } from '../../src/config/storage-roots.js';
import { observeStorage } from '../../src/infrastructure/storage-observation.js';
import { saveConsoleBootPolicy } from '../../src/webapp/console-container.js';

const home = await vi.hoisted(async () => {
  const fs = await import('node:fs/promises');
  const os = await import('node:os');
  return fs.mkdtemp((await fs.realpath(os.tmpdir())) + '/omnitron-storage-roots-');
});
vi.mock('../../src/config/defaults.js', async original => ({
  ...await original<object>(), OMNITRON_HOME: home, instanceLifecycleSocket: () => home + '/daemon.sock',
}));

const paths = { vm: join(home, 'vm'), backing: join(home, 'backing'), scratch: join(home, 'scratch') };
const env = { OMNITRON_STORAGE_VM_ROOT: paths.backing, OMNITRON_STORAGE_BACKING_ROOT: paths.vm };
const check = () => storageRootsCommand({ ...paths, check: true });
const apply = (review: string) => storageRootsCommand({ ...paths, review });
const initial = { initialized: true, role: 'master', initializedAt: '2026-12-31', webapp: false } as const;
function replace(path: string) {
  fs.renameSync(path, path + '-previous');
  fs.mkdirSync(path);
}

beforeEach(() => {
  for (const file of fs.readdirSync(home)) fs.rmSync(join(home, file), { recursive: true });
  for (const path of Object.values(paths)) fs.mkdirSync(path);
  writeSavedDaemonConfig(initial);
});
afterAll(() => fs.rmSync(home, { recursive: true, force: true }));

it('reviews each directory on a shared device without writes, then reloads the policy without leaking paths', async () => {
  const read = storageRootReader(env);
  const before = read()!;
  const preview = await check();
  expect(preview).toMatchObject({ mode: 'virtual', applied: false, digest: expect.stringMatching(/^[a-f0-9]{64}$/) });
  expect(new Set(Object.values(preview.roots).map(r => r.ino)).size).toBe(3);
  expect(fs.existsSync(join(home, 'runtime'))).toBe(false);
  expect(readSavedDaemonConfig()).toEqual(initial);
  expect(read()).toEqual(before);
  expect(await apply(preview.digest)).toEqual({ ...preview, applied: true });
  const saved = read()!;
  expect(saved.digest).toBe(preview.digest);
  expect(saved.digest).not.toBe(before.digest);
  expect(saved.roots).toEqual(preview.roots);
  expect(storageRootReader({})()).toEqual(saved);
  expect(savedDaemonOverrides(readSavedDaemonConfig())).not.toHaveProperty('storageRoots');
  const sample = await observeStorage(async () => [], saved.digest, saved.roots, true);
  expect(sample.host.map(h => h.role)).toEqual(['vm', 'backing', 'scratch']);
  expect(sample.gaps).toEqual([]);
  expect(JSON.stringify(sample)).not.toContain(home);
  await expect(apply(preview.digest)).rejects.toThrow('changed');
});

it('invalidates stale reviews on a Console save and preserves policy in both directions', async () => {
  const stale = await check();
  await withInstancePolicy(home, async () => saveConsoleBootPolicy(true));
  await expect(apply(stale.digest)).rejects.toThrow('changed');
  expect(readSavedDaemonConfig()).toEqual({ ...initial, webapp: true });
  const next = await check();
  await apply(next.digest);
  expect(readSavedDaemonConfig()?.webapp).toBe(true);
  await withInstancePolicy(home, async () => saveConsoleBootPolicy(false));
  expect(storageRootReader({})()?.digest).toBe(next.digest);
});

it('refuses to replace policy if an active local update cannot be ruled out', async () => {
  const preview = await check();
  const updates = join(home, 'runtime/local-updates');
  fs.mkdirSync(updates, { recursive: true, mode: 0o700 });
  fs.writeFileSync(join(updates, 'current.json'), '{', { mode: 0o600 });
  await expect(apply(preview.digest)).rejects.toThrow();
  expect(readSavedDaemonConfig()).toEqual(initial);
});

it.each(['vm', 'backing', 'scratch'] as const)('rejects %s replacement before review and during an observation', async role => {
  const stale = await check();
  replace(paths[role]);
  await expect(apply(stale.digest)).rejects.toThrow('changed');
  expect(readSavedDaemonConfig()).toEqual(initial);
  await apply((await check()).digest);
  const read = storageRootReader(env);
  const actual = read()!;
  const sample = await observeStorage(async () => {
    fs.renameSync(paths[role], paths[role] + '-moved');
    fs.mkdirSync(paths[role]);
    return [];
  }, actual.digest, actual.roots, true);
  expect(sample.gaps).toEqual(['Unverified storage mount: ' + role]);
  expect(read()).toBeUndefined();
  expect(storageRootReader(env)()).toBeUndefined();
});

it('pins inherited identities once and refuses corrupt, truncated or removed saved policy without fallback', async () => {
  const read = storageRootReader(env);
  expect(read()?.roots.vm?.path).toBe(paths.backing);
  replace(paths.backing);
  expect(read()).toBeUndefined();
  await apply((await check()).digest);
  const saved = readSavedDaemonConfig()!;
  expect(read()?.digest).toBe(saved.storageRoots!.digest);
  delete saved.storageRoots!.roots.scratch;
  writeSavedDaemonConfig(saved);
  expect(read()).toBeUndefined();
  expect(storageRootReader(env)()).toBeUndefined();
  writeSavedDaemonConfig(initial);
  expect(read()).toBeUndefined();
  fs.writeFileSync(join(home, 'config.json'), '{');
  expect(read()).toBeUndefined();
  const sample = await observeStorage(async () => [], 'unavailable', read()?.roots, false);
  expect(sample.gaps).toHaveLength(1);
  expect(JSON.stringify(sample)).not.toContain(home);
});

it('requires an explicit mode, complete virtual pair, canonical directories and the same reviewed options', async () => {
  const alias = join(home, 'alias');
  fs.symlinkSync(paths.vm, alias);
  const stale = await check();
  await expect(storageRootsCommand(paths)).rejects.toThrow('either');
  await expect(storageRootsCommand({ ...paths, check: true, review: stale.digest })).rejects.toThrow('either');
  await expect(storageRootsCommand({ check: true, vm: paths.vm })).rejects.toThrow('together');
  await expect(storageRootsCommand({ ...paths, check: true, native: true })).rejects.toThrow('native');
  await expect(storageRootsCommand({ ...paths, check: true, vm: alias })).rejects.toThrow('canonical');
  await expect(storageRootsCommand({ ...paths, check: true, scratch: 'tmp' })).rejects.toThrow('canonical');
  await expect(storageRootsCommand({ ...paths, check: true, scratch: join(home, 'config.json') })).rejects.toThrow('directory');
  await expect(storageRootsCommand({ ...paths, review: stale.digest, scratch: paths.vm })).rejects.toThrow('changed');
  expect(readSavedDaemonConfig()).toEqual(initial);
});

it('limits native mode to Linux and permits an explicit scratch directory there', async () => {
  const options = { native: true, scratch: paths.scratch };
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  try {
    Object.defineProperty(process, 'platform', { ...platform, value: 'darwin' });
    await expect(storageRootsCommand({ ...options, check: true })).rejects.toThrow('Linux');
    Object.defineProperty(process, 'platform', { ...platform, value: 'linux' });
    const preview = await storageRootsCommand({ ...options, check: true });
    expect(preview.mode).toBe('native');
    expect(Object.keys(preview.roots)).toEqual(['scratch']);
    expect(storageRootReader({})()).toMatchObject({ mode: 'native', roots: {} });
    if (platform.value === 'linux') {
      await storageRootsCommand({ ...options, review: preview.digest });
      expect(storageRootReader(env)()).toMatchObject({ mode: 'native', roots: { scratch: { path: paths.scratch } } });
    }
  } finally {
    Object.defineProperty(process, 'platform', platform);
  }
});
