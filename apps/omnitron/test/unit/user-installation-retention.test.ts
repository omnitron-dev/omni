import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { createNullLogger } from '@omnitron-dev/titan/module/logger';
import { DaemonStateStore } from '../../src/daemon/daemon-state-store.service.js';
import { copyRuntimeTree } from '../../src/daemon/runtime-copy.js';
import { RuntimeInstallation } from '../../src/daemon/runtime-installation.js';
import { sealRuntimeArtifact } from '../../src/shared/runtime-artifact.js';
import { retireInterruptedCopy } from '../../src/commands/user-installation-retention.js';

const host = vi.hoisted(() => ({ boot: 'first', mounts: '', dead: true }));
vi.mock('@omnitron-dev/common/process-identity', async original => ({
  ...await original<typeof import('@omnitron-dev/common/process-identity')>(),
  readHostBootIdentity: () => host.boot,
  readProcessLifetime: () => ({ state: host.dead ? 'dead' : 'alive' }),
}));

let home: string, raw: DaemonStateStore;
afterEach(async () => {
  vi.restoreAllMocks();
  await raw?.dispose();
  if (home) fs.rmSync(home, { recursive: true, force: true });
});

async function fixture(extra = 0) {
  host.boot = 'first';
  host.dead = true;
  host.mounts = '10 0 1:1 / / rw - ext4 /dev/disk rw\n';
  const read = fs.readFileSync.bind(fs);
  vi.spyOn(fs, 'readFileSync').mockImplementation(((file: string, enc: BufferEncoding) =>
    file === '/proc/self/mountinfo' ? host.mounts : read(file, enc)) as typeof fs.readFileSync);
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'user-retain-')));
  const registry = (await RuntimeInstallation.open(home))!;
  const releases = registry.releases;
  raw = new DaemonStateStore(createNullLogger(), path.join(registry.directory, 'state.db'));
  const make = async (body: string) => {
    const dir = path.join(home, body);
    fs.mkdirSync(path.join(dir, 'packages'), { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(dir, 'node'), body, { mode: 0o500 });
    fs.symlinkSync('../node', path.join(dir, 'packages/link'));
    if (body === 'next') for (let i = 0; i < extra; i++) fs.writeFileSync(path.join(dir, 'packages', String(i)), 'fixture');
    const id = (await sealRuntimeArtifact(dir, 1)).sha256;
    fs.renameSync(dir, registry.releasePath(id));
    return id;
  };
  const previous = await make('old'), target = await make('next'), held = await make('pinned');
  const before = { protocol: 1, revision: 2, current: previous, previous: held, bootstrap: previous,
    selectedAt: new Date(Date.now() - 2000).toISOString() };
  raw.kvSetSync('runtime.selection', before);
  const lease = { pid: 12345, token: randomUUID(), acquiredAt: new Date(Date.now() - 1000).toISOString() };
  raw.kvSetSync('runtime.lease', lease);
  const stage = path.join(releases, '.install-' + lease.token);
  // Model an interrupted installer, including the permissions of private directories.
  const copy = (destination: string) => copyRuntimeTree(registry.releasePath(target), destination);
  await copy(stage);
  const other = path.join(releases, '.install-' + randomUUID());
  await copy(other);
  await new Promise(resolve => setTimeout(resolve, 5));
  const { review } = registry.recoverAbandonedInstallation();
  registry.recoverAbandonedInstallation(review);
  const selection = { ...before, current: target, previous, revision: 3, selectedAt: new Date(Date.now() + 1).toISOString() };
  raw.kvSetSync('runtime.selection', selection);
  await registry.close();
  const confirm = vi.fn(async (_fresh: boolean) => {});
  const run = () => retireInterruptedCopy(home, target, previous, selection.revision, confirm);
  return { previous, target, held, stage, other, releases, selection, lease, confirm, run, copy,
    key: 'runtime.interrupted-installation:' + review };
}

it('removes one exact retired scratch copy only and retains every published tree and original receipt', async () => {
  const f = await fixture(252); // Last batch contains only the empty root.
  const receipt = raw.kvGetSync(f.key);
  for (const name of ['', 'packages'])
    expect(fs.lstatSync(path.join(f.stage, name)).mode).toBe(fs.lstatSync(path.join(f.releases, f.target, name)).mode);
  await expect(f.run()).resolves.toBe(true);
  expect(f.confirm).toHaveBeenCalledWith(true);
  expect(fs.existsSync(f.stage)).toBe(false);
  expect(fs.readdirSync(f.releases).sort()).toEqual([f.previous, f.target, f.held, path.basename(f.other)].sort());
  expect(raw.kvGetSync(f.key)).toEqual(receipt);
  expect(raw.kvGetSync('runtime.selection')).toEqual(f.selection);
  expect(raw.kvGetSync('runtime.lease')).toBeNull();
  await expect(f.run()).resolves.toBe(false);
});

it('does not leave a lease or reuse a partially retired input when an unlink fails', async () => {
  const f = await fixture();
  const unlink = fs.unlinkSync.bind(fs);
  let n = 0;
  vi.spyOn(fs, 'unlinkSync').mockImplementation(file => {
    if (++n === 2) throw Error('interrupted');
    unlink(file);
  });
  await expect(f.run()).rejects.toThrow('interrupted');
  expect(raw.kvGetSync('runtime.lease')).toBeNull();
  expect(raw.kvGetSync('runtime.selection')).toEqual(f.selection);
  await expect(f.run()).rejects.toThrow();
  for (const name of [f.target, f.previous, f.held])
    expect(fs.existsSync(path.join(f.releases, name, 'node'))).toBe(true);
});

it.each(['no receipt', 'wrong receipt', 'after reboot', 'live PID', 'activation', 'reserved', 'different rollback',
  'damaged rollback', 'damaged target', 'added directory', 'different directory mode', 'replacement', 'redirect', 'hardlink', 'bind',
  'late installation', 'late owner loss', 'late rollback change', 'late file'] as const)(
  'keeps all copies when uncertain about %s', async fault => {
    const f = await fixture();
    const current = path.join(f.releases, f.target);
    const rollback = path.join(f.releases, f.previous);
    if (fault === 'no receipt') raw.kvDeleteSync(f.key);
    if (fault === 'wrong receipt') raw.kvSetSync(f.key, { raw: 'different' });
    if (fault === 'after reboot') host.boot = 'second';
    if (fault === 'live PID') host.dead = false;
    if (fault === 'activation') raw.kvSetSync('runtime.activation', {});
    if (fault === 'reserved') raw.kvSetSync('runtime.lease', f.lease);
    if (fault === 'different rollback') raw.kvSetSync('runtime.selection', { ...f.selection, previous: f.held });
    if (fault === 'damaged rollback') fs.unlinkSync(path.join(rollback, 'node'));
    if (fault === 'damaged target') fs.unlinkSync(path.join(current, 'node'));
    if (fault === 'added directory') fs.mkdirSync(path.join(f.stage, 'unsealed'));
    if (fault === 'different directory mode') fs.chmodSync(path.join(f.stage, 'packages'), 0o755);
    if (fault === 'replacement' || fault === 'redirect') {
      fs.renameSync(f.stage, f.stage + '-saved');
      if (fault === 'replacement') await f.copy(f.stage);
      else fs.symlinkSync(current, f.stage);
    }
    if (fault === 'hardlink') fs.linkSync(path.join(f.stage, 'node'), path.join(home, 'extra'));
    if (fault === 'bind') host.mounts += '11 1 1:1 /source ' + f.stage + '/packages rw - ext4 /dev/disk rw\n';
    f.confirm.mockImplementation(async fresh => {
      if (fault === 'late installation' && !fresh) raw.kvSetSync('runtime.lease', f.lease);
      if (!fresh) return;
      if (fault === 'late owner loss') throw Error('different owner');
      if (fault === 'late rollback change') raw.kvSetSync('runtime.selection', { ...f.selection, previous: f.held });
      if (fault === 'late file') fs.mkdirSync(path.join(f.stage, 'late'));
    });
    await expect(f.run().catch(() => false)).resolves.toBe(false);
    for (const directory of [f.stage, f.other, current, rollback])
      expect(fs.existsSync(path.join(directory, 'RUNTIME.json'))).toBe(true);
    if (fault === 'late installation' || fault === 'reserved') expect(raw.kvGetSync('runtime.lease')).toEqual(f.lease);
  });
