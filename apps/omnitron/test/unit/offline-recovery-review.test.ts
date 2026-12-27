import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import * as review from '../../src/recovery-review.js';
import type { ReleaseManifest } from '../../src/release/manifest.js';
import { releaseMigrationSources } from '../../src/release/migrations.js';

const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'offline-source-review-')));
afterAll(() => fs.rmSync(temp, { recursive: true, force: true }));
const sha = (data: string) => createHash('sha256').update(data).digest('hex');

async function fixture() {
  const parent = fs.mkdtempSync(path.join(temp, 'case-')), repository = path.join(parent, 'project');
  const configuration = 'ws/deploy', registeredRoot = path.join(repository, configuration);
  const workspace = path.join(repository, 'ws'), directory = 'apps/main', app = path.join(workspace, directory);
  const storeRoot = path.join(parent, 'store'), marker = path.join(parent, 'executed');
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Fixture',
    '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgSign=false', ...args], {
    cwd: repository, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    env: { PATH: process.env['PATH'] ?? '', GIT_CONFIG_NOSYSTEM: '1', GIT_ALLOW_PROTOCOL: '' },
  }).trim();
  const repo = 'https://example.invalid/fixture.git';
  fs.mkdirSync(registeredRoot, { recursive: true });
  fs.mkdirSync(path.join(app, 'migrations'), { recursive: true });
  git('init', '-q');
  git('remote', 'add', 'origin', repo);
  const entry = 'import { writeFileSync } from "node:fs"; writeFileSync(' + JSON.stringify(marker) + ', "ran");';
  fs.writeFileSync(path.join(registeredRoot, 'omnitron.config.mjs'), entry);
  fs.writeFileSync(path.join(workspace, 'pnpm-lock.yaml'), 'lockfileVersion: "9.0"\nimporters: {}\n');
  fs.writeFileSync(path.join(workspace, 'package.json'), '{}');
  fs.writeFileSync(path.join(app, 'package.json'), '{"name":"main"}');
  fs.writeFileSync(path.join(app, 'migrate.ts'), entry);
  fs.writeFileSync(path.join(app, 'migrations/001.sql'), 'SELECT 1');
  const issue = async (release: string) => {
    git('add', '-A');
    git('commit', '--allow-empty', '-qm', release);
    const commit = git('rev-parse', 'HEAD'), checkout = path.join(parent, release);
    git('worktree', 'add', '-q', '--detach', checkout, commit);
    const inventory = await releaseMigrationSources(workspace, commit, [directory], [
      { directory, source: 'migrate.ts', mode: 'script', release: 'dist/migrate.js', releaseSha256: sha(entry) },
    ]);
    const archive = 'opaque archive ' + release;
    const manifest: ReleaseManifest = {
      id: release, project: { repo, commit, directory: configuration, workspace: 'ws' },
      omni: { repo: 'sdk', commit: 'd'.repeat(40) }, migrations: inventory.migrations,
      artifacts: [{ app: 'main', version: '1', sha256: sha(archive), bytes: Buffer.byteLength(archive),
        packageSource: inventory.packages.get(directory)! }],
      gates: [{ name: 'build', status: 'passed' }], builtBy: 'fixture', builtAt: new Date(0).toISOString(),
      builtWith: { omnitron: '1', packages: [] },
    };
    const raw = JSON.stringify(manifest, null, 2) + '\n', dir = path.join(storeRoot, release);
    fs.mkdirSync(path.join(dir, 'artifacts'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'artifacts/main-1.tar.gz'), archive);
    fs.writeFileSync(path.join(dir, 'manifest.json'), raw);
    return { release, manifestSha256: sha(raw), sourceRoot: path.join(checkout, configuration), storeRoot };
  };
  const incumbent = await issue('a');
  fs.writeFileSync(path.join(app, 'migrations/002.sql'), 'SELECT 2');
  const candidate = await issue('b'), recovery = await issue('c');
  const request = { registeredRoot, apps: ['main'], incumbent, candidate, recovery };
  return { request, marker, git };
}

describe('public offline post-write recovery review', () => {
  it('exposes offline checks and reads all three pinned, nested checkouts without evaluating them', async () => {
    const pkg = JSON.parse(fs.readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
    expect(pkg.exports['./recovery-review']).toEqual({ types: './dist/recovery-review.d.ts', default: './dist/recovery-review.js' });
    const inspection = ['prepareHandlerRecovery', 'reviewEsbuildInputs', 'reviewHandlerRecovery',
      'reviewHistoricalMigrationScope', 'reviewPostWriteRecovery', 'reviewRegistryCliRelease',
      'stageHandlerRecoveryInputs', 'verifyRecoveryTranscript'];
    const owner = ['PostgresMigrationFence', 'PostgresMigrationStore', 'createPostgresDataOwner',
      'createPreservedMigrationRunner', 'migrationReviewDigest', 'observePostgresMigration',
      'readPostgresMigrationBarrier', 'serveMigrationDataOwner'];
    expect(Object.keys(review).sort()).toEqual([...inspection, ...owner].sort());
    for (const entry of Object.values(review)) expect(entry).toBeTypeOf('function');
    const { request, marker, git } = await fixture();
    const refs = git('show-ref');
    const result = await review.reviewPostWriteRecovery(request);
    expect(result.kind).toBe('source-review');
    expect(result.apps).toEqual(['main']);
    expect(result.addedMigrations).toEqual(['apps/main/migrations/002.sql']);
    for (const role of ['incumbent', 'candidate', 'recovery'] as const) {
      const { release, manifestSha256, sourceRoot } = request[role];
      expect(result[role]).toEqual({ release, manifestSha256, commit: git('-C', sourceRoot, 'rev-parse', 'HEAD') });
    }
    expect(JSON.stringify(result)).not.toContain(temp);
    expect(git('show-ref')).toBe(refs);
    expect(fs.existsSync(marker)).toBe(false);
  });

  it('requires the complete expected application inventory and an independent physical registration', async () => {
    const { request } = await fixture();
    for (const apps of [[], ['main', 'main'], ['../main']])
      await expect(review.reviewPostWriteRecovery({ ...request, apps })).rejects.toThrow('expected recovery applications');
    await expect(review.reviewPostWriteRecovery({ ...request, apps: ['other'] })).rejects.toThrow('artifact-membership');
    const alias = path.join(temp, 'alias');
    fs.symlinkSync(request.registeredRoot, alias);
    for (const registeredRoot of [alias, request.incumbent.sourceRoot, path.dirname(request.registeredRoot)])
      await expect(review.reviewPostWriteRecovery({ ...request, registeredRoot })).rejects.toThrow('three pinned');
  });

  it('refuses replaced manifests, missing stores, stale archives and checkout drift without returning private paths', async () => {
    const { request } = await fixture();
    const reject = (input: review.RecoveryReviewRequest) => expect(review.reviewPostWriteRecovery(input))
      .rejects.toThrow(/^Could not verify the three pinned release stores, archives and source checkouts$/);
    await reject({ ...request, incumbent: { ...request.incumbent, manifestSha256: '0'.repeat(64) } });
    await reject({ ...request, candidate: { ...request.candidate, storeRoot: path.join(temp, 'private-missing') } });
    await reject({ ...request, recovery: request.candidate });
    const file = path.join(request.candidate.sourceRoot, '../../untracked');
    fs.writeFileSync(file, 'outside the configuration');
    await reject(request);
    fs.unlinkSync(file);
    fs.writeFileSync(path.join(request.recovery.storeRoot, request.recovery.release, 'artifacts/main-1.tar.gz'), 'opaque archive x');
    await reject(request);
  });

  it('refuses local filter commands before asking Git for a working-tree diff', async () => {
    const { request, git } = await fixture();
    git('config', 'filter.fixture.clean', 'false');
    await expect(review.reviewPostWriteRecovery(request)).rejects.toThrow('three pinned');
  });

  it('refuses a duplicate key even when the supplied digest authenticates those exact manifest bytes', async () => {
    const { request } = await fixture();
    const { storeRoot, release } = request.incumbent;
    const file = path.join(storeRoot, release, 'manifest.json');
    const duplicate = '{"id":"unreviewed",' + fs.readFileSync(file, 'utf8').slice(1);
    fs.writeFileSync(file, duplicate);
    await expect(review.reviewPostWriteRecovery({ ...request, incumbent: { ...request.incumbent, manifestSha256: sha(duplicate) } }))
      .rejects.toThrow('three pinned');
  });
});
