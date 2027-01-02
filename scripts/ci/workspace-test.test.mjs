import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, copyFile, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import policy from '../../.xec/release-policy.mjs';

const { parse } = createRequire(new URL('../../apps/omnitron/package.json', import.meta.url))('yaml');
const { jobs } = parse(await readFile(new URL('../../.github/workflows/ci.yml', import.meta.url), 'utf8'));
const suites = jobs['workspace-suites'];
const aggregate = jobs['workspace-tests'];

test('CI partitions only Omnitron and Xec monitors every prerequisite of full workspace tests', () => {
  const rows = suites.strategy.matrix.include;
  assert.deepEqual(rows.map(({ suite, shard, filter }) => [suite, shard, filter]).sort(), [
    ['application-1', '1/3', '@omnitron-dev/omnitron'],
    ['application-2', '2/3', '@omnitron-dev/omnitron'],
    ['application-3', '3/3', '@omnitron-dev/omnitron'],
    ['packages', undefined, '!@omnitron-dev/omnitron'],
  ]);
  assert.equal(suites.strategy['fail-fast'], false);
  assert.deepEqual([...aggregate.needs].sort(), ['console-browser', 'workspace-suites']);
  assert.ok(policy.qualification.jobs.includes(aggregate.name));
  assert.deepEqual([...policy.qualification.workspacePrerequisites].sort(), [
    jobs['console-browser'].name,
    ...rows.map(row => suites.name.replace('${{ matrix.suite }}', row.suite)),
  ].sort());
  const step = suites.steps.find(item => item.run?.includes('pnpm test:ci'));
  assert.equal(step.env.SHARD, '${{ matrix.shard }}');
  assert.equal(step.env.OMNITRON_TEST_GATEWAY_LUA, "${{ matrix.suite != 'packages' && 'true' || 'false' }}");
  assert.match(step.run, /vitest list --filesOnly --json/);
  assert.match(step.run, /--shard=\$SHARD/);
  assert.doesNotMatch(step.run, /--exclude|--passWithNoTests/);
});

test('offline delivery runs once on the built second shard before the database suite', () => {
  const steps = suites.steps;
  const rehearsals = steps.filter(step => step.run?.includes('test/runtime/application-closure.mjs'));
  assert.equal(rehearsals.length, 1);
  const [rehearsal] = rehearsals;
  assert.equal(rehearsal.if, "matrix.suite == 'application-2'");
  assert.equal(rehearsal['working-directory'], 'apps/omnitron');
  assert.ok(!rehearsal['continue-on-error']);
  const build = steps.findIndex(step => step.run === 'pnpm build');
  const run = steps.findIndex(step => step.run?.includes('pnpm test:ci'));
  assert.ok(build >= 0 && build < steps.indexOf(rehearsal) && steps.indexOf(rehearsal) < run);
  assert.match(rehearsal.run, /installed-runtime-context\.mjs dist dist \.\.\/\.\. --reconcile-stack/);
  assert.match(rehearsal.run, /development-watch-recovery\.js dist/);
});

const commit = 'a'.repeat(40);
const gateway = 'application-2/gateway-lua-linux.sha';
const pipeline = 'application-3/pipeline-proof.json';
const msgpack = 'packages/msgpack-proof.json';
const receipt = profile => ({ schemaVersion: 1, sourceCommit: commit, profile, verdict: 'matched' });
const files = ['test/unit/example.test.ts', 'test/integration/gateway-lua-linux.test.ts',
  'test/integration/pipeline-admission-model.test.ts', 'webapp/src/example.test.tsx'];

// Exercise the exact gate used after the CI artifacts have been downloaded.
async function verifyParts(t, overrides = {}) {
  const step = aggregate.steps.find(item => item.name === 'Verify full application coverage and Linux receipts');
  assert.equal(step.shell, 'bash');
  const directory = await mkdtemp(join(tmpdir(), 'omni-suite-parts-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const parts = {
    'application-1/expected.list': files,
    'application-1/actual.list': [files[3], files[0]],
    'application-2/actual.list': [files[1]],
    'application-3/actual.list': [files[2]],
    [gateway]: commit,
    [pipeline]: receipt('pipeline'),
    [msgpack]: receipt('msgpack'),
    ...overrides,
  };
  for (const [name, value] of Object.entries(parts)) {
    if (value === undefined) continue;
    const file = join(directory, 'parts', name);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, typeof value === 'string' ? value : JSON.stringify(value));
  }
  const result = spawnSync('bash', ['-eo', 'pipefail'], {
    cwd: directory, input: step.run, encoding: 'utf8', timeout: 10_000,
    env: { PATH: process.env.PATH, RUNNER_TEMP: directory, GITHUB_SHA: commit },
  });
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  return { ...result, output: join(directory, 'omnitron-verification') };
}

test('full workspace tests preserve both receipts across shards without publishing the lists', async t => {
  const { status, stderr, output } = await verifyParts(t);
  assert.equal(status, 0, stderr);
  assert.deepEqual((await readdir(output)).sort(), ['msgpack-proof.json', 'pipeline-proof.json']);
  for (const profile of ['msgpack', 'pipeline']) {
    assert.deepEqual(JSON.parse(await readFile(join(output, profile + '-proof.json'), 'utf8')), receipt(profile));
  }
});

for (const [reason, overrides] of Object.entries({
  'a missing Console file': { 'application-1/actual.list': [files[0]] },
  'a file run in two shards': { 'application-2/actual.list': [files[1], files[0]] },
  'an unexpected file with the same total count': { 'application-1/actual.list': [files[0], 'test/unexpected.test.ts'] },
  'a duplicate even in the expected list': {
    'application-1/expected.list': [...files, files[0]], 'application-3/actual.list': [files[2], files[0]],
  },
  'an empty shard': { 'application-2/actual.list': [], 'application-3/actual.list': [files[1], files[2]] },
  'a missing gateway receipt': { [gateway]: undefined },
  'a duplicated gateway receipt': { 'application-1/gateway-lua-linux.sha': commit },
  'a stale gateway receipt': { [gateway]: 'b'.repeat(40) },
  'a missing model receipt': { [pipeline]: undefined },
  'a repeated model receipt': { 'application-1/pipeline-other.json': receipt('pipeline') },
  'a stale model receipt': { [pipeline]: { ...receipt('pipeline'), sourceCommit: 'b'.repeat(40) } },
  'the wrong profile': { [msgpack]: receipt('pipeline') },
  'an inconclusive verdict': { [pipeline]: { ...receipt('pipeline'), verdict: 'inconclusive' } },
  'a different receipt schema': { [msgpack]: { ...receipt('msgpack'), schemaVersion: 2 } },
})) {
  test('full workspace tests reject ' + reason, async t => {
    assert.notEqual((await verifyParts(t, overrides)).status, 0);
  });
}

async function collectionFixture(t, files, scripts = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'omni-test-collection-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const pkg = join(directory, 'packages/ui');
  await mkdir(pkg, { recursive: true });
  // Runner packages resolve their own installed dependencies. Keep caches and package-manager metadata private.
  for (const name of ['@playwright/test', 'vitest']) {
    const link = join(directory, 'node_modules', name);
    await mkdir(dirname(link), { recursive: true });
    await symlink(dirname(createRequire(import.meta.url).resolve(name + '/package.json')), link, 'dir');
  }
  const manifest = next => writeFile(join(pkg, 'package.json'), JSON.stringify({ name: 'collection-fixture', type: 'module', scripts: next }));
  await manifest(scripts);
  for (const [name, source] of Object.entries(files)) {
    const file = join(pkg, name);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, source);
  }
  for (const args of [['init', '-q'], ['add', 'packages']]) {
    const result = spawnSync('git', args, { cwd: directory, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
  }
  return {
    pkg, manifest,
    scan() {
      const result = spawnSync(process.execPath, [fileURLToPath(new URL('../tests-nothing-runs.mjs', import.meta.url)), '--root', directory, '--json'], {
        encoding: 'utf8', timeout: 30_000, maxBuffer: 4 * 1024 * 1024,
      });
      assert.ok([0, 1, 2].includes(result.status), result.stderr || result.error?.message);
      return { status: result.status, ...JSON.parse(result.stdout) };
    },
  };
}

const collectedTest = "import { test } from '@playwright/test';\n" +
  "test.beforeAll(() => { throw new Error('Collection must not start hooks or browsers'); });\n" +
  "test('declared test', async ({ page }) => { throw new Error('Collection must not run test bodies'); });\n";

test('Node collection covers only literal test files without importing the built runtime', async t => {
  const dist = "import '../dist/not-built.js';\n";
  const fixture = await collectionFixture(t, {
    'tests/distribution.test.js': dist,
    'tests/other.spec.js': dist,
  }, { 'test:dist': 'node --test tests/distribution.test.js' });
  const filtered = fixture.scan();
  assert.equal(filtered.status, 1);
  assert.deepEqual(filtered.collectionFailures, []);
  assert.deepEqual(filtered.orphans.map(value => value.file), ['packages/ui/tests/other.spec.js']);
  await fixture.manifest({ 'test:dist': 'node --test ./tests/distribution.test.js tests/other.spec.js' });
  assert.equal(fixture.scan().status, 0);
  await symlink('distribution.test.js', join(fixture.pkg, 'tests/link.test.js'));
  for (const command of [
    'node --test tests/missing.test.js', 'node --test ../other.spec.js', 'node --test tests/*.test.js',
    'node --test tests/link.test.js', 'node --test', 'CI=1 node --test tests/other.spec.js',
    'node --test --test-only tests/other.spec.js', 'node --test tests/other.spec.js && echo extra',
  ]) {
    await fixture.manifest({ 'test:dist': command });
    const refused = fixture.scan();
    assert.equal(refused.status, 2, command);
    assert.deepEqual(refused.collectionFailures[0].configs, ['package.json#scripts.test:dist']);
  }
});

test('Node collection complements configured runners without masking their failures', async t => {
  const fixture = await collectionFixture(t, {
    'tests/browser/collected.spec.js': collectedTest,
    'tests/distribution.test.js': "throw Error('must not execute this test');\n",
  }, { 'test:browser': 'playwright test tests/browser', 'test:dist': 'node --test tests/distribution.test.js' });
  assert.equal(fixture.scan().status, 0);
  await fixture.manifest({ 'test:browser': 'playwright test tests/missing', 'test:dist': 'node --test tests/distribution.test.js' });
  const failed = fixture.scan();
  assert.equal(failed.status, 2);
  assert.deepEqual(failed.collectionFailures[0].configs, ['package.json#scripts.test:browser']);
  await fixture.manifest({ 'test:dist': 'node --test tests/distribution.test.js' });
  await writeFile(join(fixture.pkg, 'vitest.config.js'), "export default { test: { include: ['never/*.test.js'] } };\n");
  assert.equal(fixture.scan().status, 2, 'a literal Node entry must not hide an empty Vitest collection');
});

test('collection follows a direct Playwright script filter and refuses shell programs', async t => {
  const fixture = await collectionFixture(t, {
    'tests/browser/collected.spec.js': collectedTest,
    'tests/outside/orphan.spec.js': collectedTest,
  }, { 'test:browser': 'playwright test tests/browser --workers=1' });
  const filtered = fixture.scan();
  assert.equal(filtered.status, 1);
  assert.deepEqual(filtered.orphans.map(value => value.file), ['packages/ui/tests/outside/orphan.spec.js']);
  assert.deepEqual(filtered.collectionFailures, []);
  await fixture.manifest({ 'test:browser': 'playwright test tests --workers=1' });
  assert.equal(fixture.scan().status, 0);
  for (const command of ['playwright test tests && echo unsupported', 'CI=1 playwright test tests', 'playwright test tests/*.spec.js']) {
    await fixture.manifest({ 'test:browser': command });
    const refused = fixture.scan();
    assert.equal(refused.status, 2);
    assert.match(refused.collectionFailures[0].error, /shell syntax is unsupported/);
  }
});

test('Playwright collection preserves project arguments and deduplicates shared files', async t => {
  const fixture = await collectionFixture(t, {
    'browser.runner.js': "export default { projects: [" +
      "{ name: 'selected', testDir: './tests/selected' }," +
      "{ name: 'duplicate', testDir: './tests/selected' }," +
      "{ name: 'other', testDir: './tests/other' }] };\n",
    'tests/selected/a.spec.js': collectedTest,
    'tests/other/b.spec.js': collectedTest,
  }, { 'test:browser': 'playwright test --config browser.runner.js --project=selected --project=duplicate' });
  const filtered = fixture.scan();
  assert.equal(filtered.status, 1);
  assert.deepEqual(filtered.orphans.map(value => value.file), ['packages/ui/tests/other/b.spec.js']);
  assert.deepEqual(filtered.collectionFailures, []);
  await fixture.manifest({ 'test:browser': 'playwright test --config browser.runner.js --project=selected --project=duplicate --project=other' });
  assert.equal(fixture.scan().status, 0);
});

test('Playwright resolves computed config paths and collection errors remain failures', async t => {
  const fixture = await collectionFixture(t, {
    'playwright.config.js': "const directory = './tests/' + 'browser'; export default { testDir: directory, testMatch: [/\\.spec\\.js$/] };\n",
    'tests/browser/good.spec.js': collectedTest,
  });
  assert.equal(fixture.scan().status, 0);
  await fixture.manifest({ 'test:missing': 'playwright test never-collected.spec.js' });
  const missing = fixture.scan();
  assert.equal(missing.status, 2);
  assert.equal(missing.collectionFailures.length, 1, 'a passing config must not hide a refused script collection');
  assert.match(missing.collectionFailures[0].error, /No tests found/);
  assert.deepEqual(missing.orphans, []);
  await fixture.manifest({});
  await writeFile(join(fixture.pkg, 'tests/browser/good.spec.js'), "throw new Error('Declaration refused intentionally');\n");
  const refused = fixture.scan();
  assert.equal(refused.status, 2);
  assert.equal(refused.collectionFailures.length, 1);
  assert.match(refused.collectionFailures[0].error, /Declaration refused intentionally/);
  assert.deepEqual(refused.orphans, []);
});

test('collection reports structured stdout failures and stderr within a bounded diagnostic', async t => {
  const fixture = await collectionFixture(t, {
    'tests/browser/broken.spec.js': "console.error('declaration stderr context'); throw Error('declaration reason: ' + 'x'.repeat(20000));\n",
  }, { 'test:browser': 'playwright test tests/browser' });
  const result = fixture.scan();
  assert.equal(result.status, 2);
  const diagnostic = result.collectionFailures[0].error;
  assert.match(diagnostic, /status=1/);
  assert.match(diagnostic, /declaration reason:/);
  assert.match(diagnostic, /declaration stderr context/);
  assert.match(diagnostic, /\[truncated\]/);
  assert.ok(diagnostic.length <= 6000);
});

test('collection imports runtime dependencies only when its ordinary fixture executes', async t => {
  const fixture = await collectionFixture(t, {
    'tests/browser/lazy.spec.js': "import { test } from '@playwright/test';\n" +
      "test.beforeAll(async () => { await import('./not-built.js'); });\n" +
      "test('needs a built runtime', async () => {});\n",
  }, { 'test:browser': 'playwright test tests/browser' });
  const listed = fixture.scan();
  assert.equal(listed.status, 0);
  assert.deepEqual(listed.collectionFailures, []);
  const cli = createRequire(join(fixture.pkg, 'package.json')).resolve('@playwright/test/cli');
  const executed = spawnSync(process.execPath, [cli, 'test', 'tests/browser', '--reporter=json'], {
    cwd: fixture.pkg, encoding: 'utf8', timeout: 30_000, maxBuffer: 4 * 1024 * 1024,
  });
  assert.equal(executed.status, 1, 'A missing runtime must still fail execution');
  assert.match(executed.stdout, /not-built\.js/);
});

test('a failing Vitest config is not hidden by another successful runner', async t => {
  const fixture = await collectionFixture(t, {
    'vitest.config.js': "throw Error('vitest declaration refused');\n",
    'tests/browser/a.spec.js': collectedTest,
  }, { 'test:browser': 'playwright test tests/browser' });
  const result = fixture.scan();
  assert.equal(result.status, 2);
  assert.equal(result.collectionFailures.length, 1);
  assert.deepEqual(result.collectionFailures[0].configs, ['vitest.config.js']);
  assert.match(result.collectionFailures[0].error, /vitest declaration refused/);
});

test('controller edits invalidate the controller and Console but preserve upstream Turbo keys', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'omni-turbo-inputs-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const root = new URL('../../', import.meta.url);
  const copy = async file => {
    await mkdir(dirname(join(directory, file)), { recursive: true });
    await copyFile(new URL(file, root), join(directory, file));
  };
  // Reproduce the workspace graph with just the real manifests and one source.
  for (const file of ['package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'turbo.json',
    'apps/omnitron/package.json', 'apps/omnitron/webapp/package.json']) await copy(file);
  for (const entry of await readdir(new URL('packages/', root), { withFileTypes: true }))
    if (entry.isDirectory()) await copy('packages/' + entry.name + '/package.json');
  const turbo = createRequire(import.meta.url).resolve('turbo/bin/turbo');
  const plan = async revision => {
    await writeFile(join(directory, 'apps/omnitron/controller.ts'), 'export const revision = ' + revision);
    const result = spawnSync(process.execPath, [turbo, 'run', 'build', '--filter=@omnitron-dev/omnitron',
      '--filter=@omnitron/console', '--dry=json'], {
      cwd: directory, encoding: 'utf8', timeout: 30_000, maxBuffer: 4 * 1024 * 1024,
      env: { PATH: process.env.PATH, HOME: directory, TURBO_TELEMETRY_DISABLED: '1',
        TURBO_CACHE_DIR: join(directory, '.turbo/cache'), TURBO_NO_UPDATE_NOTIFIER: '1' },
    });
    assert.equal(result.status, 0, result.stderr || result.error?.message);
    return new Map(JSON.parse(result.stdout).tasks.map(task => [task.taskId, task.hash]));
  };
  const before = await plan(1), after = await plan(2);
  assert.ok(before.size > 2);
  assert.deepEqual([...after.keys()].sort(), [...before.keys()].sort());
  const changed = [...after.keys()].filter(id => before.get(id) !== after.get(id));
  assert.deepEqual(changed.sort(), ['@omnitron-dev/omnitron#build', '@omnitron/console#build']);
  t.diagnostic((before.size - changed.length) + ' of ' + before.size + ' build keys retained');
});

test('strict Turbo mode carries the isolated test endpoints and home into the test cache key', () => {
  const turbo = createRequire(import.meta.url).resolve('turbo/bin/turbo');
  const result = spawnSync(process.execPath, [turbo, 'test', '--filter=@omnitron-dev/omnitron', '--only', '--dry=json', '--env-mode=strict'], {
    cwd: fileURLToPath(new URL('../../', import.meta.url)), encoding: 'utf8', timeout: 30_000, maxBuffer: 4 * 1024 * 1024,
    env: { ...process.env, TEST_POSTGRES_PORT: '25432', TEST_DATABASE_URL: 'postgresql://test:test@127.0.0.1:25432/test',
      OMNITRON_HOME: '/private-test-home', DOCKER_HOST: 'unix:///private-test-docker.sock' },
  });
  assert.equal(result.status, 0, result.stderr);
  const task = JSON.parse(result.stdout).tasks.find(value => value.taskId === '@omnitron-dev/omnitron#test');
  assert.equal(task.envMode, 'strict');
  for (const name of ['TEST_POSTGRES_PORT', 'TEST_DATABASE_URL', 'OMNITRON_HOME']) {
    assert.ok(task.environmentVariables.configured.some(value => value.startsWith(name + '=')), name + ' must be hashed and forwarded');
  }
  assert.ok(task.environmentVariables.passthrough.some(value => value.startsWith('DOCKER_HOST=')));
});

for (const [up, suite, down] of [[0, 0, 0], [2, 0, 0], [0, 7, 0], [0, 0, 9], [0, 7, 9]]) {
  test(`compose up=${up}, tests=${suite}, compose down=${down}`, { skip: process.platform === 'win32' }, async t => {
    const directory = await mkdtemp(join(tmpdir(), 'omni-test-ci-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    await copyFile(new URL('./workspace-test.mjs', import.meta.url), join(directory, 'test-ci.mjs'));
    // The extensionless docker fixture must not inherit a parent workspace's ESM mode.
    await writeFile(join(directory, 'package.json'), JSON.stringify({ type: 'commonjs' }));
    const trace = join(directory, 'trace');
    const source = "const fs = require('node:fs'); fs.appendFileSync(process.env.TRACE, JSON.stringify(process.argv.slice(2)) + '\\n');";
    await writeFile(join(directory, 'docker'), '#!/usr/bin/env node\n' + source +
      `process.exit(process.argv.includes('up') ? ${up} : ${down});`, { mode: 0o755 });
    const bin = join(directory, 'node_modules/turbo/bin');
    await mkdir(bin, { recursive: true });
    await writeFile(join(bin, 'turbo'), source + `process.exit(${suite});`);
    const result = spawnSync(process.execPath, [join(directory, 'test-ci.mjs')], {
      env: { ...process.env, TRACE: trace, PATH: directory + delimiter + process.env.PATH },
      encoding: 'utf8', timeout: 15_000,
    });
    assert.equal(result.status, up || suite || down, result.stderr);
    const calls = (await readFile(trace, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    assert.match(calls[0][2], /^omni-ci-[0-9a-f-]{36}$/);
    assert.deepEqual(calls.at(-1).slice(0, 5), calls[0].slice(0, 5));
    assert.deepEqual(calls.at(-1).slice(5), ['down', '-v']);
    assert.deepEqual(calls.slice(1, -1), up ? [] : [['test', '--continue=dependencies-successful']]);
  });
}
