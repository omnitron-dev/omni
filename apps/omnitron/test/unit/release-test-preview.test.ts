import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { releaseCommand } from '@xec-sh/ops/release';
import { expect, it } from 'vitest';
import type { ReleaseManifest } from '../../src/release/manifest.js';
import { previewReleaseTests } from '../../src/release/test-preview.js';
import { selectedTestBase } from '../../src/release/test-selection.js';

it('previews the committed workspace without loading code, installing, or deepening a shallow checkout', async () => {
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
    await git('init', '-q');
    await writeFile(join(workspace, 'pnpm-lock.yaml'), 'importers:\n  .: {}\n  apps/web: {}\n  apps/api: {}\n  apps/storage: {}\n');
    const testSelection = { always: ['build'], tests: { web: ['apps/web'], api: ['apps/api'], storage: ['apps/storage'] } };
    await writeFile(join(workspace, 'package.json'), JSON.stringify({ omnitron: { release: { testSelection } } }));
    await mkdir(join(workspace, 'scripts'));
    const trap = "throw new Error('No executable configuration or runner should be used')";
    await writeFile(join(workspace, 'scripts/gates.mjs'), trap);
    await writeFile(join(app, 'omnitron.config.ts'), trap);
    const overrides = join(app, 'omnitron.stacks.json');
    await writeFile(overrides, JSON.stringify({ stage: { release: { requiredGates: ['api'] } } }));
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
    const full = await previewReleaseTests(app, options);
    expect(full).toEqual({ projectCommit: head, shallow: false, workspace: 'workspace', stackPolicy: 'declared',
      testPlan: { mode: 'affected', base, changedPackages: ['apps/web'], selected: ['build', 'web', 'api'], omitted: ['storage'] } });
    expect(await previewReleaseTests(app, { tests: 'none', projectCommit: base, forStack: 'stage' }))
      .toMatchObject({ projectCommit: base, testPlan: { selected: ['build', 'api'], omitted: ['web', 'storage'] } });
    expect(await previewReleaseTests(app)).toMatchObject({ stackPolicy: 'unscoped', testPlan: { mode: 'all', omitted: [] } });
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
    await expect(previewReleaseTests(app)).rejects.toThrow(/full build can still run/);

    await rm(join(workspace, 'scripts/gates.mjs'));
    const gates = ['build', 'storage', 'api', 'web'];
    const scripts = Object.fromEntries(gates.map(name => [name, 'exit 1']));
    await writeFile(join(workspace, 'package.json'), JSON.stringify({ scripts, omnitron: { release: { gates, testSelection } } }));
    await writeFile(overrides, '{}');
    await commit('package scripts');
    expect((await previewReleaseTests(app)).testPlan.selected).toEqual(gates);
    expect((await previewReleaseTests(app, { tests: 'affected', testBase: head })).testPlan.selected).toEqual(gates);
    await writeFile(overrides, JSON.stringify({ stage: { release: { requiredGates: ['absent'] } } }));
    await commit('incomplete catalog');
    await expect(previewReleaseTests(app, { forStack: 'stage' })).rejects.toThrow(/missing.*absent/);
  } finally { await rm(root, { recursive: true, force: true }); }
}, 30_000);
