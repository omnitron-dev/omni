import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { prepareOperator, describePlan, savePlanDescriptor, operatorCoverage, requireOperatorCoverage } from './operator.js';
import { forwardProof } from './forward-proof.js';
import { userEvidence, userStep } from './user-rehearsal.js';
import { reviewColdOwnerUpdate } from './cold-owner-update.js';
import { command } from '../commands/host-operator.js';
import { command as hostCommand } from '../commands/host-update.js';
import builds from './system-transition-builds.json' with { type: 'json' };
import receiverBuilds from './receiver-builds.json' with { type: 'json' };
import release from './linux-fs.json' with { type: 'json' };
import qualified from '../../apps/omnitron/src/shared/qualified-system-operator.json' with { type: 'json' };

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const encode = value => JSON.stringify(value, null, 2) + '\n';
const operator = 'a'.repeat(40), intent = randomUUID(), operatorDigest = 'd'.repeat(64);

test('system-pair coverage distinguishes a single handoff, different artifacts and the exact rehearsed chain', () => {
  const [a, b, c] = builds;
  assert.doesNotThrow(() => requireOperatorCoverage(operatorCoverage(a, b, c)));
  for (const [owner, backend, candidate, reason] of [
    [null, b, c, 'missing-handoff-chain'], [b, a, c, 'unrehearsed-predecessors'],
    [a, b, { ...c, commit: 'a'.repeat(40) }, 'unrehearsed-target'],
    [a, b, { ...c, attempt: c.attempt + 1 }, 'unrehearsed-artifact'],
  ]) {
    const result = operatorCoverage(owner, backend, candidate);
    assert.equal(result.state, reason);
    assert.throws(() => requireOperatorCoverage(result), /HOST_OPERATOR_UNQUALIFIED/);
  }
});

async function setup(t, chain = builds) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'operator-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const output = path.join(root, 'inputs');
  const workflow = { id: 13, run_attempt: 2, event: 'workflow_dispatch', conclusion: 'success',
    status: 'completed', head_sha: operator, head_branch: 'main', path: '.github/workflows/qualify-system-transition.yml',
    display_title: 'System transition · ' + operator + ' · ' + intent };
  const job = { run_id: 13, run_attempt: 2, status: 'completed', name: 'systemd', head_sha: operator, conclusion: 'success',
    steps: ['Exercise the installed operator and return to the mixed service pair', 'Recheck native trees and the transition result']
      .map(name => ({ name, conclusion: 'success' })) };
  const artifact = { id: 31, name: 'system-transition-' + intent + '-2', workflow_run: { head_sha: operator, id: 13 },
    size_in_bytes: 2056, digest: 'sha256:' + 'a'.repeat(64), expired: false };
  const proof = { schema: 2, run: '13', attempt: '2', workflow: operator, operator, operatorDigest, intent,
    resultSha256: 'e'.repeat(64), applied: true, restored: true, builds: structuredClone(chain), finalRevision: 6,
    mixed: { stacks: 2, applications: 2, hostReview: '1'.repeat(64), review: '2'.repeat(64), revisions: [2, 3, 4] },
    retained: { stacks: 3, applications: 3, hostReview: '3'.repeat(64), review: '4'.repeat(64), revisions: [5, 5, 5] } };
  const archive = Buffer.from('an inert native archive fixture');
  const native = { schema: 1, commit: operator, previous: chain[2].commit, node: chain[2].node, platform: 'linux', arch: 'x64',
    runtime: operatorDigest, runId: 11, attempt: 1, bytes: archive.length, archive: sha(archive) };
  const state = { workflow, job, artifact, proof, native, root, output, downloaded: 0, changed: false };
  const run = async (cwd, command, args) => {
    assert.equal(cwd, root);
    assert.equal(command, 'gh');
    if (args[0] === 'run') {
      assert.deepEqual(args.slice(0, 3), ['run', 'download', '13']);
      if (state.receipt && args.at(-3) === state.receipt.name) {
        assert.equal(path.dirname(args.at(-1)), output);
        const kind = state.receiver ? 'receiver' : 'forward';
        await fs.writeFile(path.join(args.at(-1), kind + '-proof.json'), encode(state[kind]));
        await state.afterProof?.(args.at(-1));
        if (state.moved) state.receipt.id++;
        return '';
      }
      assert.equal(args.at(-1), output);
      assert.equal(args.at(-3), artifact.name);
      await fs.writeFile(path.join(output, 'system-transition-proof.json'), encode(proof));
      if (state.changed) artifact.id++;
      return '';
    }
    assert.equal(args[0], 'api');
    if (args[1].endsWith('/runs/13')) return JSON.stringify(workflow);
    if (args[1].endsWith('/attempts/2/jobs?per_page=100')) {
      const jobs = [job, state.second].filter(Boolean);
      return JSON.stringify({ total_count: jobs.length, jobs });
    }
    assert.ok(args[1].endsWith('/runs/13/artifacts?per_page=100'));
    const artifacts = [artifact, state.receipt, state.duplicate].filter(Boolean);
    return JSON.stringify({ total_count: artifacts.length, artifacts });
  };
  const provider = {
    async ci(ctx) { assert.equal(ctx.observeOnly, true); assert.equal(ctx.commit, operator); },
    async native(ctx, saved) {
      assert.equal(ctx.observeOnly, true);
      assert.equal(ctx.previous, chain[2].commit);
      assert.equal(ctx.node, chain[2].node.slice(1));
      assert.deepEqual(saved, { runId: 11, workflowCommit: operator });
      return { id: 11, attempt: 1, commit: operator, workflowCommit: operator };
    },
    async downloadNative(ctx, evidence, dir) {
      state.downloaded++;
      assert.equal(evidence.id, 11);
      assert.equal(ctx.commit, operator);
      await fs.writeFile(path.join(dir, 'NATIVE.json'), JSON.stringify(native));
      await fs.writeFile(path.join(dir, 'runtime.tgz'), archive);
    },
  };
  state.prepare = () => prepareOperator(operator, { nativeRun: '11', proofRun: '13', output }, { root, run, provider });
  state.options = { root, run, provider };
  return state;
}

test('qualify the independent operator on the receiver chain before a pin rotation', async t => {
  const exercise = async () => {
    const f = await setup(t, receiverBuilds);
    f.job.steps.push(...['Verify the independent operator on the receiver chain',
      'Preserve the independently verified receiver identity'].map(name => ({ name, conclusion: 'success' })));
    f.collect = () => prepareOperator(operator,
      { nativeRun: '11', proofRun: '13', output: f.output, receiverOperator: true }, f.options);
    return f;
  };
  const valid = await exercise();
  await assert.rejects(valid.prepare(), /independent receiver operator/);
  const { Command } = createRequire(import.meta.resolve('@xec-sh/cli'))('commander');
  const cli = new Command();
  let result;
  command(cli, { ...valid.options, progress: row => { result = JSON.parse(row); } });
  await cli.parseAsync(['host-operator', operator, '--native-run', '11', '--proof-run', '13',
    '--receiver-operator', '--output', valid.output], { from: 'user' });
  assert.equal(result.descriptor.operatorDigest, operatorDigest);
  assert.equal(result.descriptor.activationAuthorized, false);
  for (const change of [
    f => { f.job.steps.at(-2).conclusion = 'skipped'; },
    f => { f.job.steps.pop(); },
    f => { f.job.steps.push(f.job.steps.at(-2)); },
    f => { f.job.steps.push({ name: 'Fetch the independent operator and compare both qualification receipts', conclusion: 'success' }); },
    f => { f.proof.builds = builds; },
    f => { f.proof.builds[2].attempt++; },
  ]) {
    const f = await exercise();
    change(f);
    await assert.rejects(f.collect(), /independent receiver operator|builds/);
    assert.equal(f.downloaded, 0);
  }
});

async function deliveryHost(t) {
  const f = await setup(t, receiverBuilds);
  f.job.steps.push(...['Fetch the independent operator and compare both qualification receipts',
    'Preserve the independently verified receiver identity'].map(name => ({ name, conclusion: 'success' })));
  f.receipt = { ...f.artifact, id: 32, name: 'receiver-inventory-' + intent + '-2',
    workflow_run: { ...f.artifact.workflow_run, run_attempt: 2, head_branch: 'main' }, digest: 'sha256:' + sha('receiver zip') };
  const [owner, backend, target] = receiverBuilds;
  const { mixed, retained, finalRevision } = f.proof;
  const entry = { commit: operator, platform: 'linux', arch: 'x64', nodeVersion: target.node,
    artifact: operatorDigest, archive: f.native.archive, bytes: f.native.bytes };
  const verifier = { name: '@xec-sh/linux-fs', version: release.version, source: release.source, integrity: release.integrity,
    runId: release.runId, attempt: release.attempt, platform: entry.platform, arch: entry.arch, sha256: release.sha256['verify-tree-x64'] };
  const descriptor = { schema: 1, kind: 'receiver-inventory', activationAuthorized: false,
    readerArtifact: target.runtime, catalogReview: '', entry, verifier, manifestSha256: sha('manifest'),
    tree: { schema: 1, sha256: sha('tree'), entries: 7, bytes: 512 } };
  const trip = name => ({ hostReview: sha(name + '-host'), review: sha(name), stacks: 3, applications: 3,
    revisions: [...retained.revisions] });
  const evidence = { mode: 'passive-install', confirmations: ['source', 'source', 'installed'], selected: false,
    operatorReview: qualified.review, repeat: trip('repeat'), delivered: trip('delivered') };
  // Recompute every dependent digest so a substituted input cannot be rejected
  // merely because a fixture retained a stale checksum.
  f.seal = () => {
    descriptor.catalogReview = sha(JSON.stringify(entry) + '\n');
    const review = sha(JSON.stringify(descriptor));
    f.proof.resultSha256 = sha(JSON.stringify({ schema: 2, operator: operatorDigest, owner: owner.runtime,
      backend: backend.runtime, target: target.runtime, applied: true, restored: true, mixed, retained, finalRevision,
      delivery: evidence.operatorReview, receiverReview: review, additional: [evidence.repeat, evidence.delivered],
      confirmations: evidence.confirmations }));
    f.receiver = { schema: 1, activationAuthorized: false, review, descriptor, evidence, systemProofSha256: sha(encode(f.proof)) };
  };
  f.seal();
  return f;
}

test('delivery collects exactly the passive proof accepted by the catalog from an unrelated cwd', async t => {
  const f = await deliveryHost(t);
  const { Command } = createRequire(import.meta.resolve('@xec-sh/cli'))('commander');
  const cli = new Command().exitOverride();
  let result;
  command(cli, { ...f.options, progress: line => { result = JSON.parse(line); } });
  const cwd = process.cwd();
  try {
    process.chdir(f.root);
    await cli.parseAsync(['host-operator', operator, '--native-run', '11', '--proof-run', '13',
      '--output', f.output], { from: 'user' });
  } finally { process.chdir(cwd); }
  assert.equal(result.descriptor.operatorDigest, operatorDigest);
  assert.equal(result.descriptor.activationAuthorized, false);
  assert.deepEqual(result.receiver, { file: f.output + '.receiver.json', sha256: sha(encode(f.receiver)),
    digest: f.receipt.digest, id: f.receipt.id });
  assert.equal(await fs.readFile(result.receiver.file, 'utf8'), encode(f.receiver));
  const stat = await fs.stat(result.receiver.file);
  assert.equal(stat.mode & 0o777, 0o600);
  assert.equal(stat.nlink, 1);
  assert.deepEqual((await fs.readdir(f.root)).sort(), ['inputs', 'inputs.receiver.json']);
  assert.deepEqual((await fs.readdir(f.output)).sort(),
    ['NATIVE.json', 'operator.json', 'runtime.tgz', 'system-transition-proof.json']);
});

test('delivery refuses a missing, ambiguous, replaced or unrelated receiver artifact', async t => {
  for (const change of [
    f => { delete f.receipt; }, f => { f.receipt.expired = true; },
    f => { f.duplicate = { ...f.receipt, id: 33 }; }, f => { f.receipt.id = f.artifact.id; },
    f => { f.receipt.digest = f.artifact.digest; }, f => { f.receipt.workflow_run.run_attempt++; },
    f => { f.receipt.workflow_run.head_sha = qualified.commit; }, f => { f.moved = true; },
    f => { f.afterProof = () => { f.workflow.run_attempt++; }; },
    f => { f.afterProof = () => { f.receipt.digest = 'sha256:' + sha('different'); }; },
    f => { f.afterProof = dir => fs.writeFile(path.join(dir, 'extra'), 'unexpected'); },
    f => { f.job.steps.push(f.job.steps.at(-2)); },
  ]) {
    const f = await deliveryHost(t);
    change(f);
    await assert.rejects(f.prepare(), /artifact|changed|receiver proof files|passive receiver/);
    assert.deepEqual(await fs.readdir(f.root), []);
  }
});

test('delivery binds the receiver to the exact native archive, operator pin and both returns', async t => {
  for (const change of [
    f => { f.receiver.descriptor.entry.archive = sha('other archive'); f.seal(); },
    f => { f.receiver.descriptor.readerArtifact = receiverBuilds[1].runtime; f.seal(); },
    f => { f.receiver.evidence.operatorReview = sha('unapproved'); f.seal(); },
    f => { f.receiver.evidence.selected = true; f.seal(); },
    f => { f.receiver.evidence.delivered = f.receiver.evidence.repeat; f.seal(); },
    f => { f.receiver.evidence.repeat.revisions[2]++; f.seal(); },
    f => { f.receiver.systemProofSha256 = sha('other proof'); },
    f => { f.proof.resultSha256 = sha('other result'); f.receiver.systemProofSha256 = sha(encode(f.proof)); },
  ]) {
    const f = await deliveryHost(t);
    change(f);
    await assert.rejects(f.prepare(), /receiver|independent|Invalid input/i);
    assert.equal(f.downloaded, 1);
    assert.deepEqual(await fs.readdir(f.root), []);
  }
});

test('a colliding receiver sidecar is never followed or overwritten', async t => {
  for (const link of [false, true]) {
    const f = await deliveryHost(t);
    const file = f.output + '.receiver.json';
    f.afterProof = () => link ? fs.symlink('absent', file) : fs.writeFile(file, 'existing');
    await assert.rejects(f.prepare(), { code: 'EEXIST' });
    assert.deepEqual(await fs.readdir(f.root), ['inputs.receiver.json']);
    if (link) assert.equal(await fs.readlink(file), 'absent');
    else assert.equal(await fs.readFile(file, 'utf8'), 'existing');
  }
});

test('choose the historical receiver chain for the independently completed delivery job', async t => {
  for (const change of [f => { f.proof.builds = builds; }, f => { f.proof.builds[2].archive = builds[2].archive; },
    f => { f.job.steps.pop(); }]) {
    const f = await deliveryHost(t);
    change(f);
    await assert.rejects(f.prepare(), /builds|passive receiver/);
    assert.equal(f.downloaded, 0);
  }
  const f = await setup(t);
  f.proof.builds = receiverBuilds;
  await assert.rejects(f.prepare(), /builds/);
  await assert.rejects(prepareOperator(qualified.commit, { output: f.output, nativeRun: String(qualified.nativeRun),
    proofRun: '13' }, f.options), /original independent/);
});

async function forwardHost(t) {
  const f = await setup(t);
  const marks = 'hostReview original successor native held accepted selector resources image payload before replacement blocked serving';
  const outcome = { ...Object.fromEntries(marks.split(' ').map(name => [name, sha(name)])),
    revision: 3, stacks: 3, applications: 3, containers: 3, effects: 7,
    originalRefused: true, bothReplaced: true, startupHeld: true, staleReviewDenied: true,
    acceptedTwice: true, nativeUnchanged: true };
  f.forward = forwardProof(outcome, f.proof);
  f.receipt = { ...f.artifact, id: 32, name: 'forward-recovery-' + intent + '-2', digest: 'sha256:' + sha('second') };
  f.second = { ...f.job, name: 'forward', steps: ['Exercise forward recovery after both service generations change',
    'Recheck native trees and forward recovery evidence', 'Preserve independent forward recovery evidence']
    .map(name => ({ name, conclusion: 'success' })) };
  return f;
}

test('forward opt-in binds a separate proof to the same attempt without changing the passive archive', async t => {
  const f = await forwardHost(t);
  const { Command } = createRequire(import.meta.resolve('@xec-sh/cli'))('commander');
  const cli = new Command().exitOverride();
  let result;
  command(cli, { ...f.options, progress: line => { result = JSON.parse(line); } });
  await cli.parseAsync(['host-operator', operator, '--native-run', '11', '--proof-run', '13',
    '--require-forward', '--output', f.output], { from: 'user' });
  assert.equal(f.downloaded, 1);
  assert.deepEqual(result.forward, { file: f.output + '.forward.json', sha256: sha(encode(f.forward)),
    digest: f.receipt.digest, id: f.receipt.id });
  assert.equal(await fs.readFile(result.forward.file, 'utf8'), encode(f.forward));
  assert.equal((await fs.stat(result.forward.file)).mode & 0o777, 0o600);
  assert.equal(result.descriptor.activationAuthorized, false);
  assert.deepEqual((await fs.readdir(f.output)).sort(),
    ['NATIVE.json', 'operator.json', 'runtime.tgz', 'system-transition-proof.json']);
});

test('a successful ordinary rehearsal cannot stand in for new generations or an unchanged native receipt', async t => {
  for (const change of [
    f => { delete f.second; }, f => { f.second.steps.pop(); }, f => { f.second.run_attempt++; },
    f => { delete f.receipt; }, f => { f.receipt.digest = f.artifact.digest; }, f => { f.moved = true; },
    f => { f.forward.attempt = '1'; }, f => { f.forward.operatorDigest = sha('other'); },
    f => { f.forward.evidence.successor = f.forward.evidence.original; },
    f => { f.forward.evidence.nativeUnchanged = false; }, f => { f.forward.evidence.stacks = 2; },
    f => { f.forward.evidence.staleReviewDenied = false; }, f => { f.forward.evidence.resources = sha('other'); },
    f => { f.forward.evidence.extra = 'unexpected'; }, f => { f.forward.activationAuthorized = true; },
  ]) {
    const f = await forwardHost(t);
    change(f);
    await assert.rejects(prepareOperator(operator, { nativeRun: '11', proofRun: '13', output: f.output,
      requireForward: true }, f.options), /successful|artifact|changed|forward recovery|Forward recovery/);
    assert.deepEqual(await fs.readdir(f.root), []);
  }
});

test('the controller can collect the archive before any host request and refuses an unbound plan', async t => {
  const f = await setup(t);
  const { Command } = createRequire(import.meta.resolve('@xec-sh/cli'))('commander');
  const cli = new Command().exitOverride();
  let report;
  const options = { ...f.options, progress: line => { report = JSON.parse(line); } };
  command(cli, options);
  hostCommand(cli, options);
  const invoke = (...args) => cli.parseAsync(args, { from: 'user' });
  await invoke('host-operator', operator, '--native-run', '11', '--proof-run', '13', '--output', f.output);
  assert.equal(f.downloaded, 1);
  assert.equal(report.sha256, sha(JSON.stringify(report.descriptor)));
  assert.equal(report.descriptor.kind, 'system-transition-operator');
  assert.equal(report.descriptor.activationAuthorized, false);
  assert.equal(report.descriptor.operatorDigest, operatorDigest);
  await assert.rejects(invoke('host-update', '1.2.3', '--node', 'test', '--scope', 'system',
    '--baseline', 'NATIVE.json', '--runtime', 'runtime', '--rollout', randomUUID(),
    '--operator-directory', f.output, '--operator-review', report.sha256), /completed chain with --check/);
});

test('unrelated CI, a changed attempt or an incomplete recovery cannot stage an operator', async t => {
  for (const change of [
    f => { f.workflow.head_sha = builds[2].commit; }, f => { f.artifact.expired = true; },
    f => { f.job.run_attempt++; }, f => { f.job.steps.pop(); }, f => { f.proof.attempt = '1'; },
    f => { f.proof.restored = false; }, f => { f.proof.retained.revisions[1]++; },
    f => { f.proof.builds[1].archive = 'b'.repeat(64); }, f => { f.proof.operator = builds[1].commit; },
  ]) {
    const f = await setup(t);
    change(f);
    await assert.rejects(f.prepare(), /workflow|successful|artifact|verified system transition/);
    assert.equal(f.downloaded, 0);
    assert.deepEqual(await fs.readdir(f.root), []);
  }
});

test('operator digest, bytes, handoff attempt and rehearsal must all belong together', async t => {
  for (const change of [
    f => { f.native.archive = 'f'.repeat(64); }, f => { f.native.runtime = builds[2].runtime; },
    f => { f.native.bytes++; }, f => { f.native.previous = builds[0].commit; },
    f => { f.native.attempt++; }, f => { f.changed = true; },
  ]) {
    const f = await setup(t);
    change(f);
    await assert.rejects(f.prepare(), /differ|changed/);
    assert.equal(f.downloaded, 1);
    assert.deepEqual(await fs.readdir(f.root), []);
  }
});

test('operator and later saved plan have distinct byte digests, neither can activate or replace a receipt', async t => {
  const f = await setup(t);
  const result = await f.prepare();
  const read = file => fs.readFile(path.join(f.output, file));
  assert.equal(result.sha256, sha(await read('operator.json')));
  assert.equal(result.descriptor.activationAuthorized, false);
  assert.equal(result.descriptor.proofSha256, sha(await read('system-transition-proof.json')));
  assert.equal(result.descriptor.nativeSha256, sha(await read('NATIVE.json')));
  await assert.rejects(f.prepare(), { code: 'EEXIST' });
  const rollout = randomUUID();
  const plan = { schema: 4, kind: 'linux-host-readiness', activationAuthorized: false, requestedScope: 'system',
    ownerBaseline: builds[0], baseline: builds[1], candidate: builds[2], rollout, pair: { handoff: { id: rollout } } };
  const file = path.join(f.root, 'plan.json');
  await fs.writeFile(file, encode(plan));
  const report = { mode: 'rechecked', plan, digest: sha(JSON.stringify(plan)) };
  const review = (override, hash = result.sha256) => describePlan(file, { ...report, ...override }, f.output, hash);
  const delivery = await review();
  assert.deepEqual(delivery.descriptor, { schema: 1, kind: 'system-transition-plan', activationAuthorized: false,
    operator, operatorDigest, planSha256: sha(encode(plan)), hostReview: report.digest });
  assert.notEqual(report.digest, delivery.descriptor.planSha256);
  const dest = path.join(f.root, 'plan-review.json');
  await savePlanDescriptor(dest, delivery);
  await savePlanDescriptor(dest, delivery);
  assert.equal(sha(await fs.readFile(dest)), delivery.sha256);
  await fs.writeFile(dest, '{}');
  await assert.rejects(savePlanDescriptor(dest, delivery), /Conflicting/);
  await assert.rejects(review({ mode: 'saved' }), /fresh checked/);
  await assert.rejects(review({}, '0'.repeat(64)), /descriptor digest/);
  await fs.writeFile(file, JSON.stringify(plan));
  await assert.rejects(review(), /Saved plan/);
  for (const patch of [{ schema: 3 }, { activationAuthorized: true }, { baseline: builds[0] }, { pair: {} }]) {
    const updated = { ...plan, ...patch };
    await fs.writeFile(file, encode(updated));
    await assert.rejects(review({ plan: updated, digest: sha(JSON.stringify(updated)) }), /Saved plan/);
  }
  await fs.writeFile(file, encode(plan));
  await fs.appendFile(path.join(f.output, 'runtime.tgz'), '!');
  await assert.rejects(review(), /differ/);
});

async function directHost(t, chain = builds) {
  const f = await setup(t, chain);
  const directBuilds = path.join(f.root, 'direct-builds.json');
  const pins = chain.slice(1);
  await fs.writeFile(directBuilds, encode(pins));
  f.job.steps[0].name = 'Exercise the direct replacement and return to the source pair';
  delete f.proof.mixed;
  delete f.proof.retained;
  Object.assign(f.proof, { schema: 3, builds: structuredClone(pins), finalRevision: 5,
    automaticReturn: { hostReview: sha('failed-host'), review: sha('failed-plan'), stacks: 3, applications: 3,
      revisions: [1, 2, 3], phase: 'rolled-back', unhealthyMs: 30_000, observations: 3, failedGenerationSha256: sha('failed') },
    direct: { stacks: 3, applications: 3, hostReview: sha('host'), review: sha('round-trip'), revisions: [3, 4, 5] } });
  const options = { nativeRun: '11', proofRun: '13', output: f.output, directBuilds };
  return { ...f, pins, directBuilds, prepare: overrides => prepareOperator(operator, { ...options, ...overrides }, f.options) };
}

test('a system transition alone cannot admit a user operator or publish its catalog', async t => {
  const f = await directHost(t);
  f.options.home = f.root;
  await assert.rejects(f.prepare({ userPair: true }), /Missing successful native user/);
  f.job.steps.push({ name: userStep, conclusion: 'success' });
  await assert.rejects(f.prepare({ userPair: true }), /User-manager proof/);
  const [a, c] = f.pins;
  f.proof.userPair = { schema: 1, scope: 'user', owner: a.runtime, backend: c.runtime,
    operator: a.runtime, applied: true, restored: true, resultSha256: sha('user') };
  await assert.rejects(f.prepare({ userPair: true }), /User manager rehearsal/);
  f.proof.userPair.operator = operatorDigest;
  f.options.importArchive = async () => ({ entry: {} });
  await assert.rejects(f.prepare({ userPair: true }), /Different native operator catalog entry/);
  await assert.rejects(fs.access(path.join(f.root, 'user-pair-operators')), /ENOENT/);
  f.options.importArchive = async (file, entry, check, home) => {
    assert.equal(file, path.join(f.output, 'runtime.tgz'));
    assert.equal(home, f.root);
    check();
    assert.deepEqual(entry, { commit: operator, platform: 'linux', arch: 'x64', nodeVersion: a.node,
      artifact: operatorDigest, archive: sha(await fs.readFile(file)), bytes: (await fs.stat(file)).size });
    return { entry };
  };
  const prepared = await f.prepare({ userPair: true });
  assert.equal(prepared.userPair.activationAuthorized, false);
  const dir = path.join(f.root, 'user-pair-operators', prepared.sha256);
  assert.deepEqual((await fs.readdir(dir)).sort(), ['NATIVE.json', 'operator.json', 'system-transition-proof.json', 'verified.json']);
  for (const file of await fs.readdir(dir)) {
    const full = path.join(dir, file);
    assert.equal((await fs.stat(full)).mode & 0o7777, 0o600);
    if (file !== 'verified.json') assert.deepEqual(await fs.readFile(full), await fs.readFile(path.join(f.output, file)));
  }
  await fs.rename(f.output, path.join(f.root, 'initial'));
  await f.prepare({ userPair: true });
  await fs.rename(f.output, path.join(f.root, 'repeat'));
  const file = path.join(dir, 'verified.json');
  await fs.writeFile(file, 'changed');
  await assert.rejects(f.prepare({ userPair: true }), /Conflicting user/);
  assert.equal(await fs.readFile(file, 'utf8'), 'changed');
});

test('the user rehearsal binds all native roles, the retained selection and the lost restore acknowledgement', () => {
  const [a, c] = builds, scope = 'test', revision = 9;
  const obs = (pair, n) => ({ ownerId: 'p' + n, ownerPid: n, guardianPid: n + 1,
    backendPid: n + 2, applicationPid: n + 3, applicationGeneration: 'g' + n,
    ownerCommit: pair.commit, guardianCommit: pair.commit, backendCommit: c.commit, selectionRevision: revision });
  const state = (pair, s) => ({ scope, revision, owner: pair.runtime, guardian: pair.runtime, backend: c.runtime,
    ownerId: s.ownerId, ownerPid: s.ownerPid, guardianPid: s.guardianPid, backendPid: s.backendPid,
    applications: sha(JSON.stringify(['probe/local/counter', s.applicationGeneration, s.applicationPid])) });
  const baseline = obs(a, 10);
  const rounds = [c, a].map((pair, i) => {
    const observed = obs(pair, i ? 30 : 20);
    return { phase: i ? 'owner-rollback' : 'owner-forward', observed, ...observed, owner: pair.runtime,
      guardian: pair.runtime, backend: c.runtime, commit: c.commit, previousOwnerCleanExit: true,
      stoppedIntentPreserved: true, reviewedInfrastructureEmpty: true };
  });
  const result = { test: 'systemd-user-owner-roundtrip', platform: 'linux', liveMutation: false,
    success: true, restoredUnitBytes: true, selection: { current: c.runtime, revision }, baseline,
    previous: { owner: a.runtime, guardian: a.runtime, backend: c.runtime, commit: c.commit },
    candidate: { commit: c.commit, dirty: false }, rounds,
    automaticRollback: { status: 'rolled-back', reason: 'verification-failed', reconciled: ['rollback:restore'],
      review: reviewColdOwnerUpdate({ scope, before: state(a, baseline), target: c.runtime }),
      forward: state(c, rounds[0].observed), restored: state(a, rounds[1].observed) } };
  const evidence = value => userEvidence(Buffer.from(encode(value)), [a, c], operatorDigest);
  assert.equal(evidence(result).resultSha256, sha(encode(result)));
  for (const mutate of [
    r => { r.restoredUnitBytes = false; }, r => { r.selection.revision++; },
    r => { r.rounds[0].observed.applicationGeneration = 'g10'; },
    r => { r.automaticRollback.forward.backend = a.runtime; },
    r => { r.automaticRollback.reconciled = []; }, r => { r.rounds.pop(); },
    r => { r.baseline.ownerCommit = c.commit; }, r => { r.rounds[1].previousOwnerCleanExit = false; },
  ]) {
    const broken = structuredClone(result);
    mutate(broken);
    assert.throws(() => evidence(broken));
  }
});

test('a Node 22 direct proof requires a native operator built on exactly the same Node', async t => {
  const chain = builds.map(pin => ({ ...pin, node: 'v22.23.4' }));
  const valid = await directHost(t, chain);
  const accepted = await valid.prepare();
  assert.equal(accepted.descriptor.activationAuthorized, false);
  assert.equal(accepted.descriptor.nativeSha256, sha(JSON.stringify(valid.native)));
  const wrongNode = await directHost(t, chain);
  wrongNode.native.node = 'v24.10.0';
  await assert.rejects(wrongNode.prepare(), /sealed native archive and the rehearsed operator differ/);
});

test('a direct operator binds one passive stage to the exact rehearsed source and target', async t => {
  const f = await directHost(t);
  const { Command } = createRequire(import.meta.resolve('@xec-sh/cli'))('commander');
  const cli = new Command().exitOverride();
  let result;
  command(cli, { ...f.options, progress: line => { result = JSON.parse(line); } });
  await cli.parseAsync(['host-operator', operator, '--native-run', '11', '--proof-run', '13',
    '--direct-builds', f.directBuilds, '--output', f.output], { from: 'user' });
  assert.equal(result.descriptor.activationAuthorized, false);
  assert.equal(result.descriptor.proofSha256, sha(encode(f.proof)));
  const rollout = randomUUID(), stage = { id: rollout };
  const plan = { schema: 5, kind: 'linux-host-readiness', activationAuthorized: false, requestedScope: 'system',
    baseline: f.pins[0], candidate: f.pins[1], rollout, pair: { stage } };
  const file = path.join(f.root, 'plan.json');
  const review = async change => {
    const current = { ...plan, ...change };
    await fs.writeFile(file, encode(current));
    return describePlan(file, { mode: 'rechecked', plan: current, digest: sha(JSON.stringify(current)) }, f.output, result.sha256);
  };
  const { descriptor } = await review();
  assert.equal(descriptor.hostReview, sha(JSON.stringify(plan)));
  assert.equal(descriptor.planSha256, sha(encode(plan)));
  assert.equal(descriptor.activationAuthorized, false);
  for (const change of [{ ownerBaseline: builds[0] }, { pair: { stage, fleet: stage } }, { pair: { stage, handoff: stage } },
    { pair: { handoff: stage } }, { rollout: randomUUID() }, { requestedScope: 'user' }, { activationAuthorized: true }])
    await assert.rejects(review(change), /Saved plan/);
  for (const change of [{ schema: 4 }, { candidate: { ...plan.candidate, attempt: 2 } }, { baseline: builds[0] }])
    await assert.rejects(review(change), /Transition proof differs/);
});

test('a mixed job, a substituted pin or missing rollback cannot approve a direct operator', async t => {
  for (const change of [
    f => { f.job.steps[0].name = 'Exercise the installed operator and return to the mixed service pair'; },
    f => { f.job.steps[0].conclusion = 'skipped'; },
    f => { f.proof.schema = 2; }, f => { f.proof.builds[0].attempt++; },
    f => { f.proof.builds = builds; }, f => { f.proof.restored = false; },
    f => { f.proof.direct.revisions[2]++; }, f => { f.proof.finalRevision--; },
    f => { delete f.proof.automaticReturn; }, f => { f.proof.automaticReturn.observations--; },
  ]) {
    const f = await directHost(t);
    change(f);
    await assert.rejects(f.prepare(), /successful|Transition proof differs|verified return/);
    await assert.rejects(fs.access(f.output), { code: 'ENOENT' });
  }
  const f = await directHost(t);
  await assert.rejects(f.prepare({ requireForward: true }), /own rollback rehearsal/);
  await assert.rejects(f.prepare({ directBuilds: 'relative.json' }), /physical input/);
  await fs.writeFile(f.directBuilds, encode(builds));
  await assert.rejects(f.prepare(), /consecutive/);
  await assert.rejects(fs.access(f.output), { code: 'ENOENT' });
});
