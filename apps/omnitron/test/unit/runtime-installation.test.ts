import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { RuntimeInstallation, selectedBackend, selectedControlClient } from '../../src/daemon/runtime-installation.js';
import { RuntimeCopyRefused } from '../../src/shared/runtime-space.js';
import { completionDigest, type ReceiverCompletionCommand } from '../../src/shared/dto/receiver-completion.js';
import { runtimeArtifactDigest } from '../../src/shared/runtime-artifact.js';
import { assertBackendArtifactUnchanged } from '../../src/daemon/backend-candidate.js';
import * as candidates from '../../src/daemon/backend-candidate.js';
import { runRuntimeEntry } from '../../src/daemon/runtime-launcher.js';
import { RuntimeObservationPending } from '../../src/daemon/runtime-observation.js';
import { DaemonStateStore } from '../../src/daemon/daemon-state-store.service.js';
import { openSqliteDatabase } from '@omnitron-dev/titan-database/sqlite';
import { createNullLogger } from '@omnitron-dev/titan/module/logger';

const roots: string[] = [];
const stores: RuntimeInstallation[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const store of stores.splice(0)) await store.close();
  for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true });
});

async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "omni-runtime-'")); roots.push(root);
  const home = path.join(root, 'instance');
  const store = await RuntimeInstallation.open(home);
  if (!store) throw new Error('Fixture store was not opened');
  stores.push(store);
  const make = async (name: string, launcher = true, payloadFiles = 0) => {
    const source = path.join(root, name);
    const dist = path.join(source, 'packages/0/dist');
    const build = { commit: name === 'first' ? 'a'.repeat(40) : 'b'.repeat(40), dirty: false, builtAt: new Date().toISOString() };
    await fs.mkdir(path.join(dist, 'daemon'), { recursive: true });
    await fs.mkdir(path.join(dist, 'cli'));
    await fs.mkdir(path.join(dist, 'database/migrations'), { recursive: true });
    await fs.writeFile(path.join(dist, 'BUILD.json'), JSON.stringify(build));
    await fs.writeFile(path.join(dist, 'daemon/daemon-entry.js'), 'export {};');
    await fs.writeFile(path.join(dist, 'cli/omnitron.js'), 'export {};');
    await fs.writeFile(path.join(dist, 'dependency.js'), 'export const value = 1;');
    for (let index = 0; index < payloadFiles; index++)
      await fs.writeFile(path.join(dist, `payload-${index}.js`), 'export {};');
    if (launcher) await fs.writeFile(path.join(dist, 'cli/installed.js'), 'export {};');
    // Only the preflight protocol is exercised here; runtime integration tests
    // use the sealed real Node executable and actual application processes.
    await fs.writeFile(path.join(source, 'node'), `#!/bin/sh\nprintf '%s\\n' '${JSON.stringify({ protocol: 1, build })}'\n`, { mode: 0o700 });
    const hash = await runtimeArtifactDigest(source);
    await fs.writeFile(path.join(source, 'RUNTIME.json'), JSON.stringify({ protocol: 1, sha256: hash,
      platform: process.platform, arch: process.arch, nodeVersion: process.version, packages: 1 }));
    return { source, hash, dist };
  };
  return { root, home, store, make };
}

it.each(['stable', 'selection changed', 'files changed', 'wrong return', 'configuration changed'] as const)(
  'checks a deployment and return in one read-only inspection (%s)', async scenario => {
    const { home, store, make } = await fixture();
    const current = await make('first'), next = await make('second');
    await store.exclusive(async () => {
      await store.install(current.source);
      await store.install(next.source);
      await store.select(current.hash, 0);
    });
    const original = store.selection()!;
    const reader = (await RuntimeInstallation.openReadOnly(home))!;
    const { backendSelectCommand } = await import('../../src/commands/backend.js');
    const output = await import('../../src/commands/output.js');
    const saved = await import('../../src/config/saved.js');
    const readConfig = vi.spyOn(saved, 'readSavedDaemonConfig').mockReturnValue(null);
    if (scenario === 'configuration changed')
      readConfig.mockReturnValueOnce(null).mockReturnValueOnce(null).mockReturnValueOnce({
        initialized: true, initializedAt: new Date().toISOString(), role: 'master', port: 48123,
      });
    vi.spyOn(RuntimeInstallation, 'openReadOnly').mockResolvedValueOnce(reader);
    const preflight = vi.spyOn(candidates, 'checkBackendCandidate');
    const verify = candidates.assertBackendMigrationsCompatible;
    const migration = vi.spyOn(candidates, 'assertBackendMigrationsCompatible');
    const emit = vi.spyOn(output, 'emitJson').mockReturnValue(true);
    const error = vi.spyOn(output, 'emitError').mockReturnValue(true);
    const select = reader.settledSelection.bind(reader);
    let reads = 0;
    vi.spyOn(reader, 'settledSelection').mockImplementation(() => {
      const now = select();
      return ++reads > 1 && scenario === 'selection changed' ? { ...now, revision: now.revision + 1 } : now;
    });
    if (scenario === 'files changed') {
      migration.mockImplementation(async (from, to, scope) => {
        const result = await verify(from, to, scope);
        if (from === path.join(store.releasePath(next.hash), 'packages/0/dist'))
          await fs.writeFile(path.join(from, 'dependency.js'), 'changed during return');
        return result;
      });
    }
    const exit = process.exitCode;
    try {
      await backendSelectCommand(next.hash, true, { checkReturn: scenario === 'wrong return' ? 'f'.repeat(64) : current.hash });
      expect(store.selection()).toEqual(original);
      if (scenario !== 'stable') {
        expect(emit).not.toHaveBeenCalled();
        expect(error).toHaveBeenCalledOnce();
        expect(String(error.mock.calls[0]![0])).toMatch(scenario === 'files changed' ? /changed|invalidated/ : /selection|selected|configuration/);
        return;
      }
      expect(error).not.toHaveBeenCalled();
      expect(emit).toHaveBeenCalledWith(expect.objectContaining({
        checked: true, candidate: next.hash, current: current.hash,
        returnCheck: expect.objectContaining({ checked: true, candidate: current.hash, revision: original.revision }),
      }));
      const dist = (id: string) => path.join(store.releasePath(id), 'packages/0/dist');
      expect(preflight.mock.calls.map(([directory]) => directory)).toEqual([dist(next.hash), dist(current.hash)]);
      expect(migration.mock.calls.map(([from, to]) => [from, to])).toEqual([
        [dist(current.hash), dist(next.hash)], [dist(next.hash), dist(current.hash)],
      ]);
    } finally { process.exitCode = exit; }
  });

it('rejects malformed values even when both cold previews would compare equal', async () => {
  const { reviewRuntimeInfrastructure } = await import('../../src/daemon/runtime-update-host.js');
  const backend = 'a'.repeat(64), target = 'b'.repeat(64), revision = 3;
  const id = 'c'.repeat(64), intentDigest = 'd'.repeat(64);
  const preview = (candidate: string, fields: object) => ({
    candidate, checked: true, current: backend, schemaScope: 'all',
    infrastructure: { coverage: 'reviewed-declarations', intentDigest, containers: [], ...fields },
  });
  const check = (next: object, previous = next) => reviewRuntimeInfrastructure(target,
    vi.fn().mockResolvedValue({ ...preview(target, next), returnCheck: { ...preview(backend, previous), revision } }),
    { rollback: { backend, revision } });

  await expect(check({})).resolves.toMatchObject({ infrastructure: { database: null, containers: [] } });
  await expect(check({ controlPlaneDatabase: { action: 'retain', id } })).resolves.toMatchObject({ infrastructure: { database: id } });
  for (const controlPlaneDatabase of [false, null, 0, '']) {
    await expect(check({}, { controlPlaneDatabase })).rejects.toThrow(/malformed.*preview/i);
    await expect(check({ controlPlaneDatabase }, {})).rejects.toThrow(/malformed.*preview/i);
  }
  for (const resource of [
    { id }, { id, name: 1 }, { id, name: '  ' }, { id: [id], name: 'sample' },
  ]) await expect(check({ containers: [{ action: 'retain', ...resource }] })).rejects.toThrow(/malformed.*preview/i);
  await expect(check({ controlPlaneDatabase: { action: 'retain', id: [id] } })).rejects.toThrow(/malformed.*preview/i);
  await expect(check({ intentDigest: [intentDigest] })).rejects.toThrow(/cannot verify/i);
});

it('installs an independent verified copy without changing the running selection or source', async () => {
  const { store, make } = await fixture(); const first = await make('first');
  const artifact = await store.exclusive(() => store.install(first.source));
  expect(store.selection()).toBeNull();
  expect(artifact.runtimeRoot).toBe(store.releasePath(first.hash));
  await fs.writeFile(path.join(first.dist, 'daemon/daemon-entry.js'), 'changed source');
  expect((await store.artifact(first.hash)).runtimeHash).toBe(first.hash);
  expect((await store.exclusive(() => store.install(artifact.runtimeRoot))).runtimeHash).toBe(first.hash);
  expect(await fs.readdir(store.releases)).toEqual([first.hash]);
});

const reserveBlocks = 1024n ** 3n / 4096n;
const volume = (bavail: bigint) => ({ bsize: 4096n, blocks: reserveBlocks * 2n, bavail } as Awaited<ReturnType<typeof fs.statfs>>);

async function pendingCompletion() {
  const { store, make, home } = await fixture();
  const { source, hash, dist } = await make('completion');
  const pin = 'a'.repeat(64);
  const plan = {
    schema: 1, kind: 'passive-receiver-completion', activationAuthorized: false, nodeId: randomUUID(),
    selector: { inboxId: randomUUID(), manifest: pin, review: pin, inspector: randomUUID(), inspectorManifest: pin, inspectorReview: pin },
    previousArtifact: pin, inspectorArtifact: 'b'.repeat(64), receiverArtifact: hash, manifestSha256: pin, archive: pin,
    bytes: 512, sshFingerprint: 'SHA256:' + 'a'.repeat(43), endpointSha256: pin,
  } as const;
  const command = { plan, completion: completionDigest(plan) };
  const run = async (operation: ReceiverCompletionCommand['operation'], check = () => {}) => {
    const registry = operation === 'complete' ? store : await RuntimeInstallation.openReadOnly(home);
    if (!registry) throw Error('Missing fixture');
    try { await registry.completeReceiver({ ...command, operation }, source, check); }
    finally { if (registry !== store) await registry.close(); }
  };
  return { store, source, hash, dist, home, command, run };
}

it('publishes a separate passive completion once and reconciles from a freshly opened registry', async () => {
  const { run, store, hash, source } = await pendingCompletion();
  const copy = vi.spyOn(fs, 'cp');
  await run('review');
  await run('preflight');
  await expect(run('inspect')).rejects.toThrow();
  expect(copy).not.toHaveBeenCalled();
  await run('complete');
  await expect(run('complete')).rejects.toThrow();
  await run('inspect');
  await run('inspect');
  expect(copy).toHaveBeenCalledOnce();
  expect(await runtimeArtifactDigest(source)).toBe(hash);
  expect(await fs.readdir(store.releases)).toEqual([hash]);
  expect(store.settledSelection({ allowEmpty: true })).toBeNull();
  await fs.writeFile(path.join(store.releasePath(hash), 'node'), 'changed');
  await expect(run('inspect')).rejects.toThrow();
});

it.each(['foreign slot', 'source', 'residual', 'stale lease', 'capacity'])(
  'never adopts an unrelated installation or overrides an unresolved receiver (%s)', async fault => {
    const { run, store, source, hash, dist } = await pendingCompletion();
    if (fault === 'foreign slot') await store.exclusive(() => store.install(source));
    if (fault === 'source') await fs.writeFile(path.join(dist, 'dependency.js'), 'changed');
    if (fault === 'residual') await fs.mkdir(path.join(store.releases, '.install-previous'));
    if (fault === 'stale lease') {
      const db = openSqliteDatabase(path.join(store.directory, 'state.db'));
      try {
        db.prepare('INSERT INTO state_kv (key,value,updated_at) VALUES (?,?,?)').run('runtime.lease',
          JSON.stringify({ pid: 2147483647, token: randomUUID(), acquiredAt: new Date().toISOString() }), Date.now());
      } finally { db.close(); }
    }
    if (fault === 'capacity') vi.spyOn(fs, 'statfs').mockResolvedValue(volume(reserveBlocks));
    const copy = vi.spyOn(fs, 'cp');
    await expect(run('review')).rejects.toThrow();
    await expect(run('complete')).rejects.toThrow();
    await expect(run('inspect')).rejects.toThrow();
    if (fault === 'stale lease') expect(() => store.settledSelection({ allowEmpty: true })).toThrow('lease');
    if (fault === 'foreign slot') expect(await runtimeArtifactDigest(store.releasePath(hash))).toBe(hash);
    expect(copy).not.toHaveBeenCalled();
  });

it('keeps an issued completion unresolved if the external guard is lost after copying', async () => {
  const { store, run } = await pendingCompletion();
  const copy = vi.spyOn(fs, 'cp');
  await expect(run('complete', () => {
    if (copy.mock.calls.length) throw Error('lease lost');
  })).rejects.toThrow('lease lost');
  expect(await fs.readdir(store.releases)).toEqual([]);
  await expect(run('complete')).rejects.toThrow();
  await expect(run('inspect')).rejects.toThrow();
  expect(copy).toHaveBeenCalledOnce();
});

it('requires room on the destination for a full new copy plus its reserve, even with cloning', async () => {
  const { store, make } = await fixture();
  const first = await make('first');
  const entries = BigInt(1 + (await fs.readdir(first.source, { recursive: true })).length);
  const space = vi.spyOn(fs, 'statfs').mockResolvedValue(volume(reserveBlocks + entries - 1n));
  const copy = vi.spyOn(fs, 'cp');
  const rejected = store.exclusive(() => store.install(first.source));
  await expect(rejected).rejects.toThrow('before copy');
  await expect(rejected).rejects.toBeInstanceOf(RuntimeCopyRefused);
  await expect(rejected).rejects.toMatchObject({ artifact: first.hash });
  expect(space.mock.calls).toEqual([[store.releases, { bigint: true }]]);
  expect(copy).not.toHaveBeenCalled();
  expect(await fs.readdir(store.releases)).toEqual([]);
  space.mockResolvedValueOnce(volume(reserveBlocks + entries)).mockResolvedValueOnce(volume(reserveBlocks));
  await store.exclusive(() => store.install(first.source));
  expect(await fs.readdir(store.releases)).toEqual([first.hash]);
});

it('reports a typed pre-copy refusal for the pinned artifact in JSON mode', async () => {
  const { store, make } = await fixture();
  const first = await make('first');
  const { backendInstallCommand } = await import('../../src/commands/backend.js');
  vi.spyOn(await import('../../src/shared/env-config.js'), 'isJsonOutput').mockReturnValue(true);
  vi.spyOn(RuntimeInstallation, 'open').mockResolvedValue(store);
  vi.spyOn(store, 'close').mockResolvedValue(undefined);
  vi.spyOn(fs, 'statfs').mockResolvedValue(volume(reserveBlocks));
  const previousExit = process.exitCode;
  const out = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
  try {
    await backendInstallCommand(first.source);
    expect(process.exitCode).toBe(1);
    expect(out).toHaveBeenCalledExactlyOnceWith(JSON.stringify({ ok: false,
      error: 'Runtime reserve would be exceeded before copy',
      data: { schema: 1, kind: 'runtime-copy-refused', artifact: first.hash } }) + '\n');
  } finally { process.exitCode = previousExit; out.mockRestore(); }
  expect(await fs.readdir(store.releases)).toEqual([]);
});

it('removes only staging and preserves the active runtime when space drops before publication', async () => {
  const { store, make } = await fixture();
  const first = await make('first'), next = await make('next');
  await store.exclusive(async () => { await store.install(first.source); await store.select(first.hash, 0); });
  const selection = store.selection();
  const space = vi.spyOn(fs, 'statfs').mockResolvedValueOnce(volume(reserveBlocks * 2n))
    .mockResolvedValueOnce(volume(reserveBlocks - 1n));
  const copy = vi.spyOn(fs, 'cp');
  const rejected = store.exclusive(() => store.install(next.source));
  await expect(rejected).rejects.toThrow('before publication');
  await expect(rejected).rejects.not.toBeInstanceOf(RuntimeCopyRefused);
  expect(copy).toHaveBeenCalledOnce();
  expect(space).toHaveBeenCalledTimes(2);
  expect(store.selection()).toEqual(selection);
  expect(await fs.readdir(store.releases)).toEqual([first.hash]);
  expect(await runtimeArtifactDigest(next.source)).toBe(next.hash);
});

it('keeps reuse and rollback available without probing space on an existing release', async () => {
  const { store, make } = await fixture();
  const first = await make('first'), next = await make('next');
  await store.exclusive(async () => {
    await store.install(first.source); await store.select(first.hash, 0);
    await store.install(next.source); await store.select(next.hash, 1);
  });
  const space = vi.spyOn(fs, 'statfs').mockRejectedValue(Error('unavailable'));
  await store.exclusive(async () => {
    await store.install(first.source);
    await store.install(store.releasePath(first.hash));
    await store.select(first.hash, 2);
  });
  expect(space).not.toHaveBeenCalled();
  expect(store.selection()).toMatchObject({ current: first.hash, previous: next.hash });
});

it.skipIf(process.platform !== 'darwin').each(['match', 'same volume', 'different bytes', 'different mode', 'writable', 'corrupt clone'])(
  'stages only a matching selected Node executable across volumes (%s)', async scenario => {
    const { store, make } = await fixture(), first = await make('first');
    const source = await fs.realpath(path.join(first.source, 'node'));
    // The protocol seals execution bits. The producer also removes owner write permission.
    if (scenario !== 'writable') await fs.chmod(source, 0o500);
    await store.exclusive(async () => { await store.install(first.source); await store.select(first.hash, 0); });
    const local = path.join(store.releasePath(first.hash), 'node');
    await fs.writeFile(path.join(first.dist, 'dependency.js'), 'export const value = 2;');
    if (scenario === 'different bytes') {
      await fs.chmod(source, 0o700);
      await fs.writeFile(source, (await fs.readFile(source, 'utf8')).replace('printf ', 'printf\t'));
      await fs.chmod(source, 0o500);
    }
    if (scenario === 'different mode') await fs.chmod(source, 0o540);
    const manifest = path.join(first.source, 'RUNTIME.json'), sha256 = await runtimeArtifactDigest(first.source);
    await fs.writeFile(manifest, JSON.stringify({ ...JSON.parse(await fs.readFile(manifest, 'utf8')), sha256 }));

    // Simulate only the cross-device decision. The sealed walks, native copy and inode checks are real.
    const lstat = fs.lstat.bind(fs), copy = fs.cp.bind(fs);
    if (scenario !== 'same volume') vi.spyOn(fs, 'lstat').mockImplementation(async (...args) => {
      const stat = await lstat(...args);
      if (args[0] === source && typeof stat.dev === 'number') stat.dev++;
      return stat;
    });
    let prefilled = false;
    // Observe the first copy only. With a prefilled root, cp receives the
    // individual entries inside staging, never the already existing root.
    vi.spyOn(fs, 'cp').mockImplementationOnce(async (...args) => {
      const destination = String(args[1]);
      const staging = path.basename(destination).startsWith('.install-') ? destination : path.dirname(destination);
      expect(path.basename(staging)).toMatch(/^\.install-/);
      const target = path.join(staging, 'node');
      prefilled = await fs.lstat(target).then(() => true, () => false);
      if (prefilled) {
        expect((await fs.lstat(target)).ino).not.toBe((await fs.lstat(local)).ino);
        expect((await fs.lstat(target)).nlink).toBe(1);
        if (scenario === 'corrupt clone') {
          await fs.chmod(target, 0o700);
          await fs.appendFile(target, '#changed');
          await fs.chmod(target, 0o500);
        }
      }
      return copy(...args);
    });
    const installing = store.exclusive(() => store.install(first.source));
    if (scenario === 'corrupt clone') {
      await expect(installing).rejects.toThrow('changed after sealing');
      expect(await fs.readdir(store.releases)).toEqual([first.hash]);
    } else {
      const installed = await installing;
      expect(installed.runtimeHash).toBe(sha256);
      expect((await fs.lstat(installed.execPath)).mode).toBe((await fs.lstat(source)).mode);
    }
    expect(prefilled).toBe(scenario === 'match' || scenario === 'corrupt clone');
    expect(store.selection()?.current).toBe(first.hash);
    expect(await runtimeArtifactDigest(store.releasePath(first.hash))).toBe(first.hash);
  });

it('cancelling a package copy drains admitted writes before removing staging and preserves selection', async () => {
  const { store, make } = await fixture(), first = await make('first'), next = await make('next');
  await store.exclusive(async () => { await store.install(first.source); await store.select(first.hash, 0); });
  const selection = store.selection(), packages = path.join(next.source, 'packages');
  for (let i = 1; i < 9; i++) {
    await fs.mkdir(path.join(packages, String(i)));
    await fs.writeFile(path.join(packages, String(i), 'index.js'), String(i));
  }
  const file = path.join(next.source, 'RUNTIME.json');
  const manifest = { ...JSON.parse(await fs.readFile(file, 'utf8')), packages: 9, sha256: await runtimeArtifactDigest(next.source) };
  await fs.writeFile(file, JSON.stringify(manifest));
  const abort = new AbortController(), copy = fs.cp.bind(fs);
  let active = 0, calls = 0, draining = -1;
  const remove = fs.rm.bind(fs);
  vi.spyOn(fs, 'rm').mockImplementation(async (...args) => {
    if (path.basename(String(args[0])).startsWith('.install-')) draining = active;
    return remove(...args);
  });
  vi.spyOn(fs, 'cp').mockImplementation(async (...args) => {
    if (path.dirname(String(args[0])) !== packages) return copy(...args);
    active++;
    if (++calls === 4) abort.abort(Error('cancelled package staging'));
    try { await new Promise<void>(resolve => setImmediate(resolve)); await copy(...args); }
    finally { active--; }
  });
  await expect(store.exclusive(() => store.install(next.source, abort.signal))).rejects.toThrow('cancelled package staging');
  expect(draining).toBe(0);
  expect(active).toBe(0);
  expect(calls).toBe(4);
  expect(await fs.readdir(store.releases)).toEqual([first.hash]);
  expect(store.selection()).toEqual(selection);
  expect(await runtimeArtifactDigest(next.source)).toBe(manifest.sha256);
});

it('flushes independent files concurrently and directories only after their descendants', async () => {
  const { store, make } = await fixture(), first = await make('first', true, 40);
  const open = fs.open.bind(fs), completed: Array<{ file: string; directory: boolean }> = [];
  let active = 0, maximum = 0;
  vi.spyOn(fs, 'open').mockImplementation(async (...args) => {
    const handle = await open(...args), file = String(args[0]);
    if (file.includes('/.install-')) {
      const sync = handle.sync.bind(handle), stat = await handle.stat();
      vi.spyOn(handle, 'sync').mockImplementation(async () => {
        active++; maximum = Math.max(maximum, active);
        try {
          await new Promise<void>(resolve => setImmediate(resolve));
          await sync(); completed.push({ file, directory: stat.isDirectory() });
        } finally { active--; }
      });
    }
    return handle;
  });
  await store.exclusive(() => store.install(first.source));
  expect(maximum).toBeGreaterThan(1); expect(maximum).toBeLessThanOrEqual(16); expect(active).toBe(0);
  expect(completed.filter(entry => !entry.directory).length).toBeGreaterThan(40);
  for (const [index, entry] of completed.entries()) if (entry.directory)
    expect(completed.slice(index + 1).some(later => later.file.startsWith(entry.file + path.sep))).toBe(false);
  expect(completed.at(-1)?.directory).toBe(true);
});

it('settles and closes admitted flushes before cleanup after a durability failure', async () => {
  const { store, make } = await fixture(), first = await make('first');
  const open = fs.open.bind(fs), rm = fs.rm.bind(fs);
  let flushing = 0, descriptors = 0, failed = false, cleanup = false;
  vi.spyOn(fs, 'open').mockImplementation(async (...args) => {
    const handle = await open(...args), file = String(args[0]);
    if (file.includes('/.install-')) {
      const sync = handle.sync.bind(handle), close = handle.close.bind(handle);
      descriptors++;
      vi.spyOn(handle, 'close').mockImplementation(async () => { try { await close(); } finally { descriptors--; } });
      vi.spyOn(handle, 'sync').mockImplementation(async () => {
        flushing++;
        try {
          if (!failed) { failed = true; throw Error('injected fsync failure'); }
          await new Promise<void>(resolve => setImmediate(resolve));
          await sync();
        } finally { flushing--; }
      });
    }
    return handle;
  });
  vi.spyOn(fs, 'rm').mockImplementation(async (...args) => {
    if (String(args[0]).includes('/.install-')) {
      cleanup = true; expect(flushing).toBe(0); expect(descriptors).toBe(0);
    }
    return rm(...args);
  });
  await expect(store.exclusive(() => store.install(first.source))).rejects.toMatchObject({
    message: 'Runtime files could not be made durable', errors: [expect.objectContaining({ message: 'injected fsync failure' })],
  });
  expect(cleanup).toBe(true); expect(store.selection()).toBeNull(); expect(await fs.readdir(store.releases)).toEqual([]);
});

it('independently rejects a corrupted destination before syncing or publishing it', async () => {
  const { store, make } = await fixture(), first = await make('first'), copy = fs.cp.bind(fs);
  vi.spyOn(fs, 'cp').mockImplementation(async (...args) => {
    await copy(...args);
    if (String(args[1]).includes('/.install-'))
      await fs.writeFile(path.join(String(args[1]), 'packages/0/dist/dependency.js'), 'export const value = 9;');
  });
  await expect(store.exclusive(() => store.install(first.source))).rejects.toThrow('changed after sealing');
  expect(store.selection()).toBeNull(); expect(await fs.readdir(store.releases)).toEqual([]);
});

it('resolves an installed control client in a fresh process without loading writer or backend admission modules', async () => {
  const { root, home, store, make } = await fixture(), first = await make('first');
  await store.exclusive(async () => { await store.install(first.source); await store.select(first.hash, 0); });
  const script = path.join(root, 'readonly-launcher.mjs');
  await fs.writeFile(script, `
    import { registerHooks } from 'node:module';
    registerHooks({ load(url, context, next) {
      if (/daemon-state-store\\.service|backend-candidate|pid-manager|\\/modules\\/logger\\/|\\/kysely\\/|\\/zod\\//.test(url))
        throw Error('Control client loaded a backend-only module: ' + url);
      return next(url, context);
    }});
    const { selectedControlClient } = await import(${JSON.stringify(new URL('../../src/daemon/runtime-installation.ts', import.meta.url).href)});
    const selected = await selectedControlClient(${JSON.stringify(home)});
    process.stdout.write(JSON.stringify(selected));
  `);
  const { stdout, stderr } = await promisify(execFile)(process.execPath, ['--import', 'tsx', script], { timeout: 20_000 });
  expect(stderr).toBe('');
  expect(JSON.parse(stdout)).toMatchObject({ runtimeHash: first.hash, cliEntry: path.join(store.releasePath(first.hash), 'packages/0/dist/cli/omnitron.js') });
});

it('refreshes the launcher on cold selection while retaining the separate recovery bootstrap', async () => {
  const { store, home, make } = await fixture(); const first = await make('first'), next = await make('next');
  await store.exclusive(async () => {
    await store.install(first.source); await store.install(next.source);
    await store.select(first.hash, 0);
    const launcher = await store.writeLauncher();
    expect((await fs.stat(launcher)).mode & 0o777).toBe(0o700);
    expect(await fs.readFile(launcher, 'utf8')).toContain("'\\''");
    await store.select(next.hash, 1);
    const selection = store.selection();
    await store.writeLauncher();
    expect(store.selection()).toEqual(selection);
    expect(await fs.readFile(launcher, 'utf8')).toContain(next.hash);
  });
  expect(store.selection()).toMatchObject({ current: next.hash, previous: first.hash, bootstrap: first.hash, revision: 2 });
  expect((await selectedBackend(home))?.runtimeHash).toBe(next.hash);
});

it('keeps the recovery launcher while an activation is unfinished', async () => {
  const { store, root, make } = await fixture(), first = await make('first'), next = await make('next');
  await store.exclusive(async () => {
    await store.install(first.source); await store.install(next.source);
    await store.select(first.hash, 0); await store.select(next.hash, 1);
    store.beginActivation(next.hash, first.hash, path.join(root, 'transition.json'));
    const before = store.selection(), activation = store.activation();
    expect(await fs.readFile(await store.writeLauncher(), 'utf8')).toContain(first.hash);
    expect(store.selection()).toEqual(before); expect(store.activation()).toEqual(activation);
  });
});

it('resolves the admitted private CLI read-only without running backend capability preflight', async () => {
  const { store, home, make } = await fixture(), first = await make('first');
  await store.exclusive(async () => { await store.install(first.source); await store.select(first.hash, 0); });
  const before = store.selection(), preflight = vi.spyOn(candidates, 'checkBackendCandidate');
  const open = vi.spyOn(fs, 'open');
  const command = await selectedControlClient(home);
  expect(command).toEqual({ runtimeHash: first.hash, execPath: path.join(store.releasePath(first.hash), 'node'),
    cliEntry: path.join(store.releasePath(first.hash), 'packages/0/dist/cli/omnitron.js') });
  expect(Object.isFrozen(command)).toBe(true);
  expect(preflight).not.toHaveBeenCalled(); expect(open).not.toHaveBeenCalled();
  expect(store.selection()).toEqual(before);
  await expect(runRuntimeEntry(command as never, 'daemon', [])).rejects.toThrow('cannot admit a daemon start');
});

it('keeps complete dependency verification on backend starts instead of treating a CLI selection as admission', async () => {
  const { store, home, make } = await fixture(), first = await make('first');
  await store.exclusive(async () => { await store.install(first.source); await store.select(first.hash, 0); });
  // Same-user modifications are outside the control-client trust boundary, but invalidate backend admission.
  await fs.writeFile(path.join(store.releasePath(first.hash), 'packages/0/dist/dependency.js'), 'export const value = 2;');
  expect((await selectedControlClient(home))?.runtimeHash).toBe(first.hash);
  await expect(selectedBackend(home)).rejects.toThrow('changed after sealing');
});

const cliChanges: Record<string, (root: string) => Promise<unknown>> = {
  'linked Node executable': async root => {
    await fs.unlink(path.join(root, 'node')); await fs.symlink(process.execPath, path.join(root, 'node'));
  },
  'linked CLI entry': async root => {
    const entry = path.join(root, 'packages/0/dist/cli/omnitron.js');
    await fs.unlink(entry); await fs.symlink('../daemon/daemon-entry.js', entry);
  },
  'linked CLI directory': async root => {
    const directory = path.join(root, 'packages/0/dist/cli');
    await fs.rename(directory, directory + '-original'); await fs.symlink('cli-original', directory);
  },
  'publicly writable CLI entry': root => fs.chmod(path.join(root, 'packages/0/dist/cli/omnitron.js'), 0o666),
  'different manifest identity': async root => {
    const file = path.join(root, 'RUNTIME.json'), manifest = JSON.parse(await fs.readFile(file, 'utf8'));
    manifest.sha256 = 'f'.repeat(64); await fs.writeFile(file, JSON.stringify(manifest));
  },
  'different manifest host': async root => {
    const file = path.join(root, 'RUNTIME.json'), manifest = JSON.parse(await fs.readFile(file, 'utf8'));
    manifest.arch = 'other'; await fs.writeFile(file, JSON.stringify(manifest));
  },
};
for (const [name, change] of Object.entries(cliChanges)) {
  it('refuses a control client with a ' + name, async () => {
    const { store, home, make } = await fixture(), first = await make('first');
    await store.exclusive(async () => { await store.install(first.source); await store.select(first.hash, 0); });
    await change(store.releasePath(first.hash));
    await expect(selectedControlClient(home)).rejects.toThrow(/Installed CLI/);
  });
}

it('refuses a selection change while resolving the control client', async () => {
  const { store, home, make } = await fixture(), first = await make('first'), next = await make('next');
  await store.exclusive(async () => {
    await store.install(first.source); await store.install(next.source); await store.select(first.hash, 0);
  });
  const entry = path.join(store.releasePath(first.hash), 'packages/0/dist/cli/omnitron.js'), stat = fs.lstat.bind(fs);
  let changed = false;
  vi.spyOn(fs, 'lstat').mockImplementation(async (...args) => {
    const result = await stat(...args);
    if (!changed && args[0] === entry) { changed = true; await store.exclusive(() => store.select(next.hash, 1)); }
    return result;
  });
  await expect(selectedControlClient(home)).rejects.toThrow('selection changed during CLI resolution');
});

it('refuses copied artifact metadata as a substitute for in-process verification', async () => {
  const { store, make } = await fixture(), first = await make('first');
  await store.exclusive(async () => {
    const artifact = await store.install(first.source);
    await expect(assertBackendArtifactUnchanged(artifact)).resolves.toBeUndefined();
    await expect(assertBackendArtifactUnchanged({ ...artifact })).rejects.toThrow('no in-process verification');
    await expect(assertBackendArtifactUnchanged(artifact)).resolves.toBeUndefined();
  });
});

it('retains installation and recovery commands after rollback to a backend without an installation CLI', async () => {
  const { store, home, make } = await fixture();
  const legacy = await make('first', false), current = await make('current');
  await store.exclusive(async () => {
    await store.install(legacy.source); await store.install(current.source);
    await store.select(current.hash, 0); await store.writeLauncher();
    await store.select(legacy.hash, 1);
    const launcher = await store.writeLauncher();
    expect(await fs.readFile(launcher, 'utf8')).toContain(current.hash);
  });
  expect((await selectedBackend(home))?.runtimeHash).toBe(legacy.hash);
  expect((await selectedControlClient(home, 'management'))?.runtimeHash).toBe(current.hash);
});

it('promotes proven management code and keeps it available through a subsequent interrupted activation', async () => {
  const { store, home, root, make } = await fixture();
  const first = await make('first'), next = await make('next');
  await store.exclusive(async () => {
    await store.install(first.source); await store.install(next.source);
    await store.select(first.hash, 0); await store.writeLauncher();
    store.beginActivation(next.hash, first.hash, path.join(root, 'first-transition.json'));
    expect((await selectedControlClient(home, 'management'))?.runtimeHash).toBe(first.hash);
    await store.select(next.hash, 1, true);
    store.beginActivation(first.hash, next.hash, path.join(root, 'next-transition.json'));
    expect((await selectedControlClient(home, 'management'))?.runtimeHash).toBe(next.hash);
    expect((await selectedControlClient(home))?.runtimeHash).toBe(next.hash);
    store.abortActivation();
    await store.select(first.hash, 2);
    expect(store.selection()?.bootstrap).toBe(next.hash);
  });
});

it('blocks cold start after an interrupted activation until a proven commit or abort', async () => {
  const { store, home, root, make } = await fixture(); const first = await make('first'), next = await make('next');
  await store.exclusive(async () => {
    await store.install(first.source); await store.install(next.source); await store.select(first.hash, 0);
    store.beginActivation(next.hash, first.hash, path.join(root, 'handoff.json'));
  });
  await expect(selectedBackend(home)).rejects.toThrow('activation is unfinished');
  expect(store.selection()?.current).toBe(first.hash);
  await store.exclusive(() => store.select(next.hash, 1));
  expect(store.activation()).toBeNull();
  expect((await selectedBackend(home))?.runtimeHash).toBe(next.hash);
});

it('rejects concurrent mutations through the same registry while retaining the first lease', async () => {
  const { store } = await fixture();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const secondOperation = vi.fn(async () => 'unexpected');
  const first = store.exclusive(async () => { await gate; return 'first'; });
  const second = store.exclusive(secondOperation);
  try {
    await expect(second).rejects.toThrow('Runtime operation is already in progress');
    expect(secondOperation).not.toHaveBeenCalled();
  } finally { release(); }
  await expect(first).resolves.toBe('first');
  await expect(store.exclusive(async () => 'next')).resolves.toBe('next');
});

it('serializes different registry connections and rejects stale selection revisions', async () => {
  const { store, home, make } = await fixture(); const first = await make('first');
  const other = await RuntimeInstallation.open(home); if (!other) throw new Error('No second store'); stores.push(other);
  await store.exclusive(async () => {
    await expect(other.exclusive(async () => 'unsafe')).rejects.toThrow('Another runtime operation');
    await store.install(first.source); await store.select(first.hash, 0);
  });
  await expect(other.exclusive(() => other.select(first.hash, 0))).rejects.toThrow('selection changed');
  await expect(other.exclusive(() => other.select(first.hash, 1))).resolves.toMatchObject({ revision: 2 });
});

it('durably holds the original activation for one reviewed plan and refuses ordinary abort or selection', async () => {
  const { store, home, root, make } = await fixture(); const first = await make('first'), next = await make('next');
  await store.exclusive(async () => {
    await store.install(first.source); await store.install(next.source); await store.select(first.hash, 0);
    store.beginActivation(next.hash, first.hash, path.join(root, 'original.json'));
  });
  const original = store.activation()!, selection = store.selection()!, planId = randomUUID();
  const plan = { planId, planFile: path.join(home, 'runtime', `supervisor-transition-${planId}.json`), planSha256: 'a'.repeat(64) };
  expect(() => store.holdReviewedRecovery(original, selection, plan)).toThrow('leased');
  await store.exclusive(async () => store.holdReviewedRecovery(original, selection, plan));
  const reader = (await RuntimeInstallation.openReadOnly(home))!;
  try { expect(reader.activation()).toEqual({ ...original, reviewedRecovery: { ...plan, phase: 'held' } }); }
  finally { await reader.close(); }
  await store.exclusive(async () => {
    expect(() => store.abortActivation()).toThrow('Reviewed recovery');
    await expect(store.select(first.hash, selection.revision)).rejects.toThrow('held');
    expect(() => store.holdReviewedRecovery(original, selection, { ...plan, planSha256: 'b'.repeat(64) })).toThrow('Another reviewed');
    store.holdReviewedRecovery(original, selection, plan);
    const applying = store.advanceReviewedRecovery(store.activation()!.reviewedRecovery!, { phase: 'applying' });
    store.advanceReviewedRecovery(applying, { phase: 'unconfirmed' });
    expect(() => store.holdReviewedRecovery(original, selection, plan)).toThrow('Another reviewed');
  });
  expect(store.activation()?.checkpoint).toBe(original.checkpoint);
  expect(store.selection()).toEqual(selection);
});

it('checks selection and original activation atomically before publishing a reviewed hold', async () => {
  const { store, home, root, make } = await fixture(); const first = await make('first'), next = await make('next');
  await store.exclusive(async () => {
    await store.install(first.source); await store.install(next.source); await store.select(first.hash, 0);
    store.beginActivation(next.hash, first.hash, path.join(root, 'original.json'));
    const activation = store.activation()!, selection = store.selection()!, planId = randomUUID();
    const plan = { planId, planFile: path.join(home, 'runtime', `supervisor-transition-${planId}.json`), planSha256: 'a'.repeat(64) };
    expect(() => store.holdReviewedRecovery(activation, { ...selection, revision: selection.revision + 1 }, plan)).toThrow('selection changed');
    expect(() => store.holdReviewedRecovery({ ...activation, checkpoint: path.join(root, 'unrelated.json') }, selection, plan)).toThrow('activation changed');
    expect(store.activation()).toEqual(activation);
  });
});

it('refuses modified artifacts and does not replace an installed directory with a link', async () => {
  const { store, make, root } = await fixture(); const first = await make('first');
  await fs.symlink(first.source, store.releasePath(first.hash));
  await expect(store.exclusive(() => store.install(first.source))).rejects.toThrow('symbolic link');
  await fs.unlink(store.releasePath(first.hash));
  await store.exclusive(() => store.install(first.source));
  await fs.writeFile(path.join(store.releasePath(first.hash), 'node'), 'corrupt');
  await expect(store.exclusive(() => store.select(first.hash, 0))).rejects.toThrow('changed after sealing');
  expect(store.selection()).toBeNull();
  expect(await fs.readdir(root)).toContain('first');
});

it('does not treat corrupt selection data as an unconfigured installation', async () => {
  const { store } = await fixture();
  const raw = new DaemonStateStore(createNullLogger(), path.join(store.directory, 'state.db'));
  try {
    raw.kvSetSync('runtime.selection', { protocol: 1, current: '../../outside', revision: 1 });
    expect(() => store.selection()).toThrow('Invalid runtime selection');
    raw.initSync().prepare('UPDATE state_kv SET value = ? WHERE key = ?').run('{broken', 'runtime.selection');
    expect(() => store.selection()).toThrow();
  } finally { await raw.dispose(); }
});

it.each(['ordinary', 'stage'])('recovers a durable %s installation lease after its actual process dies', async kind => {
  const { root, home, store } = await fixture();
  const script = path.join(root, 'lease.mjs');
  const source = fileURLToPath(new URL('../../src/daemon/runtime-installation.ts', import.meta.url));
  const options = kind === 'stage' ? { stageFenceScope: 'a'.repeat(64) } : undefined;
  await fs.writeFile(script, `import { RuntimeInstallation } from ${JSON.stringify(source)};
    const store = await RuntimeInstallation.open(${JSON.stringify(home)});
    await store.exclusive(async () => { process.send({ type: 'locked' }); await new Promise(() => setInterval(() => {}, 1000)); }, ${JSON.stringify(options)});`);
  const child = spawn(process.execPath, ['--import', 'tsx', script], { stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
  let errors = '';
  child.stderr?.on('data', data => { errors += String(data); });
  const exited = new Promise<void>(resolve => { child.once('exit', () => resolve()); });
  try {
    await new Promise<void>((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', code => reject(new Error(`Lease fixture exited ${code}: ${errors}`)));
      child.once('message', () => resolve());
    });
    await expect(store.exclusive(async () => undefined)).rejects.toThrow('Another runtime operation');
    child.kill('SIGKILL');
    await exited;
    await expect(store.exclusive(async () => 'wrong incident', { stageFenceScope: 'b'.repeat(64) })).rejects.toThrow('unrelated installation lease');
    await expect(store.exclusive(async () => 'recovered', options)).resolves.toBe('recovered');
  } finally { if (child.exitCode === null && child.signalCode === null) { child.kill('SIGKILL'); await exited; } }
});

it('archives just the reviewed dead installer and returns its decision after a lost acknowledgement', async () => {
  const { store, home, make } = await fixture();
  const installed = await make('first');
  await store.exclusive(async () => { await store.install(installed.source); await store.select(installed.hash, 0); });
  const selected = store.selection()!;
  const child = spawn(process.execPath, ['--version'], { stdio: 'ignore' });
  await new Promise<void>((resolve, reject) => { child.once('error', reject); child.once('exit', () => resolve()); });
  const raw = new DaemonStateStore(createNullLogger(), path.join(store.directory, 'state.db'));
  const observer = await RuntimeInstallation.openReadOnly(home);
  if (!observer) throw Error('Expected an installed instance');
  try {
    const key = 'runtime.lease', original = { pid: child.pid!, acquiredAt: new Date().toISOString(), token: randomUUID() };
    raw.kvSetSync(key, { ...original, pid: process.pid });
    expect(() => observer.recoverAbandonedInstallation()).toThrow('still live or unverifiable');
    raw.kvSetSync(key, { ...original, stageFence: { scope: 'a'.repeat(64), lifetime: 'specific-incident' } });
    expect(() => observer.recoverAbandonedInstallation()).toThrow('ordinary installation lease');
    raw.kvSetSync(key, original);
    const { review, evidence } = observer.recoverAbandonedInstallation();
    expect(evidence.selection).toEqual(selected);
    expect(JSON.stringify(evidence)).not.toContain(original.token);
    expect(() => observer.recoverAbandonedInstallation(review)).toThrow('writable registry');
    raw.kvSetSync('runtime.selection', { ...selected, revision: selected.revision + 1 });
    expect(() => store.recoverAbandonedInstallation(review)).toThrow('reviewed instance changed');
    raw.kvSetSync('runtime.selection', selected);
    raw.kvSetSync('runtime.activation', { candidate: selected.current, previous: selected.current, checkpoint: path.join(home, 'test'), startedAt: original.acquiredAt });
    expect(() => store.recoverAbandonedInstallation(review)).toThrow('pending runtime activation');
    raw.kvDeleteSync('runtime.activation');
    expect(raw.kvGetSync(key)).toEqual(original);
    const retired = store.recoverAbandonedInstallation(review);
    expect(retired).toMatchObject({ state: 'retired', review, evidence });
    expect(store.settledSelection()).toEqual(selected);
    expect(raw.kvGetSync<{ raw: string }>('runtime.interrupted-installation:' + review)?.raw).toBe(JSON.stringify(original));
    const next = { ...original, token: randomUUID(), pid: process.pid };
    raw.kvSetSync(key, next);
    expect(store.recoverAbandonedInstallation(review)).toEqual(retired);
    expect(raw.kvGetSync(key)).toEqual(next);
  } finally { await observer.close(); await raw.dispose(); }
});

it('rejects a resealed replacement before executing its preflight under an existing identity', async () => {
  const { root, store, make } = await fixture(); const first = await make('first');
  await store.exclusive(() => store.install(first.source));
  const installed = store.releasePath(first.hash);
  const marker = path.join(root, 'unexpected-execution');
  await fs.writeFile(path.join(installed, 'node'), `#!/bin/sh\ntouch '${marker.replaceAll("'", "'\\''")}'\n`);
  const manifestFile = path.join(installed, 'RUNTIME.json');
  const manifest = JSON.parse(await fs.readFile(manifestFile, 'utf8'));
  manifest.sha256 = await runtimeArtifactDigest(installed);
  await fs.writeFile(manifestFile, JSON.stringify(manifest));
  await expect(store.artifact(first.hash)).rejects.toThrow('manifest does not match');
  await expect(store.exclusive(() => store.install(installed))).rejects.toThrow('manifest does not match');
  await expect(fs.access(marker)).rejects.toMatchObject({ code: 'ENOENT' });
});

it('does not create state for an uninstalled instance and refuses public or symlink registries', async () => {
  const { root, home, store } = await fixture();
  expect(await selectedBackend(path.join(root, 'absent'))).toBeNull();
  expect(await selectedControlClient(path.join(root, 'absent'))).toBeNull();
  await expect(fs.access(path.join(root, 'absent'))).rejects.toMatchObject({ code: 'ENOENT' });
  await store.close();
  const db = path.join(store.directory, 'state.db');
  await fs.chmod(db, 0o644);
  await expect(RuntimeInstallation.open(home)).rejects.toThrow('private regular file');
  await fs.chmod(db, 0o600); await fs.rename(db, db + '.original'); await fs.symlink(db + '.original', db);
  await expect(RuntimeInstallation.open(home)).rejects.toThrow('private regular file');
});


it('inspects an existing registry without creating its directories, migrating its schema or acquiring a lease', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'guardian-registry-')); roots.push(root);
  const home = path.join(root, 'instance');
  expect(await RuntimeInstallation.openReadOnly(home)).toBeNull();
  expect(await fs.readdir(root)).toEqual([]);
  const directory = path.join(home, 'runtime');
  await fs.mkdir(path.join(directory, 'releases'), { recursive: true, mode: 0o700 });
  const file = path.join(directory, 'state.db'), db = openSqliteDatabase(file);
  db.exec('CREATE TABLE state_kv (key TEXT PRIMARY KEY, value TEXT)'); db.close(); await fs.chmod(file, 0o600);
  const bytes = await fs.readFile(file);
  const installation = await RuntimeInstallation.openReadOnly(home);
  expect(installation).not.toBeNull();
  try {
    expect(installation!.selection()).toBeNull(); expect(installation!.activation()).toBeNull(); expect(() => installation!.settledSelection()).toThrow(/No runtime/);
    expect(installation!.settledSelection({ allowEmpty: true })).toBeNull();
    await expect(installation!.exclusive(async () => undefined)).rejects.toThrow(/read-only/);
  } finally { await installation!.close(); }
  expect(await fs.readFile(file)).toEqual(bytes);
  expect((await fs.readdir(directory)).sort()).toEqual(['releases', 'state.db']);
});

it('refuses an abandoned or malformed lease and an unfinished activation during passive inspection', async () => {
  const { home } = await fixture(), file = path.join(home, 'runtime', 'state.db');
  const db = openSqliteDatabase(file), reader = await RuntimeInstallation.openReadOnly(home);
  const insert = db.prepare('INSERT INTO state_kv (key,value,updated_at) VALUES (?,?,?)');
  const selection = { protocol: 1, revision: 1, current: 'a'.repeat(64), previous: null, bootstrap: null, selectedAt: new Date().toISOString() };
  try {
    insert.run('runtime.selection', JSON.stringify(selection), selection.selectedAt);
    expect(reader!.settledSelection()).toEqual(selection);
    for (const key of ['runtime.lease', 'runtime.activation']) {
      insert.run(key, 'null', selection.selectedAt);
      expect(() => reader!.settledSelection()).toThrow(/unsettled/);
      expect(() => reader!.settledSelection({ allowEmpty: true })).toThrow(/unsettled/);
      db.prepare('DELETE FROM state_kv WHERE key=?').run(key);
    }
    db.prepare("UPDATE state_kv SET value='null' WHERE key='runtime.selection'").run();
    expect(() => reader!.settledSelection({ allowEmpty: true })).toThrow(/Invalid runtime registry record/);
  } finally { db.close(); await reader?.close(); }
});

it('reads a startup selection only inside the verified sealed executable and its own live lease', async () => {
  const { store, home, make } = await fixture(), source = await make('first');
  const artifact = await store.exclusive(async () => {
    const result = await store.install(source.source);
    await store.select(source.hash, 0);
    return result;
  });
  const observer = (await RuntimeInstallation.openReadOnly(home))!;
  const previous = Object.getOwnPropertyDescriptor(process, 'execPath')!;
  try {
    const during = async () => {
      expect(() => observer.settledSelection()).toThrow('unsettled');
      try { observer.settledSelection(); }
      catch (error) {
        expect(error).toBeInstanceOf(RuntimeObservationPending);
        expect(error).toMatchObject({ code: 'RUNTIME_OBSERVATION_PENDING', details: { stage: 'installation', pid: process.pid } });
      }
      expect(observer.startupSelection().current).toBe(source.hash);
    };
    expect(observer.startupSelection().current).toBe(source.hash);
    await expect(store.startSelected(artifact.directory, during)).rejects.toThrow('selection changed');
    await store.exclusive(async () => {
      expect(() => observer.startupSelection()).toThrow('unsettled');
    });
    Object.defineProperty(process, 'execPath', { ...previous, value: artifact.execPath });
    await store.startSelected(artifact.directory, during);
    await expect(store.startSelected(artifact.directory, async () => {
      await during();
      throw Error('Interrupted native startup');
    })).rejects.toThrow('Interrupted native startup');
    await store.exclusive(async () => { expect(() => observer.startupSelection()).toThrow('unsettled'); });
    expect(observer.startupSelection().current).toBe(source.hash);
  } finally {
    Object.defineProperty(process, 'execPath', previous);
    await observer.close();
  }
});

it('reads committed WAL state without schema changes, journal entries or a reader-selected runtime', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'guardian-wal-')); roots.push(root);
  const directory = path.join(root, 'runtime'); await fs.mkdir(path.join(directory, 'releases'), { recursive: true, mode: 0o700 });
  const file = path.join(directory, 'state.db'), writer = openSqliteDatabase(file); await fs.chmod(file, 0o600);
  writer.pragma('journal_mode = WAL'); writer.exec('CREATE TABLE state_kv (key TEXT PRIMARY KEY, value TEXT)');
  const selection = { protocol: 1, revision: 2, current: 'b'.repeat(64), previous: null, bootstrap: null, selectedAt: new Date().toISOString() };
  writer.prepare('INSERT INTO state_kv VALUES (?,?)').run('runtime.selection', JSON.stringify(selection));
  const bytes = await fs.readFile(file), wal = await fs.readFile(file + '-wal');
  let reader = await RuntimeInstallation.openReadOnly(root);
  try { expect(reader!.settledSelection()).toEqual(selection); } finally { await reader?.close(); writer.close(); }
  // Closing the last writer may checkpoint. A subsequent reader may create
  // coordination sidecars, but must never write database pages or any WAL frame.
  expect(wal.length).toBeGreaterThan(0);
  const checkpointed = await fs.readFile(file); expect(checkpointed.equals(bytes)).toBe(false);
  reader = await RuntimeInstallation.openReadOnly(root);
  try { expect(reader!.settledSelection()).toEqual(selection); } finally { await reader?.close(); }
  expect(await fs.readFile(file)).toEqual(checkpointed);
  const sidecar = await fs.stat(file + '-wal').catch((error: NodeJS.ErrnoException) => { if (error.code !== 'ENOENT') throw error; return null; });
  expect(sidecar?.size ?? 0).toBe(0);
});


it('reuses a verified artifact only for its current exclusive operation', async () => {
  const { store, make } = await fixture(), first = await make('first');
  await store.exclusive(() => store.install(first.source));
  const inspected = await store.exclusive(async () => {
    const artifact = await store.artifact(first.hash);
    expect(await store.artifact(first.hash)).toBe(artifact);
    await store.select(first.hash, 0);
    await store.writeLauncher();
    expect(await store.artifact(first.hash)).toBe(artifact);
    return artifact;
  });
  const next = await store.exclusive(() => store.artifact(first.hash));
  expect(next).not.toBe(inspected);
  expect(await store.artifact(first.hash)).not.toBe(next);
});

it('bounds read-only artifact reuse to an explicit inspection', async () => {
  const { store, home, make } = await fixture(), first = await make('first');
  await store.exclusive(() => store.install(first.source));
  const reader = (await RuntimeInstallation.openReadOnly(home))!; stores.push(reader);
  const prior = await reader.inspect(async () => {
    const artifact = await reader.artifact(first.hash);
    expect(await reader.artifact(first.hash)).toBe(artifact);
    await expect(reader.inspect(async () => undefined)).rejects.toThrow('already active');
    return artifact;
  });
  expect(await reader.inspect(() => reader.artifact(first.hash))).not.toBe(prior);
  await expect(store.inspect(async () => undefined)).rejects.toThrow('unavailable');
});

it('invalidates the entire operation on filesystem drift and verifies the next operation independently', async () => {
  const { store, make } = await fixture(), first = await make('first');
  const installed = await store.exclusive(() => store.install(first.source));
  const entry = path.join(installed.directory, 'daemon/daemon-entry.js');
  await store.exclusive(async () => {
    await store.artifact(first.hash);
    await fs.writeFile(entry, 'changed');
    await expect(store.artifact(first.hash)).rejects.toThrow('changed after verification');
    await fs.writeFile(entry, 'export {};');
    await expect(store.artifact(first.hash)).rejects.toThrow('begin a new operation');
    expect(store.selection()).toBeNull();
  });
  expect((await store.exclusive(() => store.artifact(first.hash))).runtimeHash).toBe(first.hash);
});


it('refuses a late artifact result from a previous lease without poisoning the next operation', async () => {
  const { store, make } = await fixture(), first = await make('first');
  await store.exclusive(() => store.install(first.source));
  const read = fs.lstat.bind(fs);
  let release!: () => void, blocked = false;
  const gate = new Promise<void>(resolve => { release = resolve; });
  vi.spyOn(fs, 'lstat').mockImplementation(async (...args) => {
    if (args[0] === store.releasePath(first.hash) && !blocked) { blocked = true; await gate; }
    return read(...args);
  });
  let pending!: ReturnType<RuntimeInstallation['artifact']>;
  await store.exclusive(async () => { pending = store.artifact(first.hash); });
  await store.exclusive(async () => {
    release();
    await expect(pending).rejects.toThrow('ended before verification completed');
    expect((await store.artifact(first.hash)).runtimeHash).toBe(first.hash);
  });
});
