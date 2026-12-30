import { once } from 'node:events';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createNullLogger } from '@omnitron-dev/titan/module/logger';
import { beforeEach, expect, it, vi } from 'vitest';
import { AppHandle } from '../../src/orchestrator/app-handle.js';
import { launchClassic, prepareClassicWatch } from '../../src/orchestrator/classic-launcher.js';

let root: string, dir: string;
const app = { name: 'sample', cwd: 'service', script: 'main.ts' };

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'omni-classic-watch-'));
  dir = join(root, app.cwd);
  await mkdir(dir);
  return async () => {
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  };
});

it('rejects broken TypeScript imports before launch and allows cancellation to release the bundle', async () => {
  await writeFile(join(dir, app.script), "import './dependency.ts';");
  await expect(prepareClassicWatch(app, root)).rejects.toThrow(/dependency/);
  await writeFile(join(dir, 'dependency.ts'), 'const value: number = ;');
  await expect(prepareClassicWatch(app, root)).rejects.toThrow();
  await writeFile(join(dir, 'dependency.ts'), 'const value: number = 1;');
  const prepared = await prepareClassicWatch(app, root);
  expect(prepared).toBeDefined();
  prepared!.release();
  expect((await readdir(dir)).sort()).toEqual(['dependency.ts', 'main.ts']);
});

it('forks the reviewed TypeScript bundle once, even when the source changes while stopping', async () => {
  await writeFile(join(dir, app.script), `
    import { writeFileSync } from 'node:fs';
    const moduleUrl: string = import.meta.url;
    writeFileSync('executed', moduleUrl);
    process.send('ready');
    setInterval(() => {}, 1000);
  `);
  const prepared = (await prepareClassicWatch(app, root))!;
  const output = basename(fileURLToPath(prepared.outputUrl));
  expect(output).toMatch(/^\.main\..+\.omnitron-compiled\.mjs$/);
  await writeFile(join(dir, app.script), 'throw Error("later edit");');
  const child = await launchClassic(app, new AppHandle(app, 'classic'), root, createNullLogger(), undefined, true, undefined, prepared);
  try {
    expect(await readFile(join(dir, 'executed'), 'utf8')).toBe(prepared.outputUrl);
    expect(await readdir(dir)).toContain(output);
  } finally {
    const exited = once(child, 'exit');
    child.kill();
    await exited;
  }
  expect(await readdir(dir)).not.toContain(output);
});

it('releases a transferred bundle even if launch setup fails before fork', async () => {
  await writeFile(join(dir, app.script), 'throw Error("must not run");');
  const prepared = await prepareClassicWatch(app, root);
  await expect(launchClassic({ ...app, releaseRoot: 'invalid' }, new AppHandle(app, 'classic'), root,
    createNullLogger(), undefined, true, undefined, prepared)).rejects.toThrow();
  expect(await readdir(dir)).toEqual([app.script]);
});

it.each(['main.js', 'main.mjs', 'main.cjs'])('checks %s in its own module context without evaluating code or preloads', async script => {
  const entry = { ...app, script };
  await expect(prepareClassicWatch(entry, root)).rejects.toMatchObject({ code: 'ENOENT' });
  await writeFile(join(dir, 'package.json'), '{"type":"module"}');
  const preload = join(dir, 'preload.cjs');
  await writeFile(preload, "throw Error('unexpected preload');");
  vi.stubEnv('NODE_OPTIONS', '--require=' + preload);
  const source = script.endsWith('.cjs') ? 'module.exports = 1;' : 'export default await Promise.resolve(1);';
  await writeFile(join(dir, script), source + " throw Error('unexpected evaluation');");
  await expect(prepareClassicWatch(entry, root)).resolves.toBeUndefined();
  await writeFile(join(dir, script), 'const broken = ;');
  await expect(prepareClassicWatch(entry, root)).rejects.toThrow(/syntax check/);
});
