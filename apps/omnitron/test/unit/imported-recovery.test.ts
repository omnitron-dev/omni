import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { Header } from 'tar';
import { afterAll, describe, expect, it } from 'vitest';
import { recoveryHistory } from '../../data/operations/recovery-observations.js';
import { reviewHistoricalMigrationScope, reviewPostWriteRecovery } from '../../src/recovery-review.js';
import { releaseTreeDigest } from '../../src/release/runtime-provenance.js';
import { recoveryInventory } from '../../src/project/recovery-inventory.js';
import { verifyPostWriteRecoveryMigrations } from '../../src/project/remote-release-deployment.js';
import type { ReleaseManifest, ReleasePackageSource } from '../../src/release/manifest.js';
import { releaseMigrationSources } from '../../src/release/migrations.js';
import { loadIssuedRecoverySources, recoveryQualificationInputs } from '../../src/project/recovery-sources.js';
import { validateRecoveryQualification } from '../../src/services/recovery-qualification.js';

const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'imported-review-')));
afterAll(() => fs.rmSync(temp, { recursive: true, force: true }));
const repo = path.join(temp, 'registered');
const url = 'https://example.invalid/sample.git';
const directory = 'suite/tests/consumer';
const registeredRoot = path.join(repo, directory);
const apps = ['worker', 'service', 'mail', 'site'];
const target = { platform: 'linux', arch: 'x64', node: '24', abi: '137', executableSha256: 'e'.repeat(64), libc: '2.35' };
const sdk = { name: '@omnitron-dev/omnitron', version: '1.0.0', integrity: 'sha512-' + Buffer.alloc(64, 2).toString('base64') };
const omni = { commit: '1'.repeat(40), repo: 'sdk', registry: { packages: [sdk] } };
const lock = JSON.stringify({ lockfileVersion: '9.0', importers: { '.': {} },
  packages: { [sdk.name + '@' + sdk.version]: { resolution: { integrity: sdk.integrity } } } });
const base = { builtBy: 'fixture', builtAt: new Date(0).toISOString(), gates: [{ name: 'test', status: 'passed' as const }],
  builtWith: { omnitron: '0.4.30 from omni@8632fdf3b8fd014e27e063ab5a2f1a30125ce3f7', packages: [], target }, omni };
const hash = (raw: string | Buffer) => createHash('sha256').update(raw).digest('hex');
const git = (...args: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.name=Fixture',
  '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgSign=false', ...args],
{ encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
function put(file: string, text: string) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}
function commit(message: string) {
  git('add', '.');
  git('commit', '-qm', message);
  return git('rev-parse', 'HEAD');
}

const names = ['engine', 'service', 'mail', 'site', 'unused'];
const payload = path.join(temp, 'payload');
put(path.join(payload, 'dist/register.js'), 'compiled');
const closure = JSON.stringify({ protocol: 1, runtime: target, nodeOptions: '',
  payloadSha256: await releaseTreeDigest(payload, true, false) });
function archive(app: string, id: string) {
  const blocks: Buffer[] = [];
  const dir = Buffer.alloc(512);
  new Header({ path: 'dist/', size: 0, mode: 0o755, type: 'Directory' }).encode(dir);
  blocks.push(dir);
  const members = [['.omnitron-closure.json', closure],
    app === 'service' ? ['dist/register.js', 'compiled'] : ['dist/build.txt', id + '/' + app]];
  for (const [file, text] of members) {
    const header = Buffer.alloc(512), bytes = Buffer.from(text!);
    new Header({ path: file!, size: bytes.length, mode: 0o644, type: 'File' }).encode(header);
    blocks.push(header, bytes, Buffer.alloc((512 - bytes.length % 512) % 512));
  }
  return gzipSync(Buffer.concat([...blocks, Buffer.alloc(1024)]));
}

function artifacts(id: string, packages: Map<string, ReleasePackageSource>) {
  return names.map(app => {
    const bytes = archive(app, id);
    return { app, version: '1.0.0', bytes: bytes.length, sha256: hash(bytes), closureSha256: hash(closure),
      packageSource: packages.get('apps/' + app)! };
  });
}
async function produce(id: string, addition: boolean) {
  put(path.join(repo, 'suite/apps/service/migrations/1.sql'), 'SELECT 1');
  if (addition) put(path.join(repo, 'suite/apps/service/migrations/2.sql'), 'SELECT 2');
  put(path.join(repo, 'suite/apps/service/register.ts'), addition ? 'export default [1, 2]' : 'export default [1]');
  const revision = commit(id);
  const observed = await releaseMigrationSources(path.join(repo, 'suite'), revision, names.map(n => 'apps/' + n),
    [{ directory: 'apps/service', mode: 'config', source: 'register.ts', release: 'dist/register.js', releaseSha256: hash('compiled') }]);
  return { ...base, id, project: { directory: 'suite', repo: url, commit: revision }, migrations: observed.migrations,
    artifacts: artifacts(id, observed.packages) };
}

function compose(id: string, producer: ReleaseManifest, revision: string): ReleaseManifest {
  const manifestJson = JSON.stringify(producer), sha256 = hash(manifestJson);
  return { ...base, id, project: { directory, repo: url, commit: revision }, migrations: {}, imports: [{ manifestJson, sha256 }],
    artifacts: producer.artifacts.slice(0, apps.length).map((artifact, i) => ({ ...artifact, app: apps[i]!,
      origin: { app: artifact.app, release: producer.id, manifestSha256: sha256 } })) };
}

function issue(id: string, producer: ReleaseManifest, nativeRevision = 'model-v1') {
  const pin = { producer: { release: producer.id, manifestSha256: hash(JSON.stringify(producer)) },
    sourceCommit: producer.project.commit, frameworkCommit: producer.omni.commit, target: { platform: 'linux', arch: 'x64' }, nativeRevision };
  put(path.join(registeredRoot, 'selected-release.json'), JSON.stringify(pin) + '\n');
  const revision = commit(id), checkout = path.join(temp, id);
  git('worktree', 'add', '--detach', checkout, revision);
  const root = path.join(checkout, directory), manifest = compose(id, producer, revision);
  const storeRoot = path.join(temp, 'store'), raw = JSON.stringify(manifest);
  put(path.join(storeRoot, id, 'manifest.json'), raw);
  const folder = path.join(storeRoot, id, 'artifacts');
  fs.mkdirSync(folder);
  for (const a of manifest.artifacts) fs.writeFileSync(path.join(folder, a.app + '-1.0.0.tar.gz'), archive(a.origin!.app, producer.id));
  const store = { sourceRoot: root, storeRoot, manifestSha256: hash(raw) };
  return { root, manifest, store, input: { ...store, release: id } };
}

fs.mkdirSync(repo);
// The project, its imported producer and the probe use SHA-256. The
// independently published framework still has its own SHA-1 identity.
git('init', '-q', '--object-format=sha256');
git('remote', 'add', 'origin', url);
for (const dir of [registeredRoot, path.join(repo, 'suite')]) put(path.join(dir, 'pnpm-lock.yaml'), lock);
for (const name of names) put(path.join(repo, 'suite/apps', name, 'package.json'), JSON.stringify({ name }));
const first = await produce('product-a', false);
const before = issue('before', first);
const second = await produce('product-b', true);
const next = issue('next', second);
put(path.join(repo, '.omnitron/recovery-qualification.json'), JSON.stringify({ protocol: 3, image: 'sha256:' + hash('image'),
  recordSets: ['records'], replayRecordSet: 'records' }));
put(path.join(repo, '.xec/rehearse-post-write.ts'), 'throw Error("must never execute")');
const probe = commit('committed probe');
git('switch', '-qc', 'return', second.project.commit);
git('commit', '--allow-empty', '-qm', 'rebuild approved sources');
const third = { ...second, id: 'product-c', project: { ...second.project, commit: git('rev-parse', 'HEAD') },
  artifacts: artifacts('product-c', new Map(second.artifacts.map(a => ['apps/' + a.app, a.packageSource]))) };
const back = issue('back', third);
const expected = ['suite/apps/service/migrations/2.sql'];

describe('post-write source proof for nested consumers', () => {
  it('reviews exact stores and derives the same names for an isolated Pipeline and its worker', async () => {
    const input = { registeredRoot, apps, incumbent: before.input, candidate: next.input, recovery: back.input };
    await expect(reviewPostWriteRecovery(input)).resolves.toMatchObject({ kind: 'source-review', addedMigrations: expected });
    const sources = await loadIssuedRecoverySources({ incumbent: before.store, candidate: next.store, recovery: back.store },
      registeredRoot, before.input, next.manifest.id, back.manifest.id);
    const result = await recoveryQualificationInputs({ project: 'example', stack: 'test' }, 'offline', registeredRoot, probe, ...sources);
    validateRecoveryQualification(result);
    expect(result.probe.commit).toBe(probe);
    expect(result.probe.commit).toHaveLength(64);
    expect(sources.every(s => s.release.manifest.project.commit.length === 64 && s.release.manifest.omni.commit.length === 40)).toBe(true);
    expect(new Set([first, second, third, ...sources.map(s => s.release.manifest)].map(m => m.project.commit)).size).toBe(6);
    expect(result.addedMigrations).toEqual(expected);
    expect(result.probe.replayRecordSet).toBe('records');
    const previous = recoveryHistory(before.manifest), after = recoveryHistory(next.manifest);
    expect(Object.keys(previous)).toEqual(['suite/apps/service/migrations/1.sql']);
    expect(Object.keys(after).filter(file => !Object.hasOwn(previous, file))).toEqual(result.addedMigrations);
    expect(after).toEqual(recoveryHistory(back.manifest));
  }, 60_000);

  it('rejects unique 40-digit abbreviations of project, imported producer and probe commits', async () => {
    const project = next.manifest.project;
    for (const commit of [project.commit, second.project.commit, probe])
      expect(git('rev-parse', '--verify', commit.slice(0, 40))).toBe(commit);
    await expect(recoveryInventory({ ...next, manifest: { ...next.manifest,
      project: { ...project, commit: project.commit.slice(0, 40) } } }, apps, registeredRoot))
      .rejects.toMatchObject({ stage: 'consumer-inventory' });
    const shortProducer = { ...second, project: { ...second.project, commit: second.project.commit.slice(0, 40) } };
    await expect(recoveryInventory({ ...next, manifest: compose('next', shortProducer, project.commit) }, apps, registeredRoot))
      .rejects.toMatchObject({ stage: 'producer-lineage' });
    const sources = await loadIssuedRecoverySources({ incumbent: before.store, candidate: next.store, recovery: back.store },
      registeredRoot, before.input, next.manifest.id, back.manifest.id);
    await expect(recoveryQualificationInputs({ project: 'example', stack: 'test' }, 'offline', registeredRoot, probe.slice(0, 40), ...sources))
      .rejects.toThrow('exact qualification probe');
  });

  it('requires a real addition, full membership and the registered repository', async () => {
    await expect(verifyPostWriteRecoveryMigrations(next, next, back, apps, registeredRoot)).rejects.toThrow('requires added migration');
    await expect(recoveryInventory(next, apps.slice(0, 3), registeredRoot)).rejects.toThrow('application inventory');
    await expect(recoveryInventory(next, apps)).rejects.toThrow('registered repository');
  }, 30_000);

  it('rejects substitutions inside a freshly rehashed producer, even for the unselected package', async () => {
    const changed = (producer: ReleaseManifest) => ({ ...back, manifest: compose('back', producer, back.manifest.project.commit) });
    await expect(recoveryInventory(changed({ ...second, gates: [] }), apps, registeredRoot)).rejects.toThrow('passing gates');
    await expect(recoveryInventory(changed({ ...second, artifacts: second.artifacts.map(a => a.app !== 'unused' ? a :
      { ...a, packageSource: { ...a.packageSource, manifestBlob: 'a'.repeat(40) } }) }), apps, registeredRoot)).rejects.toThrow('Git package');
    await expect(recoveryInventory(changed({ ...second, omni: { ...omni, registry: { packages: [] } } }),
      apps, registeredRoot)).rejects.toThrow('registry SDK');
    await expect(recoveryInventory(changed(second), apps, registeredRoot)).rejects.toThrow('Committed selection');
  }, 30_000);

  it('refuses ambiguous references and omitted or substituted migration files on the worker', () => {
    const changed = { ...next.manifest, imports: [{ ...next.manifest.imports![0]!, manifestJson: '{}' }] };
    expect(() => recoveryHistory(changed)).toThrow('producer manifest');
    expect(() => recoveryHistory({ ...next.manifest, artifacts: next.manifest.artifacts.filter(a => a.app !== 'service') }))
      .toThrow('Unaccounted producer');
    expect(() => recoveryHistory({ ...next.manifest, migrations: { [expected[0]!]: hash('other') } })).toThrow('overlapping');
    expect(() => recoveryHistory({ ...next.manifest, artifacts: next.manifest.artifacts.map(a => ({ ...a, bytes: 1 })) }))
      .toThrow('differs from its producer');
  });

  it('anchors a migration owned by the producer workspace package exactly once', () => {
    const migrations = { 'migrations/one.sql': hash('first') };
    const service = second.artifacts.find(a => a.app === 'service')!;
    const manifest = compose('root-owner', { ...second, migrations, artifacts: [
      { ...service, packageSource: { ...service.packageSource, migrations, directory: 'suite' } },
    ] }, next.manifest.project.commit);
    expect(recoveryHistory(manifest)).toEqual({ 'suite/migrations/one.sql': hash('first') });
  });

  it('reports counts without disclosing filenames or ignoring test-like migrations in an issued workspace', async () => {
    git('switch', '-qc', 'incomplete', second.project.commit);
    put(path.join(repo, 'suite/checks/migrations/example.test.ts'), 'export const example = 1');
    const other = issue('unreported', { ...third, project: { ...third.project, commit: commit('unreported source') } });
    const request = { registeredRoot, apps, incumbent: before.input, candidate: next.input, recovery: other.input };
    await expect(reviewPostWriteRecovery(request)).rejects.toMatchObject({
      reason: 'producer-history', inventories: {
        recovery: { observed: 3, recorded: 2, changed: 0, unrecorded: 1, absent: 0 },
      },
    });
    const historical = await reviewHistoricalMigrationScope(request);
    expect(historical).toMatchObject({ kind: 'historical-migration-scope', deploymentAuthorized: false,
      roles: { incumbent: { recorded: 1, programs: 1, outside: 0, unresolved: null },
        candidate: { recorded: 2, programs: 1, outside: 0 },
        recovery: { recorded: 2, programs: 1, outside: 1, unresolved: 'migration-graph-unavailable' } } });
    expect(historical.roles.recovery.outsideSha256).toBe(hash(JSON.stringify({
      'checks/migrations/example.test.ts': hash('export const example = 1'),
    })));
    expect(JSON.stringify(historical)).not.toContain('example.test');
    await expect(reviewPostWriteRecovery(request)).rejects.toMatchObject({ reason: 'producer-history' });
    git('switch', 'return');
  }, 30_000);

  it('rejects a dirty packer and a compiled entry differing from a reissued program digest', async () => {
    const review = (producer: ReleaseManifest, id: string) => {
      const changed = issue(id, producer);
      return reviewHistoricalMigrationScope({ registeredRoot, apps, incumbent: changed.input, candidate: next.input, recovery: back.input });
    };
    await expect(review({ ...first, builtWith: { ...first.builtWith, omnitron: first.builtWith.omnitron + '+dirty' } }, 'dirty'))
      .rejects.toMatchObject({ role: 'incumbent', reason: 'builder-identity' });
    const artifacts = first.artifacts.map(a => a.app === 'service' ? { ...a, packageSource: { ...a.packageSource,
      migrationPrograms: a.packageSource.migrationPrograms!.map(p => ({ ...p, releaseSha256: hash('different') })) } } : a);
    await expect(review({ ...first, artifacts }, 'different')).rejects.toMatchObject({ role: 'incumbent', reason: 'program-bytes' });
  }, 30_000);

  it('rejects aligned histories with different native selections or unrelated consumer edits', async () => {
    const verify = (other: typeof back) => verifyPostWriteRecoveryMigrations(before, next, other, apps, registeredRoot);
    await expect(verify(issue('changed', second, 'model-v2'))).rejects.toThrow('consumer inputs');
    put(path.join(repo, 'unrelated.txt'), 'must not change');
    await expect(verify(issue('other', second))).rejects.toThrow('consumer source: unrelated.txt');
  }, 60_000);

  it('keeps test-like files under the original application boundary in the issued inventory', async () => {
    git('switch', '-qc', 'unreported-app', second.project.commit);
    put(path.join(repo, 'suite/apps/service/tests/migrations/example.test.ts'), 'export default 1');
    const other = issue('unreported-app-source', { ...third, project: { ...third.project, commit: commit('application migration') } });
    await expect(reviewHistoricalMigrationScope({ registeredRoot, apps, incumbent: before.input, candidate: next.input,
      recovery: other.input })).rejects.toMatchObject({ role: 'recovery', reason: 'producer-history' });
    git('switch', 'return');
  }, 30_000);

  it('rejects a changed producer handler even when the consumer later restores the file', async () => {
    git('switch', '-qc', 'changed-handler', second.project.commit);
    const handler = path.join(repo, 'suite/apps/service/handler.ts');
    put(handler, 'export default 2');
    const changed = { ...third, project: { ...third.project, commit: commit('change handler') } };
    fs.unlinkSync(handler);
    const other = issue('handler', changed);
    await expect(reviewPostWriteRecovery({ registeredRoot, apps, incumbent: before.input, candidate: next.input,
      recovery: other.input })).rejects.toThrow('producer-source-changed');
  }, 30_000);

  it('rejects unrelated producer history even with exactly the same tree', async () => {
    const commitId = git('commit-tree', second.project.commit + '^{tree}', '-m', 'unrelated revision');
    const other = issue('unrelated', { ...third, project: { ...third.project, commit: commitId } });
    await expect(recoveryInventory(other, apps, registeredRoot)).rejects.toThrow();
  });
});
