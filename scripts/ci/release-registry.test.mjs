import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { releaseCommand, ReleaseCommandError } from '@xec-sh/ops/release';
import { assertReleaseVersionAvailable, authenticatedRegistryCommand, controllerSession, projectReleaseCommand, releaseRegistry } from '../../.xec/release-registry.js';
import { releaseProgress, uploadProgress } from '../../.xec/release/progress.js';
import { installWorkspace } from '../../.xec/commands/workspace-install.js';

test('workspace setup uses a reader only for the install and closes it before the pending builds', async () => {
  const calls = [];
  let file;
  const session = async (root, target, role) => {
    assert.equal(root, '.');
    assert.equal(target, releaseRegistry());
    assert.equal(role, 'reader');
    return 'fixture';
  };
  const run = async (cwd, exe, args, { env }) => {
    assert.equal(cwd, '.');
    assert.equal(exe, 'pnpm');
    assert.equal(env.PNPM_CONFIG_REGISTRY, releaseRegistry());
    calls.push(args);
    if (args[0] === 'install') {
      assert.ok(args.includes('--ignore-scripts'));
      file = env.NPM_CONFIG_USERCONFIG;
      assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
    } else {
      assert.equal(env.NPM_CONFIG_USERCONFIG, undefined);
      await assert.rejects(fs.stat(file), { code: 'ENOENT' });
    }
  };
  await assert.rejects(installWorkspace('.', {}, { session, run }), /managed-registry/);
  await installWorkspace('.', { managedRegistry: true, lockfileOnly: true }, { session, run });
  assert.equal(calls.length, 1);
  assert.ok(calls[0].includes('--lockfile-only'));
  await assert.rejects(fs.stat(file), { code: 'ENOENT' });
  await installWorkspace('.', { managedRegistry: true }, { session, run });
  assert.equal(calls.length, 3);
  assert.ok(calls[1].includes('--frozen-lockfile'));
  assert.ok(calls[2].includes('rebuild') && calls[2].includes('--pending'));
});

test('registry operations remain private and never accept a different host or scope', async () => {
  const target = 'https://registry.omnitron.dev/';
  assert.equal(releaseRegistry(), target);
  assert.equal(releaseRegistry('http://127.0.0.1:4765/'), 'http://127.0.0.1:4765/');
  for (const host of ['https://registry.npmjs.org/', target + 'subpath', 'https://registry.omnitron.dev.invalid/'])
    assert.throws(() => releaseRegistry(host), /Omnitron releases/);
  const calls = [];
  const run = projectReleaseCommand(target, (_cwd, _command, args) => calls.push(args));
  const args = ['publish', 'pkg.tgz', '--access', 'public', '--registry', target, '--@omnitron-dev:registry=' + target];
  await run('.', 'npm', args);
  assert.equal(calls[0][3], 'restricted');
  assert.equal(args[3], 'public');
  for (const bad of [args.slice(0, -1), args.with(6, '--@other:registry=' + target),
    [...args, '--access=public'], [...args, '--registry=https://example.com/']])
    assert.throws(() => run('.', 'npm', bad));
  assert.equal(calls.length, 1);
});

test('local status reports the exact workflow before any archives exist and cannot dispatch it again', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'omni-dispatch-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const version = '1.0.0', commit = 'c'.repeat(40), intent = '12c4183c-fdfd-43fa-ad41-61581a107db9';
  const status = () => releaseProgress(root, { version, commit, packages: [{ name: 'pkg' }] }, releaseRegistry());
  assert.equal((await status()).phase, 'no-sealed-archives');
  const dir = path.join(root, '.release-artifacts', version);
  await fs.mkdir(dir, { recursive: true });
  const file = path.join(dir, 'dispatch-' + commit + '.json');
  await fs.writeFile(file, JSON.stringify({ version, commit, intent }));
  assert.equal((await status()).dispatch.intent, intent);
  await fs.writeFile(file, JSON.stringify({ version, commit, intent, runId: 41, detail: 'private' }));
  const waiting = await status();
  assert.equal(waiting.phase, 'waiting-for-preparation');
  assert.equal(waiting.localOnly, true);
  assert.equal(waiting.dispatch.url, 'https://github.com/omnitron-dev/omni/actions/runs/41');
  assert.ok(!JSON.stringify(waiting).includes('private'));
  await fs.writeFile(file, 'null');
  await assert.rejects(status(), /Invalid npm preparation request/);
});

test('status distinguishes unconfirmed dispatch, explicit refusal and a different registry', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'omni-upload-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const name = '@omnitron-dev/sample', version = '1.0.0', registry = releaseRegistry();
  const file = path.join(dir, 'sample.tgz'), integrity = 'sha512-' + Buffer.alloc(64).toString('base64');
  const batch = { artifacts: [{ name, version, file, integrity }] };
  const journal = path.join(dir, 'publication.jsonl');
  const dispatched = { name, registry, integrity, state: 'dispatching' };
  const write = records => fs.writeFile(journal, records.map(row => JSON.stringify(row)).join('\n') + '\n');
  for (const tail of [[], [{ name, registry, state: 'unconfirmed', code: 'ECONNRESET' }]]) {
    await write([dispatched, ...tail]);
    assert.deepEqual((await uploadProgress(batch, registry)).uncertain, [name]);
  }
  await write([dispatched, { name, registry, state: 'unconfirmed', code: 'E403' }]);
  assert.deepEqual((await uploadProgress(batch, registry)).rejected, [{ name, code: 'E403' }]);
  await write([{ name, registry, state: 'unconfirmed', code: 'E403' }]);
  await assert.rejects(uploadProgress(batch, registry), /journal differs/);
  await write([{ ...dispatched, registry: 'http://127.0.0.1:8123/' }]);
  assert.equal((await uploadProgress(batch, registry)).unattempted, 1);
  await write([{ ...dispatched, integrity: 'foreign' }]);
  await assert.rejects(uploadProgress(batch, registry), /journal differs/);
  const waiting = { ...dispatched, state: 'awaiting-registry', accepted: true };
  const confirmed = { ...dispatched, state: 'registry-confirmed' };
  const refusal = { ...dispatched, state: 'unconfirmed', code: 'E403' };
  await write([dispatched, refusal, dispatched, waiting, confirmed]);
  assert.equal((await uploadProgress(batch, registry)).confirmed, 1);
  for (const records of [
    [dispatched, waiting, refusal],
    [dispatched, confirmed, waiting],
    [dispatched, { ...refusal, code: 'ECONNRESET' }, refusal],
    [{ ...dispatched, attempt: 2 }, { ...refusal, attempt: 1 }],
  ]) {
    await write(records);
    await assert.rejects(uploadProgress(batch, registry), /journal differs/);
  }
});

const packages = Array.from({ length: 35 }, (_, index) => ({ name: `@fixture/package-${index}`, version: '0.3.5' }));

test('controller accounts cannot authenticate another registry or an arbitrary role', async () => {
  let touched = false;
  const unexpected = () => { touched = true; };
  await assert.rejects(controllerSession('.', 'http://localhost:5000/', 'publisher', unexpected), /private registry/);
  await assert.rejects(controllerSession('.', releaseRegistry(), 'other', unexpected), /private registry/);
  assert.equal(touched, false);
});

test('registry configuration is ephemeral, including a failed submission, and is never inherited by builds or git', async () => {
  const files = [];
  const run = authenticatedRegistryCommand('fixture', async (_cwd, binary, args, options) => {
    const file = options?.env?.NPM_CONFIG_USERCONFIG;
    if (['git', 'gh', 'node'].includes(binary) || args[0] === 'run') return assert.equal(file, undefined);
    files.push(file);
    assert.equal(file, options.env.npm_config_userconfig);
    assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
    assert.match(await fs.readFile(file, 'utf8'), /registry\.omnitron\.dev\/:_authToken=fixture/);
    if (args[0] === 'publish') throw Error('lost response');
  });
  const registry = releaseRegistry();
  await run('.', 'pnpm', ['install', '--frozen-lockfile', '--ignore-scripts']);
  await run('.', 'pnpm', ['run', 'build']);
  for (const command of ['git', 'gh', 'node']) await run('.', command, []);
  await assert.rejects(run('.', 'npm', ['view', 'abc', '--registry', 'https://other.invalid']), /outside/);
  await assert.rejects(projectReleaseCommand(registry, run)('.', 'npm', [
    'publish', 'pkg.tgz', '--access', 'public', '--registry', registry, '--@omnitron-dev:registry=' + registry,
  ]), /lost response/);
  assert.equal(files.length, 2);
  for (const file of files) await assert.rejects(fs.stat(file), { code: 'ENOENT' });
});

function document(name, versions, latest, extraTags = {}) {
  return { name, 'dist-tags': { latest, ...extraTags }, versions: Object.fromEntries(versions.map(version => [version, { name, version }])) };
}

async function registryFixture(t, reply) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'release-registry-'));
  const requests = [];
  const server = http.createServer((request, response) => {
    const name = decodeURIComponent(new URL(request.url, 'http://localhost').pathname.slice(1));
    requests.push({ name, method: request.method });
    response.setHeader('content-type', 'application/json');
    if (request.method !== 'GET') { response.writeHead(405).end('{"error":"read only"}'); return; }
    const result = reply(name);
    response.writeHead(result.status ?? 200).end(JSON.stringify(result.body));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await fs.rm(directory, { recursive: true, force: true });
  });
  const registry = `http://127.0.0.1:${server.address().port}/`;
  const npmrc = path.join(directory, 'npmrc');
  // A caller's scoped registry must not divert the explicit release registry.
  await fs.writeFile(npmrc, '@fixture:registry=http://127.0.0.1:1/\nfetch-retries=0\nupdate-notifier=false\n');
  const env = { ...process.env, NPM_CONFIG_USERCONFIG: npmrc, NPM_CONFIG_CACHE: path.join(directory, 'cache'),
    npm_config_userconfig: npmrc, npm_config_cache: path.join(directory, 'cache') };
  const options = { registry, env, run: (cwd, executable, args, settings) => releaseCommand(cwd, executable, args, { ...settings, timeoutMs: 15_000 }) };
  return { directory, requests, options };
}

test('real npm checks every public package and admits an unused common version without mutations', { timeout: 60_000 }, async t => {
  const fixture = await registryFixture(t, name => name.endsWith('-34')
    ? { status: 404, body: { error: 'not found' } }
    : { body: document(name, ['0.3.5', '0.4.0', '0.4.1', '0.4.2', '0.4.3', '0.4.4', '0.4.5'], '0.3.5') });
  await assertReleaseVersionAvailable(fixture.directory, packages, '0.4.6', fixture.options);
  assert.deepEqual(new Set(fixture.requests.map(request => request.name)), new Set(packages.map(pkg => pkg.name)));
  assert.ok(fixture.requests.every(request => request.method === 'GET'));
});

test('a historical version on the last package refuses preparation even when latest is older', { timeout: 60_000 }, async t => {
  const fixture = await registryFixture(t, name => ({ body: document(name,
    name.endsWith('-34') ? ['0.3.5', '0.4.1', '0.4.5'] : ['0.3.5'], '0.3.5') }));
  let prepared = false;
  await assert.rejects(async () => {
    await assertReleaseVersionAvailable(fixture.directory, packages, '0.4.1', fixture.options);
    prepared = true;
  }, /@fixture\/package-34@0\.4\.1: this version already exists/);
  assert.equal(prepared, false);
  assert.deepEqual(new Set(fixture.requests.map(request => request.name)), new Set(packages.map(pkg => pkg.name)));
  assert.ok(fixture.requests.every(request => request.method === 'GET'));
});

test('real npm rejects a latest downgrade and preserves independent prerelease channels', { timeout: 30_000 }, async t => {
  const fixture = await registryFixture(t, name => ({ body: document(name, ['0.4.10', '0.4.6-rc.1'], '0.4.10', { rc: '0.4.6-rc.1' }) }));
  await assert.rejects(assertReleaseVersionAvailable(fixture.directory, packages.slice(0, 1), '0.4.6', fixture.options), /latest is already 0\.4\.10/);
  await assertReleaseVersionAvailable(fixture.directory, packages.slice(0, 1), '0.4.6-rc.2', fixture.options);
  await assert.rejects(assertReleaseVersionAvailable(fixture.directory, packages.slice(0, 1), '0.4.6-rc.0', fixture.options), /rc is already 0\.4\.6-rc\.1/);
});

test('real npm permission errors refuse admission instead of pretending the package is absent', { timeout: 30_000 }, async t => {
  const fixture = await registryFixture(t, () => ({ status: 403, body: { error: 'forbidden' } }));
  await assert.rejects(assertReleaseVersionAvailable(fixture.directory, packages.slice(0, 1), '0.4.6', fixture.options),
    error => /Cannot verify registry availability/.test(error.message) && error.cause instanceof ReleaseCommandError);
});

test('malformed registry replies and transport failures cannot authorize a new release', async () => {
  const pkg = packages[0];
  const valid = { name: pkg.name, versions: ['0.3.5'], 'dist-tags': { latest: '0.3.5' } };
  for (const text of ['not json', 'null', '{}', '[]', JSON.stringify({ ...valid, name: '@fixture/other' }),
    JSON.stringify({ ...valid, versions: [] }), JSON.stringify({ ...valid, versions: ['^0.3.5'] }),
    JSON.stringify({ ...valid, 'dist-tags': { latest: '0.8.0' } })]) {
    await assert.rejects(assertReleaseVersionAvailable('.', [pkg], '0.4.6', { run: async () => text }), /Invalid npm metadata/);
  }
  for (const error of [new Error('network disconnected'), new ReleaseCommandError('npm', 1, '{"error":{"code":"E401"}}', ''),
    new ReleaseCommandError('npm', 1, 'invalid error response', 'E404'),
    Object.assign(new Error('not a registry response'), { stdout: '{"error":{"code":"E404"}}' })]) {
    await assert.rejects(assertReleaseVersionAvailable('.', [pkg], '0.4.6', { run: async () => { throw error; } }),
      refused => /Cannot verify registry availability/.test(refused.message) && refused.cause === error);
  }
});

test('the entire local inventory and target version are validated before any registry request', async () => {
  let calls = 0;
  const options = { run: async () => { calls++; throw Error('unexpected request'); } };
  for (const inventory of [[], [...packages, packages[0]], [...packages, { name: '../escape', version: '0.3.5' }],
    [...packages, { name: '@fixture/last', version: '^0.3.5' }]]) {
    await assert.rejects(assertReleaseVersionAvailable('.', inventory, '0.4.6', options));
  }
  for (const version of ['next', 'v0.4.6', '0.4.6+build'])
    await assert.rejects(assertReleaseVersionAvailable('.', packages, version, options));
  assert.equal(calls, 0);
});
