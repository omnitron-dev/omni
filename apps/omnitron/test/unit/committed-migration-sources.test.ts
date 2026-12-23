import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { committedMigrationSources, releaseMigrationSources } from '../../src/release/migrations.js';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

const workspace = 'nested/portal';
const app = 'apps/worker';
const program = { directory: app, mode: 'script' as const, source: 'src/run.ts', release: 'dist/run.js',
  releaseSha256: 'b'.repeat(64) };
const sql = Buffer.from('select 1;\n-- data\0with a newline\n');
const sha = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex');

function fixture() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'omni-committed-migrations-')));
  roots.push(root);
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
    '-c', 'commit.gpgSign=false', ...args], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    env: { PATH: process.env['PATH'] ?? '', GIT_CONFIG_NOSYSTEM: '1', GIT_ALLOW_PROTOCOL: '' } }).trim();
  const dir = path.join(root, workspace);
  const write = (name: string, bytes: string | Buffer) => {
    const file = path.join(dir, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, bytes);
    return file;
  };
  const commit = () => {
    git('add', '-A');
    git('commit', '-qm', 'fixture');
    return git('rev-parse', 'HEAD');
  };
  git('init', '-q');
  write('package.json', '{}');
  write('migrations/root.sql', sql);
  write('apps/worker/package.json', '{"name":"worker"}');
  write('apps/worker/src/run.ts', 'throw Error("not executed")');
  const migration = write('apps/worker/src/migrations/001.sql', sql);
  write('apps/worker/child/package.json', '{}');
  write('apps/worker/child/migrations/002.js', '');
  write('other/migrations/003.mts', 'export {};');
  write('../outside/migrations/004.sql', 'select 4;');
  return { root, dir, git, migration, commit };
}

describe('historical producer migration inventory', () => {
  it('recovers the exact whole workspace from Git after its removal, even with a replacement ref', async () => {
    const { root, dir, git, commit } = fixture();
    const old = commit();
    const physical = await releaseMigrationSources(dir, old, [app, '.'], [program], 'whole-workspace');
    fs.rmSync(dir, { recursive: true });
    const current = commit();
    git('replace', old, current);
    const result = await committedMigrationSources(root, workspace, old, [app, '.'], [program]);
    expect(result).toEqual(physical);
    expect(result.migrations).toEqual({
      'apps/worker/src/migrations/001.sql': sha(sql), 'apps/worker/child/migrations/002.js': sha(''),
      'other/migrations/003.mts': sha('export {};'), 'migrations/root.sql': sha(sql),
    });
    expect(result.packages.get(app)).toMatchObject({
      directory: 'nested/portal/apps/worker', migrations: { 'src/migrations/001.sql': sha(sql) },
      migrationPrograms: [{ sourceSha256: sha('throw Error("not executed")') }],
    });
    expect(git('rev-parse', 'HEAD')).toBe(current);
    expect(fs.existsSync(dir)).toBe(false);
  });

  it('keeps checking the physical checkout separately from object-only verification', async () => {
    const { root, dir, migration, commit } = fixture();
    const old = commit();
    fs.writeFileSync(migration, 'changed');
    await expect(releaseMigrationSources(dir, old, [app])).rejects.toThrow('differs from its Git commit');
    const result = await committedMigrationSources(root, '', old, [workspace + '/' + app]);
    expect(result.migrations[workspace + '/apps/worker/src/migrations/001.sql']).toBe(sha(sql));
  });

  it('fails closed when the Git blob is missing even if the checkout still has its original bytes', async () => {
    const { root, git, commit, migration } = fixture();
    const head = commit();
    const blob = git('rev-parse', head + ':' + workspace + '/apps/worker/src/migrations/001.sql');
    fs.unlinkSync(path.join(root, '.git', 'objects', blob.slice(0, 2), blob.slice(2)));
    expect(fs.readFileSync(migration)).toEqual(sql);
    await expect(committedMigrationSources(root, workspace, head, [app])).rejects.toThrow();
  });

  it('requires a full commit, a canonical workspace and unambiguous package ownership', async () => {
    const { root, dir, git, commit } = fixture();
    const head = commit();
    for (const invalid of ['HEAD', head.slice(0, 10), git('rev-parse', 'HEAD^{tree}'), 'a'.repeat(40)])
      await expect(committedMigrationSources(root, workspace, invalid, [app])).rejects.toThrow();
    for (const invalid of ['/tmp', '../other', 'nested/./portal', 'nested//portal', 'nested\\portal', 'missing'])
      await expect(committedMigrationSources(root, invalid, head, [])).rejects.toThrow();
    await expect(committedMigrationSources(dir, '', head, [app])).rejects.toThrow('repository root');
    await expect(committedMigrationSources(root, workspace, head, [app, app])).rejects.toThrow('Ambiguous');
    await expect(committedMigrationSources(root, workspace, head, ['../outside'])).rejects.toThrow('Invalid release package');
    await expect(committedMigrationSources(root, workspace, head, [app], [{ ...program, source: 'child/migrations/002.js' }]))
      .rejects.toThrow('owning package');
  });

  it('refuses symlink migrations and oversized committed files', async () => {
    const { root, migration, commit } = fixture();
    fs.unlinkSync(migration);
    fs.symlinkSync('../run.ts', migration);
    await expect(committedMigrationSources(root, workspace, commit(), [app])).rejects.toThrow('physical tracked file');
    fs.unlinkSync(migration);
    fs.writeFileSync(migration, '');
    fs.truncateSync(migration, 16 * 1024 * 1024 + 1);
    await expect(committedMigrationSources(root, workspace, commit(), [app])).rejects.toThrow('read budget');
  });
});
