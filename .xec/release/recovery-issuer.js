import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { getExecutionSignal } from '@xec-sh/core';
import { withKernelFileLock } from '@xec-sh/ops/utils/file-lock';
import { saveEvidence } from '../evidence.js';
import { issuerFile, placementFile, privateFile } from './stack-auto.js';
import { bindIssuer, buildRun, capacitySuccessor, issuerTemplate, stagePublisher, validateIssuer, verifyIssuerDefinition } from './stack-issuer.js';
import { verifyRecoveryExport } from './recovery-export.js';
import { checkRetrySpace, collect } from './intake.js';

const hash = data => createHash('sha256').update(data).digest('hex');
const digest = value => hash(JSON.stringify(value));
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
async function checkpoint(path) {
  try { await privateFile(path); }
  catch (error) { if (error.code === 'ENOENT') return; throw error; }
  return JSON.parse(await readFile(path, 'utf8'));
}

async function withPipelines(operation) {
  const { createDaemonClient } = await import('../../apps/omnitron/dist/daemon/daemon-client.js');
  const client = createDaemonClient(undefined, 60 * 60_000);
  try { return await operation(await client.service('OmnitronPipelines')); }
  finally { await client.disconnect(); }
}

async function checkHistory(pipelines, { pipelineId, runId }) {
  const rows = await pipelines.listRuns({ pipelineId, limit: 2 });
  assert.ok(rows.length === 1 && rows[0].id === runId && rows[0].pipelineId === pipelineId &&
    rows[0].status === 'failed', 'Expected only the reviewed failed run for this return workflow');
}

// Only the selected candidate's SDK and project can supply the base. A return
// cannot reuse its build identity, SDK proof, or automatic deployment journal.
export async function issueRecovery(policy, snapshot, staged, template, options, services = {}) {
  const { directory, builder, profile } = policy;
  const { base, commit, sdk, tree, bundleSha256, sourceRoot } = staged;
  const { dryRun, review, retryCapacity, progress = () => {} } = options;
  assert.ok(dryRun === true ? review === undefined : /^[a-f0-9]{64}$/.test(review), 'Choose --dry-run or --review');
  if (retryCapacity !== undefined) assert.ok(!dryRun && typeof retryCapacity === 'string' &&
    /^[a-f0-9-]{36}\/[a-f0-9]{64}$/.test(retryCapacity), 'Use --review with the exact failed run ID and recovery digest');
  assert.match(commit, /^[a-f0-9]{40}$/);
  const active = placementFile(policy);
  const file = join(directory, 'return-' + commit + '.json');
  const intake = join(directory, 'return-' + commit + '.intake.json');
  const execute = async () => {
    getExecutionSignal()?.throwIfAborted();
    assert.notEqual((await checkpoint(active))?.state, 'deploying', 'Reconcile the active deployment first');
    await verifyRecoveryExport(policy, snapshot, staged);
    const prior = await checkpoint(issuerFile(policy, base));
    const candidate = prior?.issued;
    assert.ok(prior?.pin === digest(policy) && prior.commit === base && uuid.test(prior.pipelineId) && candidate?.commit === base &&
      candidate.role === 'candidate' && candidate.sdk === builder.sdk && uuid.test(prior.runId) &&
      prior.runId === candidate.buildRun && /^[a-f0-9]{64}$/.test(candidate.manifestSha256),
    'Missing the original candidate issuer receipt');
    await privateFile(template);
    const sha256 = hash(await readFile(template));
    assert.ok(template !== builder.template && sha256 !== builder.sha256, 'Use a separate return workflow');
    const config = { ...builder, base, sdk, step: 'build-return', template, sha256,
      ...(staged.kind === 'registry-handlers' && { returnRef: staged.ref, returnReview: staged.ref.split('-').at(-1) }) };
    await (services.validate ?? validateIssuer)(profile, config);
    const body = await issuerTemplate(config);
    const definition = attempt => bindIssuer(body, profile, config, { commit, tree, bundleSha256, attempt, sdkReceipt: 'reproduce' });
    const graph = definition('0'.repeat(32));
    assert.ok(graph.name?.trim() && graph.name === graph.name.trim() && typeof graph.description === 'string',
      'Return workflow requires a canonical name and a description');
    const enrolled = bindIssuer(await issuerTemplate(builder), profile, builder,
      { commit: base, tree: base, bundleSha256: builder.sha256, attempt: '0'.repeat(32) });
    assert.deepEqual(graph.steps[0].target, { ...enrolled.steps[0].target, projectCommit: commit, omniCommit: sdk },
      'Return workflow changed the enrolled issuer');
    assert.ok(!graph.steps.some(step => step.name === builder.step), 'Candidate step in return workflow');
    const pin = digest({ schema: 1, policy: prior.pin, candidate, staged, sha256, step: config.step });
    const identity = staged.kind === 'registry-handlers'
      ? { tree, bundleSha256, sourceRoot, candidateManifestSha256: candidate.manifestSha256, candidateRunId: candidate.buildRun }
      : {};
    const saved = await checkpoint(file);
    if (saved) for (const [field, value] of Object.entries(identity))
      assert.equal(saved[field], value, 'Return issuer identity changed');
    if (retryCapacity !== undefined) {
      assert.ok(saved?.pipelineId && retryCapacity.split('/')[0] === saved.runId &&
        Object.keys(saved).every(key => ['role', 'pin', 'commit', 'runId', 'pipelineId', 'revision', ...Object.keys(identity)].includes(key)),
      'Expected the original unissued return attempt without a predecessor');
    }
    if (saved !== undefined) {
      assert.ok(saved?.role === 'return' && saved.commit === commit && saved.pin === pin &&
        uuid.test(saved.runId) && saved.runId !== prior.runId &&
        (saved.pipelineId === undefined ? saved.revision === undefined :
          uuid.test(saved.pipelineId) && saved.pipelineId !== prior.pipelineId && /^[a-f0-9]{64}$/.test(saved.revision)),
      'Return checkpoint does not match these inputs');
      if (saved.issued !== undefined) assert.ok(saved.pipelineId && saved.issued?.role === 'return' &&
        saved.issued.buildRun === saved.runId && saved.issued.commit === commit && saved.issued.sdk === sdk &&
        saved.issued.release !== candidate.release && /^[a-f0-9]{64}$/.test(saved.issued.manifestSha256) &&
        saved.issued.manifestSha256 !== candidate.manifestSha256, 'Wrong return receipt');
    }
    const intakeFor = ({ runId, pipelineId, revision }) => ({
      role: 'return', commit, pipelineId, revision, runId, sourceRoot, step: config.step, store: config.store, sdk,
      sdkReceipt: 'reproduce', issuer: { ...config.issuer, releases: join(config.issuer.mount,
        'return-' + commit.slice(0, 12) + '-' + runId.replaceAll('-', ''), 'releases') },
    });
    // An intake is published only after saving the issued checkpoint. A
    // partial restore must never be mistaken for permission to start anew.
    const published = await checkpoint(intake);
    if (published !== undefined) {
      assert.ok(saved?.issued, 'Reconcile return intake without an issued checkpoint');
      assert.deepEqual(published, intakeFor(saved), 'Return intake changed');
    }
    const plan = { role: 'return', commit, base, sdk, tree, bundleSha256, templateSha256: sha256, review: pin,
      candidate: candidate.release, steps: graph.steps.map(step => step.name), intake, runId: saved?.runId };
    if (dryRun) return { ...plan, state: saved?.issued ? 'issued' : saved ? 'recorded' : 'reviewed' };
    assert.equal(review, pin, 'Return review changed');
    const state = saved ?? { pin, role: 'return', commit, runId: randomUUID(), ...identity };
    const save = async fields => { Object.assign(state, fields); await saveEvidence(file, state); };
    if (!saved) {
      if (config.publisher) await stagePublisher(config);
      await save({});
    }
    return (services.withPipelines ?? withPipelines)(async pipelines => {
      const predecessor = state.capacityPredecessor;
      if (retryCapacity !== undefined || predecessor !== undefined) {
        // Reconstruct the old graph with its own attempt ID, even when
        // reconciling a crash after the successor checkpoint was written.
        const { pipelineId, runId, revision } = predecessor ?? state;
        assert.ok(uuid.test(pipelineId) && uuid.test(runId) && pipelineId !== prior.pipelineId && runId !== prior.runId &&
          (!predecessor || (state.runId !== runId && state.pipelineId !== pipelineId)), 'Conflicting issuer identities');
        const old = { role: 'return', commit, pipelineId, runId, revision };
        const stored = await verifyIssuerDefinition(pipelines, old, definition(runId.replaceAll('-', '')));
        const run = await pipelines.getRunStatus({ runId });
        const expectedDigest = retryCapacity?.split('/')[1] ?? predecessor.recovery;
        const next = capacitySuccessor(stored, old, run, 'verify-sources', {
          baseline: base, tree, expectedDigest, lock: hash(await readFile(join(sourceRoot, 'pnpm-lock.yaml'))),
        });
        await checkHistory(pipelines, old);
        if (retryCapacity !== undefined) {
          await (services.checkRetrySpace ?? checkRetrySpace)(config, intakeFor(old), next.capacityPredecessor, profile, tree);
          await checkHistory(pipelines, old);
          assert.deepEqual(await checkpoint(file), state, 'Return checkpoint changed during capacity review');
          assert.equal(await checkpoint(intake), undefined, 'Return intake appeared during capacity review');
          getExecutionSignal()?.throwIfAborted();
          await save(next);
        } else assert.deepEqual(predecessor, next.capacityPredecessor, 'Return predecessor evidence changed');
      }
      const workflow = definition(state.runId.replaceAll('-', ''));
      if (state.pipelineId) await verifyIssuerDefinition(pipelines, state, workflow);
      if (!state.issued) await buildRun(pipelines, workflow, state, save, progress, getExecutionSignal(),
        [prior.pipelineId, state.capacityPredecessor?.pipelineId]);
      const { runId, pipelineId } = state;
      assert.ok(uuid.test(pipelineId) && pipelineId !== prior.pipelineId);
      const input = intakeFor(state);
      const previous = await checkpoint(intake);
      if (previous !== undefined) assert.deepEqual(previous, input, 'Return intake changed');
      const issued = await (services.collect ?? collect)(profile, input, pipelines);
      assert.ok(issued.role === 'return' && issued.buildRun === runId && issued.commit === commit && issued.sdk === sdk &&
        issued.release !== candidate.release && issued.manifestSha256 !== candidate.manifestSha256, 'Expected a distinct qualified return');
      if (state.issued) assert.deepEqual(issued, state.issued, 'Return evidence changed');
      else await save({ issued });
      if (previous === undefined) await saveEvidence(intake, input);
      return issued;
    });
  };
  if (dryRun) return execute();
  return withKernelFileLock(active + '.lock', () =>
    withKernelFileLock(join(directory, 'return-' + commit + '.lock'), execute));
}
