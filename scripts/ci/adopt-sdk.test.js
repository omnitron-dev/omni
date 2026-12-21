import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { releaseCommand } from '@xec-sh/ops/release';
import { adoptSdk, resolveSdkLock, selectPackages } from '../../.xec/release/adopt-sdk.js';
import { exportRecovery, verifyRecoveryExport } from '../../.xec/release/recovery-export.js';
import { issueRecovery } from '../../.xec/release/recovery-issuer.js';
import { issuerFile, placementFile } from '../../.xec/release/stack-auto.js';
import { projectRegistry } from '../../.xec/release-registry.js';

test('use the controller reader only for the isolated lock resolver and close the session on failure', async () => {
  const directory = os.tmpdir();
  let logins = 0, calls = 0, config;
  const session = async (root, registry, role) => {
    assert.equal(root, path.resolve(import.meta.dirname, '../..'));
    assert.equal(registry, projectRegistry);
    assert.equal(role, 'reader');
    logins++;
    return 'fixture';
  };
  const run = async (cwd, command, args, { env }) => {
    calls++;
    assert.equal(cwd, directory);
    assert.equal(command, 'pnpm');
    assert.deepEqual(args, ['install', '--lockfile-only', '--ignore-scripts', '--ignore-pnpmfile', '--no-frozen-lockfile']);
    assert.equal(env.PNPM_CONFIG_REGISTRY, projectRegistry);
    assert.equal(env.NPM_CONFIG_REGISTRY, projectRegistry);
    config = env.NPM_CONFIG_USERCONFIG;
    assert.equal((await fs.stat(config)).mode & 0o777, 0o600);
    throw Error('resolution failed');
  };
  await assert.rejects(resolveSdkLock(directory, { managedRegistry: true, offline: true }, { session, run }), /either/);
  assert.equal(logins, 0);
  await assert.rejects(resolveSdkLock(directory, { managedRegistry: true }, { session, run }), /resolution failed/);
  assert.equal(logins, 1);
  assert.equal(calls, 1);
  await assert.rejects(fs.stat(config), { code: 'ENOENT' });
});

const sha = content => createHash('sha256').update(content).digest('hex');
const revision = '2'.repeat(40);
const name = '@omnitron-dev/common';
const json = value => JSON.stringify(value, null, 2) + '\n';

test('the return comparison preserves peer-qualified snapshots and the package manager document', async () => {
  const { equivalentRecoveryMetadata } = await import('../../apps/omnitron/src/shared/recovery-consumer-inputs.ts');
  const pkg = tag => ({ name, version: '1.0.0', file: 'vendor/' + tag + '.tgz', integrity: 'sha512-' + tag });
  const from = pkg('before'), to = pkg('after');
  const lock = (entry, peer = '1.0.0', manager = 'fixed') => {
    const locator = 'file:' + entry.file, key = name + '@' + locator;
    return 'manager: ' + manager + '\n---\n' + json({
      packages: { [key]: { version: entry.version, resolution: { tarball: locator, integrity: entry.integrity } } },
      snapshots: { ['app@1(' + key + ')']: { dependencies: { [name]: locator, peer } } },
    });
  };
  const matches = after => equivalentRecoveryMetadata('pnpm-lock.yaml', lock(from), after, [{ from, to }], '1'.repeat(40), revision);
  assert.equal(matches(lock(to)), true);
  assert.equal(matches(lock(to, '2.0.0')), false);
  assert.equal(matches(lock(to, '1.0.0', 'other')), false);
});

async function pack(dir, version, sourceRevision) {
  const pkg = path.join(dir, 'package');
  await fs.mkdir(pkg, { recursive: true });
  await fs.writeFile(path.join(pkg, 'package.json'), json({ name, version }));
  await releaseCommand(dir, 'tar', ['-czf', 'archive.tgz', 'package']);
  const data = await fs.readFile(path.join(dir, 'archive.tgz'));
  const sha256 = sha(data), filename = 'omnitron-dev-common-' + version + '-' + sha256.slice(0, 12) + '.tgz';
  const row = { name, version, sourceRevision, sourceDirty: false, sha256, filename,
    integrity: 'sha512-' + createHash('sha512').update(data).digest('base64') };
  await fs.writeFile(path.join(dir, filename), data);
  await fs.writeFile(path.join(dir, 'framework-manifest.json'), json([row]));
  return row;
}

async function checkIssue(policy, bytes, staged) {
  const { directory, profile, builder } = policy;
  const template = path.join(directory, 'workflow.json');
  const pipelineId = randomUUID(), candidateId = randomUUID();
  const names = ['check-build-issuer', 'restore-isolated-fixtures', 'prepare-external-workspace', 'verify-sources', 'build-return'];
  const steps = names.map((step, i) => i === 0 ? { kind: 'build-issuer', name: step, target: {
    project: profile.project, stack: profile.stack, host: '127.0.0.1', issuer: builder.issuer.instance,
    projectCommit: '{{commit}}', omniCommit: staged.sdk, fingerprint: 'fixed' } } :
  { name: step, kind: 'xec', nodeId: 'local', retries: 0, dependsOn: [names[i - 1]],
    run: i === 4 ? '{{tree}} {{bundle}} {{attempt}} {{bundleSha256}} {{sdkReceipt}}' : step });
  const workflow = json({ name: 'return', description: 'pinned', steps, triggers: [{ type: 'manual', config: {} }] });
  const enrolled = workflow.replace(staged.sdk, builder.sdk).replace('build-return', builder.step);
  builder.template = path.join(directory, 'candidate.json');
  builder.sha256 = sha(enrolled);
  await fs.writeFile(builder.template, enrolled, { mode: 0o600 });
  await fs.writeFile(template, workflow, { mode: 0o600 });
  let run, stored, starts = 0, registrations = 0, collected = 0;
  const review = { protocol: 1, projects: [profile.project], definitionRevision: sha('workflow'),
    digest: sha('admission'), parameterNames: [] };
  const pipelines = {
    createPipeline: async def => {
      registrations++;
      assert.equal(def.steps[0].target.projectCommit, staged.commit);
      assert.match(def.steps.at(-1).run, / reproduce$/);
      stored = { ...def, revision: review.definitionRevision, id: pipelineId };
      return stored;
    },
    getPipeline: async () => stored,
    getRunStatus: async () => run,
    prepareRun: async ({ runId }) => ({ id: runId, pipelineId, review, status: 'awaiting-review' }),
    startRun: async ({ runId }) => {
      starts++;
      const saved = JSON.parse(await fs.readFile(path.join(directory, 'return-' + staged.commit + '.json')));
      assert.equal(saved.runId, runId);
      assert.equal(saved.pipelineId, pipelineId);
      run = { id: runId, pipelineId, review, status: 'success' };
      throw Error('lost start reply');
    },
  };
  const services = {
    validate: async () => {},
    withPipelines: fn => fn(pipelines),
    collect: async (_, input) => {
      assert.equal(input.role, 'return');
      assert.equal(input.sourceRoot, staged.sourceRoot);
      assert.equal(input.runId, run.id);
      assert.equal(input.issuer.releases, path.join(builder.issuer.mount,
        'return-' + staged.commit.slice(0, 12) + '-' + run.id.replaceAll('-', ''), 'releases'));
      if (++collected === 1) throw Error('interrupted collection');
      return { buildRun: input.runId, sdk: input.sdk, commit: input.commit, role: input.role,
        manifestSha256: sha('return'), release: 'return' };
    },
  };
  const issue = (options, input = staged) => issueRecovery(policy, bytes, input, template, options, services);
  const preview = { dryRun: true };
  await assert.rejects(issue(preview), /candidate issuer/);
  const prior = json({ pin: sha(JSON.stringify(policy)), commit: staged.base, pipelineId: randomUUID(), runId: candidateId,
    issued: { role: 'candidate', buildRun: candidateId, release: 'original', sdk: builder.sdk,
      commit: staged.base, manifestSha256: sha('candidate') } });
  const file = issuerFile(policy, staged.base);
  await fs.writeFile(file, prior, { mode: 0o600 });
  await assert.rejects(issue(preview, { ...staged, role: 'candidate' }), /export changed/);
  await assert.rejects(issue(preview, { ...staged, bundleSha256: sha('stale') }), /export changed/);
  const plan = await issue(preview);
  assert.equal(plan.state, 'reviewed');
  await assert.rejects(issue({ review: staged.review }), /review changed/);
  const apply = { review: plan.review };
  await fs.writeFile(template, workflow.replace('build-return', 'build-candidate'));
  await assert.rejects(issue(apply), /ordered build policy/);
  await fs.writeFile(template, workflow.replace('fixed', 'changed'));
  await assert.rejects(issue(preview), /enrolled issuer/);
  await fs.writeFile(template, json({ ...JSON.parse(workflow), description: undefined }));
  await assert.rejects(issue(preview), /canonical name/);
  await fs.writeFile(template, workflow);
  await fs.writeFile(placementFile(policy), json({ state: 'deploying' }), { mode: 0o600 });
  await assert.rejects(issue(apply), /deployment first/);
  await fs.writeFile(placementFile(policy), json({ state: 'confirmed' }));
  assert.equal(registrations, 0);
  await assert.rejects(issue(apply), /interrupted collection/);
  assert.equal((await issue(preview)).runId, run.id);
  const journal = path.join(directory, 'return-' + staged.commit + '.json');
  const saved = JSON.parse(await fs.readFile(journal));
  await fs.writeFile(journal, json({ ...saved, pipelineId: randomUUID(), revision: sha('another') }));
  await assert.rejects(issue(apply), /Stored issuer definition changed/);
  await fs.writeFile(journal, json({ ...saved, issued: { role: 'candidate' } }));
  await assert.rejects(issue(preview), /Wrong return receipt/);
  await fs.writeFile(journal, json(saved));
  await fs.writeFile(template, workflow + ' ');
  await assert.rejects(issue(apply), /checkpoint/);
  await fs.writeFile(template, workflow);
  const issued = await issue(apply);
  assert.equal(issued.role, 'return');
  assert.deepEqual(await issue(apply), issued);
  const intake = JSON.parse(await fs.readFile(plan.intake));
  assert.equal(intake.pipelineId, pipelineId);
  assert.equal(intake.runId, issued.buildRun);
  assert.equal(intake.role, 'return');
  const complete = await fs.readFile(journal);
  await fs.unlink(journal);
  await assert.rejects(issue(preview), /without an issued checkpoint/);
  await assert.rejects(issue(apply), /without an issued checkpoint/);
  await assert.rejects(fs.stat(journal), { code: 'ENOENT' });
  await fs.writeFile(journal, json(saved), { mode: 0o600 });
  await assert.rejects(issue(apply), /without an issued checkpoint/);
  await fs.writeFile(journal, complete);
  await fs.writeFile(plan.intake, json({ ...intake, role: 'candidate' }));
  await assert.rejects(issue(preview), /Return intake changed/);
  await assert.rejects(issue(apply), /Return intake changed/);
  assert.equal(starts, 1);
  assert.equal(registrations, 1);
  assert.equal(await fs.readFile(file, 'utf8'), prior);
  await checkCapacityRetry({ ...policy, directory: path.join(directory, 'capacity') }, bytes, staged, template, JSON.parse(prior));
  assert.equal(await fs.readFile(file, 'utf8'), prior);
}

async function checkCapacityRetry(policy, bytes, staged, template, candidate) {
  const { directory, profile, builder } = policy;
  const { commit, tree, sdk, base } = staged;
  await fs.mkdir(directory, { mode: 0o700 });
  const original = issuerFile(policy, base);
  const prior = json({ ...candidate, pin: sha(JSON.stringify(policy)) });
  await fs.writeFile(original, prior, { mode: 0o600 });
  const journal = path.join(directory, 'return-' + commit + '.json');
  const saved = async () => JSON.parse(await fs.readFile(journal));
  const startedAt = '2026-01-02T03:04:05.000Z', completedAt = '2026-01-02T03:04:06.000Z';
  const required = 8710221824, available = 8707100672;
  const evidence = [{ phase: 'verified-pnpm' },
    { phase: 'source-verified', role: 'return', commit, tree, baseline: base, lock: JSON.parse(bytes).lock },
    { phase: 'source-space', required, available, roles: ['return'] }];
  const output = fields => fields.map(field => JSON.stringify(field)).join('\n') + '\n';
  const digest = run => sha(JSON.stringify([run.id, run.status, run.steps]));
  const refusal = (run, definition) => {
    const steps = definition.steps.map((step, i) => ({
      kind: step.kind, name: step.name, nodeId: 'local', sourceHash: sha(JSON.stringify(step)),
      completedAt, outputTruncated: false, output: '', stderr: '', duration: i === 4 ? 0 : 20,
      ...i < 4 && { startedAt, attempts: 1 },
      ...i < 3 ? { status: 'success', exitCode: 0 } : i === 3 ? {
        status: 'failed', exitCode: 1, error: 'Command exited with code 1', output: output(evidence),
        stderr: 'AssertionError [ERR_ASSERTION]: Source checkouts consumed the producer reserve\n',
      } : { status: 'skipped', exitCode: -1, error: 'Skipped due to dependency failure' },
    }));
    const failed = { ...run, status: 'failed', steps, params: {}, startedAt, completedAt, triggeredBy: 'manual',
      activity: { kind: 'build-workflow', project: profile.project, stack: profile.stack, nodeId: 'local',
        issuer: builder.issuer.instance, projectCommit: commit, omniCommit: sdk },
      recovery: { completed: ['restore-isolated-fixtures', 'prepare-external-workspace'],
        blocked: ['verify-sources'], pending: ['check-build-issuer', 'build-return'] } };
    failed.recovery.digest = digest(failed);
    return failed;
  };
  const definitions = new Map(), runs = new Map(), starts = [], checks = [];
  let history, room = false, collections = 0;
  const pipelines = {
    createPipeline: async def => {
      const stored = { ...def, id: randomUUID(), revision: sha(JSON.stringify(def)) };
      definitions.set(stored.id, stored);
      return stored;
    },
    getPipeline: async ({ id }) => definitions.get(id),
    getRunStatus: async ({ runId }) => runs.get(runId),
    listRuns: async ({ pipelineId, limit }) => {
      assert.equal(limit, 2);
      const summaries = [...runs.values()].filter(run => run.pipelineId === pipelineId)
        .map(({ id, pipelineId, status, startedAt, completedAt, triggeredBy, activity }) =>
          ({ id, pipelineId, status, startedAt, completedAt, triggeredBy, activity }));
      return history ? history(summaries) : summaries;
    },
    prepareRun: async ({ id, runId, expectedRevision }) => {
      assert.equal(definitions.get(id).revision, expectedRevision);
      const run = { id: runId, pipelineId: id, status: 'awaiting-review', review: { protocol: 1,
        projects: [profile.project], parameterNames: [], digest: sha(runId), definitionRevision: expectedRevision } };
      runs.set(runId, run);
      return run;
    },
    startRun: async ({ runId, expectedDigest }) => {
      const run = runs.get(runId);
      assert.equal(run.review.digest, expectedDigest);
      const state = await saved();
      assert.equal(state.runId, runId);
      assert.equal(state.pipelineId, run.pipelineId);
      starts.push(runId);
      const result = starts.length === 1 ? refusal(run, definitions.get(run.pipelineId)) : { ...run, status: 'success' };
      runs.set(runId, result);
      return result;
    },
  };
  const services = {
    validate: async () => {},
    withPipelines: fn => fn(pipelines),
    checkRetrySpace: async (config, input, predecessor, scope, expectedTree) => {
      const old = await saved();
      assert.equal(config.step, 'build-return');
      assert.deepEqual(scope, profile);
      assert.equal(expectedTree, tree);
      assert.equal(input.runId, old.runId);
      assert.equal(input.pipelineId, old.pipelineId);
      assert.equal(input.role, 'return');
      assert.equal(input.commit, commit);
      assert.equal(old.capacityPredecessor, undefined);
      checks.push(predecessor);
      if (!room) throw Error('producer reserve still short');
    },
    collect: async (_, input) => {
      if (++collections === 1) throw Error('interrupted after successor dispatch');
      return { buildRun: input.runId, role: input.role, commit, sdk,
        release: 'qualified-return', manifestSha256: sha('new return') };
    },
  };
  const issue = options => issueRecovery(policy, bytes, staged, template, options, services);
  const { review, intake } = await issue({ dryRun: true });
  await assert.rejects(issue({ review }), /failed/);
  const previous = await saved();
  const first = runs.get(previous.runId);
  const token = run => run.id + '/' + run.recovery.digest;
  const retry = { review, retryCapacity: token(first) };
  await assert.rejects(issue({ review }), /verify-sources/);
  await assert.rejects(issue({ dryRun: true, retryCapacity: token(first) }), /--review/);
  await assert.rejects(issue({ ...retry, review: sha('stale review') }), /review changed/);
  await assert.rejects(issue({ review, retryCapacity: randomUUID() + '/' + first.recovery.digest }), /original unissued/);
  await assert.rejects(issue({ review, retryCapacity: first.id + '/' + sha('stale refusal') }), /capacity refusal/);
  const twoRuns = ([row]) => [row, { ...row, id: randomUUID() }];
  for (history of [() => [], ([row]) => [{ ...row, id: randomUUID() }], twoRuns])
    await assert.rejects(issue(retry), /only the reviewed failed run/);
  history = undefined;
  // Recompute the digest so the tests exercise semantic admission as well as the pin.
  for (const alter of [
    run => run.activity.omniCommit = builder.sdk,
    run => run.steps[3].outputTruncated = true,
    run => run.steps[3].output = output([evidence[0], { ...evidence[1], lock: sha('other') }, evidence[2]]),
    run => run.steps[3].output = output([...evidence.slice(0, 2), { ...evidence[2], available: required }]),
    run => run.steps[4].startedAt = startedAt,
    run => run.steps[4].releaseBuild = {},
  ]) {
    const observed = structuredClone(first);
    alter(observed);
    observed.recovery.digest = digest(observed);
    runs.set(first.id, observed);
    await assert.rejects(issue({ review, retryCapacity: token(observed) }), /capacity refusal|capacity evidence/);
  }
  runs.set(first.id, first);
  assert.deepEqual(checks, []);
  await assert.rejects(issue(retry), /producer reserve still short/);
  assert.deepEqual(await saved(), previous);
  await assert.rejects(fs.stat(intake), { code: 'ENOENT' });
  assert.equal(definitions.size, 1);
  assert.deepEqual(starts, [first.id]);
  const predecessor = { runId: first.id, pipelineId: first.pipelineId, revision: previous.revision, review: first.review.digest,
    recovery: first.recovery.digest, stepName: 'verify-sources', phase: 'source-space', required, available, completedAt };
  room = true;
  // Another run can appear during the capacity query. Re-read before replacing the journal.
  let observations = 0;
  history = rows => ++observations === 1 ? rows : twoRuns(rows);
  await assert.rejects(issue(retry), /only the reviewed failed run/);
  assert.deepEqual(await saved(), previous);
  assert.equal(definitions.size, 1);
  history = undefined;
  await assert.rejects(issue(retry), /interrupted after successor dispatch/);
  const next = await saved();
  assert.deepEqual(checks, [predecessor, predecessor, predecessor]);
  assert.deepEqual(next.capacityPredecessor, predecessor);
  assert.equal(next.issued, undefined);
  assert.notEqual(next.runId, first.id);
  assert.notEqual(next.pipelineId, first.pipelineId);
  await assert.rejects(issue(retry), /original unissued/);
  await assert.rejects(issue({ review, retryCapacity: next.runId + '/' + sha('another') }), /without a predecessor/);
  history = twoRuns;
  await assert.rejects(issue({ review }), /only the reviewed failed run/);
  assert.deepEqual(await saved(), next);
  history = undefined;
  const issued = await issue({ review });
  assert.equal(issued.buildRun, next.runId);
  assert.equal(JSON.parse(await fs.readFile(intake)).runId, next.runId);
  await assert.rejects(issue(retry), /original unissued/);
  assert.deepEqual(await issue({ review }), issued);
  assert.deepEqual(await saved(), { ...next, issued });
  assert.deepEqual(starts, [first.id, next.runId]);
  assert.equal(definitions.size, 2);
  assert.equal(await fs.readFile(original, 'utf8'), prior);
}

async function checkExport(root, project, branch, snapshot, git) {
  const input = path.join(root, 'input'), store = path.join(root, 'store');
  await fs.mkdir(input);
  await fs.mkdir(store);
  await fs.writeFile(path.join(root, 'STORE.json'), '{}');
  const issuer = { kind: 'lima', backing: root, exchange: root, markerSha256: sha('{}'), instance: 'builder', mount: '/output' };
  const builder = { store, input, issuer, base: 'a'.repeat(40), sdk: snapshot.recovery.previousSdk, step: 'build-candidate' };
  const policy = { directory: root, builder, profile: { project: 'sample', stack: 'test', nodeId: 'recipient',
    repository: project, publication: { branch: branch.slice(11) } } };
  const bytes = Buffer.from(json(snapshot)), review = sha(bytes);
  const preview = await exportRecovery(policy, bytes, { dryRun: true });
  assert.equal(preview.review, review);
  assert.equal(preview.state, 'reviewed');
  await assert.rejects(exportRecovery(policy, bytes, { dryRun: true, review }), /Choose/);
  await assert.rejects(exportRecovery(policy, bytes, { review: snapshot.recovery.snapshotDigest }), /Choose/);
  await assert.rejects(exportRecovery(policy, bytes, { review }, AbortSignal.abort()), /aborted/);
  await assert.rejects(exportRecovery({ ...policy, builder: { ...builder, sdk: revision } }, bytes, { review }), /Candidate SDK/);
  const altered = json({ ...snapshot, snapshot: { ...snapshot.snapshot, tree: 'f'.repeat(40) } });
  await assert.rejects(exportRecovery(policy, altered, { review: sha(altered) }), /lineage/);
  const reordered = json({ ...snapshot, files: snapshot.files.toReversed() });
  await assert.rejects(exportRecovery(policy, reordered, { review: sha(reordered) }), /projection/);
  assert.deepEqual(await fs.readdir(input), []);
  assert.deepEqual(await fs.readdir(store), []);
  const staged = await exportRecovery(policy, bytes, { review });
  assert.equal(staged.role, 'return');
  assert.equal(staged.issued, false);
  assert.equal(staged.state, 'staged');
  assert.equal(staged.sdk, revision);
  assert.equal(staged.bundleSha256, sha(await fs.readFile(staged.bundle)));
  assert.equal(await git('bundle', 'list-heads', staged.bundle), staged.commit + ' ' + staged.ref);
  assert.equal(await git('-C', staged.sourceRoot, 'rev-parse', 'HEAD^'), snapshot.base);
  assert.equal(await git('-C', staged.sourceRoot, 'branch', '--show-current'), '');
  assert.deepEqual(await exportRecovery(policy, bytes, { review }), staged);
  await checkIssue(policy, bytes, staged);
  await git('-C', staged.sourceRoot, 'update-index', '--assume-unchanged', '.pnpmfile.mjs');
  await fs.appendFile(path.join(staged.sourceRoot, '.pnpmfile.mjs'), ' ');
  assert.equal(await git('-C', staged.sourceRoot, 'status', '--porcelain'), '');
  await assert.rejects(verifyRecoveryExport(policy, bytes, staged), /visible return index/);
  await assert.rejects(exportRecovery(policy, bytes, { review }), /checkout changed/);
  await fs.chmod(staged.bundle, 0o600);
  await assert.rejects(exportRecovery(policy, bytes, { review }), /immutable issuer input/);
  const full = path.join(root, 'full.bundle');
  await git('bundle', 'create', full, staged.ref);
  await fs.copyFile(full, staged.bundle);
  await fs.chmod(staged.bundle, 0o444);
  await assert.rejects(exportRecovery(policy, bytes, { review }), /candidate prerequisite/);
}

for (const withHook of [false, true]) test('resolve verified archives ' +
  (withHook ? 'with a committed distribution hook' : 'without a pnpm hook'), async t => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'consumer-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const project = path.join(root, 'consumer'), qualification = path.join(root, 'issuer');
  const old = await pack(path.join(project, 'vendor'), '1.0.0', '1'.repeat(40));
  const next = await pack(path.join(qualification, 'sdk'), '1.0.1', revision);
  const manifest = sha(json([next]));
  const proof = { revision, independentBuilds: 2, sdk: { packages: 1, manifestSha256: manifest } };
  await fs.writeFile(path.join(qualification, 'QUALIFICATION.json'), json(proof));
  await fs.writeFile(path.join(qualification, 'sdk/SHA512SUMS'),
    Buffer.from(next.integrity.slice(7), 'base64').toString('hex') + '  ' + next.filename + '\n');
  const git = (...args) => releaseCommand(project, 'git', args);
  const workspace = 'packages:\n  - apps/*\noverrides:\n  "' + name + '": file:vendor/' + old.filename + '\n';
  await fs.writeFile(path.join(project, 'pnpm-workspace.yaml'), workspace);
  const { packageManager } = JSON.parse(await fs.readFile(new URL('../../package.json', import.meta.url)));
  await fs.writeFile(path.join(project, 'package.json'), json({ name: 'sample', private: true, packageManager }));
  const hook = path.join(project, '.pnpmfile.mjs');
  if (withHook) await fs.writeFile(hook, 'export const hooks = { updateConfig(config) { return config } };\n');
  const fragment = path.join(project, 'apps/api/package.json');
  await fs.mkdir(path.dirname(fragment), { recursive: true });
  await fs.writeFile(fragment, json({ name: 'api', private: true, dependencies: { [name]: 'file:../../vendor/' + old.filename } }));
  // pnpm 12 resolves its own distribution before it resolves file: packages.
  // Carry only the reviewed manager document into this empty offline consumer.
  const lock = await fs.readFile(new URL('../../pnpm-lock.yaml', import.meta.url), 'utf8');
  const [manager, dependencies] = lock.replaceAll('\r\n', '\n').split('\n---\n');
  assert.ok(dependencies && manager.includes('packageManagerDependencies:'));
  await fs.writeFile(path.join(project, 'pnpm-lock.yaml'), manager + "\n---\nlockfileVersion: '9.0'\n");
  await releaseCommand(project, 'pnpm', ['install', '--offline', '--ignore-scripts', '--lockfile-only', '--no-frozen-lockfile'],
    { env: { XDG_CACHE_HOME: path.join(root, 'empty-cache') } });
  await git('init', '--quiet');
  await git('add', '.');
  await git('-c', 'user.name=Unit', '-c', 'user.email=unit@example.invalid', 'commit', '-qm', 'fixture');
  const options = { scratch: root, qualification, project, revision, manifest, offline: true };
  assert.throws(() => selectPackages([old], [{ ...next, dependencies: { '@omnitron-dev/missing': '*' } }]), /New SDK/);
  await assert.rejects(adoptSdk({ ...options, manifest: '0'.repeat(64) }));
  const archive = path.join(qualification, 'sdk', next.filename);
  const bytes = await fs.readFile(archive);
  await fs.appendFile(archive, '.');
  await assert.rejects(adoptSdk(options), /SDK archive changed/);
  await fs.writeFile(archive, bytes);
  const recoveryFrom = await git('rev-parse', 'HEAD');
  await assert.rejects(adoptSdk({ ...options, recoveryFrom: '0'.repeat(40) }), /reviewed consumer commit/);
  const previousLock = sha(await fs.readFile(path.join(project, 'pnpm-lock.yaml')));
  const verified = await adoptSdk({ ...options, dryRun: true, recoveryFrom });
  const { snapshotDigest, ...delta } = verified.recovery;
  assert.deepEqual(delta, { previousSdk: old.sourceRevision, previousLock, changedArchives: 1 });
  assert.match(snapshotDigest, /^[a-f0-9]{64}$/);
  assert.equal(verified.applied, false);
  assert.equal(await git('status', '--porcelain'), '');
  const ref = 'refs/omnitron/recovery/' + recoveryFrom;
  const capture = { ...options, recoveryFrom, recoverySnapshot: snapshotDigest };
  try {
    process.env.GIT_INDEX_FILE = path.join(root, 'shadow-index');
    await assert.rejects(adoptSdk(capture), /explicit checkout/);
  } finally { delete process.env.GIT_INDEX_FILE; }
  await assert.rejects(adoptSdk({ ...capture, dryRun: true }), /separately/);
  await assert.rejects(adoptSdk({ ...capture, recoveryFrom: undefined }), /recovery-from/);
  assert.equal(await git('for-each-ref', '--format=%(refname)', ref), '');
  if (withHook) {
    await assert.rejects(adoptSdk({ ...capture, recoverySnapshot: '0'.repeat(64) }), /differs from the review/);
    assert.equal(await git('for-each-ref', '--format=%(refname)', ref), '');
    const branch = await git('symbolic-ref', 'HEAD');
    const index = await git('ls-files', '--stage', '-z');
    const indexPath = path.join(project, '.git/index');
    const original = await fs.readFile(indexPath);
    await fs.utimes(fragment, new Date(0), new Date(0));
    const snapshot = await adoptSdk(capture);
    assert.equal(snapshot.applied, false);
    assert.equal(snapshot.snapshot.ref, ref);
    assert.equal(await git('rev-parse', ref), snapshot.snapshot.commit);
    assert.equal(await git('rev-parse', ref + '^'), recoveryFrom);
    assert.equal(await git('rev-parse', ref + '^{tree}'), snapshot.snapshot.tree);
    assert.deepEqual((await git('diff', '--name-only', '--no-renames', '-z', recoveryFrom, ref)).split('\0').filter(Boolean).sort(),
      verified.files.toSorted());
    assert.equal(await git('rev-parse', ref + ':vendor/' + next.filename), await git('hash-object', '--no-filters', archive));
    assert.equal(await git('rev-parse', ref + ':.pnpmfile.mjs'), await git('rev-parse', 'HEAD:.pnpmfile.mjs'));
    assert.deepEqual(await adoptSdk(capture), snapshot);
    await checkExport(root, project, branch, snapshot, git);
    assert.ok(original.equals(await fs.readFile(indexPath)));
    assert.equal(await git('rev-parse', 'HEAD'), recoveryFrom);
    assert.equal(await git('symbolic-ref', 'HEAD'), branch);
    assert.equal(await git('ls-files', '--stage', '-z'), index);
    assert.equal(await git('status', '--porcelain'), '');
    assert.equal(sha(await fs.readFile(path.join(project, 'pnpm-lock.yaml'))), previousLock);
  } else {
    await git('symbolic-ref', ref, 'refs/heads/other');
    await assert.rejects(adoptSdk(capture), /symbolic return ref/);
    assert.equal(await git('symbolic-ref', ref), 'refs/heads/other');
    await git('symbolic-ref', '--delete', ref);
    await git('update-ref', ref, recoveryFrom);
    await assert.rejects(adoptSdk(capture), /different return source/);
    assert.equal(await git('rev-parse', ref), recoveryFrom);
    assert.equal(await git('status', '--porcelain'), '');
  }
  // Git status alone cannot attest to a path marked assume-unchanged.
  const hidden = withHook ? '.pnpmfile.mjs' : 'apps/api/package.json';
  const tracked = await fs.readFile(path.join(project, hidden));
  await git('update-index', '--assume-unchanged', hidden);
  await fs.appendFile(path.join(project, hidden), ' ');
  assert.equal(await git('status', '--porcelain'), '');
  await assert.rejects(adoptSdk({ ...options, dryRun: true, recoveryFrom }), /differs from the reviewed commit/);
  await fs.writeFile(path.join(project, hidden), tracked);
  await git('update-index', '--no-assume-unchanged', hidden);
  if (!withHook) {
    const destination = path.join(project, 'vendor', next.filename);
    await fs.writeFile(destination, bytes, { flag: 'wx' });
    await git('add', 'vendor/' + next.filename);
    const commit = message => git('-c', 'user.name=Unit', '-c', 'user.email=unit@example.invalid', 'commit', '-qam', message);
    await commit('retain an archive at the proposed destination');
    await assert.rejects(adoptSdk({ ...options, dryRun: true, recoveryFrom: await git('rev-parse', 'HEAD') }),
      /archive destination already exists/);
    await fs.unlink(destination);
    await commit('free the destination');
    const data = JSON.parse(await fs.readFile(fragment));
    data.scripts = { inspect: 'cat ../../vendor/' + old.filename };
    await fs.writeFile(fragment, json(data));
    await commit('reference in a script');
    await assert.rejects(adoptSdk({ ...options, recoveryFrom: await git('rev-parse', 'HEAD') }), /consumer inputs: apps\/api\/package.json/);
    assert.equal(await git('status', '--porcelain'), '');
    assert.equal(sha(await fs.readFile(path.join(project, 'pnpm-lock.yaml'))), previousLock);
    delete data.scripts;
    await fs.writeFile(fragment, json(data));
    await commit('remove script reference');
  }
  const preview = await adoptSdk({ ...options, dryRun: true });
  assert.equal(preview.lock, verified.lock);
  assert.equal(await git('status', '--porcelain'), '');
  await fs.appendFile(fragment, ' ');
  await assert.rejects(adoptSdk(options), /must be clean/);
  assert.ok((await fs.readFile(fragment, 'utf8')).endsWith(' '));
  await git('restore', 'apps/api/package.json');
  const result = await adoptSdk(withHook ? { ...options, recoveryFrom } : options);
  assert.deepEqual(result, { ...(withHook ? verified : preview), applied: true });
  assert.ok(result.files.includes('pnpm-lock.yaml'));
  assert.equal(JSON.parse(await fs.readFile(fragment)).dependencies[name], 'file:../../vendor/' + next.filename);
  await assert.rejects(fs.stat(path.join(project, 'vendor', old.filename)), { code: 'ENOENT' });
  assert.ok(bytes.equals(await fs.readFile(path.join(project, 'vendor', next.filename))));
  const published = await fs.readFile(path.join(project, 'pnpm-lock.yaml'), 'utf8');
  if (withHook) {
    const fingerprint = createHash('sha256').update(await fs.readFile(hook)).digest('base64');
    assert.ok(published.includes('pnpmfileChecksum: sha256-' + fingerprint));
  } else assert.doesNotMatch(published, /pnpmfileChecksum/);
  if (withHook) {
    const originalHook = await fs.readFile(hook);
    await fs.writeFile(hook, 'throw Error("unverified hook ran");\n');
    await git('add', '.');
    await git('-c', 'user.name=Unit', '-c', 'user.email=unit@example.invalid', 'commit', '-qm', 'changed hook');
    await assert.rejects(adoptSdk(options), /Distribution hook differs from the committed lock/);
    assert.equal(await git('status', '--porcelain'), '');
    await fs.writeFile(hook, originalHook);
  }
  await releaseCommand(project, 'pnpm', ['install', '--offline', '--frozen-lockfile', '--ignore-scripts']);
  assert.equal(await fs.readFile(path.join(project, 'pnpm-lock.yaml'), 'utf8'), published);
});
