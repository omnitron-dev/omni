import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { checkArchive, checkedDownload, installFrozen, managerPin, registrySettings, sharedManager } from './registry.js';
import { registry, registryClient, registryLogin, requireRegistryRun, withRegistrySession } from '../.xec/release/registry-reader.js';
import { consumerNpm } from '../.xec/release/packages.js';
import { transferEnvironment } from '../.xec/release/registry-transfer.js';
import { baselineInput, restoreBaseline } from '../.xec/native-baseline.js';

test('the registry reader resolves the client shipped with the active Node installation', async () => {
  assert.equal(typeof (await registryClient()).loginCouch, 'function');
});

test('Actions cannot request a local registry account, including via the login adapter', async t => {
  const original = process.env.GITHUB_ACTIONS;
  t.after(() => {
    if (original === undefined) delete process.env.GITHUB_ACTIONS;
    else process.env.GITHUB_ACTIONS = original;
  });
  process.env.GITHUB_ACTIONS = 'true';
  t.mock.method(await registryClient(), 'loginCouch', () => assert.fail('unexpected login'));
  for (const role of ['reader', 'publisher']) await assert.rejects(registryLogin(role, 'fixture'), /unavailable in Actions/);
});

test('CI and preparation jobs bootstrap from the same public registry without a registry secret or write permission', async () => {
  const actions = new Set();
  for (const name of ['ci', 'prepare-npm', 'prepare-vendored-sdk', 'qualify-managed-handoff', 'qualify-system-transition']) {
    const workflow = await readFile(new URL('./workflows/' + name + '.yml', import.meta.url), 'utf8');
    const managers = [...workflow.matchAll(/- run: node \.github\/registry\.js --preflight\r?\n +- uses: xec-sh\/xec\/\.github\/actions\/setup-pnpm@([a-f0-9]{40})\s*$/gm)];
    assert.equal(managers.length, name === 'ci' ? 6 : 1, name);
    for (const match of managers) actions.add(match[1]);
    if (name !== 'ci') assert.match(workflow, /if: github\.ref == 'refs\/heads\/main'/);
    assert.match(workflow, /node (?:"\$GITHUB_WORKSPACE\/)?\.github\/registry\.js/);
    assert.doesNotMatch(workflow, /pnpm\/action-setup|pnpm install|OMNITRON_REGISTRY_|secrets\.|NPM_TOKEN|NODE_AUTH_TOKEN|:\s+write\b/);
  }
  assert.equal(actions.size, 1);
});

const lock = await readFile(new URL('../pnpm-lock.yaml', import.meta.url), 'utf8');
const { packageManager } = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
const env = { GITHUB_ACTIONS: 'true', GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/heads/main',
  GITHUB_REPOSITORY: 'omnitron-dev/omni', RUNNER_TEMP: '/tmp', GITHUB_ENV: 'environment', GITHUB_PATH: 'path' };

test('anonymous dependency checks allow merge refs only for pull requests targeting main', () => {
  requireRegistryRun(env);
  requireRegistryRun({ ...env, GITHUB_EVENT_NAME: 'workflow_dispatch' });
  const pr = { ...env, GITHUB_EVENT_NAME: 'pull_request', GITHUB_REF: 'refs/pull/12/merge', GITHUB_BASE_REF: 'main' };
  const check = { allowPullRequest: true };
  requireRegistryRun(pr, check);
  assert.throws(() => requireRegistryRun(pr));
  for (const change of [{ GITHUB_EVENT_NAME: 'push' }, { GITHUB_EVENT_NAME: 'pull_request_target' },
    { GITHUB_REF: 'refs/pull/12/head' }, { GITHUB_REF: 'refs/heads/main' }, { GITHUB_BASE_REF: 'other' },
    { GITHUB_REPOSITORY: 'example/fork' }, { GITHUB_ACTIONS: 'false' }, { GITHUB_ENV: '' }])
    assert.throws(() => requireRegistryRun({ ...pr, ...change }, check));
  for (const key of ['OMNITRON_REGISTRY_READ_PASSWORD', 'NODE_AUTH_TOKEN', 'NPM_TOKEN', 'npm_config__authToken',
    'NPM_CONFIG_//registry.omnitron.dev/:_authToken', 'pnpm_config__password'])
    assert.throws(() => requireRegistryRun({ ...env, [key]: 'fixture' }), /without credentials/);
});

test('download omits credentials, rejects redirects and checks the pinned bytes, with no fallback login', async () => {
  const bytes = Buffer.from('fixture archive');
  const pin = { url: registry + 'archive.tgz', integrity: 'sha512-' + createHash('sha512').update(bytes).digest('base64') };
  const request = async (url, options) => {
    assert.equal(url, pin.url);
    assert.equal(options.credentials, 'omit');
    assert.equal(options.redirect, 'error');
    assert.equal(options.headers, undefined);
    return new Response(bytes);
  };
  assert.deepEqual(await checkedDownload(pin, request), bytes);
  await assert.rejects(checkedDownload({ ...pin, url: 'https://other.invalid/archive.tgz' }, request), /Unexpected archive/);
  await assert.rejects(checkedDownload({ ...pin, integrity: 'changed' }, request), /integrity/);
  await assert.rejects(checkedDownload(pin, async () => new Response(null, { status: 401 })), /401/);
});

test('the action manager is bound to the exact checkout archive, including in other worktrees', () => {
  const pin = managerPin(packageManager, lock, 'linux', 'x64');
  const runner = { GITHUB_WORKSPACE: '/source', PNPM_CONFIG_HOME: '/tools', PNPM_CONFIG_REGISTRY: registry,
    OMNI_PNPM_PIN: pin.version + ':' + pin.integrity };
  for (const cwd of ['/source', '/previous']) {
    assert.equal(sharedManager(pin, runner, cwd), join('/tools', 'bin', 'pnpm'));
    assert.throws(() => sharedManager({ ...pin, integrity: 'changed' }, runner, cwd), /pin changed/);
  }
  const earlier = { ...pin, version: '12.0.0' };
  assert.equal(sharedManager(earlier, runner, '/previous'), undefined);
  assert.throws(() => sharedManager(earlier, runner, '/source'), /pin changed/);
  assert.throws(() => sharedManager(pin, { ...runner, PNPM_CONFIG_HOME: '' }, '/source'), /verified Xec/);
  assert.throws(() => sharedManager(pin, { ...runner, PNPM_CONFIG_REGISTRY: 'https://other.invalid/' }, '/source'), /verified Xec/);
});

test('the legacy and tree archive GETs retry gateway responses but never authentication or integrity', async () => {
  const bytes = Buffer.from('tree fixture');
  const pin = { url: registry + 'archive.tgz', integrity: 'sha512-' + createHash('sha512').update(bytes).digest('base64') };
  const download = async (statuses, reason) => {
    let signal;
    const task = checkedDownload(pin, async (url, options) => {
      signal ??= options.signal;
      assert.equal(options.signal, signal);
      assert.equal(options.credentials, 'omit');
      assert.equal(options.redirect, 'error');
      assert.equal(url, pin.url);
      assert.ok(statuses.length);
      const status = statuses.shift();
      return new Response(status === 200 ? bytes : 'wrong', { status });
    }, async (ms, _, options) => {
      assert.equal(options.signal, signal);
      assert.ok(ms >= 1000 && ms < 5000);
    });
    if (reason) await assert.rejects(task, reason);
    else assert.deepEqual(await task, bytes);
    assert.equal(statuses.length, 0);
  };
  await download([502, 503, 504, 200]);
  await download([502, 502, 502, 502], /download failed: 502/);
  await download([403], /download failed: 403/);
  await download([503, 206], /integrity mismatch/);
});

test('the bootstrap requires a unique manager archive in the package manager section', () => {
  const pin = managerPin(packageManager, lock, 'linux', 'x64');
  assert.equal(pin.url, registry + '@pnpm/exe.linux-x64/-/exe.linux-x64-' + pin.version + '.tgz');
  assert.throws(() => managerPin('pnpm@latest', lock));
  for (const field of ['specifier', 'version']) {
    const changed = lock.replace('        ' + field + ': ' + pin.version, '        ' + field + ': 1.0.0');
    assert.throws(() => managerPin(packageManager, changed, 'linux', 'x64'), /manager version/);
  }
  assert.throws(() => managerPin(packageManager, lock.replace('      pnpm:', '      pnpm:\n      pnpm:'), 'linux', 'x64'), /manager version/);
  assert.throws(() => managerPin(packageManager, lock.replaceAll('exe.linux-x64', 'exe.fake'), 'linux', 'x64'));
  assert.throws(() => checkArchive(Buffer.from('unreviewed'), pin), /integrity/);
});

test('the migration allowance expires and cannot be reused with a changed lock', () => {
  const end = Date.parse('2026-12-13T15:40:00Z');
  assert.deepEqual(transferEnvironment(lock, end), {});
  assert.deepEqual(transferEnvironment(lock + '# change', end - 1), {});
  const settings = transferEnvironment(lock, end - 1);
  if (settings.PNPM_CONFIG_MINIMUM_RELEASE_AGE_EXCLUDE) {
    const versions = JSON.parse(settings.PNPM_CONFIG_MINIMUM_RELEASE_AGE_EXCLUDE);
    assert.equal(new Set(versions).size, 1526);
    assert(versions.every(entry => !entry.includes('*') && lock.includes(entry)));
  }
});

for (const failing of [false, true]) test('anonymous frozen install precedes the rebuild, installer failure=' + failing, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'registry-check-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const calls = [];
  const settings = await registrySettings(dir);
  assert.equal(settings.NPM_CONFIG_REGISTRY, registry);
  assert.equal(await readFile(settings.NPM_CONFIG_GLOBALCONFIG, 'utf8'), '');
  assert.equal(await readFile(settings.NPM_CONFIG_USERCONFIG, 'utf8'),
    ['registry', '@xec-sh:registry', '@kysera:registry', '@omnitron-dev:registry'].map(key => key + '=' + registry + '\n').join(''));
  const run = () => installFrozen('pnpm', settings, (bin, args, options) => {
    calls.push(args);
    assert.equal(bin, 'pnpm');
    assert.deepEqual(options.env, settings);
    if (args[0] === 'install') {
      assert(args.includes('--frozen-lockfile') && args.includes('--ignore-scripts') && args.includes('--ignore-pnpmfile'));
      assert.equal(args.at(-1), registry);
      assert(existsSync(options.env.NPM_CONFIG_USERCONFIG));
      if (failing) throw Error('install failed');
    } else {
      assert(!existsSync(join(dir, 'auth.ini')));
      assert(args.includes('rebuild') && args.includes('--pending'));
    }
  });
  if (failing) assert.throws(run, /install failed/);
  else run();
  assert.equal(calls.length, failing ? 1 : 2);
  assert(!existsSync(join(dir, 'auth.ini')));
});

test('npm consumers separate downloads and lifecycle scripts for public and explicitly authenticated installs', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'registry-consumer-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await withRegistrySession(dir, 'fixture', async file => {
    const { stat } = await import('node:fs/promises');
    assert.equal((await stat(file)).mode & 0o777, 0o600);
    for (const action of ['install', 'ci']) {
      const job = consumerNpm(dir, { CI: 'true' }, action, { file });
      assert.equal(job.shell, false);
      assert(job.args.includes('--ignore-scripts'));
      assert(job.args.includes('--userconfig=' + file));
      assert(job.args.includes('--registry=' + registry));
      assert(!JSON.stringify(job).includes('fixture'));
    }
    assert.throws(() => consumerNpm(dir, {}, 'rebuild', { file }), /Invalid npm/);
  });
  assert(!existsSync(join(dir, 'auth.ini')));
  const rebuild = consumerNpm(dir, {}, 'rebuild');
  assert(!rebuild.args.some(arg => arg.includes('userconfig') || arg === '--ignore-scripts'));
  assert(consumerNpm(dir, {}, 'install', { lockOnly: true }).args.includes('--package-lock-only'));
  for (const action of ['install', 'ci']) {
    const { args } = consumerNpm(dir, {}, action);
    assert(args.includes('--ignore-scripts'));
    assert(!args.some(arg => arg.includes('userconfig')));
    assert(args.includes('--registry=' + registry));
    for (const scope of ['@omnitron-dev', '@xec-sh', '@kysera']) assert(args.includes('--' + scope + ':registry=' + registry));
  }
});

const previous = 'a'.repeat(40);
const digest = '3'.repeat(64);
const input = { PREVIOUS: previous, CANDIDATE: 'b'.repeat(40), TARGET_NODE: '24.10.0',
  PREVIOUS_QUALIFICATION: '132:' + 'c'.repeat(40) + ':' + digest };

test('reject ambiguous receiver pins, unsafe IDs and self transitions', () => {
  for (const pin of ['', '0', '9007199254740993:' + previous + ':' + digest,
    '12:' + previous + ':' + digest, input.PREVIOUS_QUALIFICATION + '/foo'])
    assert.throws(() => baselineInput({ ...input, PREVIOUS_QUALIFICATION: pin }));
  assert.throws(() => baselineInput({ ...input, CANDIDATE: previous }));
  assert.throws(() => baselineInput({ ...input, TARGET_NODE: 'latest' }));
});

test('only the exact previously qualified receiver can reach the rehearsal', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'native-receiver-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const calls = [];
  const provider = {
    async ci(c) { calls.push('ci'); assert.equal(c.commit, previous); assert.equal(c.observeOnly, true); },
    async native(c, saved) {
      calls.push('native'); assert.equal(saved.runId, 132);
      assert.deepEqual(c.receiver, { runId: 132, digest, candidate: input.CANDIDATE });
      return { id: saved.runId, commit: c.commit, workflowCommit: c.commit, attempt: 1 };
    },
  };
  const retain = async options => {
    assert.equal(options.readerCommit, input.CANDIDATE);
    assert.equal(options.evidence.id, 132);
    const runtime = join(options.directory, 'runtime');
    await mkdir(runtime, { recursive: true });
    return runtime;
  };
  const manifest = { sha256: digest, nodeVersion: 'v24.10.0', platform: 'linux', arch: process.arch };
  const restore = change => restoreBaseline({ ...input, RUNNER_TEMP: dir }, provider, retain, async () => ({ ...manifest, ...change }));
  for (const change of [{sha256: '0'.repeat(64)}, {arch:'other'}, {platform:'other'}, {nodeVersion:'v24.9.0'}]) {
    await assert.rejects(restore(change), /differs/);
    assert(!existsSync(join(dir, 'omnitron-handoff-' + previous)));
  }
  await restore({});
  assert(existsSync(join(dir, 'omnitron-handoff-' + previous)));
  assert.equal(calls.join(' '), Array(5).fill('ci native').join(' '));
});
