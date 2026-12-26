import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { releaseCommand } from '@xec-sh/ops/release';
import { publishTag, recoveryRequest, runningRelease, stackOperation, stackProfile } from '../../.xec/release/stack.js';

async function fixture(t) {
  const repository = await mkdtemp(join(tmpdir(), 'stack-git-'));
  t.after(() => rm(repository, { recursive: true, force: true }));
  const git = (...args) => releaseCommand(repository, 'git', args);
  await git('init', '-q', '-b', 'main');
  await git('config', 'user.email', 'release@localhost');
  await git('config', 'user.name', 'Acceptance');
  await git('commit', '--allow-empty', '-qm', 'build');
  await git('init', '--bare', '-q', 'upstream.git');
  await git('remote', 'add', 'origin', join(repository, 'upstream.git'));
  await git('push', '-q', 'origin', 'main');
  const commit = await git('rev-parse', 'HEAD');
  const config = { schema: 1, project: 'sample', stack: 'prod', nodeId: 'target', repository,
    publication: { provider: 'git', remote: 'origin', branch: 'main', prefix: 'versions' }, console: 'http://localhost:9800' };
  const manifestSha256 = 'a'.repeat(64), declarationsSha256 = 'b'.repeat(64), digest = 'c'.repeat(64);
  const scope = { project: 'sample', stack: 'prod', nodeId: 'target', release: 'sample-1' };
  const receipt = { ...scope, protocol: 1, commit, manifestSha256, declarationsSha256, digest, sshFingerprint: 'private' };
  const prepared = { ...scope, state: 'prepared', manifestSha256, preparedDigest: digest, attemptId: 'attempt',
    fileTransferId: 'transfer', producer: { gates: [{ name: 'integration', status: 'passed' }] } };
  const plan = { ...scope, digest: 'd'.repeat(64), prepared: digest, rollback: { release: 'sample-0', prepared: 'e'.repeat(64) },
    stop: { digest: 'f'.repeat(64), applications: ['service'], containers: [], retainedContainers: ['database', 'gateway'] },
    preservation: { mode: 'applications-only', continuity: 'interrupted', owner: '1'.repeat(64), inventory: '2'.repeat(64),
      sourcePlacement: '3'.repeat(64), infrastructure: '4'.repeat(64), forward: '5'.repeat(64), rollback: '6'.repeat(64) } };
  const app = { name: 'service', status: 'online', health: 'healthy', pid: 72, generation: 'new',
    release: { state: 'confirmed', releaseId: scope.release, manifestSha256 } };
  const selected = { id: scope.release, manifestSha256 };
  const serving = { apps: [app], infrastructure: { ready: true }, selectedRelease: selected,
    launchConfirmation: { ...selected, nodeId: scope.nodeId, apps: [{ name: 'service', pid: 72, generation: 'new' }] } };
  const idle = { apps: [], infrastructure: { ready: false } };
  const starts = [];
  const service = {
    getProject: async () => ({ name: scope.project, path: repository }),
    listRemoteReleasePreparations: async () => [prepared],
    checkRemoteReleaseSource: async () => receipt,
    getStack: async () => starts.length ? serving : idle,
    checkRelease: async () => ({ ok: true, deployment: plan }),
    deployReviewedRelease: async request => { starts.push(request); },
  };
  return { git, receipt, config, plan, prepared, serving, service, starts,
    invoke: (action, options, run) => stackOperation(service, config, scope.release, action, options, run) };
}

test('shipping rejects a mismatched intake before writing the release tag', async t => {
  const { receipt, prepared, invoke } = await fixture(t);
  const publication = { fileTransferId: 'other', digest: receipt.digest };
  await assert.rejects(invoke('finish', { expected: { receipt, publication } }), /issuer intake/);
  await assert.rejects(invoke('published'), /not published/);
  publication.fileTransferId = prepared.fileTransferId;
  assert.equal((await invoke('finish', { expected: { receipt, publication } })).publication.published, true);
});

test('recovery planning binds the serving and published releases and rejects a production QA target', async t => {
  const { receipt, config } = await fixture(t);
  const candidate = { ...receipt, role: 'candidate', storeRoot: '/verified/releases', sourceRoot: '/verified/source' };
  const incumbent = { ...candidate, release: 'sample-0', manifestSha256: '1'.repeat(64) };
  const recovery = { ...candidate, role: 'return', release: 'sample-2', manifestSha256: '3'.repeat(64) };
  const current = { launchConfirmation: { nodeId: config.nodeId },
    selectedRelease: { id: incumbent.release, manifestSha256: incumbent.manifestSha256 } };
  const plan = qa => recoveryRequest(config, receipt, current, { incumbent, candidate, recovery }, '4'.repeat(40), qa);
  const request = plan('qa');
  assert.equal(request.recoveryRelease, recovery.release);
  assert.equal(request.issued.candidate.manifestSha256, receipt.manifestSha256);
  assert.deepEqual(Object.keys(request.issued.recovery).sort(), ['manifestSha256', 'sourceRoot', 'storeRoot']);
  assert.throws(() => plan('local'), /isolated/);
  assert.throws(() => plan(config.nodeId), /isolated/);
  current.selectedRelease.id = recovery.release;
  assert.throws(() => plan('qa'), /receipts/);
});

test('a manual stack update reviews and rechecks preservation before submitting the digest once', async t => {
  const { invoke, plan, service, starts } = await fixture(t);
  await invoke('finish');
  const review = { review: plan.digest };
  service.checkRelease = async input => {
    assert.equal(input.infrastructure, 'preserve');
    return { ok: true, deployment: plan };
  };
  const preview = await invoke('update');
  assert.equal(preview.transition, 'preserve');
  assert.equal(preview.plan.digest, plan.digest);
  assert.deepEqual(preview.plan.stop.containers, []);
  const proof = plan.preservation;
  delete plan.preservation;
  await assert.rejects(invoke('update', review), /preservation proof/);
  plan.preservation = proof;
  plan.stop.containers = ['database'];
  await assert.rejects(invoke('update'), /Unexpected preservation/);
  await assert.rejects(invoke('update', review), /Unexpected preservation/);
  plan.stop.containers = [];
  assert.deepEqual(starts, []);
  assert.equal((await invoke('update', review)).state, 'confirmed');
  assert.equal(starts.length, 1);
  assert.equal(starts[0].infrastructure, 'preserve');
  assert.equal(starts[0].review, preview.plan.digest);
  assert.ok(!Object.hasOwn(starts[0], 'observeRefusal'));
});

test('manual seamless activation requires an explicit mode and an overlap proof on each request', async t => {
  const { invoke, plan, service, starts } = await fixture(t);
  await invoke('finish');
  const transition = 'seamless';
  await assert.rejects(invoke('update', { transition: 'invalid' }), /activation only/);
  await assert.rejects(invoke('published', { transition }), /only valid for an update/);
  await assert.rejects(invoke('update', { transition }), /overlapping generations/);
  plan.stop.applications = [];
  Object.assign(plan.preservation, { mode: 'overlap', continuity: 'uninterrupted',
    previousRoute: '7'.repeat(64), nextRoute: '8'.repeat(64), workerFence: '9'.repeat(64) });
  await assert.rejects(invoke('update', { review: plan.digest }), /Unexpected preservation/);
  service.checkRelease = async input => {
    assert.equal(input.infrastructure, transition);
    return { ok: true, deployment: plan };
  };
  const preview = await invoke('update', { transition });
  assert.equal(preview.transition, transition);
  assert.deepEqual(starts, []);
  await invoke('update', { transition, review: preview.plan.digest });
  assert.equal(starts.length, 1);
  assert.equal(starts[0].infrastructure, transition);
});

test('real Git publication, lost push reply, second checkout read and native reviewed activation', async t => {
  const { config, git, receipt, invoke, starts, plan, service } = await fixture(t);
  const draft = await invoke('plan');
  assert.equal(draft.publication.published, false);
  assert.equal(await git('ls-remote', '--tags', 'origin'), '');
  await assert.rejects(invoke('update'), /not published/);
  let pushes = 0;
  const lost = async (cwd, executable, args, opts) => {
    const response = await releaseCommand(cwd, executable, args, opts);
    if (args.includes('push')) { pushes++; throw Error('connection lost'); }
    return response;
  };
  const first = await invoke('finish', {}, lost);
  assert.equal(first.publication.published, true);
  assert.equal(first.evidence.transfer, 'transfer');
  const tag = first.publication.tag;
  const contents = await git('cat-file', '-p', 'refs/tags/' + tag);
  assert.doesNotMatch(contents, /private|sshFingerprint|nodeId|repository/);
  assert.ok(contents.includes(receipt.manifestSha256));
  await git('tag', '-d', tag);
  await git('clone', '--no-tags', '-b', 'main', 'upstream.git', 'consumer');
  const other = await publishTag({ ...config, repository: join(config.repository, 'consumer') }, receipt, 'published');
  assert.deepEqual(other, first.publication);
  assert.deepEqual((await invoke('finish', {}, lost)).publication, first.publication);
  assert.equal(pushes, 1);
  assert.equal((await invoke('update')).plan.digest, plan.digest);
  await assert.rejects(invoke('update', { review: '0'.repeat(64) }), /review changed/);
  await assert.rejects(invoke('update', { recoveryRelease: 'old' }), /complete recovery/);
  assert.equal(starts.length, 0);
  service.checkRelease = async () => ({ ok: true, deployment: plan, deploymentPhase: 'selected' });
  assert.equal((await invoke('update')).state, 'selected');
  const review = { review: plan.digest, recoveryRelease: 'sample-0', recoveryRun: 'success', recoveryProbe: 'd'.repeat(40) };
  await assert.rejects(invoke('update', review), /requires --transition reconcile/);
  review.transition = 'reconcile';
  delete plan.preservation;
  plan.stop.containers = plan.stop.retainedContainers;
  delete plan.stop.retainedContainers;
  await assert.rejects(invoke('update', review), /Recovery differs/);
  plan.postWriteRecovery = { runId: review.recoveryRun, probeCommit: review.recoveryProbe };
  const result = await invoke('update', review);
  assert.equal(result.running.confirmed, true);
  assert.equal(result.transition, 'reconcile');
  assert.ok(!Object.hasOwn(starts[0], 'infrastructure'));
  assert.equal(starts[0].observeRefusal, true);
  assert.equal(starts[0].recovery.runId, 'success');
  assert.equal((await invoke('update', review)).state, 'confirmed');
  assert.equal(starts.length, 1);
});

test('refuse mixed identities, failed gates, conflicting publications and unreviewed admission', async t => {
  const { service, prepared, plan, receipt, invoke, starts, git } = await fixture(t);
  prepared.producer.gates[0].status = 'not-run';
  await assert.rejects(invoke('finish'), /producer checks/);
  prepared.producer.gates[0].status = 'passed';
  service.listRemoteReleasePreparations = async () => [prepared, { ...prepared, preparedDigest: 'f'.repeat(64) }];
  await assert.rejects(invoke('finish'), /one verified source/);
  service.listRemoteReleasePreparations = async () => [prepared];
  await git('tag', '-a', 'versions/sample-1', '-m', 'other');
  await assert.rejects(invoke('finish'), /conflicts/);
  assert.equal(await git('ls-remote', '--tags', 'origin'), '');
  await git('tag', '-d', 'versions/sample-1');
  await invoke('finish');
  service.checkRelease = async () => ({ ok: false, because: 'migration requires rehearsal' });
  await assert.rejects(invoke('update', { review: plan.digest }), /migration requires rehearsal/);
  service.checkRelease = async () => ({ ok: true, deployment: { ...plan, nodeId: 'another' } });
  await assert.rejects(invoke('update', { review: plan.digest }), /does not match/);
  receipt.declarationsSha256 = 'f'.repeat(64);
  await assert.rejects(invoke('finish'), /differs/);
  assert.equal(starts.length, 0);
});

test('local edits survive, stale branch and incomplete owner proof fail closed', async t => {
  const { config, receipt, serving, git, invoke } = await fixture(t);
  for (const value of [{ token: 'not-allowed' }, { console: 'https://x@y/' },
    { nodeId: '--option' }, { publication: { ...config.publication, prefix: '../bad' } }])
    assert.throws(() => stackProfile({ ...config, ...value }));
  await writeFile(join(config.repository, 'local'), 'untouched');
  await git('commit', '--allow-empty', '-qm', 'newer');
  await assert.rejects(invoke('finish'), /branch tip/);
  assert.equal(await git('status', '--porcelain', '--', 'local'), '?? local');
  assert.ok(runningRelease(serving, receipt, config.nodeId).confirmed);
  for (const change of [{ pid: 74 }, { generation: 'replaced' }, { health: 'unhealthy' },
    { release: { state: 'unreported' } }]) {
    const stale = { ...serving, apps: [{ ...serving.apps[0], ...change }] };
    assert.equal(runningRelease(stale, receipt, config.nodeId).confirmed, false);
  }
  assert.equal(runningRelease({ ...serving, apps: [] }, receipt, config.nodeId).confirmed, false);
});
