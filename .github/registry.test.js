import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { checkArchive, installFrozen, managerPin } from './registry.js';
import { registry, registryClient, requireTrustedRun, withRegistrySession } from '../.xec/release/registry-reader.js';

test('the registry reader resolves the client shipped with the active Node installation', async () => {
  assert.equal(typeof (await registryClient()).loginCouch, 'function');
});

test('all external preparation jobs install the locked package manager through the private reader', async () => {
  for (const name of ['prepare-npm', 'prepare-vendored-sdk']) {
    const workflow = await readFile(new URL('./workflows/' + name + '.yml', import.meta.url), 'utf8');
    assert.match(workflow, /if: github\.ref == 'refs\/heads\/main'/);
    assert.match(workflow, /OMNITRON_REGISTRY_READ_PASSWORD: .*\n +run: node \.github\/registry\.js/);
    assert.doesNotMatch(workflow, /pnpm\/action-setup|pnpm install|REGISTRY_PUBLISH/);
  }
});
import { consumerNpm } from '../.xec/release/packages.js';
import { transferEnvironment } from '../.xec/release/registry-transfer.js';
import { baselineInput, restoreBaseline } from '../.xec/native-baseline.js';

const lock = await readFile(new URL('../pnpm-lock.yaml', import.meta.url), 'utf8');
const { packageManager } = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
const env = { GITHUB_ACTIONS: 'true', GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/heads/main',
  GITHUB_REPOSITORY: 'omnitron-dev/omni', RUNNER_TEMP: '/tmp', GITHUB_ENV: 'environment', GITHUB_PATH: 'path' };

test('only protected source contexts can request registry credentials', () => {
  requireTrustedRun(env);
  requireTrustedRun({ ...env, GITHUB_EVENT_NAME: 'workflow_dispatch' });
  for (const change of [{ GITHUB_EVENT_NAME: 'pull_request' }, { GITHUB_EVENT_NAME: 'pull_request_target' },
    { GITHUB_REF: 'refs/heads/topic' }, { GITHUB_REPOSITORY: 'example/fork' }, { GITHUB_ACTIONS: 'false' }])
    assert.throws(() => requireTrustedRun({ ...env, ...change }));
});

test('the bootstrap requires a unique manager archive in the package manager section', () => {
  const pin = managerPin(packageManager, lock, 'linux', 'x64');
  assert.equal(pin.url, registry + '@pnpm/exe.linux-x64/-/exe.linux-x64-' + pin.version + '.tgz');
  assert.throws(() => managerPin('pnpm@latest', lock));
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

for (const failing of [false, true]) test('registry credentials end before rebuild, installer failure=' + failing, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'registry-check-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const calls = [];
  const run = installFrozen(dir, 'pnpm', 'fixture', { CI: 'true' }, (bin, args, options) => {
    calls.push(args);
    assert.equal(bin, 'pnpm');
    if (args[0] === 'install') {
      assert(args.includes('--frozen-lockfile') && args.includes('--ignore-scripts') && args.includes('--ignore-pnpmfile'));
      assert.equal(args.at(-1), registry);
      assert(existsSync(options.env.NPM_CONFIG_USERCONFIG));
      if (failing) throw Error('install failed');
    } else {
      assert.equal(options.env.NPM_CONFIG_USERCONFIG, undefined);
      assert(!existsSync(join(dir, 'auth.ini')));
      assert(args.includes('rebuild') && args.includes('--pending'));
    }
  });
  if (failing) await assert.rejects(run, /install failed/);
  else await run;
  assert.equal(calls.length, failing ? 1 : 2);
  assert(!existsSync(join(dir, 'auth.ini')));
});

test('npm installs private dependencies without executing lifecycle scripts in the authenticated phase', async t => {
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
  assert(!consumerNpm(dir, {}, 'install').args.includes('--ignore-scripts'));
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
