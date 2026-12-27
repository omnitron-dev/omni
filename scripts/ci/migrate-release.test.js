import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { command } from '../../.xec/commands/migrate-release.js';

const { Command } = createRequire(import.meta.resolve('@xec-sh/cli'))('commander');
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const scope = { project: 'service', stack: 'production' };
const request = { ...scope, release: 'v2', recoveryRelease: 'v3', probeCommit: 'a'.repeat(40) };
const runId = 'ad6a90d7-75a6-476d-aba4-c2cf82bef4bc';
const operationId = '653424d2-1ab6-4e0c-b504-3f22295d4a70';
const digest = sha('review');
const base = { ...scope, release: request.release, 'recovery-release': request.recoveryRelease, probe: request.probeCommit };
const plan = { ...base, 'qa-node': 'test-runner' };
const review = { ...base, 'run-id': runId };
const apply = { ...review, 'operation-id': operationId, review: digest };
const status = { ...scope, 'operation-id': operationId };
const receipt = { operationId, review: digest, step: 'check-candidate', state: 'accepted', release: request.release };
const preview = { ...request, runId, digest, incumbent: 'v1', nodeId: 'live', proofDigest: sha('proof'),
  inventory: sha('layout'), addedMigrations: ['m1'], replayRecordSet: 'ledger', applications: ['api'],
  writers: ['queue', 'api'], restoreProof: sha('restore'), schemas: [0, 1].map(i => ({
    history: sha('history' + i), physical: sha('physical' + i), repairs: 0 })) };

function enrollment(changes = {}) {
  const pin = id => ({ id, prepared: sha('prepared-' + id), manifestSha256: sha('manifest-' + id) });
  const qualification = {
    ...scope, runId, probeCommit: request.probeCommit, nodeId: 'live', sshFingerprint: 'SHA256:' + 'a'.repeat(43),
    revision: 3, selection: sha('selection'), generations: { z: 'z-one', a: 'a-one', 10: 'ten', 2: 'two' },
    incumbent: pin('v1'), candidate: pin('v2'), recovery: pin('v3'), proofDigest: sha('proof'), inputDigest: sha('inputs'),
    addedMigrations: ['db/migrations/002_more.ts'], recordSets: ['items', 'ledger'], replayRecordSet: 'ledger', ...changes,
  };
  const canonical = value => Array.isArray(value) ? value.map(canonical)
    : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(k => [k, canonical(value[k])])) : value;
  return { kind: 'preserved-migration-enrollment', deploymentAuthorized: false, owner: sha('owner'),
    qualification, digest: sha(JSON.stringify(canonical(qualification))) };
}

function definition(overrides = {}) {
  const bytes = Buffer.from(JSON.stringify({ ...scope, nodeId: 'live', incumbent: { id: 'v1' },
    candidate: { id: request.release }, recovery: { id: request.recoveryRelease },
    probe: { runner: 'xec', replayRecordSet: 'ledger', commit: request.probeCommit }, ...overrides }));
  return { name: 'recovery-qualification-' + sha(bytes), triggers: [{ type: 'manual', config: {} }],
    steps: [{ kind: 'shell', name: 'qualify-recovery', nodeId: 'test-runner', retries: 0,
      run: 'omnitron pipeline qualify-recovery --json ' + sha('worker') + ' ' + bytes.toString('base64url') }] };
}

function operator(reply, signal) {
  const calls = [], output = [];
  let opened = 0, closed = 0;
  const parse = (mode, values, ...extra) => {
    const cli = new Command().exitOverride().configureOutput({ writeOut() {}, writeErr() {} });
    command(cli, {
      signal, progress: json => output.push(JSON.parse(json)),
      createClient() {
        opened++;
        return {
          async service(name) {
            assert.equal(name, 'OmnitronProject');
            const call = method => async payload => {
              calls.push({ method, payload });
              return typeof reply === 'function' ? reply(method, payload) : reply;
            };
            return Object.fromEntries(['planPreservedMigration', 'preservedMigrationEnrollment', 'reviewPreservedMigration',
              'applyPreservedMigration', 'preservedMigrationStatus'].map(method => [method, call(method)]));
          },
          async disconnect() { closed++; },
        };
      },
    });
    const argv = Object.entries(values).flatMap(([key, value]) => ['--' + key, value]);
    return cli.parseAsync(['migrate-release', mode, ...argv, ...extra], { from: 'user' });
  };
  return { parse, calls, output, connections: () => [opened, closed] };
}

test('plan prints the manual native definition without dispatching it or applying', async () => {
  const cli = operator(definition());
  await cli.parse('plan', plan);
  assert.deepEqual(cli.calls, [{ method: 'planPreservedMigration', payload: { ...request, qaNodeId: 'test-runner' } }]);
  assert.deepEqual(cli.output, [definition()]);
  assert.deepEqual(cli.connections(), [1, 1]);
});

test('plan fails closed on automatic retries, mistaken placement, changed inputs or an unexpected worker', async () => {
  const step = overrides => ({ ...definition(), steps: [{ ...definition().steps[0], ...overrides }] });
  for (const result of [step({ retries: 1 }), step({ nodeId: 'live' }), step({ run: 'other-command' }),
    definition({ candidate: { id: 'v4' } }), definition({ nodeId: plan['qa-node'] }), definition({ probe: {} }),
    { ...definition(), name: 'recovery-qualification-' + sha('changed') }, { ...definition(), triggers: [] }]) {
    const cli = operator(result);
    await assert.rejects(cli.parse('plan', plan), /Unexpected/);
    assert.deepEqual(cli.connections(), [1, 1]);
    assert.deepEqual(cli.output, []);
  }
});

test('enrollment returns only verified qualification pins before data owner binding', async () => {
  const cli = operator(enrollment());
  await cli.parse('enrollment', review);
  assert.deepEqual(cli.calls, [{ method: 'preservedMigrationEnrollment', payload: { ...request, runId } }]);
  assert.deepEqual(cli.output, [enrollment()]);
  assert.deepEqual(cli.connections(), [1, 1]);
});

test('rejects an altered, unscoped or overbroad enrollment before printing any output', async () => {
  const reply = enrollment();
  const { incumbent, candidate, recovery } = reply.qualification;
  const invalid = [
    { kind: 'other' }, { deploymentAuthorized: true }, { digest: sha('other') }, { owner: 'unknown' },
    { approval: 'source' }, { qualification: { ...reply.qualification, revision: 4 } },
  ].map(changes => ({ ...reply, ...changes }));
  for (const change of [
    { project: 'other' }, { stack: 'other' }, { runId: operationId }, { probeCommit: 'b'.repeat(40) },
    { approval: 'source' }, { approvalSha256: sha('extra') }, { nodeId: 'local' }, { generations: {} },
    { sshFingerprint: 'unknown' }, { revision: 0 }, { proofDigest: 'unknown' }, { inputDigest: 'unknown' },
    { candidate: { ...candidate, id: 'v4' } }, { recovery: candidate }, { incumbent: { ...incumbent, path: '/checkout' } },
    { recovery: { ...recovery, manifestSha256: incumbent.manifestSha256 } },
    { candidate: { ...candidate, prepared: recovery.prepared } }, { selection: 'none' },
    { recordSets: ['items'] }, { addedMigrations: ['../outside'] }, { addedMigrations: [] },
  ]) invalid.push(enrollment(change));
  for (const result of invalid) {
    const cli = operator(result);
    await assert.rejects(cli.parse('enrollment', review), /Unexpected migration enrollment/);
    assert.deepEqual(cli.output, []);
    assert.deepEqual(cli.connections(), [1, 1]);
  }
});

test('review is read-only and requires a scoped response for the same approved run', async () => {
  const cli = operator(preview);
  await cli.parse('review', review);
  assert.deepEqual(cli.calls, [{ method: 'reviewPreservedMigration', payload: { ...request, runId } }]);
  assert.deepEqual(cli.output, [preview]);
  for (const change of [{ stack: 'other' }, { runId: operationId }, { digest: 'short' }, { approval: 'secret' }]) {
    const unexpected = operator({ ...preview, ...change });
    await assert.rejects(unexpected.parse('review', review), /Unexpected migration review/);
    assert.deepEqual(unexpected.output, []);
  }
});

test('only explicit apply passes the exact review digest and caller operation ID', async () => {
  const cli = operator(receipt);
  await cli.parse('apply', apply);
  assert.deepEqual(cli.calls, [{ method: 'applyPreservedMigration', payload: { ...request, runId, operationId, review: digest } }]);
  assert.deepEqual(cli.output, [receipt]);
  assert.deepEqual(cli.connections(), [1, 1]);
});

test('a lost or mismatched reply directs the caller to status for that ID without issuing a second operation', async () => {
  for (const result of [() => { throw Error('lost reply'); }, { ...receipt, operationId: runId }, { ...receipt, review: sha('other') },
    { ...receipt, release: 'v1' }, { ...receipt, step: 'migrate' }, { ...receipt, state: 'unknown' }]) {
    const cli = operator(result);
    await assert.rejects(cli.parse('apply', apply), new RegExp('migrate-release status .*--operation-id ' + operationId));
    assert.deepEqual(cli.connections(), [1, 1]);
    assert.equal(cli.calls.length, 1);
    assert.deepEqual(cli.output, []);
  }
});

test('held, returned and cancelled receipts print their disposition but never claim candidate success', async () => {
  for (const result of [{ state: 'held', step: 'migrate' }, { state: 'returned', step: 'check-recovery', release: 'v3' },
    { state: 'returned', step: 'check-incumbent', release: 'v1' }, { state: 'cancelled', step: 'fence', release: 'v1' }]) {
    const outcome = { operationId, review: digest, ...result };
    const cli = operator(outcome);
    await assert.rejects(cli.parse('apply', apply), new RegExp('Migration ' + result.state));
    assert.deepEqual(cli.output, [outcome]);
    assert.deepEqual(cli.connections(), [1, 1]);
    assert.equal(cli.calls.length, 1);
  }
});

test('status uses only the selected scope and ID, distinguishes no record and rejects a mismatched journal', async () => {
  const row = { operationId, review: digest, revision: 2, events: [{ kind: 'issued', step: 'fence', evidence: sha('issue') }] };
  for (const result of [null, row]) {
    const cli = operator(result);
    await cli.parse('status', status);
    assert.deepEqual(cli.calls, [{ method: 'preservedMigrationStatus', payload: { ...scope, operationId } }]);
    assert.deepEqual(cli.output, [result]);
    assert.deepEqual(cli.connections(), [1, 1]);
  }
  for (const result of [{ ...row, revision: 1 }, { ...row, operationId: runId }])
    await assert.rejects(operator(result).parse('status', status), /Unexpected migration/);
});

test('reject incomplete, duplicate, malformed or cross-mode options before creating a controller client', async () => {
  const cli = operator(receipt);
  for (const [mode, values] of Object.entries({ plan, enrollment: review, review, apply, status })) {
    for (const key of Object.keys(values)) {
      const incomplete = { ...values };
      delete incomplete[key];
      await assert.rejects(cli.parse(mode, incomplete), /required option/);
      await assert.rejects(cli.parse(mode, values, '--' + key, values[key]), /exactly once/);
    }
    await assert.rejects(cli.parse(mode, values, 'extra'));
  }
  for (const [mode, values] of [['review', apply], ['plan', review], ['apply', { ...apply, 'qa-node': 'other' }],
    ['apply', { ...apply, review: digest.toUpperCase() }], ['status', apply], ['plan', { ...plan, 'qa-node': 'local' }],
    ['enrollment', apply], ['enrollment', { ...review, 'run-id': operationId.toUpperCase() }],
    ['review', { ...review, 'run-id': 'not-a-uuid' }], ['status', { ...status, 'operation-id': operationId.toUpperCase() }],
    ['status', { ...status, stack: '../path' }], ['plan', { ...plan, project: './project' }], ['plan', { ...plan, release: 'v3' }],
    ['plan', { ...plan, release: 'v..4' }], ['apply', { ...apply, probe: 'short' }], ['plan', { ...plan, probe: sha('wrong') }],
    ['review', { ...review, approval: 'file' }],
    ['apply', { ...apply, 'approval-sha256': sha('input') }]]) await assert.rejects(cli.parse(mode, values));
  assert.deepEqual(cli.connections(), [0, 0]);
});

async function fixture(t) {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'migration-inputs-')));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return path.join(dir, 'approval.json');
}

test('all qualification stages forward original UTF-8 approval bytes without exposing them in responses', async t => {
  const approval = await fixture(t);
  const text = JSON.stringify({ ...scope, probeCommit: request.probeCommit, changes: [{ file: 'формы.ts' }] }, null, 2) + '\r\n';
  const approvalSha256 = sha(text);
  await fs.writeFile(approval, text);
  for (const [mode, values, result] of [['plan', plan, definition()], ['enrollment', review, enrollment({ approvalSha256 })],
    ['review', review, { ...preview, approvalSha256 }], ['apply', apply, receipt]]) {
    const cli = operator(result);
    await cli.parse(mode, { ...values, approval, 'approval-sha256': approvalSha256 });
    assert.equal(cli.calls[0].payload.approval, text);
    assert.equal(cli.calls[0].payload.approvalSha256, approvalSha256);
    assert.ok(!JSON.stringify(cli.calls).includes(approval));
    assert.ok(!JSON.stringify(cli.output).includes('формы.ts'));
    assert.deepEqual(cli.output, [result]);
  }
  for (const result of [enrollment(), enrollment({ approvalSha256: sha('wrong') })]) {
    const cli = operator(result);
    await assert.rejects(cli.parse('enrollment', { ...review, approval, 'approval-sha256': approvalSha256 }),
      /Unexpected migration enrollment/);
    assert.deepEqual(cli.output, []);
  }
});

test('invalid, ambiguous, mismatched, oversized or aliased approval is refused before connecting', async t => {
  const cli = operator(preview);
  const file = await fixture(t);
  const valid = JSON.stringify({ ...scope, probeCommit: request.probeCommit });
  for (const bytes of [Buffer.from([255]), '{"key":1,"key":2}', 'null', valid.replace('service', 'other'),
    valid.padEnd(128 * 1024 + 1)]) {
    await fs.writeFile(file, bytes);
    await assert.rejects(cli.parse('review', { ...review, approval: file, 'approval-sha256': sha(bytes) }));
  }
  await fs.writeFile(file, valid);
  await assert.rejects(cli.parse('review', { ...review, approval: file, 'approval-sha256': sha('changed') }), /mismatch/);
  await fs.symlink(file, file + '.alias');
  await assert.rejects(cli.parse('review', { ...review, approval: file + '.alias', 'approval-sha256': sha(valid) }), /physical/);
  assert.deepEqual(cli.connections(), [0, 0]);
});

test('cancellation before dispatch cannot issue an apply', async () => {
  const cli = operator(receipt, AbortSignal.abort());
  await assert.rejects(cli.parse('apply', apply), { name: 'AbortError' });
  assert.deepEqual(cli.connections(), [0, 0]);
});
