import { readFile, realpath } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import { isAbsolute } from 'node:path';
import { releaseCommand } from '@xec-sh/ops/release';
import { getExecutionSignal } from '@xec-sh/core';
import { saveEvidence } from '../evidence.js';
import { withKernelFileLock } from '@xec-sh/ops/utils/file-lock';
import { validLuaPair } from '../../apps/omnitron/src/infrastructure/gateway-lua-pair.ts';
import { validReleaseConsumer } from '../../apps/omnitron/src/shared/release-consumer.ts';

const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const sha = value => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);
const name = value => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,254}$/.test(value) &&
  !value.includes('..') && !value.endsWith('.') && !value.endsWith('.lock');
const keys = (value, allowed) => !!value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).every(key => allowed.includes(key));

export function stackProfile(value) {
  if (!keys(value, ['schema', 'project', 'stack', 'nodeId', 'repository', 'publication', 'console']) ||
      value.schema !== 1 || ![value.project, value.stack, value.nodeId].every(name) ||
      typeof value.repository !== 'string' || !isAbsolute(value.repository) ||
      !keys(value.publication, ['provider', 'remote', 'branch', 'prefix']) || value.publication.provider !== 'git' ||
      ![value.publication.remote, value.publication.branch, value.publication.prefix].every(name))
    throw Error('Expected an exact registered stack and Git publication profile');
  const console = new URL(value.console);
  if (!['https:', 'http:'].includes(console.protocol) || console.href !== console.origin + '/' ||
      (console.protocol === 'http:' && !['localhost', '127.0.0.1', '[::1]'].includes(console.hostname)))
    throw Error('Expected the HTTPS or loopback Console origin');
  return value;
}

export function gitFor(profile, run = releaseCommand) {
  return (...args) => run(profile.repository, 'git', ['--no-replace-objects', ...args], {
    signal: getExecutionSignal(), timeoutMs: 180000, env: { GIT_TERMINAL_PROMPT: '0' },
  });
}

// The tag contains only public identifiers within this project. The producer
// store, pin, operator account and paths never leave the controller.
function metadata(receipt) {
  const { project, release, commit, manifestSha256, declarationsSha256 } = receipt;
  if (!name(project) || !name(release) || !sha(commit) || !digest(manifestSha256) || !digest(declarationsSha256))
    throw Error('Invalid prepared release identity');
  return { schema: 1, project, release, commit, manifestSha256, declarationsSha256 };
}

export async function publishTag(profile, receipt, operation, run = releaseCommand) {
  const record = metadata(receipt);
  if (record.project !== profile.project || !['plan', 'finish', 'published'].includes(operation))
    throw Error('Invalid release operation or project');
  const git = gitFor(profile, run);
  const { remote, prefix, branch } = profile.publication;
  const tag = prefix + '/' + record.release, ref = 'refs/tags/' + tag;
  const message = 'Omnitron release v1\n\n' + JSON.stringify(record);
  const fetchUrl = await git('remote', 'get-url', '--all', remote);
  if (!fetchUrl || /[\r\n]/.test(fetchUrl) || fetchUrl !== await git('remote', 'get-url', '--push', '--all', remote))
    throw Error('The publication remote must have a single matching fetch and push destination');
  const readTag = async () => {
    const line = await git('ls-remote', '--refs', remote, ref);
    if (!line) return null;
    const oid = line.split('\t')[0];
    if (!sha(oid) || line !== oid + '\t' + ref) throw Error('Ambiguous remote release tag');
    // Read the remote object without changing checkout, branch, FETCH_HEAD or local tags.
    await git('fetch', '--no-tags', '--no-write-fetch-head', '--no-recurse-submodules', remote, ref);
    if (await git('cat-file', '-t', oid) !== 'tag') throw Error('Expected an annotated application release tag');
    const object = await git('cat-file', '-p', oid);
    if (!object.startsWith('object ' + record.commit + '\ntype commit\ntag ' + tag + '\ntagger ') ||
        object.slice(object.indexOf('\n\n') + 2) !== message) throw Error('Published release tag differs from the verified application archive');
    if (await git('ls-remote', '--refs', remote, ref) !== line) throw Error('Release tag changed during verification');
    return oid;
  };
  let object = await readTag();
  if (!object && operation === 'published') throw Error('Release is not published: ' + tag);
  if (!object) {
    const head = await git('rev-parse', '--verify', 'refs/heads/' + branch + '^{commit}');
    const tip = await git('ls-remote', '--refs', remote, 'refs/heads/' + branch);
    if (head !== record.commit || tip !== head + '\trefs/heads/' + branch)
      throw Error('Release commit must be the current local and remote release branch tip');
    if (operation === 'finish') {
      // Reuse a matching local tag after an interruption. Never force a ref.
      if (!await git('tag', '--list', tag)) await git('tag', '--no-sign', '-a', tag, '-m', message, record.commit);
      if (await git('rev-parse', ref + '^{commit}') !== record.commit ||
          await git('tag', '--list', '--format=%(contents)', tag) !== message) throw Error('Local release tag conflicts with the prepared archive');
      const oid = await git('rev-parse', ref);
      let failure;
      try { await git('-c', 'push.followTags=false', 'push', remote, oid + ':' + ref); }
      catch (error) { failure = error; }
      // A transport failure may have happened after the write.
      object = await readTag();
      if (!object) throw Error('Remote did not confirm the release tag. Retry the same publication', { cause: failure });
    }
  }
  return { ...record, tag, object, published: Boolean(object) };
}

export async function verifiedPreparation(service, profile, release, luaPreparation) {
  const { project, stack, nodeId } = profile;
  const scope = { project, stack };
  if (!name(release)) throw Error('Supply an exact application release ID');
  const registered = await service.getProject({ name: project });
  if (registered?.name !== project || await realpath(registered.path) !== await realpath(profile.repository))
    throw Error('Publication repository differs from the registered project');
  const attempts = await service.listRemoteReleasePreparations(scope);
  const matching = attempts.filter(a => a.project === project && a.stack === stack && a.nodeId === nodeId &&
    a.release === release && a.state === 'prepared' && digest(a.preparedDigest));
  const distinct = new Set(matching.map(a => a.preparedDigest));
  if (distinct.size !== 1) throw Error('Expected one verified source for this release and recipient');
  const attempt = matching.find(a => a.fileTransferId && (luaPreparation === undefined ||
    (a.stageGatewayLua === true && a.attemptId && a.attemptId === luaPreparation?.attemptId &&
      a.fileTransferId === luaPreparation.fileTransferId)) && a.producer?.gates?.length &&
    a.producer.gates.every(gate => gate.status === 'passed'));
  if (!attempt) throw Error('Release requires a confirmed Files transfer and all producer checks');
  const receipt = await service.checkRemoteReleaseSource({ ...scope, release, digest: attempt.preparedDigest });
  if (receipt?.protocol !== 1 || receipt.release !== release || receipt.project !== project ||
      receipt.stack !== stack || receipt.nodeId !== nodeId || receipt.digest !== attempt.preparedDigest ||
      receipt.manifestSha256 !== attempt.manifestSha256 || !sha(receipt.commit) ||
      !digest(receipt.manifestSha256) || !digest(receipt.declarationsSha256)) throw Error('Preparation changed on the controller');
  return { receipt, evidence: { gates: attempt.producer.gates.length, attempt: attempt.attemptId, transfer: attempt.fileTransferId } };
}

function recoveryInput(options) {
  const { recoveryRelease: release, recoveryRun: runId, recoveryProbe: probeCommit } = options;
  if ([release, runId, probeCommit].every(item => item === undefined)) return;
  if (!name(release) || !name(runId) || !sha(probeCommit)) throw Error('Supply the complete recovery release, run and probe commit');
  return { release, runId, probeCommit };
}

// A worker-only bootstrap or a pool has no single main PID. Accept that
// explicit null only through the recipient's observed, generation-bound
// process. An absent PID, changed handle or unknown placement is not proof.
export function matchesLaunchProcess(stack, app, observed) {
  if (!observed || typeof app.generation !== 'string' || !app.generation || observed.generation !== app.generation ||
      observed.name !== app.name || observed.pid !== app.pid) return false;
  if (app.pid !== null) return Number.isSafeInteger(app.pid) && app.pid > 0;
  const [placement] = stack.placements ?? [];
  if (stack.placements?.length !== 1 || !placement?.appsObserved || !placement.nodeKey ||
      placement.nodeKey !== stack.launchConfirmation?.node || !app.handleKey || observed.handle !== app.handleKey ||
      app.release?.launchId !== app.generation) return false;
  const entries = placement.apps?.filter(entry => entry.name === app.name);
  const process = entries?.[0]?.process;
  return entries?.length === 1 && entries[0].expected === true && process?.status === 'online' &&
    process.pid === null && process.name === app.handleKey && process.generation === app.generation &&
    process.release?.state === 'confirmed' && isDeepStrictEqual(process.release, app.release);
}

// Reused applications keep the original builder identity. Only a verified
// consumer receipt can associate that artifact with a different selection.
export function matchesLaunchRelease(app, release, manifestSha256) {
  const proof = app.release;
  if (proof?.state !== 'confirmed' || (proof.launchId !== undefined && proof.launchId !== app.generation)) return false;
  if (proof.consumer !== undefined && (!validReleaseConsumer(proof.consumer, app.name) ||
      proof.consumer.releaseId !== release || proof.consumer.manifestSha256 !== manifestSha256)) return false;
  if (proof.releaseId === release) return proof.manifestSha256 === manifestSha256;
  return !!proof.consumer && name(proof.releaseId) && digest(proof.manifestSha256) && digest(proof.artifactSha256) &&
    proof.launchId === app.generation && proof.basis === 'verified-launch' && Number.isFinite(Date.parse(proof.observedAt));
}

export function runningRelease(stack, publication, nodeId) {
  const { release, manifestSha256 } = publication;
  const receipt = stack.launchConfirmation;
  const correct = value => value?.id === release && value.manifestSha256 === manifestSha256;
  const apps = stack.apps.map(app => {
    const observed = receipt?.apps?.find(a => a.name === app.name && a.generation === app.generation);
    const verified = matchesLaunchProcess(stack, app, observed) && app.status === 'online' &&
      app.health === 'healthy' && matchesLaunchRelease(app, release, manifestSha256);
    return { name: app.name, generation: app.generation, pid: app.pid, health: app.health, verified };
  });
  const healthy = apps.filter(app => app.verified).length;
  const confirmed = correct(stack.selectedRelease) && correct(receipt) && receipt.nodeId === nodeId &&
    apps.length > 0 && healthy === apps.length && receipt.apps.length === apps.length &&
    new Set(apps.map(app => app.name)).size === apps.length && stack.infrastructure?.ready === true;
  return { confirmed, healthy, total: apps.length, apps };
}

export function recoveryRequest(profile, publication, current, stores, probeCommit, qaNodeId) {
  const { project, stack, nodeId } = profile;
  const { incumbent, candidate, recovery } = stores;
  if (!name(qaNodeId) || ['local', nodeId].includes(qaNodeId) || !sha(probeCommit)) throw Error('Select an isolated QA node and exact probe');
  if (current.launchConfirmation?.nodeId !== nodeId || current.selectedRelease?.id !== incumbent?.release ||
      current.selectedRelease?.manifestSha256 !== incumbent?.manifestSha256 || candidate?.role !== 'candidate' ||
      candidate.release !== publication.release || candidate.manifestSha256 !== publication.manifestSha256 ||
      candidate.commit !== publication.commit || candidate.declarationsSha256 !== publication.declarationsSha256 ||
      recovery?.role !== 'return' || new Set([candidate.release, incumbent.release, recovery.release]).size !== 3)
    throw Error('Issuer receipts do not match the selected, published and return releases');
  const issued = {};
  for (const [key, entry] of Object.entries({ incumbent, candidate, recovery })) {
    const { storeRoot, sourceRoot, manifestSha256 } = entry;
    if (!name(entry.release) || !sha(entry.commit) || !isAbsolute(storeRoot) || !isAbsolute(sourceRoot) || !digest(manifestSha256))
      throw Error('Incomplete issuer receipt for ' + key);
    issued[key] = { storeRoot, sourceRoot, manifestSha256 };
  }
  return { project, stack, release: candidate.release, recoveryRelease: recovery.release, probeCommit, qaNodeId, issued };
}

export async function planStackRecovery(file, options) {
  const read = async filename => JSON.parse(await readFile(filename, 'utf8'));
  const [profile, incumbent, candidate, recovery] = await Promise.all(
    [file, options.incumbent, options.candidate, options.recovery].map(read));
  stackProfile(profile);
  const { createDaemonClient } = await import('../../apps/omnitron/dist/daemon/daemon-client.js');
  const client = createDaemonClient(undefined, 300000);
  try {
    const service = await client.service('OmnitronProject');
    const { publication, deployments } = await stackOperation(service, profile, candidate.release, 'published');
    const current = await service.getStack({ project: profile.project, stack: profile.stack });
    const request = recoveryRequest(profile, publication, current, { incumbent, candidate, recovery }, options.probe, options.qaNode);
    const definition = await service.planRecoveryQualification(request);
    if (definition.steps?.length !== 1 || definition.steps[0].nodeId !== request.qaNodeId || definition.steps[0].retries !== 0 ||
        definition.steps[0].name !== 'qualify-recovery' || !/^recovery-qualification-[a-f0-9]{64}$/.test(definition.name))
      throw Error('Unexpected qualification definition');
    await withKernelFileLock(options.out + '.lock', async () => {
      const prior = await read(options.out).catch(error => { if (error.code !== 'ENOENT') throw error; });
      if (prior === undefined) await saveEvidence(options.out, definition);
      else if (JSON.stringify(prior) !== JSON.stringify(definition)) throw Error('Existing qualification definition differs');
    });
    console.log(JSON.stringify({ state: 'planned', name: definition.name, node: request.qaNodeId, release: candidate.release,
      recovery: recovery.release, probe: request.probeCommit, definition: options.out, deployments }, null, 2));
  } finally { await client.disconnect(); }
}

export const stackTransitions = Object.freeze(['preserve', 'seamless', 'reconcile']);

// The controller and existing journals encode a full stop by omitting
// infrastructure. Only an explicit reconcile request can choose that wire form.
export function stackTransition(mode = 'preserve') {
  if (!stackTransitions.includes(mode)) throw Error('Expected preserve, seamless or reconcile on activation only');
  return { mode, transition: mode === 'reconcile' ? undefined : mode };
}

const names = list => Array.isArray(list) && list.length > 0 && list.every(name => typeof name === 'string' && name.trim()) &&
  new Set(list).size === list.length;

export function preservationFor(plan, transition, cause) {
  const p = plan.preservation;
  if (!transition && !p) return {};
  if (!transition || !p || plan.postWriteRecovery || p.forward === p.rollback ||
      ![p.sourcePlacement, p.owner, p.inventory, p.infrastructure, p.forward, p.rollback].every(digest))
    throw Error('Missing or incompatible infrastructure preservation proof');
  // A keep-containers review still stops applications. Never reinterpret
  // its receipt as permission for a traffic switch.
  if (transition === 'seamless') {
    if (p.mode !== 'overlap' || p.direct !== undefined || p.gatewayLua !== undefined || p.continuity !== 'uninterrupted' || !digest(p.previousRoute) ||
        !digest(p.nextRoute) || p.previousRoute === p.nextRoute || !digest(p.workerFence) ||
        !Array.isArray(plan.stop.applications) || plan.stop.applications.length !== 0 ||
        !Array.isArray(plan.stop.containers) || plan.stop.containers.length !== 0)
      throw Error('Controller has not admitted overlapping generations. The serving release is unchanged');
  } else if (transition !== 'preserve' || p.mode !== 'applications-only' || p.continuity !== 'interrupted' ||
      !names(plan.stop.applications) || !names(plan.stop.retainedContainers) ||
      !Array.isArray(plan.stop.containers) || plan.stop.containers.length) {
    throw Error('Unexpected preservation mode');
  }
  const d = p.direct;
  const unchanged = cause?.refusal?.reason === 'gateway';
  // A negative configuration test can leave the original gateway serving.
  // This is only a return on the original stopped allocation, never a new deployment.
  if (unchanged || p.unchangedGateway !== undefined) {
    const original = cause?.plan;
    if (!unchanged || transition !== 'preserve' || cause.partial || cause.failure || !digest(original?.digest) ||
        p.unchangedGateway !== original.digest || plan.recoveryOf !== original.digest ||
        !cause.refusal.stopId || plan.reuseStopId !== cause.refusal.stopId ||
        d !== undefined || p.gatewayLua !== undefined || original.recoveryOf !== undefined || original.reuseStopId !== undefined)
      throw Error('Unexpected unchanged gateway return');
    const prior = preservationFor(original, transition).preservation;
    if (!prior.gatewayLua || prior.gatewayLua.previousInfrastructure !== p.infrastructure ||
        prior.owner !== p.owner || prior.inventory !== p.inventory || prior.forward !== p.rollback || prior.rollback !== p.forward)
      throw Error('The unchanged gateway differs from the reviewed owner, infrastructure or release pair');
  }
  if (d !== undefined && (!d || d.mode !== 'direct' || d.link !== 'current-' + plan.project + '-' + plan.stack ||
      ![d.previous, d.digest].every(id => typeof id === 'string' && /^[0-9a-f]{16}$/.test(id)) || d.previous === d.digest ||
      ![d.sourceGeneration, d.sourceTree, d.targetTree, d.previousInfrastructure].every(digest) ||
      d.sourceTree === d.targetTree || d.previousInfrastructure === p.infrastructure))
    throw Error('Missing or incompatible direct gateway pair');
  const lua = p.gatewayLua;
  if (lua !== undefined && (!validLuaPair(lua) || lua.infrastructure !== p.infrastructure ||
      (d !== undefined && d.previousInfrastructure !== lua.previousInfrastructure)))
    throw Error('Missing or incompatible gateway Lua pair');
  return { transition, preservation: p };
}

export async function admittedDeployment(service, profile, receipt, recovery, transition) {
  const { project, stack, nodeId } = profile, { release } = receipt;
  if (transition !== undefined && transition !== 'preserve' && transition !== 'seamless')
    throw Error('Unknown deployment transition');
  if (transition && recovery) throw Error('Preservation cannot run post-write recovery migrations');
  const input = { project, stack, release, ...(recovery && { recovery }), ...(transition && { infrastructure: transition }) };
  const admission = await service.checkRelease(input);
  const plan = admission.deployment;
  if (!admission.ok || !plan)
    throw Object.assign(Error('Deployment not admitted: ' + admission.because), { migrationHistory: admission.migrationHistory });
  if (plan.project !== project || plan.stack !== stack || plan.release !== release || plan.nodeId !== nodeId ||
      !digest(plan.digest) || plan.prepared !== receipt.digest || !digest(plan.rollback?.prepared) || !name(plan.rollback.release))
    throw Error('Deployment or rollback does not match the reviewed placement');
  if (recovery && (plan.rollback.release !== recovery.release || plan.postWriteRecovery?.runId !== recovery.runId ||
      plan.postWriteRecovery.probeCommit !== recovery.probeCommit)) throw Error('Recovery differs from the deployment review');
  const { dispatch } = admission;
  if (dispatch !== undefined && (admission.deploymentPhase !== undefined || dispatch?.protocol !== 1 ||
      dispatch.review !== plan.digest || !Number.isSafeInteger(dispatch.attempt) || dispatch.attempt < 0))
    throw Error('Invalid deployment dispatch admission');
  return { input, plan, phase: admission.deploymentPhase ?? 'planned', ...(dispatch && { dispatch }) };
}

export async function stackOperation(service, config, release, operation, options = {}, run = releaseCommand) {
  const profile = stackProfile(config);
  const { project, stack, nodeId } = profile;
  const scope = { project, stack };
  const update = operation === 'update';
  const review = options.review;
  const recovery = recoveryInput(options);
  if (!update && options.transition !== undefined) throw Error('A transition is only valid for an update');
  const { mode, transition } = update ? stackTransition(options.transition) : {};
  if (recovery && transition) throw Error('Post-write recovery requires --transition reconcile');
  if (review !== undefined && (!update || !digest(review))) throw Error('Invalid deployment review digest');
  const { receipt, evidence } = await verifiedPreparation(service, profile, release);
  if (options.expected && (receipt.digest !== options.expected.publication.digest ||
      evidence.transfer !== options.expected.publication.fileTransferId ||
      receipt.commit !== options.expected.receipt.commit || receipt.manifestSha256 !== options.expected.receipt.manifestSha256 ||
      receipt.declarationsSha256 !== options.expected.receipt.declarationsSha256))
    throw Error('Prepared release does not match the reviewed issuer intake');
  const publication = await publishTag(profile, receipt, update ? 'published' : operation, run);
  const url = new URL('/projects/' + project + '/deployments', profile.console);
  url.searchParams.set('stack', stack);
  const result = { publication, ...scope, nodeId, evidence, deployments: url.href };
  if (!update) return result;
  const current = await service.getStack(scope);
  const running = runningRelease(current, publication, nodeId);
  if (running.confirmed) return { ...result, running, state: 'confirmed' };
  if (current.selectedRelease?.id === release && current.deploymentOperation?.phase === 'confirmed')
    throw Error('The deployment ended but the current owner no longer confirms all healthy generations. Inspect ' + url.href);
  const { input, plan, phase } = await admittedDeployment(service, profile, receipt, recovery, transition);
  if (!digest(plan.stop?.digest) || plan.rollback.release === release)
    throw Error('Expected a verified stop and a distinct rollback release');
  preservationFor(plan, transition);
  if (review === undefined) return { ...result, transition: mode, state: phase, plan };
  if (review !== plan.digest) throw Error('Deployment review changed. Inspect the new plan before activation');
  options.progress?.({ release, review, phase, transition: mode, deployments: url.href });
  // The controller owns stop, selection, start, rollback admission and its journal.
  // Never synthesize a stop or replay individual shell commands after a timeout.
  await service.deployReviewedRelease({ ...input, review, ...(!transition && { observeRefusal: true }) });
  const after = runningRelease(await service.getStack(scope), publication, nodeId);
  if (!after.confirmed) throw Error('Controller has not confirmed all running generations. Inspect ' + url.href);
  return { ...result, transition: mode, state: 'confirmed', review, running: after };
}

export async function runStackProfile(file, release, operation, options) {
  const profile = stackProfile(JSON.parse(await readFile(file, 'utf8')));
  const { createDaemonClient } = await import('../../apps/omnitron/dist/daemon/daemon-client.js');
  const client = createDaemonClient(undefined, 60 * 60_000);
  try {
    const service = await client.service('OmnitronProject');
    const receipt = await stackOperation(service, profile, release, operation, {
      ...options, progress: event => console.error(JSON.stringify(event)),
    });
    console.log(JSON.stringify(receipt, null, 2));
  } finally { await client.disconnect(); }
}
