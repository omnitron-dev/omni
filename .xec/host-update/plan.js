import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { getExecutionSignal } from '@xec-sh/core';
import { releaseCommand, releaseTag } from '@xec-sh/ops/release';
import { readCommandResult } from '../../apps/omnitron/src/shared/command-result.ts';
import { baselineInput } from '../native-baseline.js';
import { saveEvidence } from '../evidence.js';
import { controllerEnvironment } from '../controller-cli.js';
import { githubQualification } from '../github-qualification.mjs';
import { retainNativeRuntime } from '../native-delivery.mjs';
import policy from '../release-policy.mjs';
import { publishedPlatform } from '../release/published.js';
import { certifiedHost, component, digest, inventory, uuid, verifyStage } from './inventory.js';
import { compareStackReviews } from './stack-reviews.js';
import { observedDispatch } from './observed-dispatch.js';
import { describePlan, operatorCoverage, requireOperatorCoverage, savePlanDescriptor } from './operator.js';
import { compareProjectReviews } from './project-reviews.js';

const positive = number => Number.isSafeInteger(number) && number > 0;
const planDigest = plan => createHash('sha256').update(JSON.stringify(plan)).digest('hex');
const revision = value => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);

async function evidence(file) {
  const stat = await fs.lstat(file);
  if (!stat.isFile() || stat.size > 1024 * 1024) throw Error('Expected a regular release receipt: ' + path.basename(file));
  return JSON.parse(await fs.readFile(file, 'utf8'));
}

async function native(directory) {
  const { schema, commit, previous, platform, arch, node, runtime, runId, attempt, archive, bytes } =
    await evidence(path.join(directory, 'NATIVE.json'));
  if (schema !== 1 || !revision(commit) || !revision(previous) || commit === previous ||
      platform !== 'linux' || !component(arch) || typeof node !== 'string' || !policy.qualification.nodes.includes(node.slice(1)) ||
      !node.startsWith('v') || !digest(runtime) || !digest(archive) || !positive(bytes) || !positive(runId) || !positive(attempt))
    throw Error('Invalid native qualification receipt');
  return { schema, commit, previous, platform, arch, node, runtime, runId, attempt, archive, bytes };
}

async function qualify(builds, node, signal) {
  for (const [directory, receipt] of builds) {
    signal?.throwIfAborted();
    const { commit, previous, runId, attempt } = receipt;
    await retainNativeRuntime({ directory, context: { commit, previous, node }, observeOnly: true, evidence: { id: runId, attempt } });
    if (!isDeepStrictEqual(await native(directory), receipt)) throw Error('The native receipt changed during verification');
  }
}

// Only read a previously requested native qualification. No dispatch, fetch,
// runtime import or remote installation belongs in a host readiness check.
async function verifyQualification(root, run, context, baseline, candidate, targetDir, intent, direct = false) {
  const file = path.join(path.dirname(targetDir),
    ['handoff', context.commit, context.previous, baseline.runtime, context.node].join('-') + '.json');
  let observed;
  const saved = await evidence(file).catch(async error => {
    if (error.code !== 'ENOENT') throw error;
    if (intent) {
      observed = await observedDispatch(root, run, context, baseline, candidate, intent);
      return observed;
    }
    throw Error('Missing handoff request. Use the runtime returned by xec update qualify for this baseline.');
  });
  if (intent && saved?.intent !== intent) throw Error('The retained handoff intent differs from the requested one');
  if (saved?.baseline !== context.previousQualification || saved.runId !== candidate.runId ||
      !uuid(saved.intent) || !revision(saved.workflowCommit)) throw Error('The qualification request names a different transition');
  // An explicit direct intent always pins the independent restore evidence.
  // A matching request that appeared after preflight cannot replace it.
  if (direct && intent && !observed) {
    observed = await observedDispatch(root, run, context, baseline, candidate, intent);
    if (observed.workflowCommit !== saved.workflowCommit) throw Error('The recorded handoff workflow revision differs');
  }
  const provider = githubQualification({ root, policy, run });
  const ci = await provider.ci({ ...context, name: 'Source CI' });
  const qualified = await provider.native(context, saved);
  if (qualified.id !== candidate.runId || qualified.attempt !== candidate.attempt)
    throw Error('The Linux qualification attempt changed. Recheck the retained runtime.');
  return { workflowCommit: qualified.workflowCommit, sourceRun: ci.id, sourceAttempt: ci.attempt,
    ...(intent && { intent }), ...(observed && { verifiedJob: observed.verifiedJob }) };
}

function transition(baseline, candidate) {
  const previousQualification = [baseline.runId, baseline.previous, baseline.runtime].join(':');
  const node = baseline.node.slice(1);
  baselineInput({ PREVIOUS: baseline.commit, CANDIDATE: candidate.commit, TARGET_NODE: node, PREVIOUS_QUALIFICATION: previousQualification });
  return { commit: candidate.commit, previous: baseline.commit, node, previousQualification, name: 'Native handoff' };
}

// Preserve the original A -> B CI binding after further backend handoffs.
function completedHandoff(status, stage, host, baseline, candidate) {
  const { ownerRuntime, ownerBuild, ownerVersion, supervision } = status.execution;
  if (ownerRuntime?.platform !== baseline.platform || ownerRuntime.arch !== baseline.arch ||
      ownerRuntime.node !== baseline.node || ownerBuild?.commit !== baseline.commit || ownerBuild.dirty !== false ||
      ownerVersion !== host.versions.owner || supervision.guardianBuild?.commit !== baseline.commit ||
      supervision.guardianBuild.dirty !== false || supervision.guardianVersion !== host.versions.guardian)
    throw Error('Independent owner and guardian stamps must match the retained Linux receiver');
  const context = transition(baseline, candidate);
  const a = baseline.runtime, b = candidate.runtime;
  // These are the expected hashes from Fleet and the rehashed CI archives.
  // Public role stamps alone cannot attest the native selection or unit files.
  const pair = {
    fleet: { id: stage.id, createdAt: stage.createdAt, updatedAt: stage.updatedAt },
    restore: { owner: a, guardian: a, backend: b },
    target: { owner: b, guardian: b, backend: b },
    selectionVerified: false,
    recoveryVerified: false,
  };
  return { host, context, pair };
}

export function receiverQualification(status, baseline, release) {
  const { node, previous, commit, runId, runtime } = baseline;
  const owner = status.execution?.ownerRuntime;
  if (baseline.schema !== 1 || baseline.platform !== 'linux' || baseline.platform !== owner?.platform ||
      owner.node !== node || owner.arch !== baseline.arch || !Number.isSafeInteger(runId) ||
      status.execution.phase !== 'active' || !status.nodeId || status.build?.commit !== commit ||
      status.build.dirty !== false || !['backend', 'owner', 'guardian'].every(key => {
        const role = status.roles?.[key];
        return role?.commit === commit && role.dirty === false && Number.isSafeInteger(role.pid) && role.pid > 0;
      })) throw Error('Native baseline does not describe the active receiver and its three roles');
  const previousQualification = [runId, previous, runtime].join(':');
  const version = node.slice(1);
  baselineInput({ PREVIOUS: commit, CANDIDATE: release.commit, TARGET_NODE: version, PREVIOUS_QUALIFICATION: previousQualification });
  return { commit: release.commit, previous: commit, node: version, previousQualification, name: 'Native handoff' };
}

// All three stamps can show the target after a lost response. That is a reason
// to inspect the previous operation, never proof of a completed activation.
function rejectObservedTarget(status, node, { version, commit }) {
  if (!version || status?.version !== version || !uuid(status.nodeId) ||
      (status.nodeId !== node && status.target !== node) || status.build?.commit !== commit ||
      status.build.dirty !== false || !['backend', 'owner', 'guardian'].every(name => {
        const role = status.roles?.[name];
        return role?.version === version && role.commit === commit && role.dirty === false;
      })) return;
  const error = Error('HOST_TARGET_OBSERVED: all three roles already report this candidate. Check the existing operation and service health before any further action.');
  error.code = 'HOST_TARGET_OBSERVED';
  throw error;
}

export async function qualificationSample(root, values, release, call) {
  const { node, baseline: file, ownerBaseline: ownerFile, backendRollout } = values;
  const chained = ownerFile !== undefined || backendRollout !== undefined;
  if (chained && (!uuid(backendRollout) || typeof ownerFile !== 'string' ||
      path.basename(ownerFile) !== 'NATIVE.json' || path.basename(file) !== 'NATIVE.json'))
    throw Error('Supply both --owner-baseline NATIVE.json and --backend-rollout for a previous backend handoff');
  const baseline = chained ? await native(path.dirname(path.resolve(root, file))) : await evidence(path.resolve(root, file));
  const status = await call(['remote', 'status', node]);
  rejectObservedTarget(status, node, release);
  if (!chained) {
    const context = receiverQualification(status, baseline, release);
    // update qualify compares both samples around CI. A new owner or a
    // restarted application can have the same commit and registered node ID.
    const host = inventory(status, node, baseline.commit);
    return { context, baseline, nodeId: host.nodeId, host };
  }
  const owner = await native(path.dirname(path.resolve(root, ownerFile)));
  if (baseline.previous !== owner.commit || owner.commit === release.commit || baseline.commit === release.commit ||
      owner.node !== baseline.node || owner.arch !== baseline.arch || owner.runtime === baseline.runtime ||
      owner.runId === baseline.runId) throw Error('Expected distinct owner, serving backend and next release in handoff order');
  const host = inventory(status, node, owner.commit, { version: status.version, commit: baseline.commit });
  const fleet = await call(['fleet', 'rollout', 'status', backendRollout]);
  verifyStage(fleet, backendRollout, host, owner, baseline, true);
  const { pair } = completedHandoff(status, fleet, host, owner, baseline);
  return { context: transition(baseline, release), baseline, nodeId: host.nodeId, host, owner, pair };
}

// Only the live deployment can consume this verification, once per stage and
// once per plan. A restarted command has to verify the complete inputs again.
const drafts = new WeakMap();

// Verify the full qualification *before* creating a stage. The later live
// plan still binds the exact stage, all previews and the receiver inventory.
export async function directInputs(p, { root, run, signal }) {
  const { baseline: file, runtime, targetCommit, version, managedRegistry, handoffIntent } = p;
  if (handoffIntent !== undefined && !uuid(handoffIntent)) throw Error('Expected the exact handoff intent UUID');
  releaseTag(version);
  if (path.basename(file) !== 'NATIVE.json' || path.basename(runtime) !== 'runtime' ||
      await fs.realpath(file) !== file || await fs.realpath(runtime) !== runtime)
    throw Error('Expected a physical native baseline and candidate runtime');
  const from = path.dirname(file), to = path.dirname(runtime);
  const baseline = await native(from), candidate = await native(to);
  if (candidate.commit !== targetCommit || candidate.previous !== baseline.commit ||
      baseline.arch !== 'x64' || candidate.arch !== baseline.arch || baseline.node !== candidate.node)
    throw Error('Native receipts do not describe the selected direct update');
  const publication = await publishedPlatform(root, version, { managedRegistry, run });
  if (candidate.commit !== publication.commit) throw Error('Unexpected direct release');
  const context = transition(baseline, candidate);
  const qualification = await verifyQualification(root, run, { ...context, publication, observeOnly: true, signal },
    baseline, candidate, to, handoffIntent, true);
  await qualify([[from, baseline], [to, candidate]], context.node, signal);
  const builds = [baseline, candidate];
  if (uuid(p.nodeId) && uuid(p.requestId)) {
    const inputs = { root, version, node: p.nodeId, rollout: p.requestId, managedRegistry, handoffIntent,
      baselineFile: file, target: runtime, baseline, candidate };
    drafts.set(builds, { inputs: structuredClone(inputs), publication, qualification });
  }
  return builds;
}

export async function stagePublication(builds, root, version, values) {
  const draft = drafts.get(builds);
  if (!draft || draft.staged) throw Error('Missing or consumed deployment preflight');
  draft.staged = true;
  const p = draft.inputs;
  if (root !== p.root || version !== p.version ||
      !isDeepStrictEqual(values, { node: [p.node], requestId: p.rollout, runtime: [p.target], managedRegistry: p.managedRegistry }) ||
      await fs.realpath(p.target) !== p.target || !isDeepStrictEqual(await native(path.dirname(p.target)), p.candidate))
    throw Error('Deployment preflight differs from the pending stage');
  return structuredClone(draft.publication);
}

export async function hostPlan(version, values, options = {}) {
  releaseTag(version);
  const root = options.root ?? process.cwd(), run = options.run ?? releaseCommand, signal = getExecutionSignal();
  const { node, scope, rollout, check, stack = [] } = values;
  const afterBackend = values.afterBackend === true;
  const { ownerBaseline: ownerFile, backendRollout, handoffIntent } = values;
  const chained = ownerFile !== undefined || backendRollout !== undefined;
  const completedChain = chained && afterBackend;
  const direct = values.direct === true;
  if (direct && (scope !== 'system' || afterBackend || chained))
    throw Error('A direct transition starts on one unmixed registered system pair');
  const operator = values.operatorDirectory !== undefined || values.operatorReview !== undefined;
  const draft = drafts.get(options.preflightBuilds);
  if (options.preflightBuilds !== undefined) {
    drafts.delete(options.preflightBuilds);
    if (!draft || !direct || !values.save || check !== undefined || !operator)
      throw Error('Expected a fresh deployment preflight for direct delivery');
  }
  if (operator && (!(completedChain || direct) || (!draft && !digest(check)) || !digest(values.operatorReview) ||
      typeof values.operatorDirectory !== 'string' || !path.isAbsolute(values.operatorDirectory)))
    throw Error('Supply an operator directory and digest only for a completed chain with --check');
  if (chained && (scope !== 'system' || !uuid(backendRollout) || backendRollout === rollout ||
      typeof ownerFile !== 'string' || path.basename(ownerFile) !== 'NATIVE.json'))
    throw Error('Use --owner-baseline and a distinct --backend-rollout together for a staged system update or completed handoff');
  if (handoffIntent !== undefined && (!chained && !direct || !uuid(handoffIntent)))
    throw Error('A handoff intent requires a direct or mixed system update and an exact UUID');
  const reviews = values.stackReview ?? [];
  const { projectReview = [], projectAcceptance = [], projectArchive = [], projectPins } = values;
  if (projectPins && (!direct || projectPins.length !== projectReview.length))
    throw Error('Pinned project inputs require the complete direct review');
  if (projectReview.length !== projectAcceptance.length || projectReview.length !== projectArchive.length ||
      projectReview.length && (!chained && !direct || !reviews.length))
    throw Error('Supply a matching project observation, acceptance and archive with the staged stack reviews');
  if (reviews.length && !afterBackend && !chained && !direct) throw Error('Stack reviews require --after-backend or --owner-baseline');
  if (afterBackend && scope !== 'system') throw Error('The completed backend review requires system scope');
  if (!component(node) || !['user', 'system'].includes(scope) || !uuid(rollout) ||
      (check !== undefined && !digest(check))) throw Error('Expected a registered Linux node, systemd scope and exact Fleet rollout ID');
  if (new Set(stack).size !== stack.length || stack.some(item => item.split('/').length !== 2 || !item.split('/').every(component)))
    throw Error('List distinct project/stack pairs as seen on the receiver');
  const baselineFile = path.resolve(root, values.baseline), target = path.resolve(root, values.runtime);
  if (path.basename(baselineFile) !== 'NATIVE.json' || path.basename(target) !== 'runtime' ||
      (await fs.realpath(target)) !== target) throw Error('Use the retained NATIVE.json and physical runtime returned by xec update qualify');
  const receiverDir = path.dirname(baselineFile), targetDir = path.dirname(target);
  const baseline = await native(receiverDir), candidate = await native(targetDir);
  if (draft && !isDeepStrictEqual(draft.inputs, {
    root, version, node, rollout, managedRegistry: values.managedRegistry, handoffIntent,
    baselineFile, target, baseline, candidate,
  })) throw Error('Deployment preflight differs from the current native inputs or request');
  const ownerDir = chained && path.dirname(path.resolve(root, ownerFile));
  const ownerBaseline = chained && await native(ownerDir);
  const operatorBuilds = direct ? { state: 'requires-direct-rehearsal', target: candidate.commit }
    : operatorCoverage(ownerBaseline, baseline, candidate);
  if (operator && !direct) requireOperatorCoverage(operatorBuilds);
  if (chained && (baseline.previous !== ownerBaseline.commit || ownerBaseline.commit === candidate.commit ||
      ownerBaseline.node !== baseline.node || ownerBaseline.arch !== baseline.arch ||
      [baseline.runtime, candidate.runtime].includes(ownerBaseline.runtime) ||
      new Set([ownerBaseline.runId, baseline.runId, candidate.runId]).size !== 3))
    throw Error('Expected three distinct qualified Linux builds in owner, backend and candidate order');
  if (candidate.previous !== baseline.commit || candidate.node !== baseline.node || candidate.arch !== baseline.arch ||
      candidate.runtime === baseline.runtime) throw Error('The candidate does not update this exact Linux baseline');
  const receipt = hash => path.join(root, '.release-artifacts', 'host-update', hash + '.json');
  const saved = check && await evidence(receipt(check));
  if (check && planDigest(saved) !== check) throw Error('Saved host plan digest differs');
  const read = async budget => {
    const call = async args => readCommandResult(await run(root, 'omnitron', ['--json', ...args],
      { signal, timeoutMs: budget(), env: controllerEnvironment() }), args.join(' '));
    const fleet = chained && await call(['fleet', 'rollout', 'status', backendRollout]);
    const stage = await call(['fleet', 'rollout', 'status', rollout]);
    const status = await call(['remote', 'status', node]);
    rejectObservedTarget(status, node, { version, commit: candidate.commit });
    const serving = afterBackend ? { version, commit: candidate.commit }
      : chained ? { version: status?.version, commit: baseline.commit } : undefined;
    return { status, node, previous: chained ? ownerBaseline.commit : baseline.commit, serving, receipts: { fleet, stage } };
  };
  const validate = ({ status, receipts: { fleet, stage } }, host) => {
    verifyStage(stage, rollout, host, baseline, candidate, afterBackend);
    if (afterBackend || chained) {
      if (chained) verifyStage(fleet, backendRollout, host, ownerBaseline, baseline, true);
      const observed = chained ? completedHandoff(status, fleet, host, ownerBaseline, baseline)
        : completedHandoff(status, stage, host, baseline, candidate);
      if (chained) {
        const { id, createdAt, updatedAt } = stage;
        if (stage.reason !== null || stage.targets[0].reason !== null ||
            !(Date.parse(createdAt) >= Date.parse(fleet.updatedAt) && Date.parse(updatedAt) >= Date.parse(createdAt)))
          throw Error('Expected an idle stage or handoff following the completed backend rollout');
        observed.backendContext = observed.context;
        observed.context = transition(baseline, candidate);
        const c = candidate.runtime;
        if (completedChain) {
          observed.pair.handoff = { id, createdAt, updatedAt };
          observed.pair.restore.backend = c;
        } else observed.pair.stage = { id, createdAt, updatedAt };
        observed.pair.target = { owner: c, guardian: c, backend: c };
      }
      return observed;
    }
    const context = receiverQualification(status, baseline, candidate);
    if (direct) {
      const { id, createdAt, updatedAt } = stage;
      if (stage.reason !== null || stage.targets[0].reason !== null || !(Date.parse(updatedAt) >= Date.parse(createdAt)) ||
          (!host.apps.length && (host.stacks.length || stack.length || projectReview.length || reviews.length !== 2)) ||
          baseline.arch !== 'x64' ||
          ['archive', 'runId'].some(key => baseline[key] === candidate[key]))
        throw Error('A direct replacement requires an idle qualified Linux stage and both previews for an empty system');
      const roles = runtime => ({ owner: runtime, guardian: runtime, backend: runtime });
      return { host, context, pair: { stage: { id, createdAt, updatedAt }, restore: roles(baseline.runtime),
        target: roles(candidate.runtime), selectionVerified: false, recoveryVerified: false } };
    }
    return { host, context };
  };
  // Bracket static preparation with live Fleet observations. Keep the original
  // observation separate so confirming it never rereads local project archives.
  const observed = await certifiedHost(read, validate, saved?.host, signal);
  const { host, context } = observed;
  const pair = observed.pair && { ...observed.pair };
  if (reviews.length) {
    const reports = [];
    for (const file of reviews) {
      signal?.throwIfAborted();
      reports.push(await evidence(path.resolve(root, file)));
    }
    pair.stackReviews = await compareStackReviews(host, pair, reports, baseline.runtime);
    if (projectReview.length) {
      const inputs = [];
      for (const [i, file] of projectReview.entries()) {
        signal?.throwIfAborted();
        inputs.push({ report: await evidence(path.resolve(root, file)), pin: projectPins?.[i],
          acceptance: projectAcceptance[i], archive: projectArchive[i] });
      }
      pair.projects = await compareProjectReviews(root, host, pair, inputs, signal);
    }
  }
  const unlisted = host.stacks.filter(name => !stack.includes(name));
  const absent = stack.filter(name => !host.stacks.includes(name)).sort();
  if ((unlisted.length || absent.length) && (values.save || check))
    throw Error('Stack scope changed. Unlisted: ' + (unlisted.join(', ') || 'none') + '. Absent: ' + (absent.join(', ') || 'none'));
  if (direct && (values.save || check) && (!pair.stackReviews || !pair.projects && host.apps.some(app => app.origin.state === 'unreported')))
    throw Error('Direct replacement needs both runtime reviews and complete application origins before saving');
  if (chained && host.stacks.length && !pair.stackReviews && (values.save || check))
    throw Error('Supply three runtime previews for every running stack before saving the mixed review');
  if (chained && (values.save || check) && !pair.projects && host.apps.some(app => app.origin.state === 'unreported'))
    throw Error('Every unreported application needs a whole-stack project review');
  const publication = draft?.publication ?? await publishedPlatform(root, version, { managedRegistry: values.managedRegistry, run });
  if (candidate.commit !== publication.commit) throw Error('Staged runtime differs from the published release');
  let prior;
  if (chained) {
    // After B -> C the receiver can no longer supply B's version. Read it
    // from the retained B installation, never from C or the current checkout.
    let backendVersion = host.version;
    if (completedChain) {
      const file = path.join(receiverDir, 'runtime/packages/0/package.json');
      const pkg = await evidence(file);
      if (await fs.realpath(file) !== file || pkg?.name !== '@omnitron-dev/omnitron' ||
          typeof pkg.version !== 'string' || pkg.version === version)
        throw Error('Expected a distinct intermediate platform package in the retained backend');
      releaseTag(pkg.version);
      backendVersion = pkg.version;
    }
    const backendPublication = await publishedPlatform(root, backendVersion, { managedRegistry: values.managedRegistry, run });
    if (backendPublication.commit !== baseline.commit) throw Error('Backend receipt differs from the published baseline');
    const backendQualification = await verifyQualification(root, run,
      { ...observed.backendContext, publication: backendPublication, observeOnly: true, signal },
      ownerBaseline, baseline, receiverDir);
    prior = { ownerBaseline, backendPublication, backendQualification };
  }
  const qualification = draft?.qualification ?? await verifyQualification(root, run,
    { ...context, publication, observeOnly: true, signal }, baseline, candidate, targetDir, handoffIntent, direct);
  // Standalone checks have no live preflight and must rehash both trees.
  if (!draft) {
    const builds = [[receiverDir, baseline], [targetDir, candidate]];
    if (chained) builds.unshift([ownerDir, ownerBaseline]);
    await qualify(builds, context.node, signal);
  }
  const confirm = async () => {
    if (!isDeepStrictEqual(await certifiedHost(read, validate, host, signal), observed))
      throw Error('Receiver roles, epoch or application inventory changed during qualification');
    signal?.throwIfAborted();
  };
  if (!operator) await confirm();
  const plan = { schema: direct ? 5 : completedChain ? 4 : chained ? 3 : pair ? 2 : 1, kind: 'linux-host-readiness', activationAuthorized: false, requestedScope: scope,
    rollout, publication, qualification, baseline, candidate, host, ...prior, ...(pair && { pair }) };
  const hash = planDigest(plan);
  if (check && (hash !== check || !isDeepStrictEqual(plan, saved))) throw Error('Host plan changed. Review a new dry run.');
  signal?.throwIfAborted();
  if (values.save) await saveEvidence(receipt(hash), plan);
  const mode = check || draft ? 'rechecked' : values.save ? 'saved' : 'dry-run';
  let delivery;
  if (operator) {
    // describePlan verifies the saved bytes, canonical encoding and digest.
    delivery = await describePlan(receipt(hash), { digest: hash, mode, plan }, values.operatorDirectory, values.operatorReview);
    await confirm();
    if (direct) operatorBuilds.state = 'matched';
    await savePlanDescriptor(path.join(root, '.release-artifacts', 'host-update', delivery.sha256 + '.plan.json'), delivery);
  }
  return { digest: hash, mode, plan, unlisted, absent, operatorBuilds, ...(delivery && { delivery }),
    unreported: host.apps.filter(app => app.origin.state === 'unreported').map(app => app.name),
    remaining: [...(pair ? ['Confirm the current and prior native selections, revision and sealed runtime of each process',
      direct ? 'Require an independently rehearsed return to all three baseline roles' : 'Rehearse restoring the original owner and guardian with the updated backend'] : []),
      'Verify native systemd scope, both service definitions and rollback bindings',
      'Review the complete owner stop inventory, backups, infrastructure and recovery of each stack',
      'Approve a maintenance window before any interruption'] };
}
