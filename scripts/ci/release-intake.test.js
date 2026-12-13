import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { inspectStore, producerReceipt, verifyMembers } from '../../.xec/release/intake.js';
import { deliver } from '../../.xec/release/deliver.js';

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
  return { rows, attempts, files, projects, run: (path = target) => deliver(scope, issued, path, { projects, files }) };
}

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
