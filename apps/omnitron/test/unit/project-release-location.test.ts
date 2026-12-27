import fs from 'node:fs';
import path from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createNullLogger } from '@omnitron-dev/titan/module/logger';

const sandbox = await vi.hoisted(async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  return fs.mkdtempSync(path.join(os.tmpdir(), 'project-release-'));
});
vi.mock('../../src/shared/paths.js', async (original) => {
  const module = await original<typeof import('../../src/shared/paths.js')>();
  return { ...module, expandPath: (value: string) => value.startsWith('~/') ? `${sandbox}/${value.slice(2)}` : module.expandPath(value) };
});
vi.mock('../../src/config/defaults.js', async original => ({ ...await original<typeof import('../../src/config/defaults.js')>(), OMNITRON_HOME: sandbox }));
import { DaemonStateStore } from '../../src/daemon/daemon-state-store.service.js';
import { ProjectRegistry } from '../../src/project/registry.js';
import { ProjectService } from '../../src/services/project.service.js';
import { ProjectRpcService } from '../../src/services/project.rpc-service.js';

const logger = createNullLogger();
let store: DaemonStateStore;
let registry: ProjectRegistry;
let original: string;
let release: string;
let counter = 0;
beforeEach(() => {
  const root = path.join(sandbox, String(++counter));
  original = path.join(root, 'first');
  release = path.join(root, 'second', 'production');
  for (const directory of [original, release]) {
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(path.join(directory, 'omnitron.config.mjs'), 'export default { apps: [] };\n');
  }
  store = new DaemonStateStore(logger, path.join(root, 'state.sqlite'));
  registry = new ProjectRegistry(store);
});
afterEach(async () => { await store.dispose(); });
afterAll(() => { fs.rmSync(sandbox, { recursive: true, force: true }); });

describe('immutable releases preserve project identity', () => {
  it('never overwrites a durable stop with a stale cache or unrelated metadata persistence', () => {
    registry.add('research-lab', original);
    registry.setStackEnabled('research-lab', 'production', true);
    const stale = new ProjectRegistry(store);
    expect(stale.get('research-lab')!.enabledStacks).toEqual(['production']);
    registry.setStackEnabled('research-lab', 'production', false);
    stale.persist();
    expect(new ProjectRegistry(store).get('research-lab')!.enabledStacks).toEqual([]);
    expect(stale.listRegistrations()[0]!.enabledStacks).toEqual([]);
    stale.setStackEnabled('research-lab', 'preview', true);
    expect(registry.get('research-lab')!.enabledStacks).toEqual(['preview']);
  });

  it('refuses corrupt resume intent and leaves the last committed value after a failed write', () => {
    registry.add('research-lab', original);
    registry.setStackEnabled('research-lab', 'production', true);
    const failed = vi.spyOn(store, 'kvSetSync').mockImplementation(() => { throw new Error('disk full'); });
    expect(() => registry.setStackEnabled('research-lab', 'production', false)).toThrow('disk full');
    failed.mockRestore();
    expect(registry.get('research-lab')!.enabledStacks).toEqual(['production']);
    store.kvSetSync('project:research-lab:enabled-stacks', { production: true });
    expect(() => registry.listRegistrations()).toThrow('Corrupt');
  });

  it('keeps the name, workspace, registration time and enabled stacks after reopening SQLite', async () => {
    const project = registry.add('research-lab', original);
    registry.setStackEnabled(project.name, 'production', true);
    registry.persist();
    const workspace = registry.getWorkspaceDir(project.name);
    fs.writeFileSync(path.join(workspace, 'retained.log'), 'history');
    // Another project can already have the same name as the new directory basename.
    const independent = path.join(path.dirname(original), 'independent');
    fs.mkdirSync(independent);
    fs.copyFileSync(path.join(original, 'omnitron.config.mjs'), path.join(independent, 'omnitron.config.mjs'));
    registry.add('production', independent);
    const updated = registry.updatePath(project.name, release);
    expect(updated).toEqual({ ...project, path: release });
    expect(fs.readFileSync(path.join(workspace, 'retained.log'), 'utf8')).toBe('history');
    await store.dispose();
    const reopened = new ProjectRegistry(store);
    expect(reopened.get(project.name)).toEqual(updated);
    expect(reopened.get('production')?.path).toBe(independent);
    expect(reopened.list()).toHaveLength(2);
  });

  it('does not change persisted registration when the new configuration is absent', async () => {
    const before = registry.add('research-lab', original);
    expect(() => registry.updatePath(before.name, path.join(release, 'missing'))).toThrow(/No omnitron.config/);
    await store.dispose();
    expect(new ProjectRegistry(store).get(before.name)).toEqual(before);
  });

  it('can pin an existing symlink registration to its immutable target', () => {
    const current = path.join(path.dirname(original), 'current');
    fs.symlinkSync(release, current, 'dir');
    registry.add('research-lab', current);
    expect(registry.updatePath('research-lab', release).path).toBe(release);
    fs.unlinkSync(current);
    fs.symlinkSync(original, current, 'dir');
    expect(registry.get('research-lab')?.path).toBe(release);
  });

  it('refuses a previous review after a replacement with the same project name', () => {
    registry.add('research-lab', original);
    const before = registry.catalogRevision();
    registry.remove('research-lab', before);
    registry.add('research-lab', release);
    const current = registry.catalogRevision();
    expect(current).not.toBe(before);
    for (const stale of [before, '', null as never]) {
      expect(() => registry.updatePath('research-lab', original, stale)).toThrow('catalogue changed');
      expect(() => registry.remove('research-lab', stale)).toThrow('catalogue changed');
    }
    expect(new ProjectRegistry(store).get('research-lab')?.path).toBe(release);
    expect(registry.updatePath('research-lab', original, current).path).toBe(original);
    expect(() => registry.remove('research-lab', current)).toThrow('catalogue changed');
    registry.remove('research-lab', registry.catalogRevision());
    expect(new ProjectRegistry(store).get('research-lab')).toBeNull();
  });

  it('keeps the review token through both RPCs without purging a rejected registration from the cache', async () => {
    const name = 'research-lab';
    registry.add(name, original);
    const cache = new Map([[name, { config: 'original' }]]);
    const service = Object.assign(Object.create(ProjectService.prototype), {
      registry, logger, configRegistry: cache, daemonStateStore: store,
      stackStates: new Map(), toProjectInfo: (p: unknown) => p, emit: vi.fn(),
    }) as ProjectService;
    const rpc = new ProjectRpcService(service);
    const expectedRevision = registry.catalogRevision();
    const stale = { name, expectedRevision: 'not-current' };
    await expect(rpc.updateProject({ ...stale, path: release })).rejects.toThrow('catalogue changed');
    await expect(rpc.removeProject(stale)).rejects.toThrow('catalogue changed');
    expect(cache.has(name)).toBe(true);
    expect(registry.get(name)?.path).toBe(original);
    expect(await rpc.updateProject({ name, path: release, expectedRevision })).toMatchObject({ name, path: release });
    await expect(rpc.removeProject({ name, expectedRevision })).rejects.toThrow('catalogue changed');
    expect(registry.get(name)?.path).toBe(release);
    await expect(rpc.removeProject({ name, expectedRevision: registry.catalogRevision() })).resolves.toEqual({ success: true });
    expect(registry.get(name)).toBeNull();
  });

  it('holds the catalogue write lock across comparison and mutation, rolling back registration and intent together', () => {
    registry.add('research-lab', original);
    registry.setStackEnabled('research-lab', 'local', true);
    const revision = registry.catalogRevision();
    const drop = vi.spyOn(store, 'kvDeleteSync').mockImplementationOnce(() => {
      expect(store.initSync().inTransaction).toBe(true);
      throw new Error('Commit failed');
    });
    expect(() => registry.remove('research-lab', revision)).toThrow('Commit failed');
    drop.mockRestore();
    expect(registry.catalogRevision()).toBe(revision);
    expect(registry.get('research-lab')?.enabledStacks).toEqual(['local']);
    expect(new ProjectRegistry(store).get('research-lab')?.enabledStacks).toEqual(['local']);
    const other = new ProjectRegistry(store);
    other.updatePath('research-lab', release, revision);
    expect(() => registry.remove('research-lab', revision)).toThrow('changed outside');
    expect(other.get('research-lab')?.path).toBe(release);
  });

  it('rejects moving a running stack, then invalidates the old config after a stopped move', () => {
    registry.add('research-lab', original);
    const stack = { project: 'research-lab', stack: 'production', status: 'running', config: { type: 'local' } };
    const cache = new Map([['research-lab', { config: 'old' }]]);
    const service = Object.assign(Object.create(ProjectService.prototype), {
      registry, logger, configRegistry: cache, daemonStateStore: store,
      stackStates: new Map([['research-lab/production', stack]]),
      toProjectInfo: (p: unknown) => p, emit: vi.fn(),
    }) as ProjectService;
    expect(() => service.updateProject('research-lab', { path: release })).toThrow(/Stop them/);
    expect(registry.get('research-lab')?.path).toBe(original);
    expect(cache.has('research-lab')).toBe(true);
    stack.status = 'stopped';
    expect(service.updateProject('research-lab', { path: release }).name).toBe('research-lab');
    expect(cache.has('research-lab')).toBe(false);
    expect(registry.get('research-lab')?.path).toBe(release);
  });
});
