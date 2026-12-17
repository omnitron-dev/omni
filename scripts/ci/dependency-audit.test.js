import assert from 'node:assert/strict';
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { auditDependencies } from '../../.xec/release/dependency-audit.js';

const require = createRequire(import.meta.url);
const id = 'GHSA-fc5q-39xc-vjpf';
const owner = 'node_modules/@omnitron-dev/lumen';
const modulePath = name => owner + '/node_modules/' + name;

test('Babel resolves browser floors and enforces plugin versions with the workspace semver overrides', () => {
  const { transformSync } = require('@babel/core');
  const options = { configFile: false, babelrc: false, browserslistConfigFile: false };
  const result = transformSync('let input = 1;', {
    ...options,
    targets: ['chrome 97', 'chrome 96', 'firefox 91', 'ios_saf 14.0-14.4'],
    plugins: [api => {
      api.assertVersion('^7.25.0');
      assert.deepEqual(api.targets(), { chrome: '96.0.0', firefox: '91.0.0', ios: '14.0.0' });
      return { visitor: { Program(program) { program.scope.rename('input', 'output'); } } };
    }],
  });
  assert.match(result.code, /let output = 1/);
  assert.throws(() => transformSync('', { ...options, plugins: [api => {
    api.assertVersion('^6.0.0');
    return {};
  }] }), { code: 'BABEL_VERSION_UNSUPPORTED' });
});

function fixture(t) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'sdk-audit-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const packages = [
    ['.', 'consumer', ['@omnitron-dev/lumen']],
    [owner, '@omnitron-dev/lumen', ['vite']],
    [modulePath('vite'), 'vite', ['picomatch', 'tinyglobby']],
    [modulePath('tinyglobby'), 'tinyglobby', ['fdir', 'picomatch']],
    [modulePath('fdir'), 'fdir', ['picomatch']],
  ];
  for (const [directory, name, deps] of packages) {
    mkdirSync(path.join(root, directory), { recursive: true });
    writeFileSync(path.join(root, directory, 'package.json'), JSON.stringify({ name, dependencies: Object.fromEntries(deps.map(dep => [dep, '*'])) }));
  }
  cpSync(path.dirname(require.resolve('picomatch/package.json')), path.join(root, modulePath('picomatch')), { recursive: true });
  return root;
}

const integrity = 'sha512-' + Buffer.alloc(64, 1).toString('base64');

function inventory(root, manager, matcher = '4.0.7') {
  if (manager === 'pnpm') {
    const doc = entries => JSON.stringify({ packages: Object.fromEntries(entries.map(key => [key, { resolution: { integrity } }])) });
    writeFileSync(path.join(root, 'pnpm-lock.yaml'), doc(['pnpm@12.16.1']) + '\n---\n' + doc(['vite@8.3.8', 'picomatch@' + matcher]));
    return;
  }
  writeFileSync(path.join(root, 'package-lock.json'), JSON.stringify({
    lockfileVersion: 3,
    packages: {
      '': { name: 'consumer' },
      [owner]: { version: '0.4.19', resolved: 'file:archives/lumen.tgz' },
      [modulePath('vite')]: { version: '8.3.8', resolved: 'https://registry.omnitron.dev/vite/-/vite-8.3.8.tgz', integrity },
      [modulePath('picomatch')]: { version: matcher, inBundle: true },
    },
  }));
}

async function audit(root, manager, result, overrides = {}) {
  const versions = [];
  await auditDependencies(root, manager, {
    run: async (_cwd, executable, args) => {
      assert.equal(executable, 'pnpm');
      assert.deepEqual(args, ['list', '-r', '--depth', '-1', '--json']);
      return JSON.stringify([{ path: root }, { path: path.join(root, owner) }]);
    },
    request: async (target, options) => {
      assert.equal(target, 'https://api.osv.dev/v1/querybatch');
      assert.equal(options.redirect, 'error');
      assert.deepEqual(Object.keys(options.headers), ['Content-Type']);
      const { queries } = JSON.parse(options.body);
      const results = queries.map(q => {
        assert.deepEqual(Object.keys(q).sort(), ['package', 'version']);
        assert.deepEqual(Object.keys(q.package).sort(), ['ecosystem', 'name']);
        assert.equal(q.package.ecosystem, 'npm');
        versions.push(q.package.name + '@' + q.version);
        return result?.(q.package.name) ?? {};
      });
      return Response.json({ results });
    },
    ...overrides,
  });
  return versions;
}

for (const manager of ['pnpm', 'npm']) {
  test(manager + ' checks locked dependencies, including the toolchain or bundled artifacts, and the reviewed matcher', async t => {
    const root = fixture(t);
    inventory(root, manager);
    const seen = await audit(root, manager, name => name === 'picomatch' ? { vulns: [{ id }] } : {});
    assert.deepEqual(seen.sort(), ['picomatch@4.0.7', 'vite@8.3.8', manager === 'pnpm' ? 'pnpm@12.16.1' : '@omnitron-dev/lumen@0.4.19'].sort());
    await assert.rejects(audit(root, manager, name => name === 'vite' ? { vulns: [{ id }] } : {}), /vite@8.3.8 GHSA/);
    await assert.rejects(audit(root, manager, name => name === 'picomatch' ? { vulns: [{ id }, { id: 'GHSA-unknown' }] } : {}), /picomatch@4.0.7 GHSA-unknown/);
    inventory(root, manager, '4.0.6');
    await assert.rejects(audit(root, manager), /Unreviewed matcher/);
  });
}

test('rejects malformed, truncated, cancelled and unavailable responses', async t => {
  const root = fixture(t);
  inventory(root, 'pnpm');
  for (const sample of [{ next_page_token: 'more' }, { vulns: {} }, { vulns: [{}] }, { vulns: [{ id: 'a b' }] }, { error: 'failed' }])
    await assert.rejects(audit(root, 'pnpm', () => sample));
  await assert.rejects(audit(root, 'pnpm', undefined, { request: async () => Response.json({ results: [] }) }), /Incomplete/);
  await assert.rejects(audit(root, 'pnpm', undefined, { request: async () => new Response(null, { status: 503 }) }), /HTTP 503/);
  await assert.rejects(audit(root, 'pnpm', undefined, { signal: AbortSignal.abort() }), { name: 'AbortError' });
  await assert.rejects(audit(root, 'pnpm', undefined, { run: async () => '[]' }), /Incomplete pnpm/);
});

test('rejects implicit npm registry fallback, unknown lock entries and missing lockfiles', async t => {
  const root = fixture(t);
  await assert.rejects(audit(root, 'npm'), { code: 'ENOENT' });
  inventory(root, 'npm');
  const lock = path.join(root, 'package-lock.json');
  writeFileSync(lock, readFileSync(lock, 'utf8').replace('registry.omnitron.dev', 'registry.npmjs.org'));
  await assert.rejects(audit(root, 'npm'), /Unapproved npm archive/);
  writeFileSync(path.join(root, 'pnpm-lock.yaml'), 'packages: {}\n');
  await assert.rejects(audit(root, 'pnpm'), /Missing pnpm inventory/);
});

test('an unreported alias, a changed entry point or a matcher outside its SDK archive fails even with a clean report', async t => {
  const root = fixture(t);
  inventory(root, 'npm');
  await audit(root, 'npm');
  const original = path.join(root, modulePath('picomatch'));
  const alias = path.join(root, 'node_modules/extra');
  cpSync(original, alias, { recursive: true });
  await assert.rejects(audit(root, 'npm'), /Unaccounted/);
  rmSync(alias, { recursive: true });
  writeFileSync(path.join(original, 'posix.js'), 'module.exports = {};');
  await assert.rejects(audit(root, 'npm'), /Unreviewed/);
  cpSync(original, path.join(root, 'node_modules/picomatch'), { recursive: true });
  rmSync(original, { recursive: true });
  await assert.rejects(audit(root, 'npm'), /outside SDK archive/);
});
