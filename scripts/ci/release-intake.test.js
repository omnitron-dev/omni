import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { checkRetrySpace, collect, inspectStore, producerReceipt, verifyMembers } from '../../.xec/release/intake.js';
import { deliver, inspectRefusedDelivery } from '../../.xec/release/deliver.js';
import { sdkReproduction } from '../../apps/omnitron/data/operations/sdk-reproduction.js';

const hash = data => createHash('sha256').update(data).digest('hex');
const input = { role: 'return', commit: 'a'.repeat(40), sdk: 'b'.repeat(40), runId: 'build', pipelineId: 'pipeline',
  revision: 'd'.repeat(64), step: 'release' };
const proof = { role: input.role, phase: 'qualified', releaseId: 'sample-1', gates: 1, apps: 1, statics: 0,
  manifest: 'a'.repeat(64), declarations: 'b'.repeat(64) };
const scope = { project: 'sample', stack: 'test', nodeId: 'recipient' };
const target = 'srv/sample/.omnitron/releases';
const temp = async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'intake-')));
  t.after(() => rm(root, { force: true, recursive: true }));
  return root;
};

test('issuer accepts only the unique proof from the reviewed successful step', () => {
  const step = { name: input.step, status: 'success', output: 'building\n' + JSON.stringify(proof) };
  const run = { id: input.runId, pipelineId: input.pipelineId, review: { definitionRevision: input.revision },
    status: 'success', steps: [step] };
  assert.deepEqual(producerReceipt(run, input), proof);
  for (const change of [{ id: 'later' }, { review: {} }, { status: 'failed' }, { steps: [step, step] },
    { steps: [{ ...step, output: step.output + '\n' + step.output }] }, { steps: [{ ...step, status: 'failed' }] }])
    assert.throws(() => producerReceipt({ ...run, ...change }, input));
  assert.throws(() => producerReceipt(run, { ...input, role: 'candidate' }));
});

test('a successful issuer summary cannot override an unconfirmed remote step', () => {
  const build = { name: input.step, status: 'success', remoteOutcome: 'completed', output: JSON.stringify(proof) };
  const check = { name: 'check-source', status: 'success' };
  const run = { id: input.runId, pipelineId: input.pipelineId, review: { definitionRevision: input.revision }, status: 'success' };
  assert.deepEqual(producerReceipt({ ...run, steps: [check, build] }, input), proof);
  for (const step of [check, build]) {
    const steps = [check, build].map(item => item === step ? { ...item, remoteOutcome: 'unconfirmed' } : item);
    assert.throws(() => producerReceipt({ ...run, steps }, input), /unconfirmed/);
  }
});

test('intake rejects traversal, links, duplicate and foreign files', () => {
  const declaration = '.remote-sources/' + proof.declarations + '.json';
  const base = ['sample-1/manifest.json', declaration];
  const check = (name, type) => verifyMembers([...base, name], ['-', '-', type], proof.releaseId, declaration);
  check('sample-1/logs/', 'd');
  for (const name of ['sample-1/logs/../x', 'sample-1/manifest.json', '/tmp/logs', 'sample-1/tmp/x', 'other/logs/a'])
    assert.throws(() => check(name, '-'));
  for (const link of ['l', 'h']) assert.throws(() => check('sample-1/logs/a', link));
});

test('a return retry requires the same guest checkout, no producer and the full reserve on its own volume', async t => {
  const exchange = await temp(t), store = join(exchange, 'store'), sourceRoot = join(store, 'source');
  await mkdir(sourceRoot, { recursive: true });
  await writeFile(join(exchange, 'STORE.json'), '{}');
  const runId = randomUUID(), tree = 'd'.repeat(40), mount = '/staging';
  const attempt = 'return-' + input.commit.slice(0, 12) + '-' + runId.replaceAll('-', '');
  const issuer = { kind: 'lima', cli: '/bin/limactl', home: '/vm/home', instance: 'issuer', uuid: 'disk',
    mount, releases: join(mount, attempt, 'releases'), exchange, volumeId: 'exchange', backing: exchange, markerSha256: hash('{}') };
  const request = { ...input, step: 'build-return', sourceRoot, store, runId, issuer };
  const inspect = overrides => checkRetrySpace({ issuer }, request, { runId, required: 1000 }, { repository: sourceRoot },
    tree, async (_, cmd, args) => {
      if (cmd === '/usr/sbin/diskutil') return '<key>VolumeUUID</key><string>exchange</string>';
      assert.equal(cmd, issuer.cli);
      const [command, ...params] = args.slice(args.indexOf('--') + 3);
      if (command === 'find') assert.deepEqual(params, [mount, '-mindepth', '1', '-maxdepth', '1', '-name', attempt, '-print']);
      if (command === 'df') assert.deepEqual(params, ['-B1', '--output=avail', mount]);
      const results = { findmnt: params.includes('-M') ? '/dev/loop1' : mount, blkid: issuer.uuid,
        sha256sum: issuer.markerSha256, realpath: params.at(-1), find: '', systemctl: '', '/usr/bin/git': input.commit + '\n' + tree,
        df: 'Avail\n 1000', ...overrides };
      assert.ok(Object.hasOwn(results, command));
      return results[command];
    });
  await inspect({});
  for (const override of [{ df: 'Avail\n999' }, { df: '' }, { df: 'Avail\n1e6' }, { blkid: 'different' },
    { sha256sum: 'bad' }, { realpath: '/link' }, { find: attempt }, { systemctl: 'active' }, { '/usr/bin/git': tree }])
    await assert.rejects(inspect(override));
});

test('Lima intake stages in the private store with a read-only volume root and cleans failed exports', async t => {
  const exchange = await temp(t), store = join(exchange, 'store'), sourceRoot = join(store, 'source');
  await mkdir(sourceRoot, { recursive: true, mode: 0o700 });
  await writeFile(join(exchange, 'STORE.json'), '{}');
  const profile = { ...scope, schema: 1, repository: sourceRoot, console: 'http://localhost:9800',
    publication: { provider: 'git', remote: 'origin', branch: 'main', prefix: 'releases' } };
  const issuer = { kind: 'lima', cli: '/bin/limactl', home: '/vm/home', instance: 'issuer', uuid: 'disk',
    mount: '/staging', releases: '/staging/out', exchange, volumeId: 'exchange', backing: exchange, markerSha256: hash('{}') };
  const pipelines = { getRunStatus: async () => ({ id: input.runId, pipelineId: input.pipelineId, status: 'success',
    review: { definitionRevision: input.revision }, steps: [{ name: input.step, status: 'success', output: JSON.stringify(proof) }] }) };
  const run = async (_, cmd, args) => {
    if (cmd === 'git') return args.includes('status') ? '' : input.commit;
    if (cmd === '/usr/sbin/diskutil') return '<key>VolumeUUID</key><string>exchange</string>';
    assert.equal(cmd, issuer.cli);
    const [command, ...params] = args.slice(args.indexOf('--') + 3);
    switch (command) {
      case 'findmnt': return '/dev/loop1';
      case 'blkid': return issuer.uuid;
      case 'sha256sum': return issuer.markerSha256;
      case 'realpath': return params.slice(1).join('\n');
      case 'find': return '';
      case 'du': return '4096 file';
      case 'tar':
        assert.equal(dirname(dirname(params[1])), store);
        await writeFile(params[1], 'incomplete archive');
        throw Error('export interrupted');
      default: assert.fail(command);
    }
  };
  await chmod(exchange, 0o555);
  try {
    await assert.rejects(collect(profile, { ...input, store, sourceRoot, issuer }, pipelines, run), /export interrupted/);
    assert.deepEqual((await readdir(exchange)).sort(), ['STORE.json', 'store']);
    assert.deepEqual((await readdir(store)).filter(name => !name.endsWith('.lock')), ['source']);
  } finally { await chmod(exchange, 0o700); }
});

test('issuer store binds source, SDK, declarations, gate outcomes and original logs', async t => {
  const root = await temp(t), release = proof.releaseId;
  for (const path of ['.remote-sources', release + '/logs', release + '/gate-logs'])
    await mkdir(join(root, path), { recursive: true });
  const doc = { id: release, project: { commit: input.commit }, omni: { commit: input.sdk }, artifacts: [{}],
    statics: { files: 0 }, gates: [{ name: 'integration:app', status: 'passed' }] };
  const manifest = hash(JSON.stringify(doc));
  const declaration = JSON.stringify({ release, commit: input.commit, manifestSha256: manifest });
  const declarations = hash(declaration);
  const check = expected => inspectStore(root, expected, { ...proof, manifest, declarations });
  await writeFile(join(root, release, 'manifest.json'), JSON.stringify(doc));
  await writeFile(join(root, '.remote-sources', declarations + '.json'), declaration);
  await writeFile(join(root, release, 'logs/gates.log'), 'ok');
  await assert.rejects(check(input), /ENOENT/);
  await writeFile(join(root, release, 'gate-logs/integration_app.log'), 'ok');
  await check(input);
  await assert.rejects(check({ ...input, sdk: input.commit }), /identity/);
  const prior = hash('serving');
  doc.omni.repo = 'file:///upstream';
  doc.omni.reproduced = { tree: input.commit, verifiedManifestSha256: prior,
    packages: [{ name: 'sample', version: '1', file: 'sample.tgz',
      integrity: 'sha512-' + createHash('sha512').update('verified').digest('base64') }] };
  doc.builtWith = { target: { platform: 'linux', arch: 'arm64', node: 'v22.0.0', abi: '127', executableSha256: hash('node'), libc: '2.43' } };
  const sdkReceipt = sdkReproduction(prior, doc.omni, doc.builtWith.target);
  const warm = { ...proof, manifest: hash(JSON.stringify(doc)) };
  const capture = JSON.stringify({ release, commit: input.commit, manifestSha256: warm.manifest });
  warm.declarations = hash(capture);
  await writeFile(join(root, release, 'manifest.json'), JSON.stringify(doc));
  await writeFile(join(root, '.remote-sources', warm.declarations + '.json'), capture);
  await assert.rejects(inspectStore(root, input, warm), /not admitted/);
  await assert.rejects(inspectStore(root, { ...input, sdkReceipt: 'reproduce' }, warm), /not admitted/);
  await inspectStore(root, { ...input, sdkReceipt }, warm);
  await writeFile(join(root, release, 'manifest.json'), '{}');
  await assert.rejects(check(input), /differ/);
});

async function delivery(t) {
  const rows = [], attempts = [];
  const issued = { release: proof.releaseId, commit: input.commit, manifestSha256: proof.manifest,
    declarationsSha256: hash('declaration'), sourceRoot: '/src', storeRoot: join(await temp(t), 'qualified-sample-1'), gates: 1 };
  const files = {
    stat: async () => ({ version: proof.manifest }),
    transfers: async () => rows,
    copy: async req => {
      rows.push({ id: String(rows.length + 1), state: 'completed', source: req.sources, destination: req.destination,
        archive: req.archive, totalFiles: 1, completedFiles: 1, bytes: 42, totalBytes: 42, publication: 'complete' });
      throw Error('reply lost');
    },
    readText: async () => ({ content: 'declaration' }),
  };
  const projects = {
    getStack: async () => ({ launchConfirmation: { nodeId: scope.nodeId } }),
    listRemoteReleasePreparations: async () => attempts,
    prepareRemoteReleaseSource: async request => {
      attempts.push({ ...scope, release: request.release, fileTransferId: request.fileTransferId, state: 'prepared',
        ...(request.input.stageGatewayLua && { stageGatewayLua: true }),
        preparedDigest: input.revision, attemptId: 'attempt', manifestSha256: request.input.manifestSha256,
        producer: { gates: [{ status: 'passed' }] } });
      throw Error('ack lost');
    },
    checkRemoteReleaseSource: async () => ({ protocol: 1, ...scope, ...issued, digest: input.revision }),
  };
  return { rows, attempts, files, projects, issued, run: (path = target, resume = false, notify) => deliver(scope, issued, path, { projects, files, resume }, notify) };
}

test('the intake reports unpacked bytes while the wire counter is already full', async t => {
  const { rows, files, run, attempts } = await delivery(t);
  const copy = files.copy;
  files.copy = async request => {
    try { return await copy(request); } finally {
      if (request.archive) Object.assign(rows.at(-1), { state: 'paused', phase: 'restoring',
        preparedBytes: 38, sourceBytes: 38, restoredBytes: 0, completedFiles: 0, publication: 'partial' });
    }
  };
  const updates = [];
  for (const restoredBytes of [0, 29]) {
    if (restoredBytes) rows.at(-1).restoredBytes = restoredBytes;
    await assert.rejects(run(target, false, row => {
      if (row.phase === 'restoring') updates.push(row);
    }), /Inspect transfer/);
  }
  assert.deepEqual(updates.map(r => [r.bytes, r.totalBytes, r.restoredBytes, r.sourceBytes, r.publication]),
    [[42, 42, 0, 38, 'partial'], [42, 42, 29, 38, 'partial']]);
  assert.equal(rows.length, 2);
  assert.equal(attempts.length, 0);
});

test('automatic delivery resumes only its interrupted copy, never a pause or cancellation', async t => {
  const { rows, attempts, files, run } = await delivery(t);
  const copy = files.copy;
  files.copy = async request => {
    try { return await copy(request); } finally {
      if (request.archive) Object.assign(rows.at(-1), { state: 'interrupted', bytes: 21 });
    }
  };
  const actions = [];
  files.controlTransfer = async request => {
    actions.push(request);
    Object.assign(rows.at(-1), { state: 'completed', bytes: 42 });
  };
  await run(target, true);
  assert.deepEqual(actions, [{ id: '2', action: 'resume' }]);
  assert.equal(rows.length, 2);
  assert.equal(attempts.length, 1);
  for (const state of ['paused', 'cancelled', 'failed']) {
    rows[1].state = state;
    await assert.rejects(run(target, true), /Inspect transfer/);
  }
  assert.equal(actions.length, 1);
});

test('repeating intake after lost Files and preparation replies submits each operation exactly once', async t => {
  const { rows, attempts, run } = await delivery(t);
  const receipt = await run();
  assert.equal(receipt.fileTransferId, '2');
  assert.equal(receipt.digest, input.revision);
  assert.deepEqual(await run(), receipt);
  assert.equal(rows.length, 2);
  assert.equal(attempts.length, 1);
  rows.pop();
  await assert.rejects(run(), /not found/);
  assert.equal(rows.length, 1);
});

test('a lost install reply observes the bound pending operation without a second install', async t => {
  const { projects, attempts, run } = await delivery(t);
  let pending = true;
  projects.listRemoteReleasePreparations = async () => {
    if (!attempts.length || !pending) return attempts;
    pending = false;
    return [{ ...attempts[0], state: 'checking', preparedDigest: undefined }];
  };
  assert.equal((await run()).attemptId, 'attempt');
  assert.equal(attempts.length, 1);
  assert.equal((await run()).attemptId, 'attempt');
  assert.equal(attempts.length, 1);
});

const gatewayStaging = { stageDirectGateway: true, stageGatewayLua: true };

test('Lua staging is explicit, requires statics and survives a lost preparation response', async t => {
  const { projects, files, rows, issued, attempts } = await delivery(t);
  const prepare = flags => deliver(scope, issued, target, { projects, files, ...flags });
  issued.statics = 0;
  await assert.rejects(prepare(gatewayStaging), /published statics/);
  issued.statics = 1;
  await assert.rejects(prepare({ stageGatewayLua: true }), /direct gateway staging/);
  assert.equal(rows.length, 0);
  const publication = await prepare(gatewayStaging);
  assert.equal(publication.stageGatewayLua, true);
  assert.deepEqual(await prepare({}), publication);
  assert.deepEqual(await prepare(gatewayStaging), publication);
  assert.equal(attempts.length, 1);
  delete attempts[0].stageGatewayLua;
  await assert.rejects(prepare({}), /Lua staging differs/);
  assert.equal(rows.length, 2);
});

test('explicit Lua staging cannot claim an older publication with or without a journal', async t => {
  const { projects, files, issued, attempts } = await delivery(t);
  issued.statics = 1;
  const prepare = flags => deliver(scope, issued, target, { projects, files, ...flags });
  await prepare({ stageDirectGateway: true });
  const file = issued.storeRoot + '.delivery-' + hash(JSON.stringify({ ...scope, release: issued.release })) + '.prepared';
  const original = await readFile(file, 'utf8');
  await assert.rejects(prepare(gatewayStaging), /inputs changed/);
  assert.equal(await readFile(file, 'utf8'), original);
  await rm(file);
  await assert.rejects(prepare(gatewayStaging), /Lua staging differs/);
  attempts[0].stageGatewayLua = true;
  await assert.rejects(prepare(gatewayStaging), /original preparation journal/);
  await assert.rejects(readFile(file), { code: 'ENOENT' });
  assert.equal(attempts.length, 1);
});

async function refusedInstallation(t, staging = {}) {
  const { projects, files, rows, issued, attempts } = await delivery(t);
  const content = JSON.stringify({ commit: issued.commit, release: issued.release, manifestSha256: issued.manifestSha256 });
  Object.assign(issued, { role: 'candidate', sdk: input.sdk, buildRun: randomUUID(), apps: 1,
    statics: staging.stageDirectGateway ? 1 : 0, declarationsSha256: hash(content) });
  const calls = [], copy = files.copy;
  files.readText = async () => ({ content });
  files.copy = async request => {
    try { await copy(request); } finally { rows.at(-1).id = randomUUID(); }
  };
  const failed = { ...scope, release: issued.release, attemptId: randomUUID(), manifestSha256: issued.manifestSha256,
    startedAt: '2026-01-02T12:00:00.000Z', finishedAt: '2026-01-02T12:00:12.000Z', state: 'refused',
    reason: 'The published applications could not be prepared on their registered recipient',
    producer: { gates: [{ name: 'types', status: 'passed' }] } };
  let original;
  projects.prepareRemoteReleaseSource = async request => {
    original = request;
    failed.fileTransferId = request.fileTransferId;
    if (request.input.stageGatewayLua) failed.stageGatewayLua = true;
    attempts.push(failed);
    throw Error('refused');
  };
  await assert.rejects(deliver(scope, issued, target, { projects, files, ...staging }), /refused/);
  const file = issued.storeRoot + '.delivery-' + hash(JSON.stringify({ ...scope, release: issued.release }));
  const review = { retryInstallation: failed.attemptId, installationReview: hash('review') };
  const next = { ...failed, state: 'prepared', preparedDigest: input.revision, predecessorAttemptId: failed.attemptId,
    installationReview: review.installationReview, attemptId: randomUUID(), startedAt: '2026-01-02T12:01:00.000Z',
    finishedAt: '2026-01-02T12:02:00.000Z' };
  delete next.reason;
  const recover = (options = review) => deliver(scope, issued, target, { projects, files, resume: true, ...options });
  for (const name of ['copy', 'controlTransfer']) files[name] = async () => { calls.push(name); throw Error(name); };
  projects.prepareRemoteReleaseSource = async () => { calls.push('prepare'); throw Error('duplicate preparation'); };
  projects.retryPublishedApplications = async request => {
    calls.push(request);
    const intent = JSON.parse(await readFile(file + '.prepared.retry', 'utf8'));
    if (intent.predecessor.attemptId !== failed.attemptId || intent.review !== review.installationReview)
      throw Error('missing intent');
    attempts.unshift(next);
    throw Error('acknowledgement lost');
  };
  const inspect = (id = failed.attemptId) => inspectRefusedDelivery(scope, issued, target, { projects, files }, id);
  return { failed, next, calls, rows, attempts, projects, issued, file, review, recover, original, inspect };
}

test('a reviewed retry replays exactly the approved gateway request and rejects a mismatched successor', async t => {
  const { failed, next, calls, recover, original, inspect, issued } = await refusedInstallation(t, gatewayStaging);
  assert.equal(original.input.stageDirectGateway, true);
  assert.equal(original.input.stageGatewayLua, true);
  const { attempt, request } = await inspect();
  assert.equal(attempt.stageGatewayLua, true);
  assert.deepEqual(request, { ...original, predecessorAttemptId: failed.attemptId, commit: issued.commit });
  failed.retryableInstallation = true;
  delete next.stageGatewayLua;
  await assert.rejects(recover(), /Lua staging differs/);
  assert.deepEqual(calls[0].input, original.input);
  next.stageGatewayLua = true;
  const result = await recover({});
  assert.equal(result.stageGatewayLua, true);
  assert.equal(result.attemptId, next.attemptId);
  assert.deepEqual(await recover(), result);
  assert.equal(calls.length, 1);
});

test('only the exact gateway review admits a linked successor after a lost acknowledgement', async t => {
  const { failed, next, review, recover, calls, file } = await refusedInstallation(t, gatewayStaging);
  failed.gatewayReviewable = true;
  const gatewayReview = hash('gateway preparation');
  const retry = { ...review, gatewayReview };
  await assert.rejects(recover(), /not authorized/);
  await assert.rejects(recover({ ...retry, gatewayReview: 'bad' }), /reviewed installation/);
  failed.retryableInstallation = true;
  await assert.rejects(recover(retry), /not authorized/);
  delete failed.retryableInstallation;
  assert.deepEqual(calls, []);
  await assert.rejects(recover(retry), /retry in Deployments/);
  const saved = JSON.parse(await readFile(file + '.prepared.retry', 'utf8'));
  assert.equal(saved.gatewayReview, gatewayReview);
  assert.equal(calls[0].gatewayReview, gatewayReview);
  delete failed.gatewayReviewable;
  next.gatewayReview = hash('another gateway preparation');
  await assert.rejects(recover({}), /retry in Deployments/);
  await assert.rejects(recover({ ...review, gatewayReview: next.gatewayReview }), /inputs changed/);
  next.gatewayReview = gatewayReview;
  assert.equal((await recover({})).attemptId, next.attemptId);
  assert.equal((await recover(retry)).digest, next.preparedDigest);
  assert.equal(calls.length, 1);
});

test('a gateway review cannot add staging to a previous request', async t => {
  const { failed, calls, review, recover } = await refusedInstallation(t, { stageDirectGateway: true });
  failed.gatewayReviewable = true;
  await assert.rejects(recover({ ...review, gatewayReview: hash('gateway') }), /inputs changed/);
  assert.deepEqual(calls, []);
});

test('inspection reads the original refusal from an older controller without creating or updating evidence', async t => {
  const { file, failed, calls, inspect, attempts, recover } = await refusedInstallation(t);
  const directory = dirname(file);
  const snapshot = async () => Promise.all((await readdir(directory)).sort().map(async name => {
    const info = await stat(join(directory, name), { bigint: true });
    return [name, info.ino, info.size, info.mtimeNs];
  }));
  const before = await snapshot();
  assert.deepEqual((await inspect()).attempt, failed);
  await assert.rejects(inspect(randomUUID()), /not found/);
  await assert.rejects(inspect('bad'), /installation ID/);
  attempts[0] = { ...failed, producer: undefined };
  await assert.rejects(inspect(), /does not match/);
  attempts[0] = failed;
  assert.deepEqual(await snapshot(), before);
  assert.deepEqual(calls, []);
  failed.retryableInstallation = true;
  await recover();
  await assert.rejects(inspect(), /already recorded/);
  assert.equal(calls.length, 1);
});

test('the first observed installation successor stays pinned if the prepared source read disconnects', async t => {
  const { failed, next, attempts, projects, calls, recover } = await refusedInstallation(t);
  failed.retryableInstallation = true;
  const check = projects.checkRemoteReleaseSource;
  projects.checkRemoteReleaseSource = async () => { throw Error('disconnected'); };
  await assert.rejects(recover(), /disconnected/);
  projects.checkRemoteReleaseSource = check;
  attempts[0] = { ...next, attemptId: randomUUID() };
  await assert.rejects(recover({}), /retry in Deployments/);
  attempts[0] = next;
  assert.equal((await recover({})).digest, next.preparedDigest);
  assert.equal(calls.length, 1);
});

test('a reviewed installation retry preserves the refusal and recovers a lost reply by observing the unique pair', async t => {
  const { failed, next, calls, rows, issued, file, review, recover, original } = await refusedInstallation(t);
  const journal = file + '.prepared';
  const saved = JSON.parse(await readFile(journal, 'utf8'));
  await writeFile(journal, JSON.stringify({ ...saved, attemptId: failed.attemptId }));
  const before = await readFile(journal, 'utf8'), time = (await stat(journal)).mtimeMs;
  await assert.rejects(recover(), /not authorized/);
  failed.retryableInstallation = true;
  await assert.rejects(recover({}), /refused/);
  assert.deepEqual(calls, []);
  const publication = await recover();
  assert.equal(publication.attemptId, next.attemptId);
  assert.equal(publication.digest, next.preparedDigest);
  assert.equal(publication.fileTransferId, rows[1].id);
  delete failed.retryableInstallation;
  assert.deepEqual(await recover({}), publication);
  assert.deepEqual(await recover(), publication);
  assert.equal(await readFile(journal, 'utf8'), before);
  assert.equal((await stat(journal)).mtimeMs, time);
  assert.deepEqual(calls, [{ ...original, predecessorAttemptId: failed.attemptId, commit: issued.commit, review: review.installationReview }]);
  const retry = JSON.parse(await readFile(journal + '.retry', 'utf8'));
  assert.equal(retry.predecessor.finishedAt, failed.finishedAt);
  assert.equal(retry.attemptId, next.attemptId);
  assert.equal(retry.digest, publication.digest);
});

test('a missing acknowledgement never reissues an installation, even after a controller restart', async t => {
  const { failed, next, projects, calls, attempts, recover } = await refusedInstallation(t);
  failed.retryableInstallation = true;
  projects.retryPublishedApplications = async () => { calls.push('retry'); throw Error('lost'); };
  await assert.rejects(recover(), /retry in Deployments/);
  await assert.rejects(recover(), /retry in Deployments/);
  await assert.rejects(recover({}), /retry in Deployments/);
  attempts.push(next);
  let checking = true;
  projects.listRemoteReleasePreparations = async () => {
    if (!checking) return attempts;
    checking = false;
    return [failed, { ...next, state: 'checking', finishedAt: undefined, preparedDigest: undefined, producer: undefined }];
  };
  assert.equal((await recover({})).attemptId, next.attemptId);
  assert.deepEqual(calls, ['retry']);
});

test('a retry never copies or prepares again if an original journal or Files proof is missing', async t => {
  for (const suffix of ['.declaration', '.archive', '.prepared']) {
    const { file, calls, failed, recover, inspect } = await refusedInstallation(t);
    failed.retryableInstallation = true;
    await rm(file + suffix);
    await assert.rejects(inspect());
    await assert.rejects(recover());
    assert.deepEqual(calls, []);
  }
  const { failed, recover, rows, calls } = await refusedInstallation(t);
  failed.retryableInstallation = true;
  rows[1].state = 'interrupted';
  await assert.rejects(recover(), /completed Files/);
  rows[1].state = 'completed';
  rows[1].publication = 'partial';
  await assert.rejects(recover(), /Incomplete Files/);
  assert.deepEqual(calls, []);
});

test('installation recovery rejects a different review target, issuer, unsuccessful gates and ambiguous controller history', async t => {
  const { failed, next, calls, issued, attempts, review, recover, file } = await refusedInstallation(t);
  failed.retryableInstallation = true;
  for (const wrong of [{ retryInstallation: true }, { retryInstallation: randomUUID() },
    { installationReview: undefined }, { installationReview: 'bad' }])
    await assert.rejects(recover({ ...review, ...wrong }));
  const original = { ...failed };
  for (const bad of [{ reason: 'another failure' }, { state: 'interrupted' }, { finishedAt: undefined },
    { startedAt: 'invalid' }, { finishedAt: '2025-01-01T00:00:00.000Z' }, { predecessorAttemptId: randomUUID() },
    { manifestSha256: hash('wrong') }, { preparedDigest: input.revision }, { producer: undefined },
    { producer: { gates: [{ name: 'types', status: 'failed' }] } }]) {
    attempts[0] = { ...original, ...bad };
    await assert.rejects(recover());
  }
  attempts[0] = failed;
  attempts.push(next);
  await assert.rejects(recover(), /Ambiguous/);
  attempts.pop();
  const commit = issued.commit;
  issued.commit = 'f'.repeat(40);
  await assert.rejects(recover(), /captured release/);
  issued.commit = commit;
  const journal = file + '.prepared';
  await writeFile(journal, JSON.stringify({ ...JSON.parse(await readFile(journal, 'utf8')), attemptId: randomUUID() }));
  await assert.rejects(recover(), /does not match/);
  assert.deepEqual(calls, []);
});

test('installation recovery rejects an unlinked, replaced, refused or extra successor without issuing another request', async t => {
  const { failed, next, attempts, calls, recover } = await refusedInstallation(t);
  failed.retryableInstallation = true;
  await recover();
  for (const change of [{ attemptId: randomUUID() }, { attemptId: failed.attemptId }, { predecessorAttemptId: randomUUID() },
    { installationReview: hash('other') }, { fileTransferId: randomUUID() }, { manifestSha256: hash('other') },
    { startedAt: failed.startedAt }, { finishedAt: undefined }, { state: 'refused', retryableInstallation: true },
    { producer: { gates: [{ name: 'other', status: 'passed' }] } }]) {
    attempts[0] = { ...next, ...change };
    await assert.rejects(recover());
  }
  attempts[0] = next;
  attempts.push({ ...next, attemptId: randomUUID() });
  await assert.rejects(recover({}));
  assert.equal(calls.length, 1);
});

test('a different route, wrong content, changed version or partial archive blocks preparation', async t => {
  const { files, rows, attempts, run } = await delivery(t);
  await assert.rejects(run('../.omnitron/releases'), /directory/);
  const read = files.readText;
  files.readText = async () => ({ content: 'changed' });
  await assert.rejects(run(), /differs/);
  files.readText = read;
  const copy = files.copy;
  files.copy = async request => {
    try { await copy(request); } finally { rows.at(-1).publication = 'partial'; }
  };
  await assert.rejects(run(), /Incomplete/);
  files.stat = async () => ({ version: proof.declarations });
  await assert.rejects(run(), /inputs changed/);
  assert.equal(attempts.length, 0);
});

test('intake blocks delivery before sending data to another placement', async t => {
  const { projects, run, rows } = await delivery(t);
  projects.getStack = async () => ({ launchConfirmation: { nodeId: 'other' } });
  await assert.rejects(run(), /recipient/);
  assert.equal(rows.length, 0);
});

function partialStart() {
  const release = 'sample-previous', manifestSha256 = hash('prior'), review = hash('review');
  const node = 'app:9000', nodeId = scope.nodeId, stopId = 'stop-1';
  const process = { status: 'online', pid: 13, generation: 'launch', name: 'api',
    release: { state: 'confirmed', basis: 'verified-launch', releaseId: release, launchId: 'launch',
      manifestSha256, artifactSha256: hash('archive'), observedAt: new Date().toISOString() } };
  return {
    runtimeScope: { project: scope.project, stack: scope.stack },
    selectedRelease: { id: release, manifestSha256 },
    deploymentOperation: { nodeId, phase: 'starting', review, release, manifestSha256, stopId },
    stopOperation: { id: stopId, phase: 'stopped', intentCommitted: true, deploymentReview: review,
      nodes: [{ nodeId, node, outcome: 'stopped' }] },
    placements: [{ nodeKey: node, appsObserved: true, errors: [], apps: [
      { name: 'api', expected: true, process }, { name: 'worker', expected: true, process: null },
    ] }],
    apps: [process, { name: 'worker', status: 'stopped' }],
  };
}

test('a partial start permits staging a distinct repair on the same reviewed recipient without confirming it', async t => {
  const { projects, rows, attempts, run } = await delivery(t);
  const stack = partialStart();
  projects.getStack = async () => stack;
  await run();
  assert.equal(rows.length, 2);
  assert.equal(attempts.length, 1);
  assert.deepEqual(stack.selectedRelease, partialStart().selectedRelease);
  assert.equal(stack.launchConfirmation, undefined);
  assert.equal(stack.deploymentOperation.phase, 'starting');
});

test('partial delivery rejects stale, foreign, uncertain and conflicting runtime evidence before Files', async t => {
  for (const change of [
    x => { x.runtimeScope.stack = 'other'; },
    x => { x.launchConfirmation = { nodeId: 'other' }; },
    x => { x.stopOperation.intentCommitted = false; },
    x => { x.stopOperation.deploymentReview = hash('different'); },
    x => { x.stopOperation.nodes[0].nodeId = 'other'; },
    x => { x.stopOperation.nodes[0].outcome = 'unknown'; },
    x => { x.deploymentOperation.stopId = 'different'; },
    x => { x.deploymentOperation.nodeId = 'other'; },
    x => { x.deploymentOperation.phase = 'selecting'; },
    x => { x.deploymentOperation.manifestSha256 = hash('other'); },
    x => { x.selectedRelease.id = x.deploymentOperation.release = proof.releaseId; },
    x => { x.placements[0].nodeKey = 'elsewhere'; },
    x => { x.placements.push(structuredClone(x.placements[0])); },
    x => { x.placements[0].errors.push('observation unavailable'); },
    x => { x.placements[0].apps[0].expected = false; },
    x => { x.placements[0].apps[1].name = 'api'; },
    x => { x.placements[0].apps[0].process.release.state = 'unreported'; },
    x => { x.placements[0].apps[1].process = {
      status: 'errored', pid: null, processes: [{ status: 'online', pid: 14 }],
    }; },
    x => { x.placements[0].appsObserved = false; },
    x => { x.placements[0].apps.pop(); },
    x => { x.placements[0].apps[0].process.generation = 'stale'; },
    x => { x.placements[0].apps[0].process.release.manifestSha256 = hash('other'); },
    x => { x.placements[0].apps[0].process.status = 'starting'; },
  ]) {
    const { projects, rows, run } = await delivery(t);
    const stack = partialStart();
    change(stack);
    projects.getStack = async () => stack;
    await assert.rejects(run(), /recipient/);
    assert.equal(rows.length, 0);
  }
});

test('a different review between declaration and archive stops the second transfer', async t => {
  const { projects, rows, attempts, run } = await delivery(t);
  projects.getStack = async () => {
    const stack = partialStart();
    if (rows.length) stack.deploymentOperation.review = stack.stopOperation.deploymentReview = hash('changed');
    return stack;
  };
  await assert.rejects(run(), /recipient/);
  assert.equal(rows.length, 1);
  assert.equal(attempts.length, 0);
});
