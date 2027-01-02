import { createHash } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { withKernelFileLock } from '@xec-sh/ops/utils/file-lock';
import { releaseCommand } from '@xec-sh/ops/release';
import { physicalCache } from './local-runtime-cleanup.js';
import { locateQualifiedLocalRuntime } from './qualification.mjs';
import { developmentCacheDirectory } from '../apps/omnitron/bin/sdk-transition.js';
import { consumerCommit, sameConsumerFormat } from '../apps/omnitron/bin/sdk-git.js';
import { sourceRenewalBase } from '../apps/omnitron/bin/source-renewal.js';
import { saveEvidence } from './evidence.js';
import { controllerEnvironment } from './controller-cli.js';
import { readCommandResult } from '../apps/omnitron/src/shared/command-result.ts';
import path from 'node:path';

const sha = value => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);
const hash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const digest = plan => createHash('sha256').update(JSON.stringify(plan)).digest('hex');
const same = (a, b, field, explain) => {
  if (!isDeepStrictEqual(a, b)) {
    const reason = explain?.();
    throw Error('Automatic review stopped at ' + field + '. Review the new local-sync plan.' +
      (reason ? ' ' + reason + '. Inspect it manually with xec update local-sync --status.' : ''));
  }
};

// Explain a failed comparison without printing private paths, receipt values
// or worker IDs. Public project/stack names may differ from runtime handles.
function scopeChange(field, old, next) {
  for (const stack of old.stacks) {
    if (![stack.project, stack.stack].every(name => typeof name === 'string' && /^[\w.-]{1,128}$/.test(name))) continue;
    const peer = next.stacks.find(item => item.project === stack.project && item.stack === stack.stack);
    if (!peer) continue;
    const label = stack.project + '/' + stack.stack;
    if (field === 'stacks' && stack.registrySdk && peer.registrySdk &&
        !isDeepStrictEqual(stack.registrySdk.scopedReview, peer.registrySdk.scopedReview))
      return label + ' has a different registry SDK launch approval (scopedReview)';
    if (field === 'watches') {
      const handles = new Set([...stack.handles, ...peer.handles]);
      const watches = scope => scope.watches.filter(watch => handles.has(watch?.name));
      if (!isDeepStrictEqual(watches(old), watches(next))) return label + ' has a different source watch registration';
    }
  }
}

const operationId = value => typeof value === 'string' &&
  /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(value);
const absolute = value => typeof value === 'string' && path.isAbsolute(value) && path.resolve(value) === value;

// Native prepare and admission re-attest the current Git checkout and retained
// stop. They may advance after a project migration on the same SDK install.
// Keep the complete installation identity, including both sides of an alias.
function registryIdentity(stack) {
  const sdk = stack.registrySdk;
  if (sdk === undefined) return undefined;
  if (sdk?.protocol !== 1 || stack.savedSelection.kind !== 'unreported' ||
      ![sdk.registeredPath, sdk.root, stack.path].every(absolute) ||
      ![sdk.registeredPath, sdk.root].some(base => stack.path === base || stack.path.startsWith(base + path.sep)) ||
      ![sdk.transition, sdk.stop].every(operationId) || !sameConsumerFormat(sdk.revision, sdk.tree) || !sha(sdk.framework) ||
      ![sdk.review, sdk.attemptSha256, sdk.lock, sdk.inputs, sdk.release].every(hash) ||
      !Number.isSafeInteger(sdk.imports) || sdk.imports <= 0)
    throw Error('Automatic sync requires a complete registry SDK attestation for the registered project');
  const { revision, tree, stop, ...identity } = sdk;
  return identity;
}

// The native updater owns every admission check, installation and rollback.
// This layer can only narrow the scope of a previously accepted dev restart.
function scope(plan, accepted) {
  if (plan?.protocol !== 1 || plan.before?.scope !== 'user' || !plan.consolePublication ||
      plan.stackAdmissionProtocol !== 1 || plan.infrastructure?.coldStackAdmissionProtocol !== 1 ||
      plan.infrastructure.runtimeRestartProtocol !== 1 ||
      !hash(plan.configuration?.sha256) || plan.configuration.basis !== 'retained-next-start' ||
      !hash(plan.infrastructure?.digest) || !Array.isArray(plan.watches) ||
      !plan.stacks?.length || plan.backupOperations?.length !== 0)
    throw Error('Expected a local user installation with Console, reviewed infrastructure and no backup operations');
  const { containers, database } = plan.infrastructure;
  if (!Array.isArray(containers) || containers.some(c => !c.name || !hash(c.id) || c.id === database) ||
      new Set(containers.map(c => c.name)).size !== containers.length ||
      new Set(containers.map(c => c.id)).size !== containers.length || (database !== null && !hash(database)))
    throw Error('Automatic sync requires a complete, unambiguous infrastructure inventory');
  const { address, port } = plan.consolePublication;
  return { instance: plan.instance, address, port, excluded: plan.excluded, watches: plan.watches,
    // Each owner's retained record includes its own PID inventory. Compare
    // the launch reviews here. Native apply revalidates the full private record.
    infrastructure: plan.infrastructure,
    stacks: plan.stacks.map((stack, index) => {
      // Cold admission always consumes the retained preserve review, even
      // when ordinary boots have no saved preservation policy. No migration
      // between these policies is authorized by an automatic review.
      const { infrastructureMode, infrastructureReview, savedSelection } = stack;
      const permitted = infrastructureMode === 'preserve' ? infrastructureReview === stack.startReview :
        infrastructureMode === 'reconcile' && infrastructureReview === null && stack.registrySdk === undefined;
      // The public inventory omits selectedRelease for a working tree. Only
      // the independent retained launch establishes its effective selection.
      if (!stack.enabled || stack.status !== 'running' || !isDeepStrictEqual(stack.selection, { kind: 'working-tree' }) ||
          !['working-tree', 'unreported'].some(kind => isDeepStrictEqual(savedSelection, { kind })) ||
          !permitted || stack.preservationRenewal || !hash(stack.startReview) || !stack.apps?.length ||
          stack.apps.some(a => a.release || !a.handleKey))
        throw Error('Automatic sync requires local working trees with verified preserve admission');
      const prior = accepted?.stacks[index];
      if (stack.sourceRenewals && (infrastructureMode !== 'preserve' ||
          (prior && prior.registrySdk?.stop !== stack.registrySdk?.stop)))
        throw Error('Source renewal requires the same retained preserve stop');
      const startReview = sourceRenewalBase(stack.sourceRenewals, stack.runtimeScope, stack.startReview, {
        stop: stack.registrySdk?.stop, ...(accepted && { ownerId: plan.before.ownerId,
          apps: stack.apps, accepted: prior?.sourceRenewals }) });
      return { project: stack.project, stack: stack.stack, location: stack.path, scope: stack.runtimeScope,
        infrastructureMode, infrastructureReview: infrastructureReview && startReview, savedSelection, registrySdk: registryIdentity(stack),
        startReview, handles: stack.apps.map(a => a.handleKey).sort() };
    }) };
}

export function acceptedDevelopment(receipt, expected) {
  const { plan, acceptance: accepted } = receipt ?? {};
  if (receipt?.phase !== 'accepted' || receipt.protocol !== 1 || !plan || digest(plan) !== receipt.digest ||
      !sha(plan.target?.commit) || !hash(plan.target.artifact) || !accepted?.ownerId ||
      (expected && receipt.digest !== expected)) throw Error('A confirmed local-sync receipt is required. Inspect local-sync --status.');
  if (![accepted.backend, accepted.owner, accepted.guardian, accepted.console?.artifact].every(id => id === plan.target.artifact) ||
      accepted.console.commit !== plan.target.commit || !hash(accepted.console.containerId))
    throw Error('The accepted roles and Console must belong to one verified build');
  same(accepted.watches, plan.watches, 'accepted watchers');
  same(accepted.stacks.length, plan.stacks.length, 'accepted stack count');
  for (const stack of plan.stacks) {
    const match = accepted.stacks.find(s => s.project === stack.project && s.stack === stack.stack);
    same(match?.selection, stack.selection, 'accepted release selection');
    same(match?.registrySdk, stack.registrySdk, 'accepted registry SDK');
    same(match.apps.map(a => a.handleKey).sort(), stack.apps.map(a => a.handleKey).sort(), 'accepted apps');
    if (match.apps.some(a => a.health !== 'healthy' || !a.generation || a.release))
      throw Error('A healthy dev generation is required for every application');
  }
  return receipt;
}

export function automaticReview(previous, prepared, revision) {
  return compareReview(previous, prepared, revision, []);
}

function compareReview(previous, prepared, revision, approvals) {
  const { plan, digest: id } = prepared ?? {};
  if (!plan || prepared.protocol !== 1 || digest(plan) !== id || !hash(plan.target?.artifact) ||
      !sha(revision) || plan.target.commit !== revision || prepared.phase || plan.target.artifact === previous.plan.target.artifact)
    throw Error('Expected a fresh local-sync plan for the clean source revision');
  if (plan.stacks.some(stack => stack.preservationRenewal ||
      stack.apps.some(a => a.status !== 'online' || !a.generation || a.health !== 'healthy')))
    throw Error('Review new infrastructure or unavailable applications before a restart');
  const { before } = plan;
  const { target } = previous.plan;
  if (![before.backend, before.owner, before.guardian, before.console].every(id => id === target.artifact) ||
      ![before.backendCommit, before.ownerCommit, before.consoleCommit].every(commit => commit === target.commit) ||
      before.ownerId !== previous.acceptance.ownerId || plan.consolePublication?.containerId !== previous.acceptance.console.containerId)
    throw Error('The running installation differs from the accepted return point');
  const old = scope(previous.plan), next = scope(plan, previous.plan);
  // Only substitute the independent approval digest in the comparison
  // projection. Launch, watches, alias and all other scope checks still apply.
  for (const { index, binding } of approvals) {
    const applications = stack => new Map(stack.apps.map(app => [app.handleKey, app.name]));
    same(plan.stacks[index]?.registrySdk, binding, 'independently approved registry SDK');
    same(applications(plan.stacks[index]), applications(previous.plan.stacks[index]), 'approved stack applications');
    old.stacks[index].registrySdk.scopedReview = binding.scopedReview;
  }
  for (const key of Object.keys(old)) same(next[key], old[key], key, () => scopeChange(key, old, next));
  for (const [index, stack] of plan.stacks.entries()) {
    const prior = previous.plan.stacks[index].registrySdk;
    // A checkout can advance during preparation. A retained scoped digest
    // cannot attest a different commit or a different preserve stop.
    if (prior?.scopedReview && prior.scopedReview.digest === stack.registrySdk.scopedReview?.digest)
      same(stack.registrySdk, prior, 'retained scopedReview binding');
    if (prior) same(prior.revision.length, stack.registrySdk.revision.length, 'registry SDK Git object format');
    if (prior && prior.revision === stack.registrySdk.revision) same(prior.tree, stack.registrySdk.tree, 'registry SDK Git tree');
  }
  return { digest: id, from: target.commit, to: revision, stacks: next.stacks.map(s =>
    ({ project: s.project, stack: s.stack, apps: s.handles.length })), containers: next.infrastructure.containers.length,
    watches: next.watches.length };
}

export function verifyAcceptedOwner({ execution }, ownerId) {
  if (execution?.phase !== 'active' || execution.owner?.id !== ownerId ||
      execution.connection?.status !== 'connected' || !Number.isFinite(execution.observedAgeMs) ||
      execution.observedAgeMs < 0 || execution.observedAgeMs > 5000)
    throw Error('Cannot verify a fresh snapshot of the accepted execution owner');
}

export async function verifyDevelopment(receipt, status, readConsole, fresh) {
  const { plan, acceptance } = acceptedDevelopment(receipt);
  const { execution } = status;
  verifyAcceptedOwner(status, acceptance.ownerId);
  const { address, port } = plan.consolePublication ?? {};
  if (!['127.0.0.1', '::1', 'localhost'].includes(address) || !Number.isInteger(port) || port < 1 || port > 65535)
    throw Error('Expected a local Console endpoint');
  const consoleBuild = await readConsole('http://' + (address === '::1' ? '[::1]' : address) + ':' + port + '/BUILD.json');
  for (const [role, build] of Object.entries({ cli: status.cli, backend: status.build, owner: execution.ownerBuild,
    guardian: execution.supervision?.guardianBuild, console: consoleBuild })) {
    if (build?.commit !== plan.target.commit || build.dirty !== false)
      throw Error('Running ' + role + ' differs from the accepted revision');
  }
  const apps = acceptance.stacks.flatMap(stack => stack.apps);
  same(status.apps.map(a => a.name).sort(), apps.map(a => a.handleKey).sort(), 'running application names');
  for (const app of apps) {
    const current = status.apps.find(a => a.name === app.handleKey);
    // Source watchers may legitimately replace an app between two invocations.
    if (current.status !== 'online' || !current.generation || (fresh && current.generation !== app.generation))
      throw Error('Cannot confirm the active generation of ' + app.handleKey);
  }
  return { commit: plan.target.commit, online: apps.length, ownerId: acceptance.ownerId };
}

export async function inspectDevelopment(sync, verify) {
  const { receipt, cleanup } = await sync({ status: true });
  const previous = acceptedDevelopment(receipt);
  const live = await verify(previous, false);
  return { state: 'verified', digest: previous.digest, live, ...(cleanup && { cleanup }) };
}

// Reuse only a prepared installation from this producer. The native apply
// still recomputes the entire plan under its lock. For a stable process it
// can retain reviewed health, so check live health before reusing a preview.
async function canReusePreparation({ prepared, runtime, receipt }, commit, { root, lookup, listStacks }) {
  const plan = prepared?.plan;
  if (plan?.target?.commit !== commit || plan.instance !== receipt.plan.instance ||
      !absolute(plan.instance) || !hash(plan.target.artifact) || prepared.digest !== digest(plan) ||
      runtime?.artifact !== plan.target.artifact || runtime.commit !== commit ||
      runtime.directory !== path.join(plan.instance, 'runtime/releases', runtime.artifact) ||
      runtime.platform !== process.platform || runtime.arch !== process.arch || runtime.nodeVersion !== process.version)
    return false;
  const saved = await lookup(commit);
  if (saved === null && root) {
    // A directly qualified build creates no development cache entry. Match
    // its independent producer proof to the fully inspected installed bytes.
    // Never execute the qualification directory or override a cache conflict.
    const qualified = await locateQualifiedLocalRuntime(root, commit, runtime);
    if (qualified?.sha256 !== runtime.artifact) return false;
  } else if (saved?.artifact !== runtime.artifact || saved.directory !== runtime.directory) return false;
  const groups = await listStacks();
  return plan.stacks.every(stack => {
    const projects = groups.filter(group => group.project === stack.project);
    if (projects.length !== 1) return false;
    const rows = projects[0].stacks.filter(row => row.name === stack.stack);
    if (rows.length !== 1 || rows[0].status !== 'running' || rows[0].apps.length !== stack.apps.length) return false;
    return stack.apps.every(app => {
      const live = rows[0].apps.filter(entry => entry.handleKey === app.handleKey);
      return live.length === 1 && live[0].generation === app.generation && live[0].pid === app.pid &&
        (app.pid === null || (Number.isSafeInteger(app.pid) && app.pid > 0)) &&
        live[0].status === 'online' && live[0].health === 'healthy';
    });
  });
}

class PendingWorktrees extends Error {
  constructor(labels) {
    super('Automatic update stopped before preparation. Check ' + labels);
    this.labels = labels;
  }
}

// The standalone check never treats a clean checkout as approval.
export async function checkConsumerWorktrees(stacks, run = releaseCommand, signal) {
  return inspectWorktrees(stacks, run, signal);
}

function checkoutGit(root, run, signal) {
  return args => run(root, 'git', ['--no-optional-locks', '--no-replace-objects',
    '-c', 'core.fsmonitor=false', ...args], { timeoutMs: 15_000, env: controllerEnvironment(), ...(signal && { signal }) });
}

const worktreeStatus = ['status', '--porcelain=v1', '--untracked-files=normal', '--ignore-submodules=none'];
const checkoutRevision = ['rev-parse', '--verify', 'HEAD^{commit}'];
const stackLabel = stack => [stack.project, stack.stack].every(name =>
  typeof name === 'string' && /^[\w][\w.-]{0,127}$/.test(name)) ? stack.project + '/' + stack.stack : undefined;

async function inspectWorktrees(stacks, run, signal, changed) {
  const results = new Map(), revisions = new Map(), blocked = [];
  changed?.clear();
  let uncertain = false;
  for (const [index, stack] of stacks.entries()) {
    signal?.throwIfAborted();
    const sdk = registryIdentity(stack);
    if (!sdk) continue;
    const { root, registeredPath } = sdk;
    const label = stackLabel(stack) ?? 'unnamed stack';
    try {
      if (await realpath(registeredPath) !== root) {
        uncertain = true;
        blocked.push(label + ' (registration changed)');
        continue;
      }
      const git = checkoutGit(root, run, signal);
      if (!results.has(root)) {
        const status = await git(worktreeStatus);
        results.set(root, Boolean(status.trim()));
      }
      if (results.get(root)) blocked.push(label + ' (uncommitted changes)');
      else if (sdk.scopedReview) {
        if (!revisions.has(root)) revisions.set(root, (await git(checkoutRevision)).trim());
        const revision = revisions.get(root);
        if (!sameConsumerFormat(revision, stack.registrySdk.revision)) throw Error('Unexpected consumer revision');
        if (revision !== stack.registrySdk.revision) {
          if (changed) {
            changed.set(index, revision);
            continue;
          }
          uncertain = true;
          blocked.push(label + ' (revision differs from accepted scopedReview. Inspect xec update local-sync --status and review the stack launch manually)');
        }
      }
    } catch {
      signal?.throwIfAborted();
      uncertain = true;
      blocked.push(label + ' (cannot verify checkout)');
    }
  }
  if (uncertain) throw Error('Automatic update stopped before preparation. Check ' + blocked.join(', '));
  if (blocked.length) throw new PendingWorktrees(blocked.join(', '));
}

async function checkRegistration(stack) {
  const { root, registeredPath } = stack.registrySdk;
  const base = [registeredPath, root].find(parent => stack.path === parent || stack.path.startsWith(parent + path.sep));
  if (!base || await realpath(registeredPath) !== root || await realpath(root) !== root ||
      await realpath(stack.path) !== path.join(root, path.relative(base, stack.path))) throw Error();
}

// A new stop under the accepted owner may already have an independent
// decision. The installed status reader reopens the original approval and
// the new one, checking live processes, Git, watches and both SDK checkouts.
// A preview or a candidate's own registrySdk cannot supply this evidence.
async function reviewedHandoffs({ root, run, signal }, previous, changed) {
  const approvals = [];
  for (const [index, revision] of changed) {
    signal?.throwIfAborted();
    const stack = previous.plan.stacks[index];
    const { scopedReview, ...prior } = stack.registrySdk;
    const label = stackLabel(stack);
    try {
      if (!label || !hash(scopedReview.digest) || !hash(stack.startReview) || stack.startReview !== stack.infrastructureReview ||
          !isDeepStrictEqual(scopedReview, { digest: scopedReview.digest, startReview: stack.startReview }) ||
          stack.sourceRenewals !== undefined || !operationId(previous.acceptance.ownerId))
        throw Error();
      await checkRegistration(stack);
      const git = checkoutGit(prior.root, run, signal);
      const { tree } = await consumerCommit(revision, git);
      const status = readCommandResult(await run(root, 'omnitron',
        ['--json', 'sdk', 'status', '--project-dir', prior.root, '--stack', stack.stack],
        { env: controllerEnvironment(), ...(signal && { signal }), timeoutMs: 30 * 60_000 }), 'sdk status');
      const { refresh, transition } = status;
      const proof = refresh?.evidence, stop = proof?.registrySdk?.stop, launch = transition?.launch;
      const expected = { ...prior, revision, tree, stop };
      const names = stack.apps.map(app => app.name).sort();
      if (status.mode !== 'registry' || status.projectCommit !== revision || status.frameworkCommit !== prior.framework ||
          status.verifiedImports !== prior.imports || status.release?.sha256 !== prior.release ||
          transition?.phase !== 'committed' || transition.id !== prior.transition || transition.review !== prior.review ||
          !operationId(launch?.stop) || launch.stop === stop || launch.stop === prior.stop ||
          !hash(launch.digest) || launch.digest === stack.startReview || !isDeepStrictEqual(launch.scope, stack.runtimeScope) ||
          !isDeepStrictEqual(launch.target, { project: stack.project, stack: stack.stack, workingTree: true, infrastructure: 'preserve' }) ||
          !names.length || names.some(name => typeof name !== 'string' || !name) || new Set(names).size !== names.length ||
          new Set(stack.apps.map(app => app.handleKey)).size !== names.length || !Array.isArray(refresh?.confirmed) ||
          !isDeepStrictEqual([...refresh.confirmed].sort(), names) ||
          !isDeepStrictEqual(refresh, { stack: label, confirmed: refresh.confirmed, inactive: [], unaffected: [], optedOut: [], evidence: proof }) ||
          !operationId(stop) || stop === prior.stop || !hash(proof.review) || proof.review === scopedReview.digest ||
          !Number.isSafeInteger(proof.epoch) || proof.epoch < 1 ||
          !isDeepStrictEqual(proof, { kind: 'stack-reattest', ownerId: previous.acceptance.ownerId, epoch: proof.epoch,
            registrySdk: expected, review: proof.review, updates: [previous.digest] })) throw Error();
      await checkRegistration(stack);
      if ((await git(worktreeStatus)).trim() || (await git(checkoutRevision)).trim() !== revision) throw Error();
      signal?.throwIfAborted();
      approvals.push({ index, epoch: proof.epoch, binding: { ...expected,
        scopedReview: { startReview: scopedReview.startReview, digest: proof.review } } });
    } catch {
      signal?.throwIfAborted();
      throw Error('Cannot confirm a new scopedReview for ' + (label ?? 'unnamed stack') +
        '. Inspect xec update local-sync --status and review the stack launch manually.');
    }
  }
  return approvals;
}

// Wait only before preparation. The local-auto lock serializes callers,
// without locking a consumer or the native controller. A clean Git status
// still requires the full native review before any dispatch.
async function awaitConsumers(options, previous, commit, initial) {
  const { checkConsumers, progress, signal, head, sync, sleep = delay } = options;
  if (!checkConsumers) return initial;
  const deadline = performance.now() + 10 * 60_000;
  let waiting;
  for (;;) {
    signal?.throwIfAborted();
    try {
      await checkConsumers(previous.plan.stacks);
      break;
    } catch (error) {
      if (!(error instanceof PendingWorktrees) || options.dryRun || options.expected !== commit) throw error;
      const remaining = deadline - performance.now();
      if (remaining <= 0) throw error;
      if (waiting !== error.labels) progress('Waiting for clean projects before preparation: ' + error.labels);
      waiting = error.labels;
      await sleep(Math.min(15_000, remaining), undefined, { signal });
      signal?.throwIfAborted();
      if (performance.now() >= deadline) throw error;
      same(await head(), commit, 'source revision');
    }
  }
  signal?.throwIfAborted();
  if (!waiting) return initial;
  const fresh = await sync({ status: true });
  acceptedDevelopment(fresh.receipt, previous.digest);
  same(fresh.receipt.acceptance, previous.acceptance, 'accepted installation');
  same(await head(), commit, 'source revision');
  await checkConsumers(previous.plan.stacks);
  signal?.throwIfAborted();
  progress('Projects clean. Rechecking the full development scope.');
  return fresh;
}

export async function synchronizeDevelopment(options) {
  const { head, ancestor, sync, progress, verify, dryRun = false, expected } = options;
  const commit = await head();
  if (!sha(commit) || (expected && commit !== expected)) throw Error('The requested local revision is no longer current');
  const initial = await sync({ status: true });
  const previous = acceptedDevelopment(initial.receipt);
  if (previous.plan.target.commit === commit) {
    const live = await verify(previous, false);
    same(await head(), commit, 'current source revision');
    return { state: 'current', commit, digest: previous.digest, live };
  }
  await ancestor(previous.plan.target.commit, commit);
  const changed = new Map();
  const checks = options.run ? { ...options, checkConsumers: stacks => inspectWorktrees(stacks, options.run, options.signal, changed) } : options;
  const state = await awaitConsumers(checks, previous, commit, initial);
  const approvals = await reviewedHandoffs(options, previous, changed);
  const reuse = !dryRun && expected === commit && await canReusePreparation(state, commit, options);
  if (reuse) progress('Reusing prepared local update ' + state.prepared.digest + '. Native apply will recheck it before admission.');
  const candidate = reuse ? state.prepared : await sync({});
  const review = compareReview(previous, candidate, commit, approvals);
  if (dryRun) same(await head(), commit, 'source revision');
  progress('Dev restart ' + JSON.stringify(review));
  if (dryRun) return { state: 'reviewed', ...review };
  // Only the two journal entries are needed here. local-sync --review opens
  // and verifies the installed bytes from the trusted checkout immediately
  // before invoking the candidate. Keep both full status observations.
  const latest = await sync({ status: true, journal: true });
  acceptedDevelopment(latest.receipt, previous.digest);
  same(latest.prepared?.digest, review.digest, 'prepared plan');
  same(digest(latest.prepared.plan), review.digest, 'prepared content');
  if (approvals.length) {
    same(latest.receipt, previous, 'accepted owner receipt');
    same(await reviewedHandoffs(options, previous, changed), approvals, 'registry SDK launch approvals');
  }
  same(await head(), commit, 'source revision');
  // Never replay an activation after a lost response. An exact accepted receipt
  // can complete the operation, all other phases require native inspection.
  let failure;
  try { await sync({ review: review.digest }); } catch (error) { failure = error; }
  const result = await sync({ status: true });
  if (failure && !(result.receipt?.digest === review.digest && result.receipt?.phase === 'accepted')) throw failure;
  const receipt = acceptedDevelopment(result.receipt, review.digest);
  same(receipt.plan.target.commit, commit, 'accepted revision');
  const live = await verify(receipt, true);
  const current = await head();
  const outcome = { state: commit === current ? 'accepted' : 'superseded', ...review, current, updatedAt: receipt.updatedAt, live };
  if (outcome.state === 'accepted' && options.afterAccepted)
    outcome.cleanup = await options.afterAccepted(receipt, review.digest, live);
  return outcome;
}

export async function localAuto(root, values, sync, { run = releaseCommand, onProgress = console.error, resolveLocalRuntime, afterAccepted, signal }) {
  const git = args => run(root, 'git', args, { timeoutMs: 30_000 });
  const head = async () => {
    if (await git(['branch', '--show-current']) !== 'main' ||
        await git(['rev-parse', '--absolute-git-dir']) !== path.join(root, '.git') ||
        (await git(['status', '--porcelain'])).trim())
      throw Error('Automatic sync needs a clean primary main checkout');
    return (await git(['rev-parse', '--verify', 'HEAD^{commit}'])).trim();
  };
  const verify = async (receipt, fresh) => {
    const status = await run(root, 'omnitron', ['--json', 'status'], { timeoutMs: 30_000, env: controllerEnvironment() });
    return verifyDevelopment(receipt, readCommandResult(status, 'status', 0), async url => {
      const reply = await fetch(url, { signal: AbortSignal.timeout(10_000), redirect: 'error', cache: 'no-store' });
      if (!reply.ok) throw Error('Console build check returned HTTP ' + reply.status);
      return reply.json();
    }, fresh);
  };
  if (values.status) return inspectDevelopment(sync, verify);
  if (!process.env.OMNITRON_DEV_CACHE) throw Error('Set OMNITRON_DEV_CACHE to the private development volume');
  const base = await physicalCache(developmentCacheDirectory(process.env.OMNITRON_DEV_CACHE), true);
  const file = path.join(base, 'last-local-auto.json');
  return withKernelFileLock(file + '.lock', async () => {
    const result = await synchronizeDevelopment({
      root, head, sync, verify, afterAccepted, progress: onProgress, dryRun: values.dryRun, expected: values.commit,
      signal, run,
      lookup: commit => resolveLocalRuntime(base, commit),
      ancestor: (old, commit) => git(['merge-base', '--is-ancestor', old, commit]),
      listStacks: async () => readCommandResult(await run(root, 'omnitron', ['--json', 'stack', 'list'],
        { timeoutMs: 30_000, env: controllerEnvironment() }), 'stack list', 0),
    });
    if (!values.dryRun) await saveEvidence(file, { ...result, observedAt: new Date().toISOString() });
    return result;
  }, 0);
}
