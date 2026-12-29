import { createHash } from 'node:crypto';
import { lstat, readFile, realpath } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { getExecutionSignal } from '@xec-sh/core';
import { Pipeline } from '@xec-sh/ops/pipeline';
import { withKernelFileLock } from '@xec-sh/ops/utils/file-lock';
import { saveEvidence } from '../evidence.js';
import { gitFor, stackProfile, stackTransition, verifiedPreparation } from './stack.js';
import { issueCandidate, renewIssuer, sourceTip, validateIssuer } from './stack-issuer.js';
import { handoff, pinnedSource, readDeployment, requireServing, reviewSwitch } from './stack-handoff.js';
import { deliver, inspectRefusedDelivery } from './deliver.js';

const sha = value => typeof value === 'string' && /^[0-9a-f]{40}$/.test(value);
const hash = input => createHash('sha256').update(JSON.stringify(input)).digest('hex');
const read = file => readFile(file, 'utf8').then(JSON.parse, error => {
  if (error.code !== 'ENOENT') throw error;
});
export const privateFile = async file => {
  const stat = await lstat(file);
  if (!stat.isFile() || (stat.mode & 0o077) !== 0 || stat.uid !== process.getuid() || await realpath(file) !== file)
    throw Error('Expected an owner-only automation policy at its physical path');
};

export async function loadAutomation(file) {
  await privateFile(file);
  const policy = JSON.parse(await readFile(file, 'utf8'));
  const profile = stackProfile(policy.profile);
  const { builder, directory, destination } = policy;
  if (policy.schema !== 1 || !isAbsolute(directory) || await realpath(directory) !== directory ||
      directory.startsWith(profile.repository + '/') || directory === profile.repository ||
      !/^(?:[\w.-]+\/)*\.omnitron\/releases$/.test(destination) || destination.split('/').some(p => p === '.' || p === '..') ||
      !sha(builder.base) || !sha(builder.sdk) || !builder.step || builder.issuer?.kind !== 'lima' ||
      ![builder.store, builder.input, builder.template, builder.issuer.exchange, builder.issuer.mount].every(isAbsolute))
    throw Error('Expected a pinned automatic stack update policy');
  const stat = await lstat(directory);
  if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0)
    throw Error('Private evidence directory required');
  await privateFile(builder.template);
  await validateIssuer(profile, builder);
  return policy;
}

// A removable store may disappear while the watcher is idle or asleep. Retry
// only input discovery. Never retain the previous policy or replay a mutation.
export async function waitForAutomationInputs(readInputs, progress, signal, wait = sleep) {
  let delay = 2000, reason;
  for (;;) {
    signal?.throwIfAborted();
    try {
      const policy = await readInputs();
      signal?.throwIfAborted();
      if (reason) progress({ phase: 'inputs-restored' });
      return policy;
    } catch (error) {
      signal?.throwIfAborted();
      if (!['ENOENT', 'ENXIO', 'ENODEV', 'ESTALE', 'EIO'].includes(error.code)) throw error;
      if (reason !== error.code) progress({ phase: 'waiting-for-inputs', code: error.code });
      reason = error.code;
      await wait(delay, undefined, { signal });
      delay = Math.min(30_000, delay * 2);
    }
  }
}

function result(receipt, running, state) {
  const { project, stack, nodeId, release, commit, manifestSha256 } = receipt;
  return { project, stack, nodeId, release, commit, manifestSha256, state, running };
}

// A no-op needs no new installation authority. Bind the small local manifest
// to the actual launch and every executing archive. All changes still require
// full admission of both producer stores by the controller.
export async function currentManifest(policy, projects, info, commit) {
  const { builder, profile } = policy;
  const { id: release, manifestSha256 } = info.selectedRelease;
  if (!builder.store || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,254}$/.test(release) || release.includes('..')) return;
  const path = join(builder.store, 'qualified-' + release, release, 'manifest.json');
  const bytes = await readFile(path).catch(error => { if (error.code !== 'ENOENT') throw error; });
  if (!bytes) return;
  if (createHash('sha256').update(bytes).digest('hex') !== manifestSha256) throw Error('Serving manifest digest changed');
  const doc = JSON.parse(bytes);
  if (doc.id !== release || doc.project?.commit !== commit || doc.omni?.commit !== builder.sdk) return;
  const { project, stack, nodeId } = profile;
  const registered = await projects.getProject({ name: project });
  if (registered?.name !== project || await realpath(registered.path) !== await realpath(profile.repository))
    throw Error('Checkout differs from the registered project');
  if (doc.artifacts?.length !== info.apps.length || !info.apps.every(app =>
    app.release && app.release.launchId === app.generation && app.release.consumer?.app === app.name &&
    app.release.consumer.releaseId === release && app.release.consumer.manifestSha256 === manifestSha256 &&
    /^[a-f0-9]{64}$/.test(app.release.artifactSha256) && doc.artifacts.some(artifact =>
      artifact.app === app.name && artifact.sha256 === app.release.artifactSha256)))
    throw Error('Serving archives differ from the confirmed manifest');
  const receipt = { project, stack, nodeId, commit, release, manifestSha256 };
  return result(receipt, requireServing(info, receipt, profile), 'current');
}

const uuid = value => typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value);
const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);

// The old controller only retained the archive origin error until restart.
// Preserve its classification under the branch lock, never the connection details.
async function archiveRefusal(projects, failed, artifacts, recorded) {
  const { project, stack, attemptId, release, manifestSha256, startedAt, finishedAt } = failed;
  let refusal;
  if (recorded === undefined) {
    const rows = (await projects.getDeployProgress({ project, stack })).filter(row => row.operationId === attemptId);
    const [row] = rows;
    if (rows.length !== 1 || row.project !== project || row.stack !== stack || row.releaseId !== release ||
        row.manifestSha256 !== manifestSha256 || row.status !== 'failed' || row.progress !== 0 ||
        typeof row.message !== 'string' || !/^ssh [^\s]+: Requested archive differs from the admitted consumer and producer origin$/.test(row.message))
      throw Error('The controller did not confirm a unique published archive origin refusal');
    refusal = { app: row.app, at: row.at, category: 'archive-origin-mismatch' };
  } else {
    if (failed.retryableInstallation !== true) throw Error('The controller has not admitted an installation successor');
    refusal = recorded.refusal;
  }
  if (refusal?.category !== 'archive-origin-mismatch' || typeof refusal.at !== 'string' ||
      !Number.isFinite(Date.parse(refusal.at)) || new Date(refusal.at).toISOString() !== refusal.at ||
      refusal.at < startedAt || refusal.at > finishedAt || artifacts.filter(a => a.app === refusal.app).length !== 1)
    throw Error('The origin refusal is outside the recorded installation');
  return refusal;
}

// Only the controller can verify the installed pairs and the failed gateway upload.
// Apply must present the same review, even if the controller has since restarted.
async function gatewayRefusal(projects, failed, request, issued, doc, recorded) {
  const gates = Array.isArray(doc.gates) && doc.gates.map(({ name, status, durationMs }) =>
    ({ name, status, ...(durationMs !== undefined && { durationMs }) }));
  if (failed.gatewayReviewable !== true || failed.retryableInstallation !== undefined ||
      failed.stageGatewayLua !== true || request.input.stageDirectGateway !== true || request.input.stageGatewayLua !== true ||
      doc.statics?.stack !== request.stack || doc.statics.files !== issued.statics || issued.statics < 1 ||
      !isDeepStrictEqual(gates, failed.producer.gates) || !doc.artifacts.every(a => typeof a.app === 'string' && a.app) ||
      new Set(doc.artifacts.map(a => a.app)).size !== issued.apps ||
      (recorded !== undefined && recorded.refusal?.category !== 'gateway-static'))
    throw Error('Expected the original gateway staging refusal and published statics');
  const proof = recorded === undefined ? await projects.reviewGatewayPreparation(request) : recorded.refusal;
  if (!digest(proof?.gatewayReview)) throw Error('Expected a verified gateway preparation review');
  return { category: 'gateway-static', gatewayReview: proof.gatewayReview };
}

export async function installationEvidence({ profile, builder, destination }, services, state, incumbent, running, attemptId, recorded) {
  const { issued, runId, pipelineId, revision, commit, pin } = state;
  if (!uuid(attemptId) || !uuid(runId) || !uuid(pipelineId) || !digest(revision) || !sha(commit) || !digest(pin) ||
      state.target !== undefined || !issued || issued.buildRun !== runId || issued.commit !== commit ||
      issued.sdk !== builder.sdk || issued.role !== 'candidate' || !digest(issued.manifestSha256) ||
      !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,254}$/.test(issued.release) || issued.release.includes('..') ||
      !digest(incumbent.digest) || !running.confirmed)
    throw Error('Expected the original issued candidate and serving generation');
  const { project, stack, nodeId } = profile;
  const { release, manifestSha256 } = issued;
  const { attempt: failed, request } = await inspectRefusedDelivery(profile, issued, destination, services, attemptId);
  const { fileTransferId, startedAt, finishedAt } = failed;
  const manifest = await readFile(join(issued.storeRoot, release, 'manifest.json'));
  if (createHash('sha256').update(manifest).digest('hex') !== manifestSha256) throw Error('Published manifest changed');
  const doc = JSON.parse(manifest);
  if (doc.id !== release || doc.project?.commit !== commit || doc.omni?.commit !== builder.sdk ||
      !doc.artifacts?.length || doc.artifacts.length !== issued.apps ||
      !doc.artifacts.every(a => a.launch?.file && a.requestOnlyLaunch?.file && a.launch.file !== a.requestOnlyLaunch.file &&
        digest(a.sha256) && digest(a.closureSha256))) throw Error('Expected paired application origins');
  const refusal = failed.gatewayReviewable !== undefined || recorded?.refusal?.category === 'gateway-static'
    ? await gatewayRefusal(services.projects, failed, request, issued, doc, recorded)
    : await archiveRefusal(services.projects, failed, doc.artifacts, recorded);
  const apps = running.apps.map(({ name, generation, pid }) => ({ name, generation, pid }))
    .sort((a, b) => a.name.localeCompare(b.name));
  return { protocol: 1, project, stack, nodeId, pin, commit, release, manifestSha256, runId, pipelineId, revision,
    checkpoint: hash(state), serving: incumbent.digest, apps, attemptId, fileTransferId, startedAt, finishedAt, refusal,
    ...(failed.stageGatewayLua && { stageGatewayLua: true }) };
}

export function placementFile({ directory, profile: { project, stack, nodeId } }) {
  return join(directory, hash([project, stack, nodeId]) + '.json');
}

export function issuerFile(policy, commit) {
  return join(policy.directory, hash([hash(policy), commit]) + '.issuer.json');
}

function checkGatewayStaging(options) {
  if (options.stageGatewayLua !== undefined && (options.stageGatewayLua !== true || options.stageDirectGateway !== true ||
      options.until !== 'prepare'))
    throw Error('Lua staging requires --stage-direct-gateway --until prepare');
}

// Keep build evidence per source pin. Only one handoff can own a placement,
// even if the local branch advances while the controller is restarting.
export async function updateBranch(policy, services, options = {}) {
  const { profile, builder, destination } = policy;
  const { project, stack, nodeId } = profile;
  const { projects, pipelines, files } = services;
  const { dryRun, until, transition: requested, progress = () => {}, head = () => sourceTip(profile, builder), issue = issueCandidate, stage = deliver } = options;
  const published = builder.publishedSource !== undefined;
  if (published && (options.watch || options.head !== undefined))
    throw Error('A published source requires one-shot verification of the pinned branch');
  checkGatewayStaging(options);
  if (until !== undefined && !['build', 'prepare'].includes(until)) throw Error('Expected build or prepare');
  const recovering = options.retryCapacity !== undefined || options.retryPreflight !== undefined;
  const reviewing = options.reviewInstallation !== undefined;
  const installation = reviewing || options.retryInstallation !== undefined;
  if (installation && (until !== 'prepare' || options.watch || dryRun || recovering || requested !== undefined ||
      (reviewing && (!uuid(options.reviewInstallation) || options.retryInstallation !== undefined)) ||
      (!reviewing && !digest(options.retryInstallation))))
    throw Error('Installation review and retry require a single explicit request with --until prepare');
  if (recovering && (until !== 'prepare' || dryRun || options.retryCapacity !== undefined && options.retryPreflight !== undefined))
    throw Error('Issuer recovery requires exactly one request and --until prepare');
  if (until && requested !== undefined) throw Error('Expected a transition on activation only');
  // An unattended full stop must never become blanket authority for a
  // moving branch. The policy and deployment journal pin one release tip.
  const activation = policy.activation;
  if (activation !== undefined && (!activation || !isDeepStrictEqual(Object.keys(activation).sort(),
      ['commit', 'sdk', 'transition']) || !sha(activation.commit) || !sha(activation.sdk) ||
      activation.sdk !== builder.sdk || typeof activation.transition !== 'string' ||
      (requested !== undefined && requested !== activation.transition) || options.watch))
    throw Error('Expected one exact activation commit, SDK and transition');
  if (activation) stackTransition(activation.transition);
  const { mode, transition } = until ? {} : stackTransition(requested ?? activation?.transition);
  if (options.stageDirectGateway !== undefined &&
      (options.stageDirectGateway !== true || until !== 'prepare' || dryRun || installation || recovering))
    throw Error('Gateway staging requires --until prepare without review or recovery');
  const stageDirectGateway = mode === 'preserve' || options.stageDirectGateway === true;
  const scope = { project, stack };
  const pin = hash(policy);
  const active = placementFile(policy);
  const signal = getExecutionSignal();
  const inspect = query => readDeployment(query, { signal, progress, wait: options.wait, now: options.now });
  const observe = () => inspect(() => projects.getStack(scope));
  const review = (incumbent, next, commit) => inspect(() =>
    reviewSwitch(projects, profile, incumbent, next, policy.recoveries?.[commit], pipelines, transition));
  const verifyPolicy = async () => {
    if (options.policyFile) await privateFile(options.policyFile);
    if (pin !== hash(policy) || (options.policyFile && pin !== hash(await read(options.policyFile) ?? null)))
      throw Error('Policy changed during a deployment');
  };
  const resume = async (entry, admitted) => {
    if (entry.pin !== pin) throw Error('Policy changed during a deployment');
    if (entry.submitted !== undefined && entry.submitted !== entry.intent.review)
      throw Error('Dispatch differs from the recorded deployment review');
    if (dryRun) return { state: 'pending', commit: entry.commit, review: entry.intent.review,
      transition: entry.intent.transition === undefined ? 'reconcile' : entry.intent.transition };
    if (entry.intent.transition !== transition) throw Error('Resume requires the original transition mode');
    const verify = async () => {
      await verifyPolicy();
      if (hash(await read(active) ?? null) !== hash(entry))
        throw Error('The recorded deployment changed during observation');
    };
    // Until the controller has registered the request, a new invocation
    // needs the very same healthy source as the original caller.
    const verifyServing = info => {
      const { serving } = entry;
      if (!serving || !isDeepStrictEqual(info.runtimeScope, serving.runtimeScope) ||
          !isDeepStrictEqual(requireServing(info, serving, profile), serving.running))
        throw Error('The serving generation changed before the reviewed stop');
    };
    const record = async (intent, submitted) => {
      await verify();
      entry = { ...entry, intent, submitted };
      await saveEvidence(active, entry);
      await verify();
    };
    const stale = async attempt => {
      try { return await head() !== entry.commit; }
      catch (error) {
        // Only this invocation's first pre-dispatch check proves no request
        // was sent. A resumed journal may already have lost its reply.
        if (published && admitted && attempt === 0 && entry.submitted === undefined) {
          await verify();
          await saveEvidence(active, { ...entry, state: 'superseded' });
        }
        throw error;
      }
    };
    const outcome = await handoff(profile, projects, entry.intent, record, progress,
      { stale, wait: options.wait, now: options.now, admitted, submitted: entry.submitted, verify, verifyServing });
    await verify();
    if (outcome.superseded) {
      await saveEvidence(active, { ...entry, state: 'superseded' });
      return;
    }
    if (!outcome.rolledBack && outcome.receipt.commit !== entry.commit) throw Error('Controller launched another commit');
    const response = result(outcome.receipt, outcome.running, outcome.rolledBack ? 'rolled-back' : 'confirmed');
    await saveEvidence(active, { ...entry, state: response.state, response });
    if (outcome.rolledBack) throw Error('Automatic rollback confirmed: ' + response.release);
    return response;
  };
  const execute = async () => {
    const previous = await read(active);
    if (previous?.state === 'deploying') {
      if (until) throw Error('A pending deployment requires the ordinary update to reconcile it');
      const response = await resume(previous);
      if (dryRun || (published && response) || response?.commit === await head()) return response;
    }
    for (;;) {
      signal?.throwIfAborted();
      const commit = await head();
      if (!sha(commit)) throw Error('A full Git commit is required');
      if (activation && commit !== activation.commit)
        throw Error('The release branch differs from the approved activation commit');
      const current = await observe();
      if (!current.selectedRelease?.id || current.launchConfirmation?.nodeId !== nodeId)
        throw Error('No serving placement for this registered recipient');
      const unchanged = await currentManifest(policy, projects, current, commit);
      if (unchanged) {
        if (await head() !== commit) continue;
        return unchanged;
      }
      const { receipt: incumbent } = await inspect(() => verifiedPreparation(projects, profile, current.selectedRelease.id));
      const running = requireServing(current, incumbent, profile);
      // The Git checkout can be unchanged while the publisher moved to a new
      // SDK. A legacy receipt without the full SDK revision cannot prove a no-op.
      if (incumbent.commit === commit && !sha(incumbent.omniCommit))
        throw Error('The controller could not verify the serving SDK revision. Restore the serving manifest or update the controller');
      if (incumbent.commit === commit && incumbent.omniCommit === builder.sdk) {
        if (await head() !== commit) continue;
        return result(incumbent, running, 'current');
      }
      if (previous?.state === 'rolled-back' && previous.commit === commit)
        throw Error('This revision was already rolled back. Waiting for a newer branch tip');
      await gitFor(profile)('merge-base', '--is-ancestor', incumbent.commit, commit);
      const file = issuerFile(policy, commit);
      const state = await read(file) ?? { pin, commit };
      if (state.pin !== pin || state.commit !== commit) throw Error('Wrong issuer checkpoint');
      const save = async fields => { Object.assign(state, fields); await saveEvidence(file, state); };
      let retry;
      if (installation) {
        const path = file + '.installation-review';
        const prior = await read(path);
        if (prior !== undefined) await privateFile(path);
        if (!reviewing && (!prior || hash(prior) !== options.retryInstallation))
          throw Error('Expected the original installation review digest');
        const attemptId = reviewing ? options.reviewInstallation : prior.attemptId;
        const evidence = await installationEvidence(policy, services, state, incumbent, running, attemptId, reviewing ? undefined : prior);
        if (prior !== undefined && !isDeepStrictEqual(prior, evidence)) throw Error('Installation review changed');
        if (await head() !== commit || !isDeepStrictEqual(await read(file), state) ||
            !isDeepStrictEqual(requireServing(await observe(), incumbent, profile), running))
          throw Error('The source or serving generation changed during review');
        signal?.throwIfAborted();
        if (reviewing) {
          if (!prior) await saveEvidence(path, evidence);
          return { ...scope, nodeId, commit, release: evidence.release, attemptId, state: 'installation-reviewed', digest: hash(evidence) };
        }
        retry = { retryInstallation: attemptId, installationReview: options.retryInstallation,
          ...(evidence.refusal.category === 'gateway-static' && { gatewayReview: evidence.refusal.gatewayReview }) };
      }
      if (recovering) {
        const [runId, proof, ...other] = (options.retryPreflight ?? options.retryCapacity).split('/');
        if (!runId || !proof || other.length) throw Error('Expected the failed run ID and its recovery digest or capacity step');
        const successor = await renewIssuer(profile, builder, pipelines, state, options.retryPreflight !== undefined
          ? { runId, expectedDigest: proof } : { runId, step: proof });
        if (await head() !== commit) throw Error('The branch changed during issuer recovery');
        await save(successor);
        return { ...scope, nodeId, commit, state: 'queued', runId: state.runId, predecessor: runId };
      }
      const verifyCandidate = async receipt => {
        const next = receipt ?? await inspect(() => pinnedSource(projects, profile, state.target));
        if (next.digest !== state.target.prepared || next.release !== state.issued.release ||
            next.commit !== commit || next.manifestSha256 !== state.issued.manifestSha256 ||
            next.declarationsSha256 !== state.issued.declarationsSha256) throw Error('Recipient differs from issuer');
        return next;
      };
      if (dryRun) {
        const summary = { ...scope, nodeId, commit, serving: incumbent.commit, rollback: incumbent.release, transition: mode,
          state: state.target ? 'prepared' : state.issued ? 'issued' : state.runId ? 'building' : 'build-required' };
        if (!state.target || until) return summary;
        // The checkpoint alone says nothing about the live selector or
        // retained inventory. Obtain the same read-only admission as apply.
        const next = await verifyCandidate();
        const intent = await review(incumbent, next, commit);
        if (await head() !== commit || !isDeepStrictEqual(await read(file), state) ||
            !isDeepStrictEqual(requireServing(await observe(), incumbent, profile), running))
          throw Error('The source or serving generation changed during review');
        return { ...summary, release: next.release, review: intent.review, stop: intent.stop,
          rollback: intent.fallback.release, ...(intent.preservation && { preservation: intent.preservation }) };
      }
      // Only a preparation watcher may renew a terminal physical refusal.
      // Keep the checkpoint intact while either disk is short. After saving,
      // re-read HEAD and the serving generation before any new dispatch.
      if (options.watch && until === 'prepare' && state.runId && state.pipelineId && !state.issued && !state.target &&
          !state.capacityPredecessor && !state.preflightPredecessor && !state.resumeDigest) {
        const runId = state.runId, step = 'prepare-external-workspace';
        const run = await pipelines.getRunStatus({ runId });
        if (run?.status === 'failed' && isDeepStrictEqual(run.recovery?.blocked, [step])) {
          const successor = await renewIssuer(profile, builder, pipelines, state, { runId, step });
          if (successor.capacityPredecessor.phase !== 'physical-capacity')
            throw Error('A preparation watcher requires a confirmed physical reserve refusal');
          signal?.throwIfAborted();
          if (await head() !== commit) continue;
          await save(successor);
          progress({ phase: 'capacity-restored', predecessor: runId, runId: state.runId, commit });
          continue;
        }
      }
      let next, intent, moved = false;
      const stale = async () => (moved ||= await head() !== commit);
      const pipeline = Pipeline.create('stack-update');
      const started = new Map();
      pipeline.step('issue', { run: async () => {
        await verifyPolicy();
        const issued = state.issued ?? await issue(profile, builder, pipelines, state, save, progress, incumbent);
        if (issued.commit !== commit || issued.sdk !== builder.sdk || issued.role !== 'candidate')
          throw Error('Issuer returned an unexpected source');
        if (!state.issued) await save({ issued });
      } });
      if (until !== 'build') {
        pipeline.step('deliver', { dependsOn: ['issue'], run: async () => {
          if (await stale()) return;
          if (!state.target) {
            await verifyPolicy();
            const publication = await stage(profile, state.issued, destination, {
              projects, files, resume: true, ...(stageDirectGateway && { stageDirectGateway }),
              ...(options.stageGatewayLua && { stageGatewayLua: true }), ...retry,
              onVerified: receipt => { next = receipt; },
            }, progress);
            const { attemptId, fileTransferId, stageGatewayLua } = publication;
            if ((options.stageGatewayLua && stageGatewayLua !== true) ||
                (stageGatewayLua !== undefined && (stageGatewayLua !== true || !uuid(attemptId) || !uuid(fileTransferId))))
              throw Error('Missing gateway Lua preparation proof');
            await save({ target: { release: state.issued.release, prepared: publication.digest,
              ...(stageGatewayLua && { luaPreparation: { attemptId, fileTransferId } }) } });
          }
          if (options.stageGatewayLua && !state.target.luaPreparation)
            throw Error('This publication was already prepared without gateway Lua staging');
          next = await verifyCandidate(next);
        } });
      }
      if (!until) {
        pipeline.step('admit', { dependsOn: ['deliver'], run: async () => {
          if (await stale()) return;
          requireServing(await observe(), incumbent, profile);
          intent = await review(incumbent, next, commit);
        } });
      }
      const built = await pipeline.run({ commit }, { signal, onEvent(event) {
        if (event.type === 'step-start') {
          started.set(event.step, performance.now());
          progress({ phase: event.step, commit });
        }
        if (event.type === 'step-complete') progress({ phase: 'step-complete', commit, step: event.step,
          success: event.result.success, durationMs: Math.round(performance.now() - started.get(event.step)) });
      } });
      signal?.throwIfAborted();
      if (!built.success) {
        if (await stale()) continue;
        throw Error('Stack update stopped before activation: ' + built.steps.filter(step => step.error).map(s => s.error).join('\n'));
      }
      if (await stale()) continue;
      // A checkpoint holds evidence, never switch authority. The normal command
      // reopens both preparations and obtains a fresh, two-way review.
      if (until) {
        const { release, manifestSha256 } = state.issued;
        return { ...scope, nodeId, commit, release, manifestSha256, serving: incumbent.commit,
          ...(state.runId && { runId: state.runId }),
          ...(until === 'build' ? { state: 'issued' } : { state: 'prepared', prepared: next.digest }) };
      }
      if (!intent) throw Error('Missing release deployment admission');
      await verifyPolicy();
      const serving = { release: incumbent.release, manifestSha256: incumbent.manifestSha256,
        runtimeScope: current.runtimeScope, running };
      const entry = { state: 'deploying', pin, commit, intent, serving };
      await saveEvidence(active, entry);
      const response = await resume(entry, next);
      // A published request has one target. Once confirmed, a later change
      // to the advertised branch cannot change the outcome of that request.
      if (response && (published || response.commit === await head())) return response;
    }
  };
  return dryRun ? execute() : withKernelFileLock(active + '.lock', execute);
}

export async function stackAuto(file, values) {
  checkGatewayStaging(values);
  if (values.watch && values.dryRun) throw Error('Choose either observation or automatic updates');
  if (values.watch && (values.retryPreflight !== undefined || values.retryCapacity !== undefined))
    throw Error('Issuer recovery is a one-shot request');
  const signal = getExecutionSignal();
  const { createDaemonClient } = await import('../../apps/omnitron/dist/daemon/daemon-client.js');
  const progress = event => console.error(JSON.stringify(event));
  let last;
  do {
    const policy = values.watch
      ? await waitForAutomationInputs(() => loadAutomation(file), progress, signal)
      : await loadAutomation(file);
    if (values.watch && policy.builder.publishedSource !== undefined)
      throw Error('A published source cannot be watched');
    const commit = await gitFor(policy.profile)('rev-parse', '--verify', 'refs/heads/' + policy.profile.publication.branch);
    if (commit !== last) {
      const client = createDaemonClient(undefined, 60 * 60_000);
      try {
        const service = name => readDeployment(() => client.service(name), { progress, signal });
        const projects = await service('OmnitronProject');
        const pipelines = await service('OmnitronPipelines');
        const files = values.until === 'build' || values.dryRun ? undefined : await service('OmnitronFiles');
        const response = await updateBranch(policy, { projects, pipelines, files }, {
          policyFile: file, watch: values.watch, dryRun: values.dryRun, until: values.until, transition: values.transition,
          stageDirectGateway: values.stageDirectGateway, stageGatewayLua: values.stageGatewayLua,
          retryCapacity: values.retryCapacity, retryPreflight: values.retryPreflight, progress,
          reviewInstallation: values.reviewInstallation, retryInstallation: values.retryInstallation,
        });
        console.log(JSON.stringify(response));
        last = response.commit;
      } catch (error) {
        signal?.throwIfAborted();
        if (!values.watch) throw error;
        progress({ phase: 'blocked', commit, message: error.message });
      } finally { await client.disconnect(); }
    }
    if (values.watch) await sleep(30_000, undefined, { signal });
  } while (values.watch);
}
