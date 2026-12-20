import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { getExecutionSignal } from '@xec-sh/core';
import { releaseCommand, releaseTag } from '@xec-sh/ops/release';
import { readCommandResult } from '../../apps/omnitron/src/shared/command-result.ts';
import { receiverQualification } from '../commands/update.js';
import { baselineInput } from '../native-baseline.js';
import { saveEvidence } from '../evidence.js';
import { controllerEnvironment } from '../controller-cli.js';
import { githubQualification } from '../github-qualification.mjs';
import { retainNativeRuntime } from '../native-delivery.mjs';
import policy from '../release-policy.mjs';
import { publishedPlatform } from '../release/published.js';
import { component, digest, inventory, uuid, verifyStage } from './inventory.js';
import { compareStackReviews } from './stack-reviews.js';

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

async function qualify(directory, receipt, context, run) {
  await retainNativeRuntime({ directory, context, observeOnly: true, evidence: run });
  if (!isDeepStrictEqual(await native(directory), receipt)) throw Error('The native receipt changed during verification');
}

// Only read a previously requested native qualification. No dispatch, fetch,
// runtime import or remote installation belongs in a host readiness check.
async function verifyQualification(root, run, context, baseline, candidate, receiverDir, targetDir) {
  const file = path.join(path.dirname(targetDir),
    ['handoff', context.commit, context.previous, baseline.runtime, context.node].join('-') + '.json');
  const saved = await evidence(file).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    throw Error('Missing handoff request. Use the runtime returned by xec update qualify for this baseline.');
  });
  if (saved?.baseline !== context.previousQualification || saved.runId !== candidate.runId ||
      !uuid(saved.intent) || !revision(saved.workflowCommit)) throw Error('The qualification request names a different transition');
  const provider = githubQualification({ root, policy, run });
  const ci = await provider.ci({ ...context, name: 'Source CI' });
  const qualified = await provider.native(context, saved);
  if (qualified.id !== candidate.runId || qualified.attempt !== candidate.attempt)
    throw Error('The Linux qualification attempt changed. Recheck the retained runtime.');
  await qualify(receiverDir, baseline, { commit: baseline.commit, previous: baseline.previous, node: context.node },
    { id: baseline.runId, attempt: baseline.attempt });
  await qualify(targetDir, candidate, context, qualified);
  return { workflowCommit: qualified.workflowCommit, sourceRun: ci.id, sourceAttempt: ci.attempt };
}

// Only a completed backend handoff is eligible for this inventory. Keep the
// original A -> B CI binding even though the daemon now reports build B.
function completedHandoff(status, stage, host, baseline, candidate) {
  const { ownerRuntime, ownerBuild, ownerVersion, supervision } = status.execution;
  if (ownerRuntime?.platform !== baseline.platform || ownerRuntime.arch !== baseline.arch ||
      ownerRuntime.node !== baseline.node || ownerBuild?.commit !== baseline.commit || ownerBuild.dirty !== false ||
      ownerVersion !== host.versions.owner || supervision.guardianBuild?.commit !== baseline.commit ||
      supervision.guardianBuild.dirty !== false || supervision.guardianVersion !== host.versions.guardian)
    throw Error('Independent owner and guardian stamps must match the retained Linux receiver');
  const previousQualification = [baseline.runId, baseline.previous, baseline.runtime].join(':');
  const node = baseline.node.slice(1);
  baselineInput({ PREVIOUS: baseline.commit, CANDIDATE: candidate.commit, TARGET_NODE: node, PREVIOUS_QUALIFICATION: previousQualification });
  const context = { commit: candidate.commit, previous: baseline.commit, node, previousQualification, name: 'Native handoff' };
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

export async function hostPlan(version, values, options = {}) {
  releaseTag(version);
  const root = options.root ?? process.cwd(), run = options.run ?? releaseCommand, signal = getExecutionSignal();
  const { node, scope, rollout, check, stack = [] } = values;
  const afterBackend = values.afterBackend === true;
  const reviews = values.stackReview ?? [];
  if (reviews.length && !afterBackend) throw Error('Stack reviews require --after-backend');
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
  if (candidate.previous !== baseline.commit || candidate.node !== baseline.node || candidate.arch !== baseline.arch ||
      candidate.runtime === baseline.runtime) throw Error('The candidate does not update this exact Linux baseline');
  const receipt = hash => path.join(root, '.release-artifacts', 'host-update', hash + '.json');
  const saved = check && await evidence(receipt(check));
  if (check && planDigest(saved) !== check) throw Error('Saved host plan digest differs');
  const call = async args => readCommandResult(await run(root, 'omnitron', ['--json', ...args],
    { signal, timeoutMs: 60_000, env: controllerEnvironment() }), args.join(' '));
  const observe = async () => {
    const stage = await call(['fleet', 'rollout', 'status', rollout]);
    const status = await call(['remote', 'status', node]);
    const host = inventory(status, node, baseline.commit, afterBackend ? { version, commit: candidate.commit } : undefined);
    verifyStage(stage, rollout, host, baseline, candidate, afterBackend);
    if (afterBackend) {
      const observed = completedHandoff(status, stage, host, baseline, candidate);
      if (reviews.length) {
        const reports = [];
        for (const file of reviews) {
          signal?.throwIfAborted();
          reports.push(await evidence(path.resolve(root, file)));
        }
        observed.pair.stackReviews = await compareStackReviews(host, observed.pair, reports);
      }
      return observed;
    }
    const context = receiverQualification(status, baseline, candidate);
    return { host, context };
  };
  const observed = await observe();
  const { host, context, pair } = observed;
  const unlisted = host.stacks.filter(name => !stack.includes(name));
  const absent = stack.filter(name => !host.stacks.includes(name)).sort();
  if ((unlisted.length || absent.length) && (values.save || check))
    throw Error('Stack scope changed. Unlisted: ' + (unlisted.join(', ') || 'none') + '. Absent: ' + (absent.join(', ') || 'none'));
  const publication = await publishedPlatform(root, version, { managedRegistry: values.managedRegistry, run });
  if (candidate.commit !== publication.commit) throw Error('Staged runtime differs from the published release');
  const qualification = await verifyQualification(root, run,
    { ...context, publication, observeOnly: true, signal }, baseline, candidate, receiverDir, targetDir);
  if (!isDeepStrictEqual(await observe(), observed))
    throw Error('Receiver roles, epoch or application inventory changed during qualification');
  const plan = { schema: pair ? 2 : 1, kind: 'linux-host-readiness', activationAuthorized: false, requestedScope: scope,
    rollout, publication, qualification, baseline, candidate, host, ...(pair && { pair }) };
  const hash = planDigest(plan);
  if (check && (hash !== check || !isDeepStrictEqual(plan, saved))) throw Error('Host plan changed. Review a new dry run.');
  signal?.throwIfAborted();
  if (values.save) await saveEvidence(receipt(hash), plan);
  return { digest: hash, mode: check ? 'rechecked' : values.save ? 'saved' : 'dry-run', plan, unlisted, absent,
    unreported: host.apps.filter(app => app.origin.state === 'unreported').map(app => app.name),
    remaining: [...(pair ? ['Confirm the current and prior native selections, revision and sealed runtime of each process',
      'Rehearse restoring the original owner and guardian with the updated backend'] : []),
      'Verify native systemd scope, both service definitions and rollback bindings',
      'Review the complete owner stop inventory, backups, infrastructure and recovery of each stack',
      'Approve a maintenance window before any interruption'] };
}
