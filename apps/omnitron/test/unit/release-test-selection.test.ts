import { mkdtemp, mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { releaseCommand } from '@xec-sh/ops/release';
import { expect, it, vi } from 'vitest';

import { readReleaseGraph } from '../../src/release/layout.js';
import { decideStackRelease, type ReleaseManifest } from '../../src/release/manifest.js';
import { isReadableReleaseManifest } from '../../src/release/origin.js';
import { runPackageGates } from '../../src/release/package-gates.js';
import {
  checkGateCoverage, packageGateSelection, prepareReleaseTests, selectedTestBase, validateTestSelection,
} from '../../src/release/test-selection.js';
import { readBuildChecks } from '../../src/shared/release-reading.js';

async function planReleaseTests(input: Parameters<typeof prepareReleaseTests>[0] & { required: readonly string[] }) {
  return (await prepareReleaseTests(input))(input.required);
}

const base = 'a'.repeat(40), head = 'b'.repeat(40);
const catalog = {
  always: ['build', 'schema'],
  tests: { 'unit:web': ['apps/web'], 'unit:api': ['apps/api'], 'integration:api': ['apps/api', 'packages/db'], 'security:billing': ['apps/billing'] },
};
const graph = readReleaseGraph(`---
importers:
  .: {}
---
importers:
  .: {}
  apps/web: {}
  apps/billing: {}
  apps/api:
    devDependencies:
      kit: {version: 'link:../../packages/kit'}
  packages/kit:
    dependencies:
      db: {version: 'link:../db'}
  packages/db:
    optionalDependencies:
      kit: {version: 'link:../kit'}
`);
const sample = {
  catalog, graph, head, base, mode: 'affected' as const, required: ['security:billing'], workspace: '',
  git: async (args: string[]) => args.includes('diff') ? 'M\0apps/web/component.tsx\0' : '',
};

function peerGraph(version: string, snapshots: Record<string, unknown>) {
  return readReleaseGraph(JSON.stringify({
    importers: {
      '.': {}, 'apps/web': { dependencies: { component: { version } } }, 'apps/api': {}, 'apps/billing': {},
      'packages/db': {}, 'packages/lib': {}, 'packages/lib(old)': {},
    }, snapshots,
  }));
}

it.each([
  ['1.0.0(kit@link:packages/lib)', {}],
  ['1.0.0(component@2.0.0(kit@file:packages/lib))', {}],
  ['1.0.0', { 'component@1.0.0(kit@link:packages/lib)': {} }],
  ['1.0.0', { 'component@1.0.0': { dependencies: { kit: 'link:packages/lib' } } }],
  ['1.0.0', { 'component@1.0.0': { optionalDependencies: { kit: 'file:packages/lib' } } }],
] as const)('treats embedded workspace edges as global scope: %s %j', async (version, snapshots) => {
  const peer = peerGraph(version, snapshots);
  const plan = await planReleaseTests({ ...sample, graph: peer, git: async () => 'M\0packages/lib/input.ts\0' });
  expect(plan.changedPackages).toEqual(['.', 'packages/lib']);
  expect(plan.omitted).toEqual([]);
});

it('does not silently strip parentheses from a real workspace directory', async () => {
  for (const version of ['file:packages/lib(old)', 'file:./packages/lib(old)(peer@1.0.0)']) {
    const plan = await planReleaseTests({ ...sample, graph: peerGraph(version, {}), git: async () => 'M\0packages/lib(old)/input.ts\0' });
    expect(plan.changedPackages).toEqual(['.', 'packages/lib(old)']);
    expect(plan.omitted).toEqual([]);
  }
});

it('keeps vendored archives with nested peers selective until the archive or lock changes', async () => {
  const version = 'file:vendor/widget.tgz(core@file:vendor/core.tgz(ui@file:vendor/ui.tgz))';
  const peer = peerGraph(version, { ['component@' + version]: { dependencies: { core: 'file:vendor/core.tgz(ui@file:vendor/ui.tgz)' } } });
  expect((await planReleaseTests({ ...sample, graph: peer })).omitted).toEqual(['unit:api', 'integration:api']);
  for (const file of ['apps/web/vendor/ui.tgz', 'pnpm-lock.yaml']) {
    const plan = await planReleaseTests({ ...sample, graph: peer, git: async () => 'M\0' + file + '\0' });
    expect(plan.changedPackages).toEqual(['.']);
    expect(plan.omitted).toEqual([]);
  }
});

it('follows injected pnpm directory dependencies rooted at the lockfile', async () => {
  const injected = readReleaseGraph(`importers:
  .: {}
  apps/web:
    dependencies:
      kit: { version: 'file:packages/kit(peer@1.0.0)' }
  apps/api: {}
  apps/billing: {}
  packages/kit: {}
  packages/db: {}`);
  const plan = await planReleaseTests({ ...sample, graph: injected, git: async () => 'M\0packages/kit/src/main.ts\0' });
  expect(plan.selected).toEqual(['build', 'schema', 'unit:web', 'security:billing']);
});

it('keeps required and non-test checks in none mode, preserving package order and recording only executed outcomes', async () => {
  const git = vi.fn();
  const plan = await planReleaseTests({ ...sample, git, mode: 'none', base: undefined });
  expect(git).not.toHaveBeenCalled();
  expect(plan).toEqual({ mode: 'none', selected: ['build', 'schema', 'security:billing'],
    omitted: ['unit:web', 'unit:api', 'integration:api'] });
  const names = ['schema', 'unit:api', 'build', 'integration:api', 'unit:web', 'security:billing'];
  const run = vi.fn(async () => ({ code: 0, timedOut: false }));
  const gates = await runPackageGates(packageGateSelection(names, plan), run);
  expect(run).toHaveBeenCalledTimes(3);
  expect(gates.map(g => g.name)).toEqual(['schema', 'build', 'security:billing']);
  expect(() => packageGateSelection(names.slice(1), plan)).toThrow(/same gates/);
  const manifest = { id: 'sample', project: { repo: '/project', commit: head }, omni: { repo: '/platform', commit: base },
    artifacts: [], builtWith: { omnitron: '1.0.0', packages: [] }, testPlan: plan, gates } as unknown as ReleaseManifest;
  expect(isReadableReleaseManifest(manifest)).toBe(true);
  expect(isReadableReleaseManifest({ ...manifest, gates: gates.slice(1) })).toBe(false);
  expect(isReadableReleaseManifest({ ...manifest, testPlan: { ...plan, omitted: ['schema'] } })).toBe(false);
  expect(decideStackRelease(manifest, { mode: 'required', requiredGates: ['security:billing'] }, []).action).toBe('promote');
  expect(decideStackRelease(manifest, { mode: 'required', requiredGates: ['unit:web'] }, []).action).toBe('refuse');
});

it('uses an exact Git diff across a subdirectory and follows reverse transitive links, cycles and both sides of a move', async () => {
  const root = await mkdtemp(join(tmpdir(), 'release-scope-'));
  const git = (args: string[]) => releaseCommand(root, 'git', args);
  const save = async () => {
    await git(['add', '-A']);
    await git(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'revision']);
    return git(['rev-parse', 'HEAD']);
  };
  try {
    await git(['init', '-q']);
    const file = join(root, 'workspace/apps/web/component\nfile');
    await mkdir(join(root, 'workspace/apps/web'), { recursive: true });
    await mkdir(join(root, 'workspace/packages/db'), { recursive: true });
    await writeFile(file, 'old');
    const before = await save();
    await writeFile(file, 'new');
    const after = await save();
    const plan = await planReleaseTests({ ...sample, workspace: 'workspace', git, base: before, head: after });
    expect(plan).toEqual({ mode: 'affected', base: before, changedPackages: ['apps/web'],
      selected: ['build', 'schema', 'unit:web', 'security:billing'], omitted: ['unit:api', 'integration:api'] });
    await rename(file, join(root, 'workspace/packages/db/moved'));
    const moved = await save();
    const scope = await planReleaseTests({ ...sample, workspace: 'workspace', git, base: after, head: moved });
    expect(scope.changedPackages).toEqual(['apps/web', 'packages/db']);
    expect(scope.omitted).toEqual([]);
    await writeFile(join(root, 'workspace/pnpm-lock.yaml'), 'different');
    const global = await save();
    expect((await planReleaseTests({ ...sample, git, workspace: 'workspace', base: moved, head: global })).omitted).toEqual([]);
    await expect(planReleaseTests({ ...sample, git, base: global, head: before })).rejects.toThrow(/ancestor/);
  } finally { await rm(root, { recursive: true, force: true }); }
}, 30_000);

it('refuses empty plans, undeclared mandatory checks, incomplete diffs and unknown workspace dependencies', async () => {
  await expect(planReleaseTests({ ...sample, catalog: undefined })).rejects.toThrow(/testSelection/);
  await expect(planReleaseTests({ ...sample, catalog: { ...catalog, always: ['unit:web'] } })).rejects.toThrow(/distinct/);
  await expect(planReleaseTests({ ...sample, required: ['typo'] })).rejects.toThrow(/Required gates/);
  await expect(planReleaseTests({ ...sample, catalog: { always: [], tests: catalog.tests }, required: [], mode: 'none' })).rejects.toThrow(/no gates/);
  await expect(planReleaseTests({ ...sample, git: async () => 'M\0truncated' })).rejects.toThrow(/Incomplete/);
  await expect(planReleaseTests({ ...sample, git: async () => 'M\0/absolute\0' })).rejects.toThrow(/Incomplete/);
  await expect(planReleaseTests({ ...sample, graph: { ...graph, links: [{ importer: 'apps/api', name: 'kit', rel: '../../../other' }] } })).rejects.toThrow(/outside/);
  await expect(planReleaseTests({ ...sample, base: undefined })).rejects.toThrow(/test-base/);
  await expect(planReleaseTests({ ...sample, catalog: { always: ['build'], tests: { smoke: ['typo'] } } })).rejects.toThrow(/importers/);
});

it('never equates missing, duplicate or unrelated outcomes with the selected checks', async () => {
  const plan = await planReleaseTests(sample);
  const only = [{ name: 'build', status: 'passed' as const }];
  const gates = checkGateCoverage(only, plan);
  expect(readBuildChecks({ gates }).exitCode).not.toBe(0);
  expect(gates.filter(g => g.status === 'not-run').map(g => g.name)).toEqual(['schema', 'unit:web', 'security:billing']);
  expect(() => checkGateCoverage([...only, ...only], plan)).toThrow(/duplicate/);
  expect(() => checkGateCoverage([{ name: 'unit:api', status: 'passed' }], plan)).toThrow(/unselected/);
});

it('pins the base to a verified manifest, rejecting absent or conflicting receipts', async () => {
  const selection = { id: 'prod', manifestSha256: 'd'.repeat(64) };
  const read = vi.fn(() => ({ ...selection, manifest: { id: 'prod', project: { commit: base } } as ReleaseManifest }));
  await expect(selectedTestBase(undefined, read)).rejects.toThrow(/verified selected release/);
  expect(read).not.toHaveBeenCalled();
  await expect(selectedTestBase(selection, read)).resolves.toBe(base);
  const root = { ...selection, manifest: { id: 'prod', project: { commit: base, directory: '', workspace: '' } } as ReleaseManifest };
  await expect(selectedTestBase(selection, () => root)).resolves.toBe(base);
  await expect(selectedTestBase(selection, () => ({ ...root, manifest: { ...root.manifest,
    project: { ...root.manifest.project, workspace: 'nested' } } }))).rejects.toThrow(/registered project directory/);
  await expect(selectedTestBase({ ...selection, manifestSha256: 'e'.repeat(64) }, read)).rejects.toThrow(/verified selected release/);
});

it.each([{ tests: 'some' }, { tests: 'none', testBase: base }, { testBase: base }, { tests: 'affected', testBase: '--HEAD' },
  { tests: 'all', skipGates: true }, { tests: null }])('rejects invalid selection %j', input => {
  expect(() => validateTestSelection(input as never)).toThrow();
});
