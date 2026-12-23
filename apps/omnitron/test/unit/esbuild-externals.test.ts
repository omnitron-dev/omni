import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { frozenExternals } from '../../src/release/esbuild-externals.js';
import { installedGraph, materializeGraph } from '../../src/release/installed-graph.js';

const output = 'dist/bootstrap.js';
const sdk = '@sample/sdk';
const imports = [sdk + '/migration', 'node:crypto'];
const inspect = (root: string) => frozenExternals(root, imports, [output]);
const roots: string[] = [];

afterEach(async () => {
  for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true });
});

async function fixture(realDriver = false) {
  const base = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'esbuild-externals-'));
  roots.push(base);
  const app = path.join(base, 'app'), root = path.join(base, 'payload');
  async function write(file: string, value: string | object) {
    const target = path.join(app, file);
    await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
    await fs.writeFile(target, typeof value === 'string' ? value : JSON.stringify(value), { mode: 0o600 });
  }
  await write('package.json', { name: 'api', type: 'module', version: '1.0.0',
    dependencies: { [sdk]: '1.0.0', ...(realDriver && { pg: '^8' }) } });
  await write(output, "import '@sample/sdk/migration';");
  await write('dist/config/registry.js', "import 'node:crypto';");
  await write('node_modules/@sample/sdk/package.json', { name: sdk, version: '1.0.0', type: 'module',
    dependencies: { worker: '1.0.0' }, exports: { './migration': { import: './esm.js', require: './missing.cjs' } } });
  await write('node_modules/@sample/sdk/esm.js', "throw Error('never evaluate');");
  await write('node_modules/worker/package.json', { name: 'worker', version: '1.0.0' });
  await write('node_modules/worker/index.js', 'export default 1;');
  if (realDriver) {
    const pg = path.dirname(createRequire(import.meta.url).resolve('pg/package.json'));
    await fs.symlink(pg, path.join(app, 'node_modules/pg'), 'dir');
  }
  const pkgs = await installedGraph(app);
  const dest = pkgs.map((_, id) => id ? path.join(root, 'node_modules/.omnitron', String(id)) : root);
  await materializeGraph(pkgs, dest, { application: true });
  return { base, root, driver: dest[1]!, leaf: dest[2]! };
}

it('resolves conditional ESM subpaths and an actual pg installation without executing imports', async () => {
  const { root } = await fixture(true);
  const verify = () => frozenExternals(root, [...imports, 'pg'], [output]);
  const before = await verify();
  const pg = await fs.realpath(path.join(root, 'node_modules/pg'));
  expect(pg.startsWith(path.join(root, 'node_modules/.omnitron') + path.sep)).toBe(true);
  const json = JSON.parse(await fs.readFile(path.join(pg, 'package.json'), 'utf8'));
  const target = await fs.realpath(path.join(pg, json.exports['.'].import));
  expect(target.startsWith(pg + path.sep)).toBe(true);
  await fs.unlink(target);
  await expect(verify()).rejects.toThrow();
  expect(before.dependenciesSha256).toMatch(/^[a-f0-9]{64}$/);
});

it('binds transitives and all sibling bytes, ignoring only the seals and approved output bytes', async () => {
  const { root, leaf } = await fixture();
  const before = await inspect(root);
  expect(await inspect((await fixture()).root)).toEqual(before);
  await fs.writeFile(path.join(root, output), 'export default 2');
  for (const name of ['.omnitron-closure.json', '.omnitron-esbuild-recovery.json'])
    await fs.writeFile(path.join(root, name), 'different derived fields');
  expect(await inspect(root)).toEqual(before);
  await fs.writeFile(path.join(root, 'dist/config/registry.js'), 'different');
  const altered = await inspect(root);
  expect(altered.unchangedSha256).not.toBe(before.unchangedSha256);
  expect(altered.dependenciesSha256).toBe(before.dependenciesSha256);
  await fs.writeFile(path.join(leaf, 'index.js'), 'export default 2');
  expect((await inspect(root)).dependenciesSha256).not.toBe(altered.dependenciesSha256);
});

it('binds the installed package version and refuses a non-canonical edge to the same slot', async () => {
  const { root, driver } = await fixture();
  const before = await inspect(root);
  const file = path.join(driver, 'package.json');
  const json = JSON.parse(await fs.readFile(file, 'utf8'));
  await fs.writeFile(file, JSON.stringify({ ...json, version: '2.0.0' }));
  expect((await inspect(root)).dependenciesSha256).not.toBe(before.dependenciesSha256);
  const edge = path.join(root, 'node_modules', sdk);
  const target = await fs.readlink(edge);
  await fs.unlink(edge);
  await fs.symlink('./' + target, edge, 'dir');
  await expect(inspect(root)).rejects.toThrow('Non-canonical');
});

it('refuses undeclared links between dependency slots and unreachable package copies', async () => {
  const { root, driver, leaf } = await fixture();
  const link = path.join(leaf, 'other');
  await fs.symlink(path.relative(leaf, driver), link, 'dir');
  await expect(inspect(root)).rejects.toThrow('Unexpected link');
  await fs.unlink(link);
  await fs.mkdir(path.join(root, 'node_modules/.omnitron/3'));
  await expect(inspect(root)).rejects.toThrow('Unreachable');
});

it('refuses missing edges even when another ancestor might supply the module', async () => {
  const { root, driver } = await fixture();
  await fs.unlink(path.join(driver, 'node_modules/worker'));
  await expect(inspect(root)).rejects.toThrow('Missing required frozen dependency');
});

it('refuses substitutions and a target outside the private tree', async () => {
  const { root, driver, base } = await fixture();
  const file = path.join(driver, 'package.json');
  const json = JSON.parse(await fs.readFile(file, 'utf8'));
  await fs.writeFile(file, JSON.stringify({ ...json, name: '@sample/other' }));
  await expect(inspect(root)).rejects.toThrow('Unbound external');
  await fs.writeFile(file, JSON.stringify(json));
  await fs.unlink(path.join(driver, 'esm.js'));
  await fs.symlink(path.join(base, 'app/package.json'), path.join(driver, 'esm.js'));
  await expect(inspect(root)).rejects.toThrow();
});

it.each(['dist/node_modules', 'dist/config/node_modules', 'dist/config/package.json', 'dist/config/Node_Modules'])(
  'does not admit a second module scope at %s', async name => {
    const { root } = await fixture();
    await fs.mkdir(path.join(root, name));
    await expect(inspect(root)).rejects.toThrow('Shadowed');
  });

it('refuses unknown subpaths, nonstandard loaders, aliases and overly broad output masks', async () => {
  const { root } = await fixture();
  for (const specifier of ['node:not-a-builtin', 'crypto', 'data:text/javascript,1', '../worker', sdk + '/missing',
    sdk + '/migration?extra', sdk + '/../../worker', 'worker'])
    await expect(frozenExternals(root, [specifier], [output])).rejects.toThrow();
  for (const files of [[], [output, output], ['dist'], ['dist/../package.json'], ['dist/missing.js']])
    await expect(frozenExternals(root, imports, files)).rejects.toThrow();
});
