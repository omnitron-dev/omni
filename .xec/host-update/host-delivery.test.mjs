import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { prepareDelivery, bindReceiver } from '../commands/host-delivery.js';
import { command as bindCommand } from '../commands/host-receiver-bind.js';
import { createRequire } from 'node:module';

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
async function fixture(t) {
  const root = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'host-delivery-'));
  t.after(() => fs.rm(root, { recursive: true }));
  const node = randomUUID(), calls = [];
  const values = { inboxId: randomUUID(), receiverArtifact: sha('receiver'), operatorReview: sha('operator'),
    operatorDirectory: root, account: 'worker', instance: '/srv/app', state: '/srv/data' };
  const pin = { nodeId: node, sshFingerprint: 'SHA256:' + 'a'.repeat(43), endpointSha256: sha('endpoint') };
  const run = async (cwd, executable, args) => {
    assert.equal(executable, 'omnitron');
    assert.equal(cwd, root);
    assert.deepEqual(args.slice(0, 3), ['--json', 'fleet', 'rollout']);
    calls.push(args.slice(3));
    if (args[3] === 'delivery-recipient') {
      assert.equal(args[4], node);
      return JSON.stringify({ ok: true, data: pin });
    }
    assert.equal(args[3], 'delivery-import');
    const bytes = await fs.readFile(args[4]);
    assert.equal(JSON.parse(bytes).nodeId, pin.nodeId);
    assert.equal((await fs.stat(args[4])).mode & 0o777, 0o600);
    return JSON.stringify({ ok: true, data: { activationAuthorized: false, manifest: sha(bytes), inboxId: values.inboxId } });
  };
  return { node, values, calls, pin, root, run };
}

test('the receiver binding verifies both registrations and never requests installation', async t => {
  const f = await fixture(t);
  const values = { ...f.values, qualification: path.join(f.root, 'proof'), inventoryDirectory: f.root,
    qualificationSha256: sha('proof'), receiverReview: sha('inventory') };
  const run = async (cwd, command, args) => {
    if (args[3] !== 'import-receiver') return f.run(cwd, command, args);
    f.calls.push(args.slice(3));
    const raw = await fs.readFile(args[4]);
    assert.deepEqual(JSON.parse(raw), { schema: 1, ...f.pin, inboxId: values.inboxId,
      receiverReview: values.receiverReview, qualificationSha256: values.qualificationSha256,
      operatorReview: values.operatorReview });
    return JSON.stringify({ ok: true, data: { inboxId: values.inboxId, manifest: sha(raw),
      receiverArtifact: values.receiverArtifact, activationAuthorized: false } });
  };
  await assert.rejects(bindReceiver(f.node, { ...values, receiverReview: '' }, { ...f, run }), /inventory/);
  const result = await bindReceiver(f.node, values, { ...f, run });
  assert.equal(result.receiverArtifact, values.receiverArtifact);
  assert.equal(result.activationAuthorized, false);
  assert.deepEqual(f.calls.map(args => args[0]), ['delivery-recipient', 'import-receiver', 'delivery-recipient']);
});

test('binds a distinct, fully pinned previous receiver before any contact with a recipient', async t => {
  const f = await fixture(t);
  const values = { ...f.values, qualification: path.join(f.root, 'proof'), inventoryDirectory: f.root,
    qualificationSha256: sha('proof'), receiverReview: sha('inventory'), previousInboxId: randomUUID(),
    previousArtifact: sha('R0'), previousManifest: sha('old binding'), previousReview: sha('old approval') };
  for (const change of [{ previousInboxId: values.inboxId }, { previousInboxId: 'other' },
    { previousArtifact: values.receiverArtifact }, { previousManifest: 'later' }, { previousReview: '' },
    ...Object.keys(values).filter(k => k.startsWith('previous')).map(k => ({ [k]: undefined }))])
    await assert.rejects(bindReceiver(f.node, { ...values, ...change }, f), /four pins/);
  assert.equal(f.calls.length, 0);
  const { Command } = createRequire(import.meta.resolve('@xec-sh/cli'))('commander');
  const cli = new Command().exitOverride();
  let report;
  bindCommand(cli, { root: f.root, progress: line => { report = JSON.parse(line); }, run: async (cwd, cmd, args) => {
    if (args[3] !== 'import-receiver') return f.run(cwd, cmd, args);
    f.calls.push(args.slice(3));
    const bytes = await fs.readFile(args[4]);
    assert.deepEqual(JSON.parse(bytes).previous, { inboxId: values.previousInboxId, manifest: values.previousManifest,
      review: values.previousReview, artifact: values.previousArtifact });
    return JSON.stringify({ ok: true, data: { activationAuthorized: false, inboxId: values.inboxId, manifest: sha(bytes),
      receiverArtifact: values.receiverArtifact, previousArtifact: values.previousArtifact } });
  } });
  await cli.parseAsync(['host-receiver-bind', f.node, '--inbox-id', values.inboxId,
    '--operator-directory', values.operatorDirectory, '--operator-review', values.operatorReview,
    '--receiver-artifact', values.receiverArtifact, '--inventory-directory', values.inventoryDirectory,
    '--receiver-review', values.receiverReview, '--qualification', values.qualification,
    '--qualification-sha256', values.qualificationSha256, '--previous-inbox-id', values.previousInboxId,
    '--previous-artifact', values.previousArtifact, '--previous-manifest', values.previousManifest,
    '--previous-review', values.previousReview], { from: 'user' });
  assert.equal(report.previousArtifact, values.previousArtifact);
  assert.deepEqual(f.calls.map(args => args[0]), ['delivery-recipient', 'import-receiver', 'delivery-recipient']);
});

for (const plan of [true, false]) test('controller-only import with two registration reads, plan ' + plan, async t => {
  const f = await fixture(t);
  const values = { ...f.values, ...(plan && { planReview: sha('plan'), hostReview: sha('host') }) };
  const report = await prepareDelivery(f.node, values, f);
  assert.equal(report.activationAuthorized, false);
  assert.equal(report.phase, 'imported-locally');
  assert.deepEqual(f.calls.map(args => args[0]), ['delivery-recipient', 'delivery-import', 'delivery-recipient']);
  assert.equal(f.calls[1].includes('--host-plan'), plan);
  assert.equal(f.calls[1].includes('--plan-descriptor'), plan);
  await assert.rejects(prepareDelivery(f.node, values, f), { code: 'EEXIST' });
  assert.equal(f.calls.filter(args => args[0] === 'delivery-import').length, 1);
});

test('refuses unpaired plan evidence and detects a registration change during import', async t => {
  const f = await fixture(t);
  await assert.rejects(prepareDelivery(f.node, { ...f.values, planReview: sha('plan') }, f), /paired plan/);
  assert.equal(f.calls.length, 0);
  await assert.rejects(prepareDelivery(f.node, f.values, { ...f, run: async (...args) => {
    const result = await f.run(...args);
    if (f.calls.length === 2) f.pin.endpointSha256 = sha('changed');
    return result;
  } }), /unconfirmed/);
});
