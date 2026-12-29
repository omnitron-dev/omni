import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createNullLogger } from '@omnitron-dev/titan/module/logger';
import { beforeEach, expect, it, vi } from 'vitest';
import { AppHandle } from '../../src/orchestrator/app-handle.js';
import { clearCacheFor, loadBootstrapConfig } from '../../src/orchestrator/bootstrap-loader.js';
import { launchClassic } from '../../src/orchestrator/classic-launcher.js';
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

it('releases the classic output when fork rejects its arguments before creating a child', async () => {
  await writeFile(entry, 'throw Error("must not run");');
  const app = { name: 'fixture', script: entry, env: { INVALID: 'a\0b' } };
  await expect(launchClassic(app, new AppHandle(app, 'classic'), root, createNullLogger()))
    .rejects.toMatchObject({ code: 'ERR_INVALID_ARG_VALUE' });
  expect((await readdir(directory)).sort()).toEqual([previous, 'bootstrap.ts'].sort());
});

it('keeps only the running classic output through failure, stop and restart', async () => {
  const app = { name: 'fixture', script: entry };
  const start = () => launchClassic(app, new AppHandle(app, 'classic'), root, createNullLogger());
  await writeFile(entry, record + 'throw Error("startup failed");');
  await expect(start()).rejects.toThrow('exited during startup');
  expect((await readdir(directory)).sort()).toEqual([previous, 'bootstrap.ts'].sort());
  await writeFile(entry, record + 'process.send({type:"ready"}); setInterval(() => {}, 1000);');
  for (let i = 0; i < 2; i++) {
    const child = await start();
    try {
      const loaded = await readFile(join(root, 'loaded.txt'), 'utf8');
      expect(loaded).toMatch(/\.omnitron-compiled\.mjs$/);
      expect(await readFile(loaded, 'utf8')).toContain('ready');
    } finally {
      const exited = once(child, 'exit');
      child.kill();
      await exited;
    }
    expect((await readdir(directory)).sort()).toEqual([previous, 'bootstrap.ts'].sort());
  }
});

it('releases the compiled fallback of a killed fresh reader even when its exit hook cannot run', async () => {
  await writeFile(entry, record + `
    if (file.endsWith('.ts')) throw Error('require compiled fallback');
    if (process.env.OMNITRON_MODULE_READER_CHILD === '1') process.kill(process.pid, 'SIGKILL');
  `);
  await expect(loadBootstrapConfig(entry, { devMode: true, freshModuleGraph: true })).rejects.toThrow('SIGKILL');
  expect(await readFile(join(root, 'loaded.txt'), 'utf8')).toMatch(/\.omnitron-compiled\.mjs$/);
  expect((await readdir(directory)).sort()).toEqual([previous, 'bootstrap.ts'].sort());
});

it('leaves the source to an existing TypeScript importer and releases a successful compiled fallback', async () => {
  const definition = 'export default { name: "fixture", processes: [{ name: "job", module: "./job.js" }] };';
  const read = () => loadBootstrapConfig(entry, { devMode: true, freshModuleGraph: true });
  await writeFile(entry, record + definition);
  expect((await read()).name).toBe('fixture');
  expect(await readFile(join(root, 'loaded.txt'), 'utf8')).toBe(entry);
  await writeFile(entry, record + 'if (file.endsWith(".ts")) throw Error("require compiled fallback");' + definition);
  expect((await read()).name).toBe('fixture');
  expect(await readFile(join(root, 'loaded.txt'), 'utf8')).toMatch(/\.omnitron-compiled\.mjs$/);
  expect((await readdir(directory)).sort()).toEqual([previous, 'bootstrap.ts'].sort());
});

it.each(['collision', 'replacement'])('preserves a %s at the fresh reader output path', async mode => {
  await writeFile(entry, 'throw Error("require compiled fallback");');
  const open = fs.openSync;
  let observed: string | undefined;
  const spy = vi.spyOn(fs, 'openSync').mockImplementation((file, flags, permissions) => {
    if (typeof file !== 'string' || dirname(file) !== directory || flags !== 'wx' || !file.endsWith('.omnitron-compiled.mjs'))
      return open(file, flags, permissions);
    observed = file;
    if (mode === 'collision') fs.writeFileSync(file, 'foreign');
    const fd = open(file, flags, permissions);
    if (mode === 'replacement') {
      fs.renameSync(file, join(root, 'moved.mjs'));
      fs.writeFileSync(file, 'foreign');
    }
    return fd;
  });
  try {
    await expect(loadBootstrapConfig(entry, { devMode: true, freshModuleGraph: true }))
      .rejects.toThrow(mode === 'collision' ? 'EEXIST' : 'Temporary bootstrap was replaced');
    expect(observed).toBeDefined();
    expect(await readFile(observed!, 'utf8')).toBe('foreign');
  } finally {
    spy.mockRestore();
  }
});
