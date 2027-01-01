import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { remoteSourceDeclarations } from '../../src/release/remote-source.js';
import { sourceFileDigest } from '../../src/release/source-data.js';
import * as workspace from '../../src/release/workspace-source.js';

const roots: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function fixture(files: string[]) {
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(tmpdir(), 'release-blobs-')));
  roots.push(repo);
  const root = path.join(repo, 'app');
  fs.mkdirSync(root);
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
  git('init', '-q');
  const entries = files.map((bootstrap, i) => ({ name: 'worker-' + i, bootstrap }));
  for (const file of new Set(files)) fs.writeFileSync(path.join(root, file), 'throw Error(' + JSON.stringify(file) + ')');
  git('add', '.');
  git('-c', 'user.name=fixture', '-c', 'user.email=test@localhost', 'commit', '-qm', 'test');
  const commit = git('rev-parse', 'HEAD');
  const archived = new Map(entries.map(({ name }) => [name, { configPath: 'config/default.json' }]));
  const captured = entries.map(({ name, bootstrap }) => ({
    app: name, bootstrap: path.join(root, bootstrap), definition: {},
    sha256: sourceFileDigest(fs.readFileSync(path.join(root, bootstrap))),
  }));
  return { root, commit, captured, run: () => remoteSourceDeclarations(root, commit, entries, archived, captured) };
}

it('reads committed bootstrap IDs once per admission in literal path order, including shared files', async () => {
  const { run, commit, captured } = fixture(['z.ts', 'a [1].ts', 'z.ts', 'a 1.ts', 'tab\tfile.ts']);
  const read = vi.spyOn(workspace, 'readLocalGit');
  expect([...(await run()).keys()]).toEqual(captured.map(row => row.app));
  expect(read.mock.calls.map(([, args]) => args).filter(args => args.includes('ls-tree'))).toEqual([
    ['--literal-pathspecs', 'ls-tree', '-z', '--full-tree', commit, '--', 'app/z.ts', 'app/a [1].ts', 'app/a 1.ts', 'app/tab\tfile.ts'],
  ]);
  captured[2]!.sha256 = 'f'.repeat(64);
  await expect(run()).rejects.toThrow('changed release source declaration for worker-2');
});

it('rechecks working bytes, even if the producer has supplied a matching digest after the first read', async () => {
  const { run, captured } = fixture(['z.ts', 'a.ts']);
  await run();
  fs.writeFileSync(captured[1]!.bootstrap, 'new');
  await expect(run()).rejects.toThrow('changed release source declaration for worker-1');
  captured[1]!.sha256 = sourceFileDigest('new');
  await expect(run()).rejects.toThrow('differ from the committed source for worker-1');
});

it('refuses a missing Git row even with identical working bytes and an otherwise valid inventory', async () => {
  const { run, root, captured } = fixture(['z.ts', 'a.ts']);
  const untracked = path.join(root, 'other.ts');
  fs.copyFileSync(captured[1]!.bootstrap, untracked);
  fs.unlinkSync(captured[1]!.bootstrap);
  fs.symlinkSync('other.ts', captured[1]!.bootstrap);
  await expect(run()).rejects.toThrow('Incomplete committed bootstrap inventory');
});

it('rejects a path retargeted while Git is reading the tree, even with the same bytes', async () => {
  const { run, root, captured } = fixture(['z.ts', 'a.ts']);
  fs.copyFileSync(captured[1]!.bootstrap, path.join(root, 'other.ts'));
  const actual = workspace.readLocalGit;
  vi.spyOn(workspace, 'readLocalGit').mockImplementation(async (directory, args) => {
    const listing = await actual(directory, args);
    if (args.includes('ls-tree')) {
      fs.unlinkSync(captured[1]!.bootstrap);
      fs.symlinkSync('other.ts', captured[1]!.bootstrap);
    }
    return listing;
  });
  await expect(run()).rejects.toThrow('Bootstrap path changed for worker-1');
});

it('limits argument bytes and verifies the last window before returning any declarations', async () => {
  const { run, captured } = fixture(Array.from({ length: 160 }, (_, i) => 'x'.repeat(205) + i + '.ts'));
  const read = vi.spyOn(workspace, 'readLocalGit');
  const last = captured.at(-1)!;
  fs.writeFileSync(last.bootstrap, 'changed');
  last.sha256 = sourceFileDigest('changed');
  await expect(run()).rejects.toThrow('differ from the committed source for worker-159');
  const windows = read.mock.calls.flatMap(([, args]) => args.includes('ls-tree') ? [args.slice(args.indexOf('--') + 1)] : []);
  expect(windows).toHaveLength(2);
  expect(windows.flat()).toHaveLength(160);
  for (const files of windows) expect(Buffer.byteLength(files.join('\0')) + 1).toBeLessThanOrEqual(32 * 1024);
});
