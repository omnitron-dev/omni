import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, expect, it } from 'vitest';
import { clearCacheFor, loadBootstrapConfig } from '../../src/orchestrator/bootstrap-loader.js';
import { compileBootstrap } from '../../src/orchestrator/ts-compiler.js';

let root: string, directory: string, entry: string;
const previous = 'bootstrap.aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee.omnitron-compiled.mjs';
const record = `
  import { readFileSync, renameSync, writeFileSync } from 'node:fs';
  import { fileURLToPath } from 'node:url';
  const file = fileURLToPath(import.meta.url);
  writeFileSync(new URL('../loaded.txt', import.meta.url), file);
`;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'omnitron-bootstrap-output-'));
  directory = join(root, 'src');
  entry = join(directory, 'bootstrap.ts');
  await mkdir(directory);
  await writeFile(join(directory, previous), 'pre-existing');
  return async () => {
    clearCacheFor(entry);
    await rm(root, { recursive: true, force: true });
  };
});

it.each([true, false])('releases only the new bundle when evaluation fails (devMode=%s)', async devMode => {
  // Without devMode, force the ordinary compiled JS import into the TS fallback.
  await mkdir(join(root, 'dist'));
  await writeFile(join(root, 'dist', 'bootstrap.js'), 'throw Error("primary import failed");');
  await writeFile(entry, record + 'throw Error("temporary import failed");');
  await expect(loadBootstrapConfig(entry, { devMode })).rejects.toThrow('temporary import failed');
  const loaded = await readFile(join(root, 'loaded.txt'), 'utf8');
  expect(loaded).toMatch(/\.omnitron-compiled\.mjs$/);
  expect((await readdir(directory)).sort()).toEqual([previous, 'bootstrap.ts'].sort());
  expect(await readFile(join(directory, previous), 'utf8')).toBe('pre-existing');
});

it('preserves a replacement at the issued path and resolves assets relative to the source', async () => {
  await writeFile(join(directory, 'name.txt'), 'fixture');
  await writeFile(entry, record + `
    const name = readFileSync(new URL('./name.txt', import.meta.url), 'utf8');
    renameSync(file, new URL('../moved.mjs', import.meta.url));
    writeFileSync(file, 'replacement', { flag: 'wx' });
    export default { name, processes: [{ name: 'job', module: './job.js' }] };
  `);
  expect((await loadBootstrapConfig(entry, { devMode: true })).name).toBe('fixture');
  const loaded = await readFile(join(root, 'loaded.txt'), 'utf8');
  expect(await readFile(loaded, 'utf8')).toBe('replacement');
});

it('lets overlapping readers finish independently and leaves no exit hook behind', async () => {
  await writeFile(entry, 'export default { name: "fixture", processes: [{ name: "job", module: "./job.js" }] };');
  const first = await compileBootstrap(entry);
  try {
    const second = await compileBootstrap(entry);
    try {
      expect(first.outputUrl).not.toBe(second.outputUrl);
      second.release();
      expect(await readFile(new URL(first.outputUrl), 'utf8')).toContain('fixture');
    } finally {
      second.release();
    }
  } finally {
    first.release();
  }
  const count = process.listenerCount('exit');
  expect((await loadBootstrapConfig(entry, { devMode: true })).name).toBe('fixture');
  expect(process.listenerCount('exit')).toBe(count);
  expect((await readdir(directory)).sort()).toEqual([previous, 'bootstrap.ts'].sort());
});

it('releases the issued file if the child exits during evaluation', async () => {
  await writeFile(entry, record + 'process.exit(17);');
  const compiler = new URL('../../src/orchestrator/ts-compiler.ts', import.meta.url).href;
  const child = join(root, 'reader.mjs');
  await writeFile(child, `
    import { compileBootstrap } from ${JSON.stringify(compiler)};
    const output = await compileBootstrap(${JSON.stringify(entry)});
    await import(output.outputUrl);
  `);
  const result = spawnSync(process.execPath, ['--import', import.meta.resolve('tsx/esm'), child], {
    cwd: root, encoding: 'utf8', timeout: 15_000, env: { ...process.env, TSX_DISABLE_CACHE: '1' },
  });
  expect(result.status, result.stderr || result.error?.message).toBe(17);
  expect((await readdir(directory)).sort()).toEqual([previous, 'bootstrap.ts'].sort());
});
