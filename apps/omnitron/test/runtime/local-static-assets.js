// Run compiled Omnitron inside an isolated Linux container. Only the systemd
// inspection reply and the application CLI data are fixtures. Xec, the machine
// lease, execution fences, account transition and filesystem publication are real.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { join } from 'node:path';
import { mock } from 'node:test';
import { ExecutionEngine } from '@xec-sh/core';
import { publishLocalAssets } from '../../dist/services/local-static-assets.js';
import { immutableAssetsRoot } from '../../dist/services/static-carry-forward.js';

const mounts = fs.readFileSync('/proc/self/mountinfo', 'utf8').split('\n');
for (const path of ['/opt', '/root', '/tmp', '/nonexistent']) {
  assert.ok(mounts.some(line => line.split(' ')[4] === path && line.includes(' - tmpfs ')));
  assert.deepEqual(fs.readdirSync(path), []);
}
assert.equal(process.getuid(), 0);
const admin = '/root/.omnitron', home = '/nonexistent/.omnitron', uid = 65534;
const owner = { project: 'site', stack: 'production', app: 'api' };
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const backend = digest('backend'), root = join(home, 'runtime/releases', backend, 'packages/0');
const execution = { mode: 'resident', protocol: 1, ownerId: 'test-owner', pid: 33, epoch: 1 };
const bundle = {
  root, version: '1.0.0', commit: 'e'.repeat(40),
  managed: { platform: 'linux', ownerId: execution.ownerId, ownerPid: execution.pid, backendPid: 34,
    backendArtifact: backend, ownerArtifact: backend, applicationAccount: { uid, gid: uid, instanceHome: home } },
  applicationRuntime: { root, executable: join(root, '../../node'), commit: 'e'.repeat(40), execution },
};
const sources = ['old', 'new'].map(releaseId => ({
  binding: 'web', releaseId, manifestSha256: digest('manifest-' + releaseId), artifactSha256: digest('archive-' + releaseId),
  files: { [releaseId + '.js']: digest(releaseId), 'shared.js': digest('shared') },
}));
const request = { owner, sources };
const output = immutableAssetsRoot(owner);
const locks = '/opt/omnitron/locks', lease = join(locks, 'deploy.lease'), fence = join(locks, 'deploy.execution.json');
const absent = () => {
  assert.equal(fs.existsSync(lease), false);
  assert.equal(fs.existsSync(fence), false);
  assert.equal(fs.existsSync(output), false);
};

// A missing supervisor must fail before a single asset is written.
await assert.rejects(publishLocalAssets(request), /installed runtime/);
absent();
assert.ok(fs.existsSync(join(locks, 'deploy.guard')));
assert.ok(fs.existsSync(join(locks, 'deploy.execution.guard')));
fs.writeFileSync(lease, JSON.stringify({ token: 'held', holder: 'fixture', stack: 'other', startedAt: new Date().toISOString() }));
await assert.rejects(publishLocalAssets(request), /lease/);
assert.equal(JSON.parse(fs.readFileSync(lease)).token, 'held');
fs.unlinkSync(lease);
fs.writeFileSync(fence, 'unresolved');
await assert.rejects(publishLocalAssets(request), /lease/);
assert.equal(fs.readFileSync(fence, 'utf8'), 'unresolved');
fs.unlinkSync(fence);
absent();
console.log('Refused missing supervisor, competing deployment and unresolved execution');

const serviceDirectory = path => {
  fs.mkdirSync(path, { recursive: true, mode: 0o755 });
  fs.chownSync(path, uid, uid);
};
fs.mkdirSync(admin, { mode: 0o700 });
serviceDirectory(home);
const config = join(home, 'config.json');
fs.writeFileSync(config, '{}', { mode: 0o600 });
fs.chownSync(config, uid, uid);
fs.symlinkSync(config, join(admin, 'config.json'));
serviceDirectory(join(root, 'dist/cli'));
const runtime = join(root, '../../node');
fs.copyFileSync(process.execPath, runtime);
fs.chmodSync(runtime, 0o500);
fs.chownSync(runtime, uid, uid);
const cli = join(root, 'dist/cli/omnitron.js');
fs.copyFileSync(new URL('./local-static-assets-cli.js', import.meta.url), cli);
fs.chmodSync(cli, 0o444);
const volumes = sources.map(({ releaseId, manifestSha256, artifactSha256, binding }) => {
  const source = join(home, '.installed', manifestSha256, artifactSha256 + '-' + digest(binding), 'public');
  serviceDirectory(join(source, 'assets'));
  fs.writeFileSync(join(source, 'assets', releaseId + '.js'), releaseId);
  fs.writeFileSync(join(source, 'assets/shared.js'), 'shared');
  return { releaseId, manifestSha256, artifactSha256, binding, source, directory: 'public', readonly: true };
});
fs.writeFileSync(join(home, 'volumes.json'), JSON.stringify(volumes), { mode: 0o444 });
let inspections = 0, change = false;
const execute = ExecutionEngine.prototype.execute;
mock.method(ExecutionEngine.prototype, 'execute', async function simulatedSystemd(command, ...other) {
  if (typeof command.stdin === 'string' && command.stdin.includes('Managed supervisor identity changed')) {
    assert.ok(command.stdin.includes('deploy.execution.guard') && fs.existsSync(lease));
    inspections++;
    const observed = structuredClone(bundle);
    if (change && inspections === 2) observed.managed.ownerPid++;
    return { exitCode: 0, stdout: JSON.stringify({ bundle: observed }) };
  }
  return execute.call(this, command, ...other);
});

const pending = '/opt/omnitron/upgrade-receipts/unfinished.json';
fs.mkdirSync('/opt/omnitron/upgrade-receipts');
fs.writeFileSync(pending, JSON.stringify({ schema: 1, plan: {}, events: [], outcome: 'running' }));
await assert.rejects(publishLocalAssets(request), /installed runtime/);
assert.equal(inspections, 0);
fs.unlinkSync(pending);
absent();
change = true;
await assert.rejects(publishLocalAssets(request), /runtime changed/);
absent();
assert.equal(inspections, 2);
change = false;
const incomplete = structuredClone(request);
delete incomplete.sources[0].files['shared.js'];
await assert.rejects(publishLocalAssets(incomplete), /unconfirmed/);
assert.equal(fs.existsSync(join(output, 'old.js')), false);
const mismatch = structuredClone(request);
mismatch.sources[1].files['new.js'] = digest('unexpected');
await assert.rejects(publishLocalAssets(mismatch), /unconfirmed/);
assert.equal(fs.existsSync(join(output, 'old.js')), false);
console.log('Refused pending host upgrade, changed owner, partial inventory and wrong SHA-256');
const published = await publishLocalAssets(request);
assert.equal(published.nodeId, 'local');
assert.equal(published.assetsRoot, output);
assert.equal(published.files, 3);
assert.equal(published.added, 3);
assert.equal(published.reused, 0);
const retry = await publishLocalAssets(request);
assert.deepEqual(retry, { ...published, added: 0, reused: 3 });
for (const asset of ['old', 'new', 'shared']) assert.equal(fs.readFileSync(join(output, asset + '.js'), 'utf8'), asset);
assert.equal(fs.existsSync(lease), false);
assert.equal(fs.existsSync(fence), false);
assert.deepEqual(fs.readdirSync('/tmp').filter(name => name.startsWith('omnitron-local-assets-')), []);
console.log('Published two releases, three URLs, exact replay, released machine lease and native execution guard');
