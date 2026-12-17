import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { CLOSURE_FILE, stageApplicationClosure } from '../../src/release/application-closure.js';

let root: string;
beforeEach(async () => { root = await fs.mkdtemp(path.join(os.tmpdir(), 'published-imports-')); });
afterEach(async () => { await fs.rm(root, { recursive: true, force: true }); });

async function stage(code: string, published: unknown) {
  const app = path.join(root, 'app'), lib = path.join(root, 'lib');
  await fs.mkdir(path.join(app, 'node_modules/@scope'), { recursive: true });
  await fs.mkdir(path.join(app, 'dist/processes'), { recursive: true });
  await fs.mkdir(path.join(lib, 'dist'), { recursive: true });
  await fs.symlink('../../../lib', path.join(app, 'node_modules/@scope/kit'), 'dir');
  await fs.writeFile(path.join(app, 'package.json'), JSON.stringify({
    name: 'example', version: '1.0.0', type: 'module', dependencies: { '@scope/kit': 'workspace:*' },
  }));
  await fs.writeFile(path.join(app, 'dist/main.js'), "import './processes/worker.js';");
  await fs.writeFile(path.join(app, 'dist/processes/worker.js'), code);
  await fs.writeFile(path.join(lib, 'package.json'), JSON.stringify({
    name: '@scope/kit', version: '1.0.0', type: 'module',
    exports: { './worker': './src/worker.ts', './internal': './src/internal.ts' },
    publishConfig: { exports: published },
  }));
  await fs.writeFile(path.join(lib, 'dist/worker.js'), 'throw Error("package executed at build time");');
  await stageApplicationClosure(app, path.join(root, 'output'), { name: 'example', script: 'dist/main.js' }, [root]);
}

it('rejects a static dependency omitted from the published workspace surface before sealing the release', async () => {
  await expect(stage("import '@scope/kit/worker';", { '.': './dist/worker.js' }))
    .rejects.toThrow(/example.*dist\/processes\/worker\.js.*@scope\/kit\/worker.*ERR_PACKAGE_PATH_NOT_EXPORTED/);
  await expect(fs.stat(path.join(root, 'output', CLOSURE_FILE))).rejects.toMatchObject({ code: 'ENOENT' });
});

it('rejects a re-export whose published target is absent from the actual package', async () => {
  await expect(stage("export * from '@scope/kit/worker';", { './worker': './dist/missing.js' }))
    .rejects.toThrow(/@scope\/kit\/worker.*ERR_MODULE_NOT_FOUND/);
});

it('uses import conditions and wildcards, permits unused private paths and never evaluates code', async () => {
  await stage(`
    // import '@scope/kit/internal';
    const text = "export * from '@scope/kit/private'";
    export { worker } from '@scope/kit/worker';
  `, { './*': { types: './src/*.ts', require: './cjs/*.cjs', import: './dist/*.js' } });
  expect((await fs.stat(path.join(root, 'output', CLOSURE_FILE))).isFile()).toBe(true);
});

it('names the failing compiled file if its import list cannot be read', async () => {
  await expect(stage('export {', {})).rejects.toThrow('Cannot inspect compiled imports in example dist/processes/worker.js');
});

it('fails closed on an explicit null subpath even with a matching wildcard', async () => {
  await expect(stage("import { create } from '@scope/kit/worker';", { './*': './dist/*.js', './worker': null }))
    .rejects.toThrow(/@scope\/kit\/worker.*ERR_PACKAGE_PATH_NOT_EXPORTED/);
});
