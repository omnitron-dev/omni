import { observeApplicationChildren } from './system-pair-children.js';
import { fleetTransitionTiming } from '../shared/fleet-transition-timing.js';
import { observationFailure, type PairObservationStage } from '../shared/system-pair-observation.js';
import { pairCompilers } from '../shared/system-pair-compilers.js';
import { emptySystemPair } from '../shared/dto/runtime-update.js';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { compareProcessLifetimes, readProcessLifetime } from '@omnitron-dev/common/process-identity';
import { verifyRuntimeArtifact } from '../shared/runtime-artifact.js';
import type { StackStartReview, StackStopReview } from '../shared/dto/project.js';
import type {
  PreparedRuntimeUpdate, RuntimeUpdateAcceptance, RuntimeUpdateIdentity, RuntimeUpdateInfrastructure, RuntimeUpdatePlan,
  RuntimeUpdateReceipt, RuntimeUpdateRetiringIdentity, RuntimeUpdateStack, RuntimeUpdateStatusObservation, SystemPairProject,
} from '../shared/dto/runtime-update.js';
import { assertBackendMigrationsCompatible } from './backend-candidate.js';
import { sourceControllerJournalCheck } from './controller-journal-compatibility.js';
import { readManagedRuntime } from './managed-runtime.js';
import { assertCleanManagedShutdown } from './owner-reconciliation.js';
import { RuntimeObservationConflict, RuntimeObservationPending, RuntimeObservationUnconfirmed,
  observeRuntimeUntil, observeStartingController, withRuntimeObservation, type RuntimeObservation } from './runtime-observation.js';
import { readRuntimeUpdateReceipt, runRuntimeUpdate, runtimeUpdatePlanDigest, type RuntimeUpdateActions } from './runtime-update.js';
import { assertRetiringOwnerExited, assertRollbackStackScope, observeShutdownStatus, reviewRuntimeInfrastructure,
  withServingRollbackAdmission, type RuntimeUpdateCall } from './runtime-update-host.js';
import { assertSystemPairRestart, createSystemPairAdmission, validatePairRevision } from './system-pair-admission.js';
import { verifyPairPreservation } from './system-pair-handoff.js';
import { checkPairProjects } from './system-pair-projects.js';
import { assertNoSystemPairConsole, assertSystemPairStop, assertSystemPairAccount, assertSystemPairMembers,
  bindSystemPairProjects, observeCandidateFailure, observeSystemPair, reviewSystemPairStack, systemPairInventory, type CandidateFailure,
  systemPairCommit, withSystemPairControl } from './system-pair-update-observation.js';

type Direction = 'target' | 'previous';
type UnclaimedOwner = { pid: number; lifetime: string };

/** All native work stays with the independent operator. The service account has no systemctl mutation authority. */
export interface SystemPairOperator {
  attest(current: RuntimeUpdateIdentity): Promise<void>;
  stop(current: RuntimeUpdateIdentity): Promise<void>;
  stopped(current: RuntimeUpdateIdentity): Promise<boolean>;
  /** Only a natively proven, solitary target owner whose guardian was never started. */
  retireUnclaimed?(current: RuntimeUpdateIdentity): Promise<UnclaimedOwner | null>;
  start(plan: RuntimeUpdatePlan, direction: Direction): Promise<void>;
  validateRestore(plan: RuntimeUpdatePlan): Promise<void>;
}

export interface SystemPairUpdateOptions {
  operation: 'prepare' | 'apply' | 'recover' | 'reconcile';
  digest?: string;
  instance: string;
  target: string;
  previousBackend?: string;
  hostReview: string;
  residentReview: string;
  nativeReview: string;
  projects?: SystemPairProject[];
  classicParents?: string[];
  stackReviews: NonNullable<NonNullable<RuntimeUpdatePlan['systemPair']>['userStops']>;
  call: RuntimeUpdateCall;
  native: SystemPairOperator;
}

const sha = /^[a-f0-9]{64}$/;
const noConsole = async (): Promise<never> => { throw Error('Console allocation is not available to the system pair'); };

function serving(current: RuntimeUpdateRetiringIdentity): RuntimeUpdateIdentity {
  if (current.backendPid === null) throw Error('A native process without a confirmed controller cannot be retired');
  return current;
}

function sameIdentity(reviewed: RuntimeUpdateIdentity, current: RuntimeUpdateIdentity) {
  const roles = ['owner', 'ownerCommit', 'guardian', 'backend', 'backendCommit', 'scope', 'revision', 'ownerId',
    'ownerLifetime', 'ownerPid', 'guardianPid', 'backendPid'] as const;
  if (roles.some(field => reviewed[field] !== current[field]) || !isDeepStrictEqual(reviewed.processInventory, current.processInventory) ||
      !isDeepStrictEqual(reviewed.applicationChildren, current.applicationChildren) ||
      !isDeepStrictEqual(reviewed.ownerCompilers, current.ownerCompilers) ||
      !isDeepStrictEqual(reviewed.backendCompilers, current.backendCompilers) ||
      !isDeepStrictEqual(reviewed.retiredPids, current.retiredPids)) throw new RuntimeObservationConflict('The system pair or its inventory changed');
}

function requireReplacement(plan: RuntimeUpdatePlan, current: RuntimeUpdateIdentity, direction: Direction) {
  const target = direction === 'target';
  const { before } = plan;
  validatePairRevision(plan, current.revision, direction);
  if (current.scope !== before.scope || current.ownerId === before.ownerId || current.ownerLifetime === before.ownerLifetime ||
      current.owner !== (target ? plan.target.artifact : before.owner) || current.guardian !== (target ? plan.target.artifact : before.guardian) ||
      current.backend !== (target ? plan.target.artifact : before.backend) ||
      current.ownerCommit !== (target ? plan.target.commit : before.ownerCommit) ||
      current.backendCommit !== (target ? plan.target.commit : before.backendCommit) ||
      current.revision < before.revision || current.revision === before.revision && current.backend !== before.backend ||
      plan.configuration && current.revision !== before.revision)
    throw new RuntimeObservationConflict('Serving roles do not match the reviewed replacement');
}

/** A retained handoff keeps C selected on both boots. A direct replacement
 * uses a private launch on C and returns through the original selector on A. */
function actionsFor(options: SystemPairUpdateOptions, scope: 'system' | 'user' = 'system'): RuntimeUpdateActions {
  const { instance: home, target, hostReview, nativeReview, residentReview, native, call } = options;
  const releases = path.join(home, 'runtime/releases');
  const user = scope === 'user';
  const retained = user || options.previousBackend !== undefined;
  const userStops = user ? structuredClone(options.stackReviews) : undefined;
  let refused: CandidateFailure | undefined;
  let admitted: RuntimeUpdatePlan | undefined;
  const projects = options.projects && structuredClone(options.projects);
  const stops = new Map(options.stackReviews.map(review => [review.stack, { ...review }]));
  const emptySystem = stops.size === 0;
  if ((emptySystem && (retained || projects !== undefined || options.classicParents?.length)) ||
      stops.size !== options.stackReviews.length || options.stackReviews.some(review =>
    !sha.test(review.definitionSha256) || !sha.test(review.digest) || !Number.isSafeInteger(review.revision) || review.revision < 0))
    throw Error('Each affected stack requires a separate immutable stop review');
  const projectFor = (stack: RuntimeUpdateStack) => projects?.find(item => item.stack === stack.project + '/' + stack.stack);
  const observeStacks = async (status: RuntimeUpdateStatusObservation, invoke: RuntimeUpdateCall) => {
    const inventory = await systemPairInventory(status, invoke, user ? stops : undefined, emptySystem);
    if (inventory.targets.length !== stops.size || (emptySystem && inventory.excluded.length))
      throw Error('Different number of system pair stack reviews and local targets');
    return { targets: bindSystemPairProjects(inventory.targets, projects), excluded: inventory.excluded };
  };
  const bind = (plan: RuntimeUpdatePlan) => {
    const binding = plan.systemPair;
    if (plan.instance !== home || plan.before.scope !== scope || plan.target.artifact !== target ||
        !isDeepStrictEqual(binding?.userStops, userStops) || (user && (binding?.direct || binding?.forwardBoot)) ||
        binding?.hostReview !== hostReview || binding.nativeReview !== nativeReview || binding.residentReview !== residentReview ||
        !sha.test(binding.restartSha256) || !sha.test(binding.intentSha256) || !sha.test(plan.before.backend) ||
        (plan.before.backend === target) !== retained || (plan.configuration !== undefined) !== retained ||
        (plan.before.owner === plan.before.backend) !== (binding.direct === true) ||
        plan.consolePublication || plan.consoleReservation || plan.before.console || plan.before.consoleCommit ||
        plan.watches.length || plan.backupOperations.length ||
        (emptySystem ? !emptySystemPair(plan) : plan.stackAdmissionProtocol !== 1 || binding.emptySystem !== undefined) ||
        !isDeepStrictEqual(binding.projects, projects) || plan.stacks.length !== stops.size ||
        plan.stacks.some(stack => stack.preservationRenewal || stack.selection.kind !== (projectFor(stack) ? 'working-tree' : 'release')))
      throw Error('The receipt does not authorize this system pair operation');
  };
  const read = async (mode: 'prepare' | 'verify', invoke: RuntimeUpdateCall = call,
    stage?: (value: PairObservationStage) => void, retiring?: RuntimeUpdatePlan) => {
    stage?.('controller');
    let status = await observeStartingController(() => invoke<RuntimeUpdateStatusObservation>(['status']));
    if (retiring && status?.execution?.recovery?.status === 'pending') {
      // Include the first sample in the inventory fence. Only public status may repeat.
      let initial: RuntimeUpdateStatusObservation | undefined = status;
      status = await observeShutdownStatus(retiring, async observation => {
        const sample = initial ?? await invoke<RuntimeUpdateStatusObservation>(['status'], {
          timeoutMs: observation.remaining(), signal: observation.signal,
        });
        initial = undefined;
        const recovery = sample?.execution?.recovery;
        // Older controllers (.43) report only the reason. Never reinterpret a new code.
        if (recovery?.status === 'pending' && ('code' in recovery
          ? recovery.code !== 'execution-busy' : recovery.reason !== 'Execution mutations have not settled'))
          throw new RuntimeObservationUnconfirmed(recovery.reason || 'Unknown pending recovery observation');
        return sample;
      }, () => {}, 5_000, 250);
    }
    stage?.('processes');
    const current: RuntimeUpdateIdentity = await observeSystemPair(home, status, invoke, mode, scope);
    stage?.('children');
    const children = observeApplicationChildren(status.apps, options.classicParents ?? []);
    if (children.length) current.applicationChildren = children;
    if (emptySystem && (current.retiredPids.length !== 2 || pairCompilers(current).length || current.applicationChildren !== undefined))
      throw new RuntimeObservationConflict('Unexpected workers on a dedicated system');
    stage?.('attestation');
    await native.attest(current);
    return { current, status };
  };
  const reviewStop = async (stack: RuntimeUpdateStack, infrastructure: RuntimeUpdateInfrastructure,
    invoke: RuntimeUpdateCall, initial: boolean) => {
    const project = projectFor(stack);
    const source = stops.get(stack.project + '/' + stack.stack);
    if (!source || project && source.definitionSha256 !== project.definitionSha256)
      throw new RuntimeObservationConflict('The system pair has no stop review for this stack definition');
    const stop = await invoke<StackStopReview>(['stack', 'stop', stack.project, stack.stack, '--keep-infrastructure', '--dry-run']);
    assertSystemPairStop(stack, source.definitionSha256, infrastructure, stop);
    if (initial && (stop.digest !== source.digest || stop.targets[0]?.runtime?.revision !== source.revision))
      throw new RuntimeObservationConflict('The application stop review changed since host qualification');
  };
  const reviewStack = async (stack: RuntimeUpdateStack, infrastructure: RuntimeUpdateInfrastructure,
    invoke: RuntimeUpdateCall, initial: boolean) => {
    await reviewStop(stack, infrastructure, invoke, initial);
    const launch = await invoke<StackStartReview>(['stack', 'start', stack.project, stack.stack, '--infrastructure', 'preserve', '--dry-run']);
    return reviewSystemPairStack(stack, launch, infrastructure, projectFor(stack));
  };
  const cold = async (artifact: string, selected: string, invoke: RuntimeUpdateCall, directTarget: boolean) => {
    const preview = await reviewRuntimeInfrastructure(artifact, invoke, { requireLive: true });
    // A direct boot relocates installed releases using systemPair.restartSha256.
    // Older controllers only consume plan.configuration, which must stay unset
    // so the return still boots from the original registration on A.
    if (directTarget && preview.directPairRestartProtocol !== 1)
      throw Error('The target controller cannot consume the reviewed direct system pair restart configuration');
    if (preview.current !== selected || preview.infrastructure.coldStackAdmissionProtocol !== 1 ||
        preview.infrastructure.runtimeRestartProtocol !== 1 ||
        new Set(preview.infrastructure.containers.map(item => item.name)).size !== preview.infrastructure.containers.length)
      throw Error('Incomplete or ambiguous cold start review');
    return preview.infrastructure;
  };
  const verifyReturn = async (plan: RuntimeUpdatePlan) => {
    bind(plan);
    await assertSystemPairRestart(plan, scope);
    await checkPairProjects(plan);
    await sourceControllerJournalCheck(home, plan.before.backend)();
    await sourceControllerJournalCheck(home, target)();
    await native.validateRestore(plan);
  };
  const stopped = async (previous: RuntimeUpdateRetiringIdentity, unclaimed: UnclaimedOwner | null = null) => {
    const retiring = serving(previous);
    if (!await native.stopped(retiring)) {
      if (unclaimed) throw new RuntimeObservationUnconfirmed('The unclaimed owner has no confirmed native shutdown');
      return false;
    }
    const config = await readManagedRuntime(home);
    if (!config || config.scope !== scope) throw Error('Lost system pair supervision');
    assertRetiringOwnerExited(retiring, readProcessLifetime(retiring.ownerPid));
    for (const service of [...pairCompilers(retiring), ...(retiring.applicationChildren ?? [])]) {
      const { pid, lifetime } = service;
      const compiler = readProcessLifetime(pid);
      if (compiler.state !== 'dead' && (compiler.state !== 'alive' || compareProcessLifetimes(lifetime, compiler.identity) !== 'different'))
        throw new RuntimeObservationUnconfirmed('The reviewed loader service or application child has not verifiably exited');
    }
    if (unclaimed) {
      assertRetiringOwnerExited({ ownerPid: unclaimed.pid, ownerLifetime: unclaimed.lifetime }, readProcessLifetime(unclaimed.pid));
      await assertCleanManagedShutdown(config, unclaimed, [retiring.ownerPid, ...retiring.retiredPids]);
    } else if (!user) {
      // UserPairReceiver already checks the clean receipt with its original
      // user-manager group names, which disappear after native retirement.
      await assertCleanManagedShutdown(config, { pid: retiring.ownerPid, lifetime: retiring.ownerLifetime }, retiring.retiredPids);
    }
    return true;
  };
  const accept = async (plan: RuntimeUpdatePlan, direction: Direction, observation: RuntimeObservation,
    stage: (value: PairObservationStage) => void, checkHealth: (live: RuntimeUpdateIdentity, targets: RuntimeUpdateStack[]) => void
  ): Promise<{ current: RuntimeUpdateIdentity; acceptance: RuntimeUpdateAcceptance }> => {
    bind(plan);
    const invoke: RuntimeUpdateCall = args => call(args, { timeoutMs: observation.remaining(), signal: observation.signal });
    const { current, status } = await read('verify', invoke, stage);
    requireReplacement(plan, current, direction);
    stage('inventory');
    const inventory = await observeStacks(status, invoke);
    stage('membership');
    if (!isDeepStrictEqual(inventory.excluded, plan.excluded)) throw new RuntimeObservationConflict('Excluded stack membership changed');
    assertRollbackStackScope(plan, inventory);
    assertSystemPairMembers(current, inventory.targets);
    checkHealth(current, inventory.targets);
    const stacks: RuntimeUpdateAcceptance['stacks'] = [];
    for (const prior of plan.stacks) {
      const stack = inventory.targets.find(value => value.project === prior.project && value.stack === prior.stack);
      if (!stack || stack.infrastructureMode !== prior.infrastructureMode || stack.infrastructureReview !== prior.infrastructureReview)
        throw new RuntimeObservationConflict('Preservation policy changed during system pair update');
      if (stack.status === 'error' || stack.apps.some(app => app.status === 'crashed' || app.status === 'errored'))
        throw new RuntimeObservationConflict('A reviewed application failed on startup');
      if (stack.status !== 'running' || prior.apps.some(app => {
        const now = stack.apps.find(value => value.handleKey === app.handleKey);
        return !now || now.status !== 'online' || !now.generation || now.generation === app.generation || now.health !== 'healthy';
      })) throw new RuntimeObservationPending('applications', 'Waiting for healthy replacement generations');
      // For relocated releases the controller verifies the original declarations
      // and the actual installed payload in verifyRestart below. An ordinary
      // preview fingerprints the new absolute installation directory instead.
      if ((plan.configuration || (plan.systemPair?.direct && direction === 'target')) && prior.selection.kind === 'release') {
        stage('release-stop');
        await reviewStop(stack, plan.infrastructure, invoke, false);
      } else {
        stage('working-start');
        if ((await reviewStack(stack, plan.infrastructure, invoke, false)).startReview !== prior.startReview)
          throw new RuntimeObservationConflict('Release declarations or infrastructure changed on startup');
      }
      stacks.push({ project: stack.project, stack: stack.stack, selection: stack.selection,
        apps: stack.apps.map(({ handleKey, generation, health, release }) => ({ handleKey, generation, health, release })) });
    }
    if ((plan.before.applicationChildren?.length ?? 0) !== (current.applicationChildren?.length ?? 0))
      throw new RuntimeObservationPending('applications', 'Waiting for reviewed application children');
    stage('console');
    // The dedicated path also verifies the actual private watchConfig
    // before it can use a proven absence of the container runtime.
    if (!emptySystem) await assertNoSystemPairConsole(home);
    stage('infrastructure');
    const observed = await cold(current.backend, current.backend, invoke, direction === 'target' && plan.systemPair?.direct === true);
    if (!isDeepStrictEqual(observed, plan.infrastructure)) {
      if (options.operation !== 'reconcile' || direction !== 'target' || !options.previousBackend || !plan.configuration)
        throw new RuntimeObservationConflict('Retained infrastructure changed during replacement');
      stage('preservation');
      await verifyPairPreservation(plan, current, observed, options.previousBackend);
    }
    stage('control');
    await withSystemPairControl(home, current.backendPid, control =>
      createSystemPairAdmission(control, scope).verifyRestart(plan, runtimeUpdatePlanDigest(plan), direction, current, inventory.targets, stage));
    stage('projects');
    await checkPairProjects(plan);
    stage('final-identity');
    sameIdentity(current, (await read('verify', invoke)).current);
    const acceptance: RuntimeUpdateAcceptance = { backend: current.backend, owner: current.owner, guardian: current.guardian, ownerId: current.ownerId,
      console: { artifact: null, commit: null }, stacks, watches: [] };
    if (options.operation === 'reconcile') {
      stage('receipt');
      const receipt = await readRuntimeUpdateReceipt(path.join(home, 'runtime/local-updates'));
      if (!receipt || receipt.digest !== options.digest || receipt.digest !== runtimeUpdatePlanDigest(plan) ||
          (receipt.phase === 'accepted' && !isDeepStrictEqual(receipt.acceptance, acceptance)))
        throw new RuntimeObservationConflict('Serving evidence does not match the original system pair receipt');
    }
    return { current, acceptance };
  };

  return {
    async prepare(reviewed) {
      if (!emptySystem) await assertNoSystemPairConsole(home);
      const { current: before, status } = await read('prepare');
      const inventory = await observeStacks(status, call);
      assertSystemPairMembers(before, inventory.targets);
      if ((emptySystem && before.owner !== before.backend) || before.owner !== before.guardian || before.owner === target)
        throw Error('A distinct replacement of an active registered system pair is required');
      if ((before.backend === target) !== retained || (retained && !user && (!sha.test(options.previousBackend!) ||
          [before.owner, target].includes(options.previousBackend!))))
        throw Error('A retained transition requires the completed backend handoff and its distinct predecessor');
      for (const artifact of new Set([target, before.owner, before.backend, ...(options.previousBackend ? [options.previousBackend] : [])])) {
        const manifest = await verifyRuntimeArtifact(path.join(releases, artifact), artifact);
        if (manifest.platform !== 'linux' || manifest.arch !== process.arch) throw Error('The runtime does not match this Linux host');
      }
      const infrastructure = await cold(target, before.backend, call, before.owner === before.backend);
      if (!isDeepStrictEqual(infrastructure, await cold(before.backend, before.backend, call, false)))
        throw Error('Forward and reverse cold infrastructure differ');
      await assertBackendMigrationsCompatible(path.join(releases, target, 'packages/0/dist'),
        path.join(releases, before.backend, 'packages/0/dist'), infrastructure.schemaScope);
      const stacks: RuntimeUpdatePlan['stacks'] = [];
      for (const stack of inventory.targets) stacks.push(await reviewStack(stack, infrastructure, call, true));
      // Reading the definition inputs of a release can start persistent
      // compilers. Only a new, unsigned review may acquire those children. Bind the
      // independently attested processes before assembling the plan and repeat
      // the complete comparison after the private launch review.
      let baseline = before;
      if (options.operation === 'prepare' && !reviewed && !before.backendCompilers &&
          stacks.some(stack => stack.selection.kind === 'release')) {
        baseline = (await read('prepare')).current;
        sameIdentity(baseline.backendCompilers ? { ...before, backendCompilers: baseline.backendCompilers } : before, baseline);
        assertSystemPairMembers(baseline, inventory.targets);
      }
      const plan = await withSystemPairControl(home, before.backendPid, control => createSystemPairAdmission(control, scope).review({
        protocol: 1, ...(!emptySystem && { stackAdmissionProtocol: 1 as const }), backupOperations: [], instance: home,
        systemPair: { hostReview, nativeReview, residentReview, restartSha256: '', intentSha256: '',
          ...(userStops && { userStops }),
          ...(before.owner === before.backend && { direct: true as const }), ...(emptySystem && { emptySystem: true as const }),
          ...(projects && { projects }) },
        before: { ...baseline, console: null, consoleCommit: null }, target: { artifact: target, commit: systemPairCommit(home, target) },
        stacks, infrastructure, excluded: inventory.excluded, watches: [],
      }, reviewed));
      await verifyReturn(plan);
      const after = await read('prepare');
      sameIdentity(baseline, after.current);
      if (!isDeepStrictEqual(inventory, await observeStacks(after.status, call))) throw Error('Stack inventory changed during review');
      return plan;
    },
    prepareConsole: noConsole,
    retireConsole: noConsole,
    async admit(plan, digest) {
      bind(plan);
      await withSystemPairControl(home, plan.before.backendPid, async control => {
        const batch = createSystemPairAdmission(control, scope);
        await batch.admit(plan, digest);
        await batch.validateStop(plan, digest);
      });
      admitted = plan;
    },
    async releaseAdmission(plan, digest, requested) {
      bind(plan);
      await withSystemPairControl(home, plan.before.backendPid, control =>
        createSystemPairAdmission(control, scope).releaseAdmission(plan, digest, requested));
    },
    async validateStop(previous, forward, rollback) {
      const plan = forward ?? rollback;
      if (!plan || (forward && rollback)) throw Error('A single system pair direction is required');
      bind(plan);
      const retiring = forward === admitted ? forward : undefined;
      admitted = undefined; // A later isPreviousServing check must not wait on the old admission.
      const beforeStop = () => read('prepare', call, undefined, retiring);
      const { current, status } = await beforeStop();
      sameIdentity(serving(previous), current);
      if (rollback) requireReplacement(plan, current, 'target');
      else sameIdentity(plan.before, current);
      const observed = await observeStacks(status, call);
      if (!isDeepStrictEqual(observed.excluded, plan.excluded)) throw Error('Excluded stack membership changed before stop');
      assertRollbackStackScope(plan, observed);
      assertSystemPairMembers(current, observed.targets);
      if (rollback && refused && (!isDeepStrictEqual(current, refused.identity) ||
          !isDeepStrictEqual(observed.targets, refused.stacks)))
        throw new RuntimeObservationUnconfirmed('The failed replacement changed before rollback');
      if (forward) {
        for (const [index, stack] of observed.targets.entries()) {
          if (!isDeepStrictEqual(await reviewStack(stack, plan.infrastructure, call, true), plan.stacks[index]))
            throw Error('The release or current generation changed before retirement');
        }
      }
      if (emptySystem) {
        const { readRestartConfiguration } = await import('../project/runtime-restart.js');
        const original = await readRestartConfiguration(home, plan.systemPair!.restartSha256);
        await assertNoSystemPairConsole(home, original.watchConfig);
      } else await assertNoSystemPairConsole(home);
      for (const id of new Set([plan.before.backend, target])) {
        if (!isDeepStrictEqual(await cold(id, current.backend, call, !!forward?.systemPair?.direct && id === target), plan.infrastructure))
          throw Error('Infrastructure changed while preparing to retire the system pair');
      }
      await verifyReturn(plan);
      sameIdentity(current, (await beforeStop()).current);
    },
    async isPreviousServing(this: RuntimeUpdateActions, plan) {
      try {
        await this.validateStop(plan.before, plan);
        const reviewed = await withSystemPairControl(home, plan.before.backendPid, control => createSystemPairAdmission(control, scope).review(plan));
        return runtimeUpdatePlanDigest(reviewed) === runtimeUpdatePlanDigest(plan);
      } catch { return false; }
    },
    stop: previous => native.stop(serving(previous)),
    async assertStopped(previous) {
      if (!await stopped(previous)) throw new RuntimeObservationUnconfirmed('System services have not completed a clean shutdown');
    },
    async canRestore(previous) {
      if (!native.retireUnclaimed) return stopped(previous);
      const receipt = await readRuntimeUpdateReceipt(path.join(home, 'runtime/local-updates'));
      if (!receipt || receipt.digest !== options.digest) throw Error('The current system pair receipt changed during recovery');
      bind(receipt.plan);
      const phase = receipt.phaseEnteredAt;
      // Starting is persisted only after assertion of the original clean boundary.
      // A verified, serving or retiring candidate must take the regular admission path.
      if (!['starting', 'failed', 'recovery-required'].includes(receipt.phase) || !phase?.stopping || !phase.starting ||
          phase.verifying || phase.accepted || phase['stopping-candidate'] || phase.restoring ||
          receipt.acceptance || receipt.rollbackOwner || receipt.restoreAttempted || !isDeepStrictEqual(previous, receipt.plan.before))
        return stopped(previous);
      const prior = receipt.plan.before;
      assertRetiringOwnerExited(prior, readProcessLifetime(prior.ownerPid));
      const owner = await native.retireUnclaimed(prior);
      if (owner === null) return stopped(prior);
      if (!owner || !Number.isSafeInteger(owner.pid) || owner.pid < 1 || owner.pid === prior.ownerPid ||
          prior.retiredPids.includes(owner.pid) || typeof owner.lifetime !== 'string' ||
          owner.lifetime.slice(0, 36) !== prior.ownerLifetime.slice(0, 36) ||
          compareProcessLifetimes(prior.ownerLifetime, owner.lifetime) !== 'different' ||
          BigInt(owner.lifetime.slice(37)) <= BigInt(prior.ownerLifetime.slice(37)))
        throw new RuntimeObservationUnconfirmed('Invalid native identity for an unclaimed startup owner');
      return stopped(prior, owner);
    },
    validateRestore: verifyReturn,
    async captureForRollback(plan) {
      bind(plan);
      const { current } = await read('prepare');
      requireReplacement(plan, current, 'target');
      return current;
    },
    async withRollbackAdmission(plan, live, stop) {
      bind(plan);
      const current = serving(live);
      requireReplacement(plan, current, 'target');
      return withSystemPairControl(home, current.backendPid, async control =>
        withServingRollbackAdmission(control, (await control.status()).runtimeRollbackAdmissionProtocol,
          runtimeUpdatePlanDigest(plan), stop));
    },
    async start(destination, plan) {
      bind(plan);
      await assertSystemPairRestart(plan, scope);
      await checkPairProjects(plan);
      if (destination !== plan.target && destination !== plan.before) throw Error('Unreviewed system pair destination');
      await native.start(plan, destination === plan.target ? 'target' : 'previous');
    },
    async accept(plan, direction, inspectOnly) {
      const monitor = !inspectOnly && direction === 'target' && plan.systemPair?.direct && options.operation === 'apply';
      let failure: CandidateFailure | undefined;
      let healthy: Awaited<ReturnType<typeof accept>> | undefined;
      const verify = async (observation: RuntimeObservation) => {
        let stage: PairObservationStage = 'binding';
        const previous = failure;
        const prior = healthy;
        failure = undefined;
        healthy = undefined;
        try {
          const sample = await accept(plan, direction, observation, value => { stage = value; }, (identity, stacks) => {
            if (!monitor || (identity.applicationChildren?.length ?? 0) !== (plan.before.applicationChildren?.length ?? 0)) return;
            failure = observeCandidateFailure(plan.stacks, identity, stacks, performance.now(), previous);
            if (!failure) return;
            if (failure.readings < 3 || failure.last - failure.since < 30_000)
              throw new RuntimeObservationPending('applications', 'Checking replacement health on unchanged generations');
            observation.remaining();
            refused = failure;
            throw new RuntimeObservationConflict('Replacement generations remained unhealthy for at least 30 seconds');
          });
          // Keep the native rollback authority until two consecutive full observations
          // agree. The outer observer supplies the interval and the single deadline.
          if (!inspectOnly && (user || plan.systemPair?.direct)) {
            if (!prior) {
              healthy = structuredClone(sample);
              throw new RuntimeObservationPending('stability', 'Confirming healthy system pair and application generations');
            }
            try { sameIdentity(prior.current, sample.current); }
            catch (error) { throw new RuntimeObservationUnconfirmed('Serving identity changed during confirmation', error); }
            if (!isDeepStrictEqual(prior.acceptance, sample.acceptance))
              throw new RuntimeObservationUnconfirmed('Serving generations changed during confirmation');
          }
          return sample.acceptance;
        } catch (error) {
          if (error instanceof RuntimeObservationConflict || error instanceof RuntimeObservationPending ||
              error instanceof RuntimeObservationUnconfirmed) throw error;
          // Persist the bounded stage even if the worker exits before it can
          // reply. No RPC text or host inventory belongs in the receipt.
          throw new RuntimeObservationUnconfirmed(observationFailure(stage), error);
        }
      };
      const observe = inspectOnly ? withRuntimeObservation : observeRuntimeUntil;
      return observe(verify, fleetTransitionTiming.observation, 'System pair acceptance remains unconfirmed');
    },
  };
}

/** Kept separate from the privileged entry. A user worker can only hand
 * off the owner of an already selected backend, under the retained plan. */
export function userPairUpdateActions(options: SystemPairUpdateOptions): RuntimeUpdateActions {
  if (options.previousBackend || options.projects || options.classicParents || options.native.retireUnclaimed ||
      ![options.hostReview, options.nativeReview, options.residentReview, options.target].every(id => typeof id === 'string' && sha.test(id)))
    throw Error('Expected a retained user release transition');
  return actionsFor(options, 'user');
}

export async function runSystemPairUpdate(options: SystemPairUpdateOptions): Promise<PreparedRuntimeUpdate | RuntimeUpdateReceipt> {
  const { instance, operation, digest } = options;
  await assertSystemPairAccount(instance);
  if (![options.hostReview, options.nativeReview, options.residentReview, options.target].every(id => typeof id === 'string' && sha.test(id)))
    throw Error('Use the reviewed Linux service account, instance, target and three full review digests');
  return runRuntimeUpdate({ operation, directory: path.join(instance, 'runtime/local-updates'),
    ...(digest !== undefined && { digest }), actions: actionsFor(options) });
}

/** Re-read an accepted direct replacement. No stop, restart or recovery. */
export async function inspectDirectAcceptance(options: SystemPairUpdateOptions, receipt: RuntimeUpdateReceipt) {
  if (options.operation !== 'apply' || !receipt.plan.systemPair?.direct || receipt.phase !== 'accepted' ||
      options.digest !== receipt.digest || !isDeepStrictEqual(receipt.acceptance,
        await actionsFor(options).accept(receipt.plan, 'target', true)))
    throw Error('Unconfirmed direct replacement at runtime retention');
}

/** An independently reviewed boot must pass every retained target observation.
 * This exposes no stop, rollback or native publication operation. */
export async function observeForwardBoot(options: SystemPairUpdateOptions, plan: RuntimeUpdatePlan) {
  if (!plan.systemPair?.forwardBoot || options.operation !== 'reconcile' || options.digest !== runtimeUpdatePlanDigest(plan))
    throw Error('Forward boot acceptance requires its exact independent review');
  return actionsFor(options).accept(plan, 'target', false);
}
