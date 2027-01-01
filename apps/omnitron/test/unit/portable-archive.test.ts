import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { create } from 'tar';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { writePortableArchive } from '../../src/release/portable-archive.js';

vi.mock('tar', async importOriginal => {
  const tar = await importOriginal<typeof import('tar')>();
  return { ...tar, create: vi.fn(tar.create) };
});

const { create: pack } = await vi.importActual<typeof import('tar')>('tar');
let root: string, tree: string, output: string;
beforeEach(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'portable-release-')));
  tree = path.join(root, 'app');
  output = path.join(root, 'app.tgz');
  await fs.mkdir(tree);
  for (let i = 0; i < 16; ++i) await fs.writeFile(path.join(tree, String(i)), 'content ' + i);
});
afterEach(async () => {
  vi.mocked(create).mockClear();
  await fs.rm(root, { recursive: true, force: true });
});

// Supply only an instrumented filesystem to the real packer. Nothing in the
// archive (including the output stream and compression) is simulated.
function observeReads(fail?: string) {
  const stats = { active: 0, peak: 0, reads: 0 };
  vi.mocked(create).mockImplementationOnce((options, files) => pack({
    ...options,
    fs: {
      ...fs,
      async open(file, flags) {
        if (!file.startsWith(tree + path.sep)) return fs.open(file, flags);
        stats.reads++;
        stats.peak = Math.max(stats.peak, ++stats.active);
        try {
          if (file === fail) throw Error('Unreadable release file');
          await delay(5);
          return await fs.open(file, flags);
        } finally { stats.active--; }
      },
    },
  }, files));
  return stats;
}

it.each([false, true])('matches a serial archive with bounded read-ahead (preserveExecutableBits=%s)', async preserveExecutableBits => {
  const directory = path.join(tree, 'node_modules', '.omnitron', '1');
  await fs.mkdir(directory, { recursive: true });
  await fs.writeFile(path.join(tree, '.omnitron-closure.json'), '{}');
  // Cross the read-ahead boundary with a final partial tar block.
  await fs.writeFile(path.join(directory, 'run'), Buffer.alloc(4 * 1024 * 1024 + 1, 42), { mode: 0o750 });
  await fs.link(path.join(tree, '0'), path.join(directory, 'linked'));
  await fs.symlink('run', path.join(directory, 'relative'));
  const reads = observeReads();
  await writePortableArchive(tree, output, { preserveExecutableBits });
  expect(reads.active).toBe(0);
  expect(reads.peak).toBeGreaterThan(1);
  expect(reads.peak).toBeLessThanOrEqual(4);
  expect(create).toHaveBeenCalledOnce();

  const [options, files] = vi.mocked(create).mock.calls[0]!;
  expect(options.maxReadSize).toBe(4 * 1024 * 1024);
  const serial = path.join(root, 'serial.tgz');
  await pack({ ...options, file: serial, jobs: 1, maxReadSize: 16 * 1024 * 1024 }, files);
  expect(await fs.readFile(output)).toEqual(await fs.readFile(serial));
});

it('drains pending reads on failure without replacing the published archive or trying again', async () => {
  await fs.writeFile(output, 'retained');
  const reads = observeReads(path.join(tree, '0'));
  await expect(writePortableArchive(tree, output)).rejects.toThrow('Unreadable release file');
  expect(reads.active).toBe(0);
  expect(reads.reads).toBe(4);
  expect(create).toHaveBeenCalledOnce();
  expect(await fs.readFile(output, 'utf8')).toBe('retained');
  expect((await fs.readdir(root)).sort()).toEqual(['app', 'app.tgz']);
});
