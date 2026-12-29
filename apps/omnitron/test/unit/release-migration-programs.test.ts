import { DEFAULT_ECOSYSTEM } from '../../src/config/defaults.js';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { build, version } from 'esbuild';
import { afterEach, describe, expect, it } from 'vitest';
import type { IEcosystemConfig } from '../../src/config/types.js';
import { ArtifactBuilder } from '../../src/project/artifact-builder.js';
import { releaseArtifactSources } from '../../src/release/build-run.js';
import { assembleManifest } from '../../src/release/builder.js';
import { extractFrozenArchive } from '../../src/release/frozen-installation.js';
import { validateReleaseOrigins } from '../../src/release/origin.js';
import { releaseTreeDigest } from '../../src/release/runtime-provenance.js';
import { releaseBuildEntries } from '../../src/release/artifact-volumes.js';
import { declaredMigrationPrograms, packedMigrationPrograms } from '../../src/release/migration-programs.js';
import { changedReleasedMigrations, committedMigrationSources, releaseMigrationSources } from '../../src/release/migrations.js';

const roots: string[] = [];
const sha = (value: string) => createHash('sha256').update(value).digest('hex');
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });
function fixture() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'release-migration-program-'))); roots.push(root);
  const write = (name: string, value: string) => {
    const file = path.join(root, name); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, value); return file;
  };
  const git = (...args: string[]) => execFileSync('git', ['-c','user.email=test@example.com','-c','user.name=test',...args], { cwd: root, encoding: 'utf8' }).trim();
  git('init', '-q');
  const workspace = path.join(root, 'portal');
  write('portal/package.json', '{}');
  write('portal/apps/api/package.json', JSON.stringify({ name:'@example/api', version:'1.0.0', type:'module', files:['dist'] }));
  write('portal/apps/api/src/database/registry.ts', 'export const versions = [1];');
  write('portal/apps/api/dist/main.mjs', 'throw Error("Application must not execute during provenance inspection");');
  write('portal/apps/api/dist/database/registry.js', 'throw Error("Migration must not execute during provenance inspection");');
  write('portal/apps/api/migrations/001.sql', 'select 1;');
  git('add', '.'); git('commit', '-qm', 'source');
  return { root, workspace, write, git, commit:git('rev-parse','HEAD') };
}
const program = { mode:'config' as const, source:'src/database/registry.ts', release:'dist/database/registry.js' };
function config(): IEcosystemConfig {
  return { ...DEFAULT_ECOSYSTEM, apps:[{ name:'api', script:'apps/api/dist/main.mjs' }], infrastructure:{ services:{ pg:{ preset:'postgres', config:{ databases:{ data:{ migrate:{ app:'api', config:program.source, releaseConfig:program.release } } } } } } },
    stacks:{ test:{ type:'local', apps:'all' }, production:{ type:'local', apps:'all' } } };
}

describe('declared migration program provenance', () => {
  it('packs mounted payloads and discovers declared migrations before a release is installed', () => {
    const input = config();
    const web = { name: 'web', enabled: false, releaseFrom: { release: 'producer', manifestSha256: 'a'.repeat(64), app: 'site' } };
    input.apps.push(web);
    input.stacks!['production']!.infrastructure = {
      artifactVolumes: { site: { service: 'gateway', app: 'web', directory: 'dist/public', target: '/srv/site' } },
    };
    const original = structuredClone(input);
    expect(releaseBuildEntries(input).map(entry => entry.name)).toEqual(['api', 'web']);
    expect(declaredMigrationPrograms(input).get('api')).toEqual([program]);
    expect(declaredMigrationPrograms(input, 'production').get('api')).toEqual([program]);
    expect(input).toEqual(original);
    delete input.infrastructure;
    expect(declaredMigrationPrograms(input, 'production').size).toBe(0);
  });

  it('uses the same named database ownership and stack overrides as deployment', () => {
    const input = config();
    expect(declaredMigrationPrograms(input).get('api')).toEqual([program]);
    input.stacks!['production']!.infrastructure = { services:{ pg:{ preset:'postgres', config:{ databases:{ data:{ migrate:false } } } } } };
    expect(declaredMigrationPrograms(input, 'production').size).toBe(0);
    expect(declaredMigrationPrograms(input, 'test').get('api')).toEqual([program]);
    expect(() => declaredMigrationPrograms(input,'absent')).toThrow('Unknown release migration stack');
    input.stacks!['test']!.apps = [];
    expect(() => declaredMigrationPrograms(input,'test')).toThrow('no unique application');
  });

  it('refuses different sources claiming the same packed migration entry', () => {
    const input = config();
    input.stacks!['production']!.infrastructure = { services:{ pg:{ preset:'postgres', config:{ databases:{ data:{ migrate:{ app:'api', config:'other.ts', releaseConfig:program.release } } } } } } };
    expect(() => declaredMigrationPrograms(input)).toThrow('Conflicting declared migration source');
  });

  it('captures nonconventional source names and the exact staged compiled bytes without evaluating either', async () => {
    const f = fixture(), packageRoot = path.join(f.workspace,'apps/api');
    const packed = await packedMigrationPrograms(packageRoot,[program]);
    const result = await releaseMigrationSources(f.workspace,f.commit,['apps/api'],packed.map(p => ({ ...p,directory:'apps/api' })));
    expect(result.packages.get('apps/api')?.migrationPrograms).toEqual([{ ...program,
      sourceBlob:f.git('rev-parse',f.commit+':portal/apps/api/'+program.source), sourceSha256:sha('export const versions = [1];'),
      releaseSha256:sha('throw Error("Migration must not execute during provenance inspection");'),
    }]);
    expect(result.migrations).toEqual({ 'apps/api/migrations/001.sql':sha('select 1;') });
  });

  it('allows a registry to add a migration without treating its configuration as an immutable applied migration', async () => {
    const f = fixture();
    const collect = async () => releaseMigrationSources(f.workspace,f.git('rev-parse','HEAD'),['apps/api'],
      (await packedMigrationPrograms(path.join(f.workspace,'apps/api'),[program])).map(p => ({ ...p,directory:'apps/api' })));
    const before = await collect();
    f.write('portal/apps/api/'+program.source,'export const versions = [1, 2];');
    f.write('portal/apps/api/migrations/002.sql','select 2;');
    f.git('add','.');f.git('commit','-qm','add a migration');
    const after = await collect();
    expect(after.packages.get('apps/api')?.migrationPrograms?.[0]?.sourceSha256).not.toBe(before.packages.get('apps/api')?.migrationPrograms?.[0]?.sourceSha256);
    expect(changedReleasedMigrations(before.migrations,after.migrations)).toEqual([]);
  });

  it('packs the declared modules through ArtifactBuilder and fingerprints the delivered copy', async () => {
    const f = fixture(), builder = new ArtifactBuilder(f.workspace,path.join(f.root,'artifacts'));
    const artifact = await builder.buildApp({ name:'api', cwd:'apps/api', script:'dist/main.mjs' },
      { skipBuild:true, releaseCheckouts:[f.root], projectCommit:f.commit, migrationPrograms:declaredMigrationPrograms(config(),'test') });
    expect(artifact.migrationPrograms).toMatchObject([{ ...program,
      releaseSha256:sha('throw Error("Migration must not execute during provenance inspection");'),
      graph: { source: { entry:program.source }, release: { entry:program.release } } }]);
    expect(artifact.launch?.closureSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(artifact.sourceDirectory).toBe('apps/api');
    expect(artifact).not.toHaveProperty('esbuildRecoverySha256');
  });

  it('seals an opted-in bootstrap before the closure and carries its digest into the final manifest', async () => {
    const f = fixture(), dir = 'apps/api', pkg = path.join(f.workspace, dir);
    const entry = { name: 'api', cwd: dir, bootstrap: 'dist/bootstrap.js' };
    const builder = new ArtifactBuilder(f.workspace, path.join(f.root, 'artifacts'));
    const pkgName = 'portal/' + dir + '/package.json';
    const metadata = { name: 'api', type: 'module', version: '1.0.0', dependencies: { '@omnitron-dev/titan': '1.0.0' },
      devDependencies: { esbuild: version }, files: ['dist'] };
    const profile = { protocol: 1, bootstrap: 'src/bootstrap.ts', externals: ['node:crypto'] };
    f.write('portal/.gitignore', 'node_modules/\n');
    const integrity = 'sha512-' + Buffer.alloc(64, 1).toString('base64');
    f.write('portal/pnpm-lock.yaml', JSON.stringify({ lockfileVersion: '9.0', importers: { '.': {}, [dir]: {
      dependencies: { '@omnitron-dev/titan': { specifier: '1.0.0', version: '1.0.0' } },
      devDependencies: { esbuild: { specifier: version, version } },
    } }, packages: { ['esbuild@' + version]: { resolution: { integrity } },
      '@omnitron-dev/titan@1.0.0': { resolution: { integrity } } } }));
    f.write('portal/tsconfig.json', '{}');
    f.write(pkgName, JSON.stringify({ ...metadata, omnitronEsbuildRecovery: profile }));
    f.write('portal/apps/api/src/bootstrap.ts', "export { randomUUID } from 'node:crypto';");
    f.write('portal/apps/api/node_modules/@omnitron-dev/titan/package.json',
      JSON.stringify({ name: '@omnitron-dev/titan', version: '1.0.0', main: 'index.js' }));
    f.write('portal/apps/api/node_modules/@omnitron-dev/titan/index.js', 'throw Error("Do not execute dependencies");');
    f.git('add', '.'); f.git('commit', '-qm', 'select esbuild');
    const commit = f.git('rev-parse', 'HEAD');
    // Before any compilation, the selected Git graph (not the current
    // checkout) decides whether the gate run can produce a sealed package.
    const source = 'portal/apps/api/src/bootstrap.ts';
    f.write(source, 'export const runtime = process.execPath;');
    f.git('add', source); f.git('commit', '-qm', 'unsupported runtime');
    const invalid = f.git('rev-parse', 'HEAD');
    await expect(builder.preflightRecovery(entry, commit, [program])).resolves.toBeUndefined();
    f.git('checkout', commit, '--', source);
    await expect(builder.preflightRecovery(entry, invalid, [program]))
      .rejects.toThrow('Unsupported esbuild runtime reference: process in bootstrap apps/api/src/bootstrap.ts');
    expect(fs.existsSync(path.join(pkg, entry.bootstrap))).toBe(false);
    expect(fs.readdirSync(path.join(f.root, 'artifacts'))).toEqual([]);
    await build({ absWorkingDir: pkg, entryPoints: [profile.bootstrap, program.source], platform: 'node', target: 'node24',
      format: 'esm', bundle: true, packages: 'external', outbase: 'src', outdir: 'dist' });
    const options = { skipBuild: true, freshRelease: true, releaseCheckouts: [f.root], projectCommit: commit,
      migrationPrograms: declaredMigrationPrograms(config(), 'test') };
    const { built, failed } = await builder.buildAll([entry], options);
    expect(failed).toEqual([]);
    const unpacked = fs.mkdtempSync(path.join(f.root, 'payload-'));
    await extractFrozenArchive(built[0]!.path, unpacked);
    const proof = fs.readFileSync(path.join(unpacked, '.omnitron-esbuild-recovery.json'), 'utf8');
    expect(JSON.parse(proof)).toMatchObject({ commit, profile, workspace: 'portal', directory: dir });
    const closure = fs.readFileSync(path.join(unpacked, '.omnitron-closure.json'), 'utf8');
    expect(JSON.parse(closure).payloadSha256).toEqual(await releaseTreeDigest(unpacked, true, false, ['.omnitron-closure.json']));
    const products = await releaseArtifactSources(f.workspace, commit, built);
    const manifest = assembleManifest({ ...products, artifactFailures: failed, id: 'release', project: { repo: 'sample', commit },
      omni: { repo: 'platform', commit: '1'.repeat(40) }, builtBy: 'test', builtAt: new Date(0), omnitron: 'fixture',
      gates: [], packages: [] });
    validateReleaseOrigins(manifest);
    expect(manifest.artifacts).toMatchObject([{ esbuildRecoverySha256: sha(proof), closureSha256: sha(closure),
      packageSource: { migrationPrograms: [program] }, launch: { mode: 'bootstrap', file: entry.bootstrap } }]);
    await expect(builder.buildApp({ ...entry, releaseEntry: program.release }, options)).rejects.toThrow(/bootstrap/);
    await expect(builder.buildApp({ ...entry, requestOnlyEntry: 'dist/alternate.js' }, options)).rejects.toThrow(/alternate launch/);
    await expect(builder.buildApp(entry, { ...options, migrationPrograms: new Map() })).rejects.toThrow(/declared migration/);
    await expect(builder.buildApp(entry, { ...options, projectCommit: f.commit })).rejects.toThrow(/differs from Git/);
    await expect(builder.buildApp(entry, { skipBuild: true, releaseCheckouts: [f.root] })).rejects.toThrow(/pinned release commit/);
    f.write(pkgName, JSON.stringify(metadata));
    await expect(builder.buildApp(entry, options)).rejects.toThrow(/differs from Git/);
    f.write('portal/apps/api/dist/.omnitron-esbuild-recovery.json', '{}');
    await expect(builder.buildApp(entry, options)).rejects.toThrow(/Reserved release metadata/);
  }, 30_000);

  it('binds the entire local ESM registry to immutable Git blobs and its independently staged release', async () => {
    const f = fixture(), dir = 'apps/api', pkg = path.join(f.workspace, dir);
    f.write('portal/apps/api/' + program.source, 'export { change } from "./change.js"');
    f.write('portal/apps/api/src/database/change.ts', 'export const change: number = 2');
    f.write('portal/apps/api/' + program.release, 'export { change } from "./change.js"');
    f.write('portal/apps/api/dist/database/change.js', 'export const change = 2');
    f.git('add', '.'); f.git('commit', '-qm', 'registry');
    const commit = f.git('rev-parse', 'HEAD');
    const [packed] = await packedMigrationPrograms(pkg, [program], pkg);
    expect(packed?.graph?.source.modules.map(m => m.path)).toEqual(['src/database/change.ts', program.source]);
    expect(packed?.graph?.release.modules.map(m => m.path)).toEqual(['dist/database/change.js', program.release]);
    const entries = [{ ...packed!, directory: dir }];
    const original = await releaseMigrationSources(f.workspace, commit, [dir], entries);
    expect(original.packages.get(dir)?.migrationPrograms?.[0]?.graph).toEqual(packed?.graph);
    f.write('portal/apps/api/src/database/change.ts', 'export const change: number = 3');
    await expect(releaseMigrationSources(f.workspace, commit, [dir], entries)).rejects.toThrow('Git commit');
    expect(await committedMigrationSources(f.root, 'portal', commit, [dir], entries)).toEqual(original);
    f.git('add', '.'); f.git('commit', '-qm', 'different leaf');
    await expect(committedMigrationSources(f.root, 'portal', f.git('rev-parse', 'HEAD'), [dir], entries))
      .rejects.toThrow('graph differs');
    f.write('portal/apps/api/' + program.source, 'export const change = import("./change.js")');
    await expect(packedMigrationPrograms(pkg, [program], pkg)).resolves.toMatchObject([{ graph: null }]);
  }, 30_000);

  it.each(['missing','symlink'] as const)('refuses a %s compiled entry before sealing a release', async kind => {
    const f = fixture(), root = path.join(f.workspace,'apps/api'), file = path.join(root,program.release);
    fs.unlinkSync(file);
    if (kind === 'symlink') fs.symlinkSync(path.join(root,'dist/main.mjs'),file);
    await expect(packedMigrationPrograms(root,[program])).rejects.toThrow();
  });

  it.each(['changed','untracked','symlink','nested-package'] as const)('refuses %s source provenance at the named commit', async kind => {
    const f = fixture(), source = path.join(f.workspace,'apps/api',program.source);
    const packed = { ...program,releaseSha256:'a'.repeat(64),directory:'apps/api' };
    if (kind === 'changed') fs.writeFileSync(source,'export const replaced = true;');
    if (kind === 'untracked') packed.source = 'src/database/untracked.ts';
    if (kind === 'symlink') { fs.unlinkSync(source); fs.symlinkSync(path.join(f.workspace,'package.json'),source); }
    if (kind === 'nested-package') {
      f.write('portal/apps/api/src/database/package.json','{}');f.git('add','.');f.git('commit','-qm','nested package');f.commit=f.git('rev-parse','HEAD');
    }
    await expect(releaseMigrationSources(f.workspace,f.commit,['apps/api'],[packed])).rejects.toThrow(/differs|not tracked|physical/);
  });
});
