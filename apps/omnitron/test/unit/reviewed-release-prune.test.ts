import 'reflect-metadata';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isReleaseId } from '../../src/shared/release-reading.js';
import { isReleaseId as loadReleaseId } from '../../src/release/load.js';

const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'reviewed-release-prune-')));
const root = path.join(home, 'releases');
afterAll(() => fs.rmSync(home, { recursive: true, force: true }));

afterEach(() => { vi.unstubAllEnvs(); });

const { ReleaseService } = await import('../../src/services/release.service.js');
const { ReleaseRpcService } = await import('../../src/services/release.rpc-service.js');
const release = (minute: number, name = 'shop') => `${name}-20261225120${minute}-aaaaaaaa-bbbbbbbb`;
const project = 'shop';
const old = release(0), active = release(1), backup = release(2), latest = release(3);
const other = release(0, 'shop-cart');
const initial = [old, active, backup, latest, other, 'shop'];
const inventory = () => fs.readdirSync(root).sort();

function write(id: string, builtBy = 'alice') {
  const dir = path.join(root, id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({
    id,
    project: { repo: 'gitlab', commit: 'a'.repeat(40) },
    omni: { repo: 'github', commit: 'b'.repeat(40) },
    artifacts: [],
    gates: [{ name: 'build', status: 'passed' }],
    builtWith: { omnitron: '0.2.0', packages: [] },
    builtAt: '2026-12-25T12:00:00.000Z', builtBy,
  }));
}

beforeEach(() => {
  vi.stubEnv('OMNITRON_RELEASES_DIR', root);
  fs.rmSync(root, { recursive: true, force: true });
  for (const id of initial) write(id);
});

function fixture() {
  const releases = new ReleaseService({} as never);
  expect(releases.root()).toBe(root);
  const audit = { available: true, latestPerResource: async () => [], record: vi.fn() };
  const stack = {
    name: 'live', selectedRelease: { id: active, manifestSha256: '1'.repeat(64) },
    deploymentOperation: { release: active, rollbackRelease: backup, review: '2'.repeat(64) },
    apps: [{ name: 'api', release: { state: 'confirmed', releaseId: other, consumer: { releaseId: active } } }],
  };
  const projects = {
    listProjectRegistrations: () => [{ name: 'alias' }],
    getLoadedConfig: vi.fn((): object | null => ({})),
    listStacks: () => [stack],
  };
  const rpc = new ReleaseRpcService(releases, audit as never, projects as never);
  return { rpc, audit, stack, projects, releases };
}

describe('reviewed release pruning on an isolated controller', () => {
  it('shares one release ID check with the qualified-pair reader', () => {
    expect(loadReleaseId).toBe(isReleaseId);
    expect(isReleaseId('a'.repeat(255))).toBe(true);
    for (const id of ['a'.repeat(256), 'a..b', '.hidden', 'folder/id', '', undefined, null]) {
      expect(isReleaseId(id)).toBe(false);
    }
  });

  it('keeps the exact project boundary, current release, rollback and newest release on apply', async () => {
    const { rpc, audit } = fixture();
    const preview = await rpc.prune({ project, keep: 1 });
    expect(preview).toMatchObject({
      project, keep: 1, applied: false, review: expect.stringMatching(/^[0-9a-f]{64}$/),
      doomed: [{ id: old }], removed: [], protectedByDeployment: [active, backup], spared: [backup, active],
    });
    expect(inventory()).toEqual([...initial].sort());
    const request = { project, keep: 1, review: preview.review };
    expect(await rpc.prune(request)).toEqual({ ...preview, applied: true, removed: [old] });
    expect(inventory()).toEqual(initial.filter(id => id !== old).sort());
    await expect(rpc.prune(request)).rejects.toThrow(/Review the current plan/);
    expect(audit.record).toHaveBeenCalledTimes(1);
  });

  it('rejects a switch of scope, count or additional protection even when the removal set matches', async () => {
    const { rpc } = fixture();
    const { review } = await rpc.prune({ project, keep: 1 });
    for (const changed of [{}, { project: 'shop-cart' }, { project, keep: 2 }, { project, protect: [latest] }]) {
      await expect(rpc.prune({ keep: 1, review, ...changed })).rejects.toThrow(/Review the current plan/);
    }
    expect(inventory()).toEqual([...initial].sort());
  });

  it('binds the roles of the active and rollback releases, not just their union', async () => {
    const { rpc, stack } = fixture();
    const { review } = await rpc.prune({ project, keep: 1 });
    stack.deploymentOperation.release = backup;
    stack.deploymentOperation.rollbackRelease = active;
    await expect(rpc.prune({ project, keep: 1, review })).rejects.toThrow(/Review the current plan/);
    expect(inventory()).toEqual([...initial].sort());
  });

  it('retains live producers across project boundaries in a global review', async () => {
    const { rpc } = fixture();
    expect(await rpc.prune({ keep: 0 })).toMatchObject({
      project: null, applied: false, protectedByDeployment: [active, backup, other].sort(),
    });
  });

  it('retains unconfirmed directories in a project even when their names match', async () => {
    const { rpc } = fixture();
    fs.renameSync(path.join(root, old, 'manifest.json'), path.join(root, latest, 'foreign.json'));
    const file = path.join(root, latest, 'manifest.json');
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('a'.repeat(40), 'f'.repeat(40)));
    const plan = await rpc.prune({ project, keep: 0 });
    expect(plan.doomed).toEqual([]);
    expect(plan.spared).toEqual(expect.arrayContaining([old, latest]));
    expect(inventory()).toEqual([...initial].sort());
  });

  it('cannot reuse a review after replacement with the same ID and identical manifest', async () => {
    const { rpc } = fixture();
    const { review } = await rpc.prune({ project, keep: 1 });
    fs.renameSync(path.join(root, old), path.join(home, 'replaced'));
    write(old);
    await expect(rpc.prune({ project, keep: 1, review })).rejects.toThrow(/Review the current plan/);
    expect(inventory()).toEqual([...initial].sort());
  });

  it('rejects malformed requests without widening their scope', async () => {
    const { rpc } = fixture();
    for (const request of [{ project: '' }, { project: null }, { project: '../shop' }, { project, protect: [other] },
      { project, review: '' }, { project, review: null }, { project, keep: -1 }, { project, keep: null }]) {
      await expect(rpc.prune(request as never)).rejects.toThrow(/Invalid release/);
    }
    expect(inventory()).toEqual([...initial].sort());
  });

  it('rejects a changed manifest of the same byte length and a new release', async () => {
    const { rpc } = fixture();
    const { review } = await rpc.prune({ project, keep: 1 });
    write(old, 'carol');
    await expect(rpc.prune({ project, keep: 1, review })).rejects.toThrow(/Review the current plan/);
    const refreshed = await rpc.prune({ project, keep: 1 });
    write(release(4));
    await expect(rpc.prune({ project, keep: 1, review: refreshed.review })).rejects.toThrow(/Review the current plan/);
    expect(inventory()).toEqual([...initial, release(4)].sort());
  });

  it('cannot spend a preview across a live build or unreadable selection', async () => {
    const { rpc, releases, projects } = fixture();
    const { review } = await rpc.prune({ project, keep: 1 });
    const records = (releases as unknown as { records: Map<string, unknown> }).records;
    records.set('build', { state: 'running', releaseId: old });
    await expect(rpc.prune({ project, keep: 1, review })).rejects.toThrow(/Review the current plan/);
    expect((await rpc.prune({ project, keep: 1 })).spared).toContain(old);
    records.delete('build');
    projects.getLoadedConfig.mockReturnValue(null);
    await expect(rpc.prune({ project, keep: 1, review })).rejects.toThrow(/Cannot verify release selections/);
    expect(inventory()).toEqual([...initial].sort());
  });
});
