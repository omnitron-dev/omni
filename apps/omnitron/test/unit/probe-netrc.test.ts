import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { syncProbeNetrc } from '../../src/commands/probe-netrc.js';
import { resolveServiceRequirement } from '../../src/infrastructure/service-resolver.js';
import type { IServiceHealthCheck } from '../../src/infrastructure/types.js';

describe.skipIf(!process.getuid)('private health probe provisioning', () => {
  let home: string;
  const install = (password: string) => syncProbeNetrc(home, 'rpc', async () => JSON.stringify({ user: 'sample', password }));
  beforeEach(async () => { home = await fs.mkdtemp(path.join(os.tmpdir(), 'probe-test-')); });
  afterEach(async () => { await fs.rm(home, { recursive: true, force: true }); });
  it('keeps old readers intact, moves the new inode into the same directory and exposes only one file', async () => {
    const dir = await install('sample-1');
    const file = path.join(dir, 'health.netrc');
    expect((await fs.stat(dir)).mode & 0o777).toBe(0o700);
    const old = await fs.open(file, 'r');
    try {
      expect(await install('sample-2')).toBe(dir);
      expect(await fs.readdir(dir)).toEqual(['health.netrc']);
      expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
      expect(await old.readFile('utf8')).toContain('password sample-1\n');
      expect(await fs.readFile(file, 'utf8')).toContain('machine localhost login sample password sample-2\n');
    } finally {
      await old.close();
    }
  });
  it('blocks a second vault read while rotating and preserves the last complete file on a failed read', async () => {
    const dir = await install('initial');
    const read = vi.fn(async () => null);
    await expect(syncProbeNetrc(home, 'rpc', async () => {
      await expect(syncProbeNetrc(home, 'rpc', read)).rejects.toMatchObject({ code: 'EEXIST' });
      return '{"private-example"';
    })).rejects.toThrow(/^Expected a vault record/);
    expect(read).not.toHaveBeenCalled();
    for (const invalid of ['', 'a\nb', 'a#b', 'a\\b', '"a"', 'a b', 'a'.repeat(1025)])
      await expect(install(invalid)).rejects.toThrow(/^Expected a vault record/);
    expect(await fs.readFile(path.join(dir, 'health.netrc'), 'utf8')).toContain('password initial\n');
    expect(await fs.readdir(path.dirname(dir))).toEqual(['rpc']);
  });
  it('rejects links, invalid slots, changed destinations and unrelated files before replacement', async () => {
    const read = vi.fn(async () => null);
    await expect(syncProbeNetrc(home, '../tmp', read)).rejects.toThrow();
    const dir = await install('old');
    const file = path.join(dir, 'health.netrc');
    const saved = path.join(home, 'old');
    await fs.link(file, saved);
    await expect(install('new')).rejects.toThrow(/unmanaged/);
    await fs.unlink(file);
    await fs.symlink(saved, file);
    await expect(install('new')).rejects.toThrow(/unmanaged/);
    await fs.unlink(file);
    await fs.writeFile(file, 'unrelated', { mode: 0o600 });
    await expect(install('new')).rejects.toThrow(/unmanaged/);
    await fs.unlink(file);
    await expect(syncProbeNetrc(home, 'rpc', async () => {
      await fs.rename(dir, path.join(home, 'former'));
      await fs.mkdir(dir, { mode: 0o700 });
      return JSON.stringify({ user: 'sample', password: 'new' });
    })).rejects.toThrow(/changed/);
    expect(await fs.readdir(dir)).toEqual([]);
    expect(await fs.readFile(saved, 'utf8')).toContain('password old\n');
    await fs.rmdir(dir);
    await fs.symlink(home, dir);
    await expect(syncProbeNetrc(home, 'rpc', read)).rejects.toThrow(/directory/);
    expect(read).not.toHaveBeenCalled();
  });
});

describe('probe account mount', () => {
  const path = '/run/fixture/health.netrc';
  const mount = { source: '/fixture/probe-netrc/rpc', target: '/run/fixture', readonly: true };
  const resolve = (volume: typeof mount, options: Partial<NonNullable<IServiceHealthCheck['jsonrpc']>> = {}) =>
    resolveServiceRequirement('fixture', {
      ports: { rpc: 8080 }, env: {}, docker: { image: 'fixture', volumes: { probe: volume } },
      healthCheck: { type: 'jsonrpc', target: 'ready', jsonrpc: {
        port: 'rpc', method: 'ready', boundedProbe: true, probeNetrcFile: path, probeNetrcAuth: 'digest', ...options,
      } },
    });
  it('supports a credential-free declaration and mounts the directory read-only', () => {
    const service = resolve(mount)!;
    expect(service.volumes).toContainEqual(mount);
    expect(service.healthCheck!.test[1]).toContain("--netrc-file '/run/fixture/health.netrc' --digest");
    expect(resolve(mount, { probeNetrcAuth: 'basic' })!.healthCheck!.test[1]).toContain('--basic');
  });
  it('refuses conflicting credentials, writable mounts, file mounts and traversal', () => {
    expect(() => resolve({ ...mount, readonly: false })).toThrow(/probeNetrcAuth/);
    expect(() => resolve({ ...mount, target: path })).toThrow(/probeNetrcAuth/);
    expect(() => resolve(mount, { auth: { user: 'sample', password: 'value' } })).toThrow(/probeNetrcAuth/);
    expect(() => resolve(mount, { probeNetrcFile: '/run/fixture/../health.netrc' })).toThrow(/probeNetrcAuth/);
  });
});
