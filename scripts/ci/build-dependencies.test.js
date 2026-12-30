import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { assertBuildDependencies } from '../../.xec/release-policy.mjs';

const version = '0.13.11';
const app = 'apps/omnitron';
const scopes = [
  [app, 'dependencies', { core: '^0.13.11', ssh: '^0.13.11', kit: '^0.13.11', loader: '^0.13.11', ops: '^0.13.11' }],
  ['.', 'devDependencies', { cli: version, kit: '^0.13.11', ops: version }],
];

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'omnitron-build-contract-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const expected = [];
  const declare = async (workspace, section, entries) => {
    const dependencies = Object.fromEntries(Object.entries(entries).map(([pkg, value]) => ['@xec-sh/' + pkg, value]));
    await fs.writeFile(path.join(root, workspace, 'package.json'), JSON.stringify({ [section]: dependencies }));
  };
  const install = async (workspace, pkg, installed, name = '@xec-sh/' + pkg) => {
    const directory = path.join(root, workspace, 'node_modules/@xec-sh', pkg);
    await fs.mkdir(directory, { recursive: true });
    // The actual loader does not expose ./package.json through exports.
    const exports = pkg === 'loader' ? { '.': './index.js' } : { './package.json': './package.json' };
    await fs.writeFile(path.join(directory, 'package.json'), JSON.stringify({ name, version: installed, exports }));
  };
  for (const [workspace, section, entries] of scopes) {
    for (const [pkg, declared] of Object.entries(entries)) {
      await install(workspace, pkg, version);
      expected.push({ workspace, name: '@xec-sh/' + pkg, declared, installed: version });
    }
    await declare(workspace, section, entries);
  }
  return { root, expected, declare, install };
}

test('rejects declarations allowing an older contract even when all installed Xec packages are current', async t => {
  const { root, declare } = await fixture(t);
  for (const [workspace, section, entries] of scopes) {
    for (const pkg of Object.keys(entries)) {
      await declare(workspace, section, { ...entries, [pkg]: '^0.13.10' });
      await assert.rejects(assertBuildDependencies(root), error =>
        error.message.includes(workspace + ' requires @xec-sh/' + pkg + ' ^0.13.11') &&
        error.message.includes('declared ^0.13.10'));
    }
    await declare(workspace, section, entries);
  }
});

test('rejects stale installations in every runtime and release workspace even after manifest updates', async t => {
  const { root, install } = await fixture(t);
  for (const [workspace, , entries] of scopes) {
    for (const pkg of Object.keys(entries)) {
      await install(workspace, pkg, '0.13.10');
      await assert.rejects(assertBuildDependencies(root), error =>
        error.message.includes(workspace + ' resolves @xec-sh/' + pkg + '@0.13.10'));
      await install(workspace, pkg, version);
    }
  }
});

test('reports each declared and resolved input without creating build state', async t => {
  const { root, expected, install } = await fixture(t);
  assert.deepEqual(await assertBuildDependencies(root), expected);
  await install(app, 'core', '0.13.12');
  expected[0].installed = '0.13.12';
  assert.deepEqual(await assertBuildDependencies(root), expected);
  assert.deepEqual((await fs.readdir(root)).sort(), ['apps', 'node_modules', 'package.json']);
});

test('rejects a substituted package and versions outside either the exact pin or the SDK range', async t => {
  const { root, install } = await fixture(t);
  await install(app, 'core', version, '@foreign/core');
  await assert.rejects(assertBuildDependencies(root), /resolves @xec-sh\/core@0\.13\.11/);
  await install(app, 'core', '0.14.0');
  await assert.rejects(assertBuildDependencies(root), /resolves @xec-sh\/core@0\.14\.0/);
  await install(app, 'core', version);
  await install('.', 'ops', '0.13.12');
  await assert.rejects(assertBuildDependencies(root), /resolves @xec-sh\/ops@0\.13\.12.*declares 0\.13\.11/);
});

test('requires a direct SSH declaration even when the package is resolvable', async t => {
  const { root, declare } = await fixture(t);
  await declare(app, 'dependencies', { ...scopes[0][2], ssh: undefined });
  await assert.rejects(assertBuildDependencies(root), /requires @xec-sh\/ssh \^0\.13\.11.*missing/);
});
