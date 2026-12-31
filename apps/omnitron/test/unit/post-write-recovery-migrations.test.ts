import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { defineEcosystem } from '../../src/config/define-ecosystem.js';
import type { ReleaseManifest } from '../../src/release/manifest.js';
import { releaseMigrationSources } from '../../src/release/migrations.js';
import { planApplicationChange, verifyApplicationPlan, verifyDeploymentMigrations, verifyPostWriteRecoveryMigrations,
  type RemoteDeploymentOperation } from '../../src/project/remote-release-deployment.js';

const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'omni-recovery-source-')));
afterAll(() => fs.rmSync(temp, { recursive: true, force: true }));
const name = '@omnitron-dev/omnitron';
const apply = (root: string, ...args: string[]) => execFileSync('git', ['-C', root, '-c', 'user.name=Test',
  '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgSign=false', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

async function release(version: string, additions: string[], edit?: (files: Record<string, string>) => void, names = ['main']) {
  const root = fs.mkdtempSync(path.join(temp, 'release-'));
  const file = 'vendor/core-' + version + '.tgz', locator = 'file:' + file, bytes = 'archive ' + version;
  const integrity = 'sha512-' + createHash('sha512').update(bytes).digest('base64');
  const commit = (version === '1.0.0' ? '1' : '2').repeat(40);
  const files: Record<string, string> = {
    [file]: bytes,
    'vendor/framework-manifest.json': JSON.stringify([{ name, filename: path.basename(file), version, integrity,
      sha256: createHash('sha256').update(bytes).digest('hex'), sourceRevision: commit, sourceDirty: false, dependencies: {} }]),
    'package.json': '{}',
    'apps/main/package.json': JSON.stringify({ name: 'app', dependencies: { [name]: 'file:../../' + file } }),
    'apps/main/migrations/218.sql': 'SELECT 218',
    'apps/main/migration.ts': 'export const apply = () => {}',
    'apps/main/main.ts': 'export const award = 2',
    'pnpm-workspace.yaml': JSON.stringify({ overrides: { [name]: locator } }),
    'pnpm-lock.yaml': JSON.stringify({ lockfileVersion: '9.0',
      overrides: { [name]: locator }, importers: { 'apps/main': { dependencies: { [name]: { specifier: 'file:../../' + file, version: locator } } } },
      packages: { [name + '@' + locator]: { version, resolution: { integrity, tarball: locator } }, 'other@1': { version: '1' } },
      snapshots: { [name + '@' + locator]: {}, 'other@1': {} } }),
  };
  for (const add of additions) files['apps/main/migrations/' + add + '.sql'] = 'SELECT ' + add;
  for (const app of names.slice(1)) files['apps/' + app + '/package.json'] = JSON.stringify({ name: app });
  edit?.(files);
  for (const [p, contents] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, p)), { recursive: true });
    fs.writeFileSync(path.join(root, p), contents);
  }
  apply(root, 'init', '-q'); apply(root, 'add', '.'); apply(root, 'commit', '-qm', 'release');
  const head = apply(root, 'rev-parse', 'HEAD');
  const inventory = await releaseMigrationSources(root, head, names.map(app => 'apps/' + app), [{ directory: 'apps/main', mode: 'script',
    source: 'migration.ts', release: 'dist/migration.js', releaseSha256: 'f'.repeat(64) }]);
  const manifest: ReleaseManifest = {
    id: 'release-' + head, project: { repo: 'project', commit: head }, omni: { repo: 'sdk', commit, reproduced: {
      tree: commit, packages: [{ name, version, file, integrity }] } },
    artifacts: names.map((app, i) => ({ app, version: '1.0.0', bytes: 10, sha256: String(i + 1).repeat(64), packageSource: inventory.packages.get('apps/' + app)! })),
    migrations: inventory.migrations, builtWith: { omnitron: '1.0.0', packages: [] }, builtBy: 'builder', builtAt: new Date(0).toISOString(), gates: [],
  };
  return { root, manifest };
}

const additions = ['219', '220'];
describe('preserved application expansion', () => {
  const current = ['api', 'jobs', 'main', 'web'], next = [...current, 'worker'];
  const change = { add: 'worker' }, review = 'a'.repeat(64);
  const plan = planApplicationChange(change, current, next);
  const parent = { review: { digest: review, applicationPlan: plan } } as RemoteDeploymentOperation;
  const source = async (names: string[], additions: string[] = []) => {
    const { manifest, root } = await release('1.0.0', additions, undefined, ['main', ...names.filter(n => n !== 'main')]);
    return { admitted: { manifest, files: [...manifest.artifacts] }, opened: {
      sourceRoot: root, config: defineEcosystem({ apps: names.map(name => ({ name })) }),
      stackConfig: { type: 'remote' as const, apps: [...names], nodes: [{ host: 'receiver', role: 'app' as const }] },
    } };
  };
  it('proves 4 → 5 and its original 5 → 4 inverse without broadening the migration paths', async () => {
    const [a, b] = await Promise.all([source(current), source(next)]);
    expect(plan).toEqual({ change, application: 'worker', current, next, rollback: current });
    const back = planApplicationChange({ returnOf: review }, next, current, parent);
    expect(back).toMatchObject({ current: next, next: current, rollback: next });
    await verifyApplicationPlan(a, b, plan, a.opened.sourceRoot);
    await verifyApplicationPlan(b, a, back, a.opened.sourceRoot);
    const first = { root: a.opened.sourceRoot, manifest: a.admitted.manifest };
    const second = { root: b.opened.sourceRoot, manifest: b.admitted.manifest };
    await expect(verifyDeploymentMigrations(first, second, next)).rejects.toThrow('membership');
    await expect(verifyPostWriteRecoveryMigrations(first, second, first, next)).rejects.toThrow('provenance');
  });
  it('refuses a wrong parent, unrelated removal, substitution, duplicate or incomplete inverse', () => {
    expect(() => planApplicationChange({ returnOf: 'b'.repeat(64) }, next, current, parent)).toThrow('original');
    expect(() => planApplicationChange({ returnOf: review }, next, next.slice(1), parent)).toThrow('original');
    for (const list of [current, next.slice(1), [...next, 'other'], [...next, 'worker']])
      expect(() => planApplicationChange(change, current, list)).toThrow('one explicitly named');
  });
  it('requires an explicit plan at placement and rechecks both the receiver and the stopped source', async () => {
    const { ProjectService } = await import('../../src/services/project.service.js');
    const [a, b] = await Promise.all([source(current), source(next)]);
    const scope = { project: 'sample', stack: 'prod' }, runtime = { project: 'sample', stack: 'deployed' };
    const placement = { activated: true, selected: { manifestSha256: '1'.repeat(64) } };
    const controller = Object.assign(Object.create(ProjectService.prototype), {
      registeredRemoteScope: () => ({ registration: { path: a.opened.sourceRoot } }),
      selectedReturnSource: () => a,
      callStackTarget: () => ({ protocol: 1, origin: scope, runtime, mode: 'reconcile' }),
    });
    const intent = { current: { placement }, candidate: b };
    await expect(controller.verifyPlacementHistory(scope, intent, a)).rejects.toThrow('membership');
    await expect(controller.checkReceiverStart(scope, placement, runtime, false, true)).rejects.toThrow();
    controller.callStackTarget = () => ({ protocol: 1, origin: scope, runtime, mode: 'preserve', saved: null,
      current: null, refreshDeclarations: false, managedMembership: 1 });
    await controller.checkReceiverStart(scope, placement, runtime, true, true);
    await controller.verifyPlacementHistory(scope, intent, a, undefined, plan);
    b.opened.stackConfig.apps.pop();
    await expect(controller.verifyPlacementHistory(scope, intent, undefined, undefined, plan)).rejects.toThrow('exact reviewed');
  });
  it('rejects changes to old binaries, hidden migrations, dependencies, placements and incomplete history', async () => {
    const a = await source(current), b = await source(next);
    const verify = (candidate: typeof b) => verifyApplicationPlan(a, candidate, plan, a.opened.sourceRoot);
    await expect(verify(await source(next, ['219']))).rejects.toThrow('migration');
    const tampered = structuredClone(b);
    Object.assign(tampered.admitted.manifest.artifacts[0]!, { sha256: 'd'.repeat(64) });
    await expect(verify(tampered)).rejects.toThrow('retained application');
    const dependent = structuredClone(b);
    Object.assign(dependent.opened.config.apps.at(-1)!, { dependsOn: ['main'] });
    await expect(verify(dependent)).rejects.toThrow('independent');
    const changed = structuredClone(b);
    Object.assign(changed.opened.config.apps[0]!, { env: { MODE: 'new' } });
    await expect(verify(changed)).rejects.toThrow('unchanged incumbent');
    const missing = structuredClone(b);
    missing.admitted.files.pop();
    await expect(verify(missing)).rejects.toThrow('exact reviewed');
    const incomplete = structuredClone(b);
    Object.assign(incomplete.admitted.manifest, { migrations: undefined });
    await expect(verify(incomplete)).rejects.toThrow('Incomplete release inventory');
  });
});
const [incumbent, candidate, recovery] = await Promise.all([release('1.0.0', []), release('2.0.0', additions), release('1.0.0', additions)]);
const verify = (back: typeof recovery, apps = ['main']) => verifyPostWriteRecoveryMigrations(incumbent, candidate, back, apps);
describe('separately qualified post-write recovery migration sources', () => {
  it('admits identical handlers with two exact SDK closures and preserves ordinary return refusal', async () => {
    await expect(verify(recovery)).resolves.toEqual(['apps/main/migrations/219.sql', 'apps/main/migrations/220.sql']);
    await expect(verifyDeploymentMigrations(incumbent, candidate, ['main'])).rejects.toThrow('cannot preserve');
  });
  it('rejects missing, edited and replaced historical migrations in either return direction', async () => {
    await expect(verify(await release('1.0.0', ['219']))).rejects.toThrow('migration history');
    await expect(verify(await release('1.0.0', additions, files => { files['apps/main/migrations/218.sql'] = 'SELECT 1'; }))).rejects.toThrow('Applied migration');
    await expect(verify(await release('1.0.0', additions, files => { files['apps/main/migrations/219.sql'] = 'SELECT 1'; }))).rejects.toThrow('migration history');
  });
  it('refuses unaccounted artifacts, imports, changed project, or dishonest package attribution', async () => {
    for (const manifest of [
      { ...recovery.manifest, artifacts: [...recovery.manifest.artifacts, { ...recovery.manifest.artifacts[0]!, app: 'other' }] },
      { ...recovery.manifest, artifacts: recovery.manifest.artifacts.map(app => ({ ...app, origin: { release: 'foreign', manifestSha256: '1'.repeat(64), app: app.app } })) },
      { ...recovery.manifest, project: { ...recovery.manifest.project, repo: 'other' } },
      { ...recovery.manifest, artifacts: recovery.manifest.artifacts.map(app => ({ ...app, packageSource: { ...app.packageSource!, migrations: {} } })) },
    ]) await expect(verify({ ...recovery, manifest })).rejects.toThrow('provenance');
    await expect(verify(await release('1.0.0', additions, files => { files['modules/jobs/migrations/hidden.sql'] = 'SELECT 1'; })))
      .rejects.toThrow('Git migration inventory differs');
  });
  it('proves an offline issuer mirror against the selected repository, including a detached return', async () => {
    const root = fs.mkdtempSync(path.join(temp, 'registered-'));
    const origin = 'https://example.invalid/team/app.git';
    apply(root, 'init', '-q', '-b', 'main');
    apply(root, 'remote', 'add', 'origin', origin);
    const adopt = (item: typeof incumbent, repo: string, parent?: string) => {
      apply(root, 'fetch', '-q', '--no-tags', item.root, item.manifest.project.commit);
      const tree = apply(root, 'rev-parse', 'FETCH_HEAD^{tree}');
      const commit = apply(root, 'commit-tree', tree, ...(parent ? ['-p', parent] : []), '-m', item.manifest.id);
      const source = fs.mkdtempSync(path.join(temp, 'issued-'));
      apply(root, 'worktree', 'add', '--detach', source, commit);
      return { root: source, manifest: { ...item.manifest, project: { repo, commit } } };
    };
    const old = adopt(incumbent, origin), mirror = '/issuer/project.git';
    const next = adopt(candidate, mirror, old.manifest.project.commit), back = adopt(recovery, mirror, old.manifest.project.commit);
    apply(root, 'update-ref', 'refs/heads/main', next.manifest.project.commit);
    apply(root, 'checkout', '-q', 'main');
    const check = (to = next, fallback = back) => verifyPostWriteRecoveryMigrations(old, to, fallback, ['main'], root);
    await expect(check()).resolves.toEqual(['apps/main/migrations/219.sql', 'apps/main/migrations/220.sql']);
    await expect(check(next, adopt(recovery, 'https://example.invalid/other/project.git', old.manifest.project.commit))).rejects.toThrow('repository changed');
    await expect(check(next, adopt(recovery, mirror))).rejects.toThrow('provenance');
    await expect(check(back, next)).rejects.toThrow('provenance');
    apply(root, 'remote', 'set-url', 'origin', 'https://example.invalid/changed.git');
    await expect(check()).rejects.toThrow('registered repository');
  });
  it.each(['backend code', 'documentation', 'package scripts', 'third-party lock', 'workspace policy', 'SDK archive', 'SDK index'])(
    'refuses changed %s', async field => {
      const bad = await release('1.0.0', additions, files => {
        if (field === 'backend code') files['apps/main/main.ts'] += '; award()';
        if (field === 'documentation') files['docs/program.md'] = 'embedded input';
        if (field === 'package scripts') files['package.json'] = '{"scripts":{"postinstall":"something"}}';
        if (field === 'third-party lock') files['pnpm-lock.yaml'] = files['pnpm-lock.yaml']!.replace('"other@1"', '"other@2"');
        if (field === 'workspace policy') files['pnpm-workspace.yaml'] = files['pnpm-workspace.yaml']!.replace('{', '{"newSetting":true,');
        if (field === 'SDK archive') files['vendor/core-1.0.0.tgz'] += '!';
        if (field === 'SDK index') files['vendor/framework-manifest.json'] = files['vendor/framework-manifest.json']!.replace('"sourceDirty":false', '"sourceDirty":true');
      });
      await expect(verify(bad)).rejects.toThrow('provenance');
    });
});
