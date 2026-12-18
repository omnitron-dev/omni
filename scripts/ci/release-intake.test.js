import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { collect, inspectStore, producerReceipt, verifyMembers } from '../../.xec/release/intake.js';
import { deliver } from '../../.xec/release/deliver.js';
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

test('intake rejects traversal, links, duplicate and foreign files', () => {
  const declaration = '.remote-sources/' + proof.declarations + '.json';
  const base = ['sample-1/manifest.json', declaration];
  const check = (name, type) => verifyMembers([...base, name], ['-', '-', type], proof.releaseId, declaration);
  check('sample-1/logs/', 'd');
  for (const name of ['sample-1/logs/../x', 'sample-1/manifest.json', '/tmp/logs', 'sample-1/tmp/x', 'other/logs/a'])
    assert.throws(() => check(name, '-'));
  for (const link of ['l', 'h']) assert.throws(() => check('sample-1/logs/a', link));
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
        preparedDigest: input.revision, attemptId: 'attempt', manifestSha256: request.input.manifestSha256,
        producer: { gates: [{ status: 'passed' }] } });
      throw Error('ack lost');
    },
    checkRemoteReleaseSource: async () => ({ protocol: 1, ...scope, ...issued, digest: input.revision }),
  };
  return { rows, attempts, files, projects, run: (path = target, resume = false, notify) => deliver(scope, issued, path, { projects, files, resume }, notify) };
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
