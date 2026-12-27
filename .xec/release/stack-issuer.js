import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { chmod, copyFile, constants, lstat, link, mkdtemp, readFile, realpath, rename, rm, statfs } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { getExecutionSignal } from '@xec-sh/core';
import { parseStrict } from '../../apps/omnitron/data/operations/recovery-observations.js';
import { sdkReproduction } from '../../apps/omnitron/data/operations/sdk-reproduction.js';
import { gitFor } from './stack.js';
import { collect } from './intake.js';

const sha = value => typeof value === 'string' && /^[0-9a-f]{40}$/.test(value);
const digest = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
const jsonDigest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const exists = file => lstat(file).then(() => true, e => { if (e.code !== 'ENOENT') throw e; return false; });
async function hash(path) {
  const h = createHash('sha256');
  for await (const block of createReadStream(path)) h.update(block);
  return h.digest('hex');
}

// Only identifiers derived from immutable Git objects, the run UUID and a file
// digest are interpolated. No executable input comes from the application tree.
export function bindIssuer(template, profile, builder, pin) {
  const { commit, tree, attempt, bundleSha256 } = pin;
  if (!sha(commit) || !sha(tree) || !sha(builder.sdk) || !digest(bundleSha256) ||
      !/^[a-f0-9]{32}$/.test(attempt)) throw Error('Invalid issuer pin');
  const { sdkReceipt = 'reproduce' } = pin;
  if (sdkReceipt !== 'reproduce' && (typeof sdkReceipt !== 'string' || !/^[a-f0-9]{64}\.[a-f0-9]{64}$/.test(sdkReceipt)))
    throw Error('Invalid issuer SDK receipt');
  const fields = { commit, tree, attempt, short: commit.slice(0, 12), bundleSha256, bundle: commit + '.bundle', sdkReceipt };
  if (builder.returnRef !== undefined) {
    const { base, returnRef: ref, returnReview } = builder;
    if (builder.step !== 'build-return' || !sha(base) || !digest(returnReview) ||
        ref !== 'refs/omnitron/recovery/handlers-' + returnReview)
      throw Error('Invalid registry return binding');
    Object.assign(fields, { base, ref, returnReview });
  }
  if (builder.publisher !== undefined) {
    const { commit: publisherCommit, archive: publisherArchive, runtime: publisherRuntime, cli: publisherCli, directory } = builder.publisher;
    if (!sha(publisherCommit) || !digest(publisherArchive) || !digest(publisherRuntime) || !digest(publisherCli) || !isAbsolute(directory))
      throw Error('Invalid publisher pin');
    Object.assign(fields, { publisherCommit, publisherArchive, publisherRuntime, publisherCli });
  }
  const used = new Set();
  const definition = JSON.parse(template.replace(/\{\{(\w+)\}\}/g, (_, key) => {
    if (!Object.hasOwn(fields, key)) throw Error('Unknown issuer parameter');
    used.add(key);
    return fields[key];
  }));
  const [check, ...steps] = definition.steps;
  const target = check.target;
  if (check.kind !== 'build-issuer' || check.name !== 'check-build-issuer' ||
      target.project !== profile.project || target.stack !== profile.stack || target.issuer !== builder.issuer.instance ||
      target.projectCommit !== commit || target.omniCommit !== builder.sdk ||
      !['127.0.0.1', '::1'].includes(target.host) || !target.fingerprint ||
      !['commit', 'tree', 'bundleSha256', 'bundle', 'attempt'].every(key => used.has(key)) ||
      (builder.returnRef !== undefined && (!used.has('base') || !used.has('ref'))) ||
      (builder.publisher && !['publisherCommit', 'publisherArchive', 'publisherRuntime', 'publisherCli'].every(key => used.has(key))) ||
      !steps.length || steps.at(-1).name !== builder.step ||
      steps.some((step, i) => step.kind !== 'xec' || step.nodeId !== 'local' || step.retries !== 0 ||
        !isDeepStrictEqual(step.dependsOn, [definition.steps[i].name])) ||
      !isDeepStrictEqual(definition.triggers, [{ type: 'manual', config: {} }]))
    throw Error('Issuer workflow differs from the registered project or ordered build policy');
  return definition;
}

// Only the operator's independently pinned native archive crosses the input
// mount. Existing files are verified in place and never repaired or replaced.
async function verifyPublisher({ directory, commit, archive, runtime, cli }) {
  if (!sha(commit) || !digest(archive) || !digest(runtime) || !digest(cli) ||
      await realpath(directory) !== directory) throw Error('Unexpected publisher input');
  const inspect = async relative => {
    const path = join(directory, relative);
    if (await realpath(path) !== path || !(await lstat(path)).isFile()) throw Error('Unexpected native package path');
    return path;
  };
  const metadata = async path => JSON.parse(await readFile(await inspect(path), 'utf8'));
  const native = await metadata('NATIVE.json');
  if (native.schema !== 1 || native.platform !== 'linux' || native.commit !== commit || native.archive !== archive ||
      native.runtime !== runtime || !Number.isSafeInteger(native.bytes) || native.bytes < 1 || native.bytes > 2 * 1024 ** 3)
    throw Error('Native receipt differs from the pinned publisher');
  const tree = await metadata('runtime/RUNTIME.json');
  const stamp = await metadata('runtime/packages/0/dist/BUILD.json');
  if (tree.protocol !== 1 || tree.platform !== native.platform || tree.sha256 !== runtime ||
      stamp.commit !== commit || stamp.dirty !== false || await hash(await inspect('runtime/packages/0/dist/cli/omnitron.js')) !== cli)
    throw Error('Publisher CLI differs from the pinned native installation');
  return native;
}

export async function stagePublisher({ input, publisher }) {
  const { directory, archive } = publisher;
  if (await realpath(input) !== input) throw Error('Unexpected publisher input');
  const native = await verifyPublisher(publisher);
  const target = join(input, 'issuer-' + archive + '.tgz');
  const verify = async file => {
    const stat = await lstat(file);
    if (!stat.isFile() || (stat.mode & 0o222) || await hash(file) !== archive)
      throw Error('Publisher input differs from the reviewed archive');
  };
  if (!await exists(target)) {
    const source = join(directory, 'runtime.tgz');
    const src = await lstat(source);
    if (!src.isFile() || native.bytes !== src.size) throw Error('Native receipt differs from the pinned publisher');
    const temp = target + '.' + randomUUID();
    await copyFile(source, temp, constants.COPYFILE_EXCL);
    try {
      await chmod(temp, 0o444);
      await verify(temp);
      try { await link(temp, target); } catch (error) { if (error.code !== 'EEXIST') throw error; }
    } finally { await rm(temp, { force: true }); }
  }
  await verify(target);
}

export async function issuerTemplate(builder) {
  const body = await readFile(builder.template, 'utf8');
  if (!digest(builder.sha256) || createHash('sha256').update(body).digest('hex') !== builder.sha256)
    throw Error('The approved issuer template changed');
  return body;
}

export async function validateIssuer(profile, builder) {
  const template = await issuerTemplate(builder);
  if (builder.publisher) await verifyPublisher(builder.publisher);
  // Exercise the same definition schema and graph in read-only mode. This
  // must never create a registration, issue a run or contact the build VM.
  const definition = bindIssuer(template, profile, builder, {
    commit: builder.base, tree: builder.base, bundleSha256: builder.sha256, attempt: '0'.repeat(32),
  });
  const { checkPipelineDefinition } = await import('../../apps/omnitron/dist/services/pipeline-definition.js');
  await checkPipelineDefinition(definition);
}

const physicalReserve = 4 * 1024 ** 3;

// A published pin binds the *two* checkouts independently. Keep the live
// branch clean and stationary, even when the isolated issuer builds ahead.
export async function sourceTip(profile, { publishedSource: pin }) {
  const git = gitFor(profile);
  const { branch, remote } = profile.publication;
  const ref = 'refs/heads/' + branch;
  const local = async () => {
    const head = await git('rev-parse', '--verify', ref + '^{commit}');
    if (!sha(head) || await git('symbolic-ref', 'HEAD') !== ref ||
        await git('status', '--porcelain') || await git('rev-parse', '--verify', 'HEAD') !== head)
      throw Error('Expected a clean registered checkout on the configured branch');
    return head;
  };
  if (pin === undefined) return local();
  if (!pin || Object.keys(pin).length !== 3 || !sha(pin.localCommit) || !sha(pin.commit) ||
      pin.localCommit === pin.commit || !digest(pin.remoteSha256))
    throw Error('Expected an exact published source pin');
  const verifyLocal = async () => {
    const url = await git('remote', 'get-url', '--all', remote);
    if (!url || /[\r\n]/.test(url) || createHash('sha256').update(url).digest('hex') !== pin.remoteSha256 ||
        await git('remote', 'get-url', '--push', '--all', remote) !== url ||
        await git('rev-parse', '--verify', 'refs/remotes/' + remote + '/' + branch) !== pin.commit ||
        await local() !== pin.localCommit)
      throw Error('Registered checkout or remote differs from the published source pin');
  };
  await verifyLocal();
  await git('merge-base', '--is-ancestor', pin.localCommit, pin.commit);
  if (await git('ls-remote', '--refs', remote, ref) !== pin.commit + '\t' + ref)
    throw Error('Remote branch differs from the published source pin');
  await verifyLocal();
  return pin.commit;
}

export async function checkReleaseCapacity({ input, store, issuer, base }, commit, required = physicalReserve) {
  if (!sha(commit) || !sha(base) || commit === base || issuer.kind !== 'lima' ||
      !store.startsWith(issuer.exchange + '/') || await realpath(store) !== store || await realpath(input) !== input ||
      await hash(join(issuer.exchange, 'STORE.json')) !== issuer.markerSha256)
    throw Error('Expected mounted issuer input and release volumes');
  for (const location of [store, issuer.backing]) {
    const free = await statfs(location, { bigint: true });
    if (free.bavail * free.bsize < BigInt(required)) throw Error('Insufficient release capacity before build');
  }
}

// The Linux issuer sees a read-only delta from its pinned base. The controller
// keeps an independent Git snapshot, so later commits cannot change admission.
export async function snapshot(profile, builder, commit, signal = getExecutionSignal()) {
  const { input, store, base } = builder;
  const git = gitFor(profile);
  const checkSource = async () => {
    if (builder.publishedSource !== undefined && await sourceTip(profile, builder) !== commit)
      throw Error('Invalid published source revision for the issuer');
  };
  await checkSource();
  await checkReleaseCapacity(builder, commit);
  const ref = 'refs/heads/' + profile.publication.branch;
  await git('merge-base', '--is-ancestor', base, commit);
  const tree = await git('rev-parse', '--verify', commit + '^{tree}');
  const sourceRoot = join(store, 'source-' + commit);
  if (!await exists(sourceRoot)) {
    const temporary = await mkdtemp(join(store, '.checkout-'));
    try {
      const { branch, remote } = profile.publication;
      if (builder.publishedSource === undefined) {
        await git('clone', '--no-local', '--no-tags', '--single-branch', '--branch', branch,
          '--quiet', '--', profile.repository, temporary);
      } else {
        // Fetch only from the registered repository into an empty private
        // store. Check the exact object before materializing any files.
        await git('init', '-q', '--initial-branch=' + branch, temporary);
        await git('-C', temporary, 'fetch', '--quiet', '--no-tags', '--no-recurse-submodules',
          '--', profile.repository, 'refs/remotes/' + remote + '/' + branch);
        if (await git('-C', temporary, 'rev-parse', '--verify', 'FETCH_HEAD') !== commit)
          throw Error('Tracking branch changed during published source capture');
        await git('-C', temporary, 'switch', '--quiet', '-c', branch, commit);
        await checkSource();
      }
      if (await git('-C', temporary, 'rev-parse', 'HEAD') !== commit) throw Error('Branch moved during capture');
      await rename(temporary, sourceRoot);
    } finally { await rm(temporary, { recursive: true, force: true }); }
  }
  if (await realpath(sourceRoot) !== sourceRoot || await git('-C', sourceRoot, 'rev-parse', 'HEAD') !== commit ||
      await git('-C', sourceRoot, 'rev-parse', ref) !== commit || await git('-C', sourceRoot, 'status', '--porcelain'))
    throw Error('Immutable controller source changed');
  signal?.throwIfAborted();
  const bundle = join(input, commit + '.bundle');
  if (!await exists(bundle)) {
    const tmp = bundle + '.' + randomUUID();
    try {
      await git('-C', sourceRoot, 'bundle', 'create', tmp, ref, '^' + base);
      await chmod(tmp, 0o444);
      await link(tmp, bundle);
    } finally { await rm(tmp, { force: true }); }
  }
  if (await realpath(bundle) !== bundle || !(await lstat(bundle)).isFile() ||
      ((await lstat(bundle)).mode & 0o222) || await git('bundle', 'list-heads', bundle) !== commit + ' ' + ref)
    throw Error('Issuer bundle is not the selected branch snapshot');
  await git('bundle', 'verify', bundle);
  await checkSource();
  return { tree, bundleSha256: await hash(bundle), sourceRoot };
}

// Persist the caller-owned run ID before preparation. A lost response is
// resolved against that same ID. Never submit a second build for a live job.
export async function buildRun(pipelines, definition, state, save, progress, signal = getExecutionSignal(), excludedPipelineIds = []) {
  const { runId } = state;
  if (!state.pipelineId) {
    const created = await pipelines.createPipeline(definition);
    const { name, description, steps, triggers } = created;
    if (!created.id || excludedPipelineIds.includes(created.id) || !digest(created.revision) ||
        !isDeepStrictEqual({ name, description, steps, triggers }, definition))
      throw Error('Controller recorded a different issuer definition');
    await save({ pipelineId: created.id, revision: created.revision });
  }
  const { pipelineId, revision } = state;
  if (excludedPipelineIds.includes(pipelineId)) throw Error('Issuer pipeline identity already used');
  const request = { id: pipelineId, runId, expectedRevision: revision };
  let run = await pipelines.getRunStatus({ runId });
  if (!run) run = await pipelines.prepareRun(request);
  const deadline = performance.now() + definition.steps.reduce((budget, step) => budget + (step.timeout ?? 60000), 120000);
  let started = false, prior;
  for (;;) {
    signal?.throwIfAborted();
    if (run?.id !== runId || run.pipelineId !== pipelineId || run.review?.definitionRevision !== revision ||
        run.review.protocol !== 1 || !digest(run.review.digest) || run.review.parameterNames?.length !== 0 ||
        !isDeepStrictEqual(run.review.projects, [definition.steps[0].target.project]))
      throw Error('Issuer admission does not match the pinned pipeline');
    if (prior !== run.status) progress({ phase: 'issuer', runId, status: run.status });
    prior = run.status;
    if (run.status === 'success') return;
    if (['interrupted', 'failed'].includes(run.status) && !started) {
      // Resume only the pinned graph. The issuer check is read-only. No
      // completed or potentially submitted Xec step may be re-executed.
      const checkpoint = run.recovery;
      if (checkpoint?.blocked?.length) throw Error('Issuer ' + runId + ' requires reconciliation of ' +
        checkpoint.blocked.join(', ') + ' before continuation');
      if (digest(checkpoint?.digest) && Array.isArray(checkpoint.blocked) && Array.isArray(checkpoint.pending) &&
          checkpoint.pending.length && checkpoint.pending.includes(definition.steps[0].name) &&
          (state.resumeDigest === undefined || state.resumeDigest === checkpoint.digest) &&
          run.steps?.length === definition.steps.length && run.steps.every((step, i) => {
            if (step.name !== definition.steps[i].name || step.kind !== definition.steps[i].kind) return false;
            if (i === 0) return step.kind === 'build-issuer';
            if (checkpoint.pending.includes(step.name)) return !step.startedAt && !step.attempts && !step.executions?.length &&
              !step.deployment && !step.releaseBuild;
            return checkpoint.completed?.includes(step.name) && (step.status === 'success' ||
              (step.status === 'skipped' && step.exitCode === 0));
          })) {
        const expectedDigest = checkpoint.digest;
        if (!state.resumeDigest) await save({ resumeDigest: expectedDigest });
        started = true;
        progress({ phase: 'resume-issuer', runId, expectedDigest });
        try { run = await pipelines.resumeRun({ runId, expectedDigest }); }
        catch (error) {
          run = await pipelines.getRunStatus({ runId });
          if (!run || run.recovery?.digest === expectedDigest) throw error;
        }
        continue;
      }
    }
    if (run.status === 'awaiting-review' && !started) {
      started = true;
      const expectedDigest = run.review.digest;
      try { run = await pipelines.startRun({ runId, expectedDigest }); }
      catch (error) {
        run = await pipelines.getRunStatus({ runId });
        if (!run || run.status === 'awaiting-review') throw error;
      }
      continue;
    }
    if (!['pending', 'running'].includes(run.status) || performance.now() >= deadline)
      throw Error('Issuer ' + runId + ' ended or is still pending: ' + run.status);
    await delay(5000, undefined, { signal });
    run = await pipelines.getRunStatus({ runId });
  }
}

// The caller has just rechecked preparation and the live launch of this
// incumbent. Only use its exact, accepted manifest as the source of proof.
export async function servingSdkReceipt(builder, incumbent) {
  const { release, commit, manifestSha256 } = incumbent;
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,254}$/.test(release) || release.includes('..') ||
      !sha(commit) || !digest(manifestSha256)) throw Error('Invalid serving SDK source');
  const file = join(builder.store, 'qualified-' + release, release, 'manifest.json');
  if (!await exists(file)) return 'reproduce';
  if (!(await lstat(file)).isFile() || await realpath(file) !== file) throw Error('Unexpected SDK manifest path');
  const bytes = await readFile(file);
  if (createHash('sha256').update(bytes).digest('hex') !== manifestSha256) throw Error('Serving SDK manifest digest changed');
  const manifest = JSON.parse(bytes);
  if (manifest.id !== release || manifest.project?.commit !== commit ||
      !manifest.gates?.length || !manifest.gates.every(gate => gate.status === 'passed'))
    throw Error('Serving SDK manifest differs from the admitted release');
  if (!manifest.omni?.reproduced || manifest.omni.commit !== builder.sdk || !manifest.builtWith?.target)
    return 'reproduce';
  return sdkReproduction(manifestSha256, manifest.omni, manifest.builtWith.target);
}

// Both the backing disk and the exchange must have room for the unallocated
// bytes in addition to the reserve. A ready observation could have allowed
// writes, even if the very last observation reports another shortage.
function physicalRefusal(definition, state, run, at) {
  const { steps } = definition;
  const { project, stack, issuer, projectCommit, omniCommit } = steps[0].target;
  const { recovery, activity } = run;
  const last = steps.at(-1);
  const failed = run.steps[at];
  if (at !== steps.length - 3 || steps[at].name !== 'prepare-external-workspace' ||
      steps[at + 1].name !== 'verify-sources' || last.name !== 'build-candidate' ||
      !last.run?.includes(state.runId.replaceAll('-', '')) || !last.run.includes(state.commit) ||
      state.commit !== projectCommit || state.resumeDigest || run.deployment || run.releaseBuild ||
      !isDeepStrictEqual(run.params, {}) || !isDeepStrictEqual(run.review.parameterNames, []) ||
      !isDeepStrictEqual(activity, { kind: 'build-workflow', project, stack, nodeId: 'local', issuer, projectCommit, omniCommit }) ||
      jsonDigest([run.id, run.status, run.steps]) !== recovery.digest ||
      !isDeepStrictEqual(recovery.completed, steps.slice(1, at).map(step => step.name)) ||
      !isDeepStrictEqual(recovery.pending, [steps[0].name, steps[at + 1].name, last.name]) ||
      failed.error !== 'Command exited with code 1' || failed.outputTruncated !== false ||
      failed.stderr?.split('\n', 1)[0] !== 'AssertionError [ERR_ASSERTION]: Issuer storage has not reached the required physical reserve' ||
      !run.steps.every((step, i) => step.nodeId === 'local' &&
        (i <= at ? step.attempts === 1 && step.startedAt && step.completedAt :
          step.attempts === undefined && step.startedAt === undefined && step.duration === 0 &&
          step.exitCode === -1 && step.error === 'Skipped due to dependency failure' &&
          step.output === '' && step.stderr === '' && step.outputTruncated === false)))
    throw Error('Physical capacity refusal does not prove an undispatched publisher');
  const [inputs, ...samples] = failed.output.trim().split('\n').map(line => JSON.parse(line));
  const remaining = samples.at(-1)?.remaining;
  if (!isDeepStrictEqual(inputs, { phase: 'reviewed-issuer-inputs', checked: 1, mode: 'read-only' }) ||
      !Number.isSafeInteger(remaining) || remaining < 0 || !Number.isSafeInteger(physicalReserve + remaining) ||
      !samples.every(sample => sample?.phase === 'physical-capacity' && sample.ready === false &&
        sample.remaining === remaining && sample.required === physicalReserve + remaining &&
        Array.isArray(sample.available) && sample.available.length === 2 &&
        sample.available.every(bytes => Number.isSafeInteger(bytes) && bytes >= 0) &&
        sample.available.some(bytes => bytes < sample.required)))
    throw Error('Invalid physical capacity evidence before publication');
}

// Only the reviewed return checkout can exhaust the producer reserve here.
// The skipped publisher must match the entire undispatched journal entry.
function returnSourceRefusal(definition, state, run, at, review) {
  const { steps } = definition;
  const { project, stack, issuer, projectCommit, omniCommit } = steps[0].target;
  const { commit, runId } = state;
  const { baseline, tree, lock, expectedDigest } = review ?? {};
  const last = steps.at(-1), failed = run.steps[at];
  const names = ['check-build-issuer', 'restore-isolated-fixtures', 'prepare-external-workspace', 'verify-sources', 'build-return'];
  if (state.role !== 'return' || state.resumeDigest !== undefined || definition.id !== state.pipelineId ||
      definition.revision !== state.revision || !digest(state.revision) || !sha(commit) || projectCommit !== commit ||
      !sha(omniCommit) || !sha(baseline) || baseline === commit || !sha(tree) || !digest(lock) ||
      !digest(expectedDigest) || expectedDigest !== run.recovery.digest ||
      jsonDigest([run.id, run.status, run.steps]) !== expectedDigest ||
      at !== steps.length - 2 || !isDeepStrictEqual(steps.map(step => step.name), names) ||
      steps[0].kind !== 'build-issuer' || !last.run?.includes(runId.replaceAll('-', '')) || !last.run.includes(commit) ||
      run.deployment || run.releaseBuild || !isDeepStrictEqual(run.params, {}) ||
      !isDeepStrictEqual(run.review.parameterNames, []) ||
      !isDeepStrictEqual(run.activity, { kind: 'build-workflow', project, stack, nodeId: 'local', issuer, projectCommit, omniCommit }) ||
      !isDeepStrictEqual(run.recovery.completed, names.slice(1, at)) ||
      !isDeepStrictEqual(run.recovery.pending, [names[0], last.name]) ||
      !run.steps.every((step, i) => {
        if (step.nodeId !== 'local' || !step.completedAt || step.outputTruncated !== false ||
            (i > 0 && step.kind !== 'xec')) return false;
        if (i > at) return isDeepStrictEqual(step, { kind: 'xec', name: last.name, nodeId: 'local', status: 'skipped',
          sourceHash: step.sourceHash, duration: 0, completedAt: step.completedAt, exitCode: -1, output: '', stderr: '',
          outputTruncated: false, error: 'Skipped due to dependency failure' });
        return step.attempts === 1 && step.startedAt && (i === at || !step.error);
      }) || failed.error !== 'Command exited with code 1' ||
      !isDeepStrictEqual(failed.stderr?.split('\n').filter(line => line.startsWith('AssertionError')),
        ['AssertionError [ERR_ASSERTION]: Source checkouts consumed the producer reserve']))
    throw Error('No reviewed return capacity refusal before publisher dispatch');
  const lines = failed.output.trim().split('\n').map(line => parseStrict(Buffer.from(line)));
  const [pnpm, source, space] = lines;
  if (lines.length !== 3 || pnpm?.phase !== 'verified-pnpm' ||
      !isDeepStrictEqual(source, { phase: 'source-verified', role: 'return', commit, tree, baseline, lock }) ||
      space?.phase !== 'source-space' || !isDeepStrictEqual(space.roles, ['return']) ||
      !Number.isSafeInteger(space.available) || space.available < 0 ||
      !Number.isSafeInteger(space.required) || space.available >= space.required)
    throw Error('Invalid return source or capacity evidence before publication');
}

/** A terminal capacity refusal is retained intact. An isolated successor
 * gets a fresh attempt directory and a new pipeline admission. Never use
 * stderr alone, or retry after verification, publication or unknown work. */
export function capacitySuccessor(definition, state, run, stepName, sourceReview) {
  const at = definition.steps.findIndex(step => step.name === stepName);
  const failed = run?.steps?.[at];
  const check = run?.recovery;
  if (at < 1 || at >= definition.steps.length - 1 || state.issued || state.target || state.capacityPredecessor || state.preflightPredecessor ||
      !state.runId || run?.id !== state.runId || run.pipelineId !== state.pipelineId || run.status !== 'failed' ||
      !run.completedAt || run.review?.definitionRevision !== state.revision || run.review.protocol !== 1 ||
      !digest(run.review.digest) || !digest(check?.digest) || run.review.parameterNames?.length !== 0 ||
      !isDeepStrictEqual(run.review.projects, [definition.steps[0].target.project]) ||
      !isDeepStrictEqual(check.blocked, [stepName]) || run.steps.length !== definition.steps.length ||
      !run.steps.every((s, i) => s.kind === definition.steps[i].kind && s.name === definition.steps[i].name &&
        s.sourceHash === jsonDigest(definition.steps[i]) &&
        !s.releaseBuild && !s.executions?.length && !s.deployment && (i < at ? s.status === 'success' && s.exitCode === 0 :
          i === at ? s.kind === 'xec' && s.status === 'failed' && s.exitCode === 1 && s.attempts === 1 && !!s.completedAt :
          s.status === 'skipped' && !s.attempts && !s.startedAt && check.pending?.includes(s.name))) ||
      failed.outputTruncated || typeof failed.output !== 'string')
    throw Error('No terminal pre-build capacity refusal for this exact issuer attempt');
  const line = failed.output.trim().split('\n').at(-1);
  const sample = JSON.parse(line);
  const physical = sample?.phase === 'physical-capacity';
  const source = sample?.phase === 'source-space';
  if (source || sourceReview !== undefined || state.role === 'return' || definition.steps.at(-1).name === 'build-return')
    returnSourceRefusal(definition, state, run, at, sourceReview);
  else if (physical) physicalRefusal(definition, state, run, at);
  else if (sample?.phase !== 'staging-capacity' || !Number.isSafeInteger(sample.available) || sample.available < 0 ||
      !Number.isSafeInteger(sample.required) || sample.available >= sample.required)
    throw Error('The last observed capacity does not prove a shortage');
  const { pipelineId, runId, revision } = state;
  return { pipelineId: undefined, revision: undefined, resumeDigest: undefined, runId: randomUUID(),
    capacityPredecessor: { runId, pipelineId, revision, review: run.review.digest, recovery: check.digest, stepName,
      required: sample.required, available: sample.available,
      ...(physical && { phase: sample.phase, remaining: sample.remaining }),
      ...(source && { phase: sample.phase, completedAt: run.completedAt }) } };
}

// A journal failure marks even undispatched steps as failed. Require the
// original empty publisher record, not merely an error or a missing result.
// The cancelled run stays blocked forever. Its successor starts a fresh graph.
function preflightSuccessor(stored, state, run, expectedDigest, baseline, lock) {
  const { runId, pipelineId, revision, commit, tree } = state;
  const { steps } = stored;
  const { project, stack, issuer, omniCommit } = steps[0].target;
  const check = run?.recovery;
  const at = steps.length - 2;
  const verify = run?.steps?.[at];
  const last = steps.at(-1);
  if (state.issued || state.target || state.capacityPredecessor || state.preflightPredecessor || state.resumeDigest ||
      at < 1 || steps[at].name !== 'verify-sources' || last.name !== 'build-candidate' ||
      !last.run?.includes(runId.replaceAll('-', '')) || !last.run.includes(commit) ||
      !digest(expectedDigest) || check?.digest !== expectedDigest || run.id !== runId ||
      run.pipelineId !== pipelineId || run.status !== 'failed' || !run.completedAt || run.deployment ||
      run.review?.definitionRevision !== revision || run.review.protocol !== 1 || !digest(run.review.digest) ||
      !isDeepStrictEqual(run.review.parameterNames, []) || !isDeepStrictEqual(run.review.projects, [project]) ||
      !isDeepStrictEqual(run.params, {}) || !isDeepStrictEqual(run.activity,
        { kind: 'build-workflow', project, stack, nodeId: 'local', issuer, projectCommit: commit, omniCommit }) ||
      !isDeepStrictEqual(check.blocked, [steps[at].name]) ||
      !isDeepStrictEqual(check.completed, steps.slice(1, at).map(step => step.name)) ||
      !isDeepStrictEqual(check.pending, [steps[0].name, last.name]) ||
      !Array.isArray(run.steps) || run.steps.length !== steps.length ||
      jsonDigest([run.id, run.status, run.steps]) !== expectedDigest ||
      !run.steps.every((step, i) => {
        const source = steps[i];
        if (step.kind !== source.kind || step.name !== source.name || step.nodeId !== 'local' ||
            step.sourceHash !== jsonDigest(source) || step.releaseBuild || step.deployment || step.executions?.length) return false;
        if (i > at) return isDeepStrictEqual(step, { kind: 'xec', name: last.name, nodeId: 'local', status: 'failed',
          sourceHash: step.sourceHash, duration: 0, error: 'Error: Connection terminated unexpectedly' });
        if (step.attempts !== 1 || !step.startedAt || !step.completedAt) return false;
        if (i < at) return step.status === 'success' && step.exitCode === 0;
        return step.status === 'cancelled' && step.exitCode === -1 && step.error === 'Connection terminated unexpectedly' &&
          step.outputTruncated === false && typeof step.output === 'string';
      })) throw Error('No confirmed preflight disconnect before publisher dispatch');
  const proof = JSON.parse(verify.output.trim().split('\n').at(-1));
  if (!isDeepStrictEqual(proof, { phase: 'source-verified', role: 'candidate', commit, tree, baseline, lock }))
    throw Error('Source verification does not match the pinned checkout');
  return { pipelineId: undefined, revision: undefined, runId: randomUUID(),
    preflightPredecessor: { runId, pipelineId, revision, review: run.review.digest, recovery: expectedDigest,
      stepName: verify.name, completedAt: run.completedAt, source: proof } };
}

export async function verifyIssuerDefinition(pipelines, state, definition) {
  // The controller hashes the stored property order. Verify the complete
  // graph first, then use that same order to attest each recorded step.
  const stored = await pipelines.getPipeline({ id: state.pipelineId });
  if (stored?.id !== state.pipelineId || stored.revision !== state.revision ||
      !isDeepStrictEqual({ name: stored.name, description: stored.description,
        steps: stored.steps, triggers: stored.triggers }, definition))
    throw Error('Stored issuer definition changed');
  return stored;
}

export async function renewIssuer(profile, builder, pipelines, state, request) {
  if (state.runId !== request.runId || !digest(state.revision) || !state.pipelineId) throw Error('Issuer attempt changed');
  const template = await issuerTemplate(builder);
  const definition = bindIssuer(template, profile, builder, { ...state, attempt: state.runId.replaceAll('-', '') });
  const stored = await verifyIssuerDefinition(pipelines, state, definition);
  const run = await pipelines.getRunStatus({ runId: state.runId });
  const successor = request.expectedDigest === undefined ? capacitySuccessor(stored, state, run, request.step) : undefined;
  if (!successor || successor.capacityPredecessor.phase === 'physical-capacity') {
    const root = join(builder.store, 'source-' + state.commit);
    const git = gitFor(profile);
    if (state.sourceRoot !== root || await realpath(root) !== root ||
        await git('-C', root, 'rev-parse', 'HEAD') !== state.commit ||
        await git('-C', root, 'rev-parse', 'HEAD^{tree}') !== state.tree || await git('-C', root, 'status', '--porcelain') ||
        await hash(join(builder.input, state.commit + '.bundle')) !== state.bundleSha256)
      throw Error('Issuer source changed after the interrupted preflight');
    if (!successor)
      return preflightSuccessor(stored, state, run, request.expectedDigest, builder.base, await hash(join(root, 'pnpm-lock.yaml')));
    // Do not consume the single successor while either volume is still short.
    // The new graph also repeats the checks inside the issuer before writing.
    await checkReleaseCapacity(builder, state.commit, successor.capacityPredecessor.required);
  }
  return successor;
}

export async function issueCandidate(profile, builder, pipelines, state, save, progress, incumbent) {
  const { commit } = state;
  const template = await issuerTemplate(builder);
  if (!state.runId) {
    const sdkReceipt = template.includes('{{sdkReceipt}}') ? await servingSdkReceipt(builder, incumbent) : 'reproduce';
    const capture = await snapshot(profile, builder, commit);
    if (builder.publisher) await stagePublisher(builder);
    await save({ ...capture, sdkReceipt, runId: randomUUID() });
  }
  const attempt = state.runId.replaceAll('-', '');
  const definition = bindIssuer(template, profile, builder, { ...state, attempt });
  await buildRun(pipelines, definition, state, save, progress);
  const { pipelineId, revision, runId, sourceRoot } = state;
  const releases = join(builder.issuer.mount, 'candidate-' + commit.slice(0, 12) + '-' + attempt, 'releases');
  return collect(profile, { role: 'candidate', commit, pipelineId, revision, runId, sourceRoot, step: builder.step,
    store: builder.store, sdk: builder.sdk, sdkReceipt: state.sdkReceipt, issuer: { ...builder.issuer, releases } }, pipelines);
}
