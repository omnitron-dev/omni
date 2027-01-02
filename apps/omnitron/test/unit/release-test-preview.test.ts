import 'reflect-metadata';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createNullLogger } from '@omnitron-dev/titan/module/logger';
import { releaseCommand } from '@xec-sh/ops/release';
import { expect, it } from 'vitest';
import type { ReleaseManifest } from '../../src/release/manifest.js';
import { previewReleaseTests } from '../../src/release/test-preview.js';
import { selectedTestBase } from '../../src/release/test-selection.js';
import { ReleaseRpcService } from '../../src/services/release.rpc-service.js';
import { ProjectService } from '../../src/services/project.service.js';
import { remoteReleaseSourceKey } from '../../src/release/remote-source.js';

it.each(['sha1', 'sha256'])('previews the committed %s workspace without loading code, installing, or deepening a shallow checkout', async format => {
  const root = await mkdtemp(join(tmpdir(), 'preview-'));
  const repo = join(root, 'project'), workspace = join(repo, 'workspace');
  const app = join(workspace, 'apps', 'web');
  const git = (...args: string[]) => releaseCommand(repo, 'git', args);
  const commit = async (data: string) => {
    await writeFile(join(app, 'source.ts'), data);
    await git('add', '-A');
    await git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'revision');
    return git('rev-parse', 'HEAD');
  };
  try {
    await mkdir(app, { recursive: true });
    await git('init', '-q', '--object-format=' + format);
    await writeFile(join(workspace, 'pnpm-lock.yaml'), 'importers:\n  .: {}\n  apps/web: {}\n  apps/api: {}\n  apps/storage: {}\n');
    const testSelection = { always: ['build'], tests: { web: ['apps/web'], api: ['apps/api'], storage: ['apps/storage'] } };
    await writeFile(join(workspace, 'package.json'), JSON.stringify({ omnitron: { release: { testSelection } } }));
    await mkdir(join(workspace, 'scripts'));
    const trap = "throw new Error('No executable configuration or runner should be used')";
    await writeFile(join(workspace, 'scripts/gates.mjs'), trap);
    await writeFile(join(app, 'omnitron.config.ts'), trap);
    const overrides = join(app, 'omnitron.stacks.json');
    await writeFile(overrides, JSON.stringify({
      stage: { release: { requiredGates: ['api'] } },
      imported: { release: { requiredProducerGates: ['unit:producer', 'build'] } },
      invalid: { release: { requiredProducerGates: ['build', 'build'] } },
    }));
    const base = await commit('before'), head = await commit('after');
    const receipt = { id: 'stage', manifestSha256: 'c'.repeat(64) };
    const registered = { directory: 'workspace/apps/web', workspace: 'workspace' };
    const read = (location: { directory?: string; workspace?: string }) => () => ({ ...receipt,
      manifest: { id: receipt.id, project: { commit: base, ...location } } as ReleaseManifest });
    await expect(selectedTestBase(receipt, read(registered), app)).resolves.toBe(base);
    await expect(selectedTestBase(receipt, read({ directory: 'workspace' }), workspace)).resolves.toBe(base);
    await expect(selectedTestBase(receipt, read(registered))).rejects.toThrow(/registered project directory/);
    await expect(selectedTestBase(receipt, read(registered), workspace)).rejects.toThrow(/another project directory/);
    await expect(selectedTestBase(receipt, read({}), app)).rejects.toThrow(/another project directory/);
    await expect(selectedTestBase(receipt, read({ ...registered, workspace: '' }), app)).rejects.toThrow(/another workspace/);
    await writeFile(overrides, '{bad');
    await writeFile(join(workspace, 'package.json'), '{}');
    const dirty = await git('status', '--porcelain');
    const options = { tests: 'affected' as const, forStack: 'stage', testBase: base };
    if (format === 'sha256') {
      await expect(previewReleaseTests(app, { ...options, projectCommit: head.slice(0, 40) })).rejects.toThrow(/exact full project commit/);
      await expect(previewReleaseTests(app, { ...options, testBase: base.slice(0, 40) })).rejects.toThrow(/full Git SHA/);
    }
    const full = await previewReleaseTests(app, options);
    expect(full).toEqual({ projectCommit: head, shallow: false, workspace: 'workspace', stackPolicy: 'declared',
      testPlan: { mode: 'affected', base, changedPackages: ['apps/web'], selected: ['build', 'web', 'api'], omitted: ['storage'] } });

    // The retained release may never have existed in the default controller store.
    const id = 'previous-deadbeef', storeRoot = join(root, 'external');
    const raw = JSON.stringify({ id, project: { repo: 'https://example.invalid/site.git', commit: base, ...registered },
      omni: { repo: 'https://example.invalid/platform.git', commit: 'b'.repeat(40) },
      builtWith: { omnitron: 'fixture', packages: [] }, gates: [{ name: 'build', status: 'passed' }], artifacts: [] });
    const manifestSha256 = createHash('sha256').update(raw).digest('hex');
    const selectedRelease = { id, manifestSha256 }, selected = { release: id, manifestSha256, nodeId: 'node', pin: 'pin', prepared: '1'.repeat(64) };
    const saved = { release: id, registration: 'registration', recipient: selected.pin, input: { storeRoot, nodeId: 'node', manifestSha256 } };
    const scope = { project: 'site', stack: 'stage' };
    const store = {
      selectProjectsSync: () => [],
      kvGetSync: (key: string) => key === remoteReleaseSourceKey('site', 'stage', selected.prepared) ? saved : null,
    };
    const projects = new ProjectService(createNullLogger(), {} as never, store as never);
    Object.assign(projects, {
      resolveProjectStack: async () => scope,
      getStack: () => ({ selectedRelease, type: 'remote' }),
      projectConfigurations: () => [{ name: scope.project, path: app }],
      placement: () => ({ registration: 'registration', selected }),
    });
    let shadow = false;
    const rpc = new ReleaseRpcService({ testBaseline: () => shadow
      ? { id, manifest: { id, project: { commit: head, ...registered } }, manifestSha256: '0'.repeat(64) }
      : { id, manifest: null, manifestSha256: null } } as never, undefined, projects);
    const implicit = { project: scope.project, forStack: scope.stack, tests: 'affected' as const };
    const file = join(storeRoot, id, 'manifest.json');
    await mkdir(join(storeRoot, id), { recursive: true });
    await writeFile(file, raw);
    await expect(rpc.previewTests(implicit)).resolves.toEqual({ ...full, baseRelease: selectedRelease });
    shadow = true;
    await expect(rpc.previewTests(implicit)).resolves.toEqual({ ...full, baseRelease: selectedRelease });
    selected.manifestSha256 = '5'.repeat(64);
    await expect(rpc.previewTests(implicit)).rejects.toThrow(/selection changed/);
    selected.manifestSha256 = manifestSha256;
    for (const field of ['registration', 'recipient', 'release'] as const) {
      const was = saved[field];
      saved[field] = 'other';
      await expect(rpc.previewTests(implicit)).rejects.toThrow(/source|selection/);
      saved[field] = was;
    }
    await writeFile(file, raw.replace(base, head));
    await expect(rpc.previewTests(implicit)).rejects.toThrow(/test-base/);
    await rm(file);
    await expect(rpc.previewTests(implicit)).rejects.toThrow(/test-base/);
    await expect(rpc.previewTests({ ...implicit, testBase: base })).resolves.toEqual(full);
    expect(await previewReleaseTests(app, { tests: 'none', projectCommit: base, forStack: 'stage' }))
      .toMatchObject({ projectCommit: base, testPlan: { selected: ['build', 'api'], omitted: ['web', 'storage'] } });
    expect(await previewReleaseTests(app)).toMatchObject({ stackPolicy: 'unscoped',
      testPlan: { mode: 'none', selected: ['build'], omitted: ['web', 'api', 'storage'] } });
    expect(await previewReleaseTests(app, { tests: 'all' })).toMatchObject({ testPlan: { mode: 'all', omitted: [] } });
    expect(await previewReleaseTests(app, { tests: 'none', forStack: 'imported' })).toMatchObject({
      requiredProducerGates: ['unit:producer', 'build'], testPlan: { selected: ['build'], omitted: ['web', 'api', 'storage'] },
    });
    await expect(previewReleaseTests(app, { forStack: 'invalid' })).rejects.toThrow(/requiredProducerGates/);
    await expect(previewReleaseTests(app, { projectCommit: '--HEAD' })).rejects.toThrow(/full project SHA/);
    expect(await git('status', '--porcelain')).toBe(dirty);

    const clone = join(root, 'shallow'), directory = join(clone, 'workspace/apps/web');
    await git('clone', '--no-local', '--depth=1', '--quiet', '--', repo, clone);
    await expect(selectedTestBase(receipt, read(registered), directory)).rejects.toThrow(/local Git history/);
    await expect(previewReleaseTests(directory, options)).rejects.toThrow(/connecting history.*shallow/);
    expect(await releaseCommand(clone, 'git', ['rev-list', '--count', 'HEAD'])).toBe('1');
    expect(await previewReleaseTests(directory, { tests: 'none', forStack: 'dynamic' }))
      .toMatchObject({ shallow: true, stackPolicy: 'deferred', testPlan: { selected: ['build'] } });
    await releaseCommand(clone, 'git', ['fetch', '--quiet', '--deepen=1', 'origin']);
    await expect(selectedTestBase(receipt, read(registered), directory)).resolves.toBe(base);
    expect((await previewReleaseTests(directory, options)).testPlan).toEqual(full.testPlan);

    await writeFile(join(workspace, 'package.json'), '{}');
    await writeFile(overrides, '{}');
    await commit('legacy script');
    await expect(previewReleaseTests(app)).rejects.toThrow(/testSelection/);
    await expect(previewReleaseTests(app, { tests: 'all' })).rejects.toThrow(/full build can still run/);

    await rm(join(workspace, 'scripts/gates.mjs'));
    const gates = ['build', 'storage', 'api', 'web'];
    const scripts = Object.fromEntries(gates.map(name => [name, 'exit 1']));
    await writeFile(join(workspace, 'package.json'), JSON.stringify({ scripts, omnitron: { release: { gates, testSelection } } }));
    await writeFile(overrides, '{}');
    await commit('package scripts');
    expect((await previewReleaseTests(app)).testPlan.selected).toEqual(['build']);
    expect((await previewReleaseTests(app, { tests: 'all' })).testPlan.selected).toEqual(gates);
    expect((await previewReleaseTests(app, { tests: 'affected', testBase: head })).testPlan.selected).toEqual(gates);
    await writeFile(overrides, JSON.stringify({ stage: { release: { requiredGates: ['absent'] } } }));
    await commit('incomplete catalog');
    await expect(previewReleaseTests(app, { forStack: 'stage' })).rejects.toThrow(/missing.*absent/);
  } finally { await rm(root, { recursive: true, force: true }); }
}, 30_000);
