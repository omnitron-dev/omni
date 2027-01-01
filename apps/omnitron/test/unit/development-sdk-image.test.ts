import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { beginSdkTransition, finishSdkTransition, prepareSdkTransition, readPreparedSdkTransition,
  recoverSdkTransition, sdkTransitionStatus } from '../../bin/sdk-transition.js';

let base: string, root: string, source: string, tree: string;
const large = Buffer.alloc(8 * 1024 * 1024 + 13, 0x7b);
const sum = (value: Buffer) => createHash('sha256').update(value).digest('hex');
const inputs = () => ({ root, source, paths: [tree], guards: [], detached: true, intent: 'upgrade' });

beforeEach(async () => {
  vi.spyOn(os, 'platform').mockReturnValue('linux');
  base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'sdk-image-')));
  root = path.join(base, 'consumer');
  source = path.join(base, 'previous');
  tree = path.join(root, 'node_modules');
  vi.stubEnv('OMNITRON_DEV_CACHE', path.join(base, 'cache'));
  for (const dir of [source, path.join(root, '.omnitron/dev-sdk'), path.join(tree, '.pnpm/pkg/empty')])
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  await fs.writeFile(path.join(tree, '.pnpm/pkg/tool'), large);
  await fs.chmod(path.join(tree, '.pnpm/pkg/tool'), 0o751);
  await fs.writeFile(path.join(tree, 'пусто'), '');
  await fs.writeFile(path.join(tree, 'after'), 'second');
  await fs.symlink('.pnpm/pkg/tool', path.join(tree, 'bin'));
  await fs.symlink('../missing', path.join(tree, 'dangling'));
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  if (base) await fs.rm(base, { recursive: true, force: true });
});

async function prepare() {
  const { journal } = await prepareSdkTransition(inputs());
  const image = path.join(journal.snapshot, '0');
  expect((await fs.readdir(image)).sort()).toEqual(['data', 'index']);
  expect((await fs.stat(path.join(image, 'data'))).size).toBe(large.length + 6);
  const token = journal.id + '.' + journal.proof;
  const pending = await readPreparedSdkTransition({ ...inputs(), binding: { review: 'a'.repeat(64), guards: [] } }, token);
  return { image, pending, token };
}

it('restores a verified packed SDK and its links after a failed installation', async () => {
  const { pending, token } = await prepare();
  await beginSdkTransition(pending);
  await fs.rm(tree, { recursive: true });
  await fs.mkdir(tree);
  await fs.writeFile(path.join(tree, 'partial'), 'new');
  await finishSdkTransition(pending, false);
  await recoverSdkTransition(root);
  expect((await sdkTransitionStatus(root))?.phase).toBe('restored');
  expect(sum(await fs.readFile(path.join(tree, 'bin')))).toBe(sum(large));
  expect((await fs.stat(path.join(tree, 'bin'))).mode & 0o777).toBe(0o751);
  expect(await fs.readlink(path.join(tree, 'dangling'))).toBe('../missing');
  expect(await fs.readdir(path.join(tree, '.pnpm/pkg/empty'))).toEqual([]);
  expect(await fs.readFile(path.join(tree, 'пусто'), 'utf8')).toBe('');
  expect(await fs.readFile(path.join(tree, 'after'), 'utf8')).toBe('second');
  await expect(readPreparedSdkTransition(inputs(), token)).rejects.toThrow('already been used');
});

it.each(['index', 'data'])('rejects a same-size change in %s before claiming or mutating', async name => {
  const { image, pending } = await prepare();
  const target = path.join(image, name);
  const fd = await fs.open(target, 'r+');
  try { await fd.write(Buffer.from([0]), 0, 1, 0); } finally { await fd.close(); }
  await expect(beginSdkTransition(pending)).rejects.toThrow('before-image changed');
  expect(await sdkTransitionStatus(root)).toBeNull();
  expect(sum(await fs.readFile(path.join(tree, 'bin')))).toBe(sum(large));
});

it('rechecks identity after the last admission callback and before the claim', async () => {
  const { image, pending } = await prepare();
  await expect(beginSdkTransition(pending, { confirm: async () => {
    const file = path.join(image, 'index');
    await fs.writeFile(file + '.other', await fs.readFile(file));
    await fs.rename(file + '.other', file);
  } })).rejects.toThrow('before-image changed during admission');
  expect(await sdkTransitionStatus(root)).toBeNull();
  await expect(fs.stat(path.join(image, '../claimed'))).rejects.toMatchObject({ code: 'ENOENT' });
});

it('restores an index spanning multiple pages and checks free space again on retry', async () => {
  const long = 'я'.repeat(85);
  const dir = path.join(tree, long, long, long);
  await fs.mkdir(dir, { recursive: true });
  for (let i = 0; i < 1700; i++) await fs.symlink('../' + long, path.join(dir, String(i)));
  const { image, pending } = await prepare();
  expect((await fs.stat(path.join(image, 'index'))).size).toBeGreaterThan(1024 * 1024);
  await beginSdkTransition(pending);
  await fs.writeFile(path.join(tree, 'after'), 'partial');
  await finishSdkTransition(pending, false);
  const statfs = vi.spyOn(fs, 'statfs').mockResolvedValue({ bsize: 4096, bavail: 74 * 256 } as Awaited<ReturnType<typeof fs.statfs>>);
  for (let i = 0; i < 2; i++)
    await expect(recoverSdkTransition(root)).rejects.toThrow('Insufficient free space');
  expect(await fs.readFile(path.join(tree, 'after'), 'utf8')).toBe('partial');
  statfs.mockRestore();
  await recoverSdkTransition(root);
  expect(await fs.readlink(path.join(dir, '1699'))).toBe('../' + long);
  expect(await fs.readFile(path.join(tree, 'after'), 'utf8')).toBe('second');
}, 60000);

it('accounts for index pages before creating the recovery image', async () => {
  const free = large.length + 6 + 64 * 1024 ** 2;
  vi.spyOn(fs, 'statfs').mockResolvedValue({ bsize: 1, bavail: free } as Awaited<ReturnType<typeof fs.statfs>>);
  await expect(prepareSdkTransition(inputs())).rejects.toThrow('Insufficient free space');
  expect(await sdkTransitionStatus(root)).toBeNull();
});

it('rejects a late change inside a neighboring unpacked directory', async () => {
  const dir = path.join(root, 'build');
  await fs.mkdir(dir);
  await fs.writeFile(path.join(dir, 'entry'), 'old');
  const selection = await prepareSdkTransition({ ...inputs(), paths: [tree, dir] });
  const file = path.join(selection.journal.snapshot, String(selection.proof.entries.findIndex(e => e.path === dir)), 'entry');
  await expect(beginSdkTransition(selection, {
    admit: async () => { await fs.writeFile(file, 'new'); },
  })).rejects.toThrow('before-image changed');
  expect(await sdkTransitionStatus(root)).toBeNull();
});
