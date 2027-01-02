import { existsSync } from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { OWNER_SYSTEMD_UNIT, SYSTEMD_UNIT } from '../commands/service-units.js';
import type { IEcosystemAppEntry, IEcosystemConfig } from '../config/types.js';
import { stackDefinitionFingerprint } from '../project/node-stack-stop.js';
import { assertRestartOwnerDefaults, readRestartConfiguration, restartConfigurationDigest, restartIntentDigest,
  restartLaunchIntent, saveRestartConfiguration } from '../project/runtime-restart.js';
import { isControlPlaneWorkspace } from '../project/workspace-kind.js';
import { directPairConfiguration, emptySystemPair } from '../shared/dto/runtime-update.js';
import { stackExecutionKey } from '../shared/dto/stack-execution.js';
import type { RuntimeRestartConfiguration, RuntimeUpdateIdentity, RuntimeUpdatePhase,
  RuntimeUpdatePlan, RuntimeUpdateStack } from '../shared/dto/runtime-update.js';
import type { PairObservationStage } from '../shared/system-pair-observation.js';
import type { BackendControlService } from './backend-control.js';
import { readManagedRuntime } from './managed-runtime.js';
import { RuntimeObservationConflict, RuntimeObservationUnconfirmed } from './runtime-observation.js';
import { readRuntimeUpdateReceipt, runtimeUpdatePlanDigest } from './runtime-update.js';
import { admitRestartOnce, assertReviewedBoot, observeRestartProbe } from './runtime-update-host.js';
import { pairProjectBindings } from './system-pair-projects.js';
import { assertNoSystemPairConsole, reviewSystemPairStack } from './system-pair-update-observation.js';

export type SystemPairAdmissionControl = Pick<BackendControlService, 'status' | 'runtimeRestartReview' |
  'runtimeRestartPrepare' | 'runtimeRestartRelease' | 'runtimeRestart'>;

const hash = (value: unknown) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const revision = (value: unknown) => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);
const positive = (value: number) => Number.isSafeInteger(value) && value > 0;

type Manager = 'system' | 'user';

function assertIdentity(identity: RuntimeUpdateIdentity, scope: Manager) {
  const pids = [identity.ownerPid, identity.guardianPid, identity.backendPid];
  if (identity.scope !== scope || !identity.ownerId || !identity.ownerLifetime || !positive(identity.revision) ||
      !pids.every(positive) || new Set(pids).size !== 3 || !identity.processInventory ||
      !positive(identity.processInventory.epoch) || !hash(identity.processInventory.digest) ||
      identity.owner !== identity.guardian || !hash(identity.owner) || !hash(identity.backend) ||
      !revision(identity.ownerCommit) || !revision(identity.backendCommit))
    throw new RuntimeObservationConflict('Incomplete system service or execution identity');
}

/** A retained cold batch boots the target backend even on return. Require
 * that exact backend to be serving before reviewing an owner-only change. */
function retained(plan: RuntimeUpdatePlan) {
  return plan.before.backend === plan.target.artifact && plan.before.owner !== plan.target.artifact &&
    plan.before.backendCommit === plan.target.commit;
}

/** The independent selector moves once in each direction. Failure before
 * the first CAS permits an unchanged selection on a proven cold return. */
export function validatePairRevision(plan: RuntimeUpdatePlan, observed: number, direction: 'target' | 'previous') {
  const prior = plan.before.revision;
  if (plan.systemPair?.direct && !(direction === 'target'
    ? observed === prior + 1 : observed === prior || observed === prior + 2))
    throw new RuntimeObservationConflict('Unexpected direct system pair selector revision');
}

function assertPlan(plan: RuntimeUpdatePlan, scope: Manager, initial = false) {
  const pair = plan.systemPair;
  assertIdentity(plan.before, scope);
  if (scope === 'user' ? !retained(plan) || !pair?.userStops?.length || pair.projects || pair.direct || pair.forwardBoot ||
      plan.stacks.some(stack => stack.selection.kind !== 'release') : pair?.userStops !== undefined)
    throw new RuntimeObservationConflict('The restart review belongs to another service manager');
  if (!pair || !hash(pair.hostReview) || !hash(pair.residentReview) || !hash(pair.nativeReview) ||
      !path.isAbsolute(plan.instance) || path.resolve(plan.instance) !== plan.instance ||
      plan.protocol !== 1 || (plan.stacks.length ? plan.stackAdmissionProtocol !== 1 || pair.emptySystem !== undefined : !emptySystemPair(plan)) ||
      plan.infrastructure.coldStackAdmissionProtocol !== 1 ||
      plan.infrastructure.runtimeRestartProtocol !== 1 || !hash(plan.target.artifact) || !revision(plan.target.commit) ||
      plan.before.console !== null || plan.before.consoleCommit !== null || plan.consolePublication || plan.consoleReservation ||
      !Array.isArray(plan.watches) || plan.watches.length || !Array.isArray(plan.backupOperations) || plan.backupOperations.length !== 0 ||
      plan.stacks.length > 1000 || plan.stacks.some(stack => stack.preservationRenewal))
    throw new RuntimeObservationConflict('Expected a reviewed system pair with no watches or active backups');
  const unbound = initial && pair.restartSha256 === '' && pair.intentSha256 === '';
  if ((pair.direct === true) !== (plan.before.owner === plan.before.backend))
    throw new RuntimeObservationConflict('Direct and mixed system pair authorities differ');
  if (!unbound) directPairConfiguration(plan);
  const expected = retained(plan) && !unbound ? { basis: 'retained-next-start', sha256: pair.restartSha256 } : undefined;
  if ((plan.before.backend === plan.target.artifact && !retained(plan)) ||
      (!unbound && (!hash(pair.restartSha256) || !hash(pair.intentSha256))) ||
      !isDeepStrictEqual(plan.configuration, expected))
    throw new RuntimeObservationConflict('System pair backend and retained restart authority do not match');
}

/** Both services understand the same nonterminal receipt. Always use current.json,
 * never a matching historical copy that may belong to a completed operation. */
async function receiptFor(scope: Manager, plan: RuntimeUpdatePlan, digest: string, phases: RuntimeUpdatePhase[]) {
  assertPlan(plan, scope);
  if (runtimeUpdatePlanDigest(plan) !== digest)
    throw new RuntimeObservationConflict('The system pair differs from its reviewed digest');
  const record = await readRuntimeUpdateReceipt(path.join(plan.instance, 'runtime/local-updates'));
  if (!record || record.digest !== digest || !phases.includes(record.phase) || record.preflightHealth?.length)
    throw new RuntimeObservationConflict('The system pair has no matching current admission receipt');
  return record;
}

/** These are the only volatile observations across two independent cold boots.
 * Keep the registry, effective configuration and every launch binding private. */
function intent(configuration: RuntimeRestartConfiguration): string {
  return restartIntentDigest({ ...configuration, ownerId: '', inventoryDigest: '',
    stacks: configuration.stacks.map(stack => stack.managedReceipts ? stack : ({ ...stack,
      entries: stack.entries.map(restartLaunchIntent), launches: stack.launches.map(restartLaunchIntent) })) });
}

/** Imports survive in the project definition. The installed entry has already
 * been resolved and must have a physical executable below its own root. */
function resolvedLaunch(entry: IEcosystemAppEntry) {
  const root = entry.releaseRoot;
  if (entry.releaseFrom || !root || path.resolve(root) !== root || root === path.sep ||
      Boolean(entry.script) === Boolean(entry.bootstrap)) return false;
  const executable = entry.script || entry.bootstrap!;
  if (path.resolve(executable) !== executable || !executable.startsWith(root + path.sep)) return false;
  if (!entry.cwd) return true;
  // restartLaunchIntent maps only contained paths to this reserved prefix.
  if (entry.cwd.startsWith('<installed>/')) return false;
  return !entry.cwd.startsWith(root + path.sep) || path.resolve(entry.cwd) === entry.cwd;
}

function bindConfiguration(plan: RuntimeUpdatePlan, configuration: RuntimeRestartConfiguration,
  identity: RuntimeUpdateIdentity, afterRestart = false, observed?: readonly RuntimeUpdateStack[]): RuntimeUpdatePlan {
  const pair = plan.systemPair!;
  const keep = retained(plan) || pair.direct === true;
  if (keep && afterRestart && observed?.length !== plan.stacks.length)
    throw new RuntimeObservationConflict('Missing live system stack inventory for retained restart');
  if (configuration.protocol !== 1 || configuration.ownerId !== identity.ownerId ||
      configuration.inventoryDigest !== identity.processInventory!.digest || !hash(configuration.registryDigest) ||
      !Array.isArray(configuration.projects) || !Array.isArray(configuration.stacks) ||
      configuration.stacks.length !== plan.stacks.length || (pair.emptySystem && configuration.projects.length))
    throw new RuntimeObservationConflict('The private review differs from the reviewed execution inventory');
  const projects = new Map(configuration.projects);
  const immutable = pairProjectBindings(plan);
  const scopes = new Set<string>(), handles = new Set<string>();
  if (projects.size !== configuration.projects.length)
    throw new RuntimeObservationConflict('Duplicate system project definition');
  const stacks = plan.stacks.map((stack, index) => {
    const captured = configuration.stacks[index]!;
    const key = stackExecutionKey(stack.runtimeScope);
    const definition = projects.get(captured.project)?.config.stacks?.[captured.stack];
    const review = captured.review;
    const project = immutable.get(key);
    if (project && (captured.selection !== null || !isDeepStrictEqual(review.selection, { workingTree: true }) ||
        stackDefinitionFingerprint(captured.definition) !== project.definitionSha256 ||
        !isDeepStrictEqual(stack.apps.map(app => app.name).sort(), captured.entries.map(entry => entry.name).sort()) ||
        [...captured.entries, ...captured.launches].some(entry => entry.releaseRoot || entry.releaseFrom)))
      throw new RuntimeObservationConflict('Immutable project definition or launch differs from the reviewed local stack');
    // Frozen local launches bind .installed paths and the saved start review
    // to the owner package. An ordinary cold start cannot rebind those paths.
    // Never discover this after stopping the old owner or block its recovery.
    if (!keep && plan.before.owner !== plan.target.artifact &&
        [...captured.entries, ...captured.launches].some(entry => entry.releaseRoot || entry.releaseFrom))
      throw new RuntimeObservationConflict('Changing the owner of an installed release requires a retained launch and a qualified return to the selected backend');
    const stop = pair.userStops?.find(s => s.stack === key);
    const managed = stop?.managed;
    if (!isDeepStrictEqual(managed?.origin, stack.managedOrigin) || !isDeepStrictEqual(stack.managedOrigin, definition?.managedOrigin) ||
        (managed ? !keep || plan.before.scope !== 'user' || captured.selection !== null || !definition ||
          definition.infrastructureOwnership !== 'controller' || definition.installedHandoff ||
          key !== managed.origin.project + '/deployed' || stop.definitionSha256 !== stackDefinitionFingerprint([
            captured.project, captured.stack, definition, projects.get(captured.project)!.config.apps]) ||
          !isDeepStrictEqual(Object.keys(captured.managedReceipts ?? {}).sort(), stack.apps.map(a => a.handleKey).sort()) ||
          !stack.apps.every(a => hash(captured.managedReceipts?.[a.handleKey])) :
          captured.managedReceipts !== undefined))
      throw new RuntimeObservationConflict('Managed allocation or installation receipts changed');
    const selected = managed?.release ?? captured.selection;
    const selection = selected ? { kind: 'release', ...selected } : { kind: 'working-tree' };
    if (scopes.has(key) || stackExecutionKey(captured) !== key || !stack.enabled || captured.path !== stack.path ||
        !path.isAbsolute(stack.path) || !definition || definition.type !== 'local' ||
        !isDeepStrictEqual(definition, captured.definition) || !isDeepStrictEqual(selection, stack.selection) ||
        !isDeepStrictEqual(stack.selection, stack.savedSelection) ||
        review.protocol !== 1 || stackExecutionKey(review) !== key || review.infrastructure !== 'preserve' ||
        !review.digest || !hash(review.digest) || (stack.startReview !== '' && stack.startReview !== review.digest) ||
        !stack.apps.length || stack.apps.length !== captured.entries.length ||
        !isDeepStrictEqual(stack.apps.map(app => app.handleKey).sort(), captured.launches.map(entry => entry.name).sort()))
      throw new RuntimeObservationConflict('System stack definitions, selection or launch inventory changed');
    scopes.add(key);
    for (const app of stack.apps) {
      if (!app.handleKey || handles.has(app.handleKey)) throw new RuntimeObservationConflict('Duplicate system application');
      handles.add(app.handleKey);
    }
    assertReviewedBoot(stack, review.digest, plan.stackAdmissionProtocol);
    if (keep && stack.selection.kind === 'release') {
      // The controller verifies the sealed payload and returns the retained
      // declarations plus the launches of the currently running generation.
      const actual = afterRestart ? observed?.[index] : stack;
      if (!actual || stackExecutionKey(actual.runtimeScope) !== key || actual.path !== stack.path ||
          actual.infrastructureMode !== stack.infrastructureMode || actual.infrastructureReview !== stack.infrastructureReview ||
          !isDeepStrictEqual(actual.selection, stack.selection) || !isDeepStrictEqual(actual.managedOrigin, stack.managedOrigin) ||
          !isDeepStrictEqual(actual.apps.map(app => app.handleKey).sort(), captured.launches.map(entry => entry.name).sort()) ||
          !isDeepStrictEqual(actual.apps.map(app => app.name).sort(), captured.entries.map(entry => entry.name).sort()) ||
          !captured.entries.every(resolvedLaunch) || !captured.launches.every(resolvedLaunch))
        throw new RuntimeObservationConflict('Retained release or launch inventory changed');
      reviewSystemPairStack(actual, review, plan.infrastructure);
    }
    return { ...stack, startReview: review.digest };
  });
  const restartSha256 = restartConfigurationDigest(configuration);
  const intentSha256 = intent(configuration);
  if ((!afterRestart && pair.restartSha256 !== '' && pair.restartSha256 !== restartSha256) ||
      (pair.intentSha256 !== '' && pair.intentSha256 !== intentSha256))
    throw new RuntimeObservationConflict('System restart configuration changed since review');
  // Never replace the source snapshot with the new owner's observed paths.
  if (afterRestart) return plan;
  return { ...plan, stacks, systemPair: { ...pair, restartSha256, intentSha256 },
    ...(retained(plan) && { configuration: { basis: 'retained-next-start' as const, sha256: restartSha256 } }) };
}

/** Validate the private source against the incumbent, including during recovery
 * when the incumbent is no longer available to repeat the original review. */
export async function assertSystemPairRestart(plan: RuntimeUpdatePlan, scope: Manager = 'system'): Promise<void> {
  assertPlan(plan, scope);
  const digest = directPairConfiguration(plan) ?? plan.configuration?.sha256;
  if (!digest) return;
  const original = await readRestartConfiguration(plan.instance, digest);
  if (runtimeUpdatePlanDigest(bindConfiguration(plan, original, plan.before)) !== runtimeUpdatePlanDigest(plan))
    throw new RuntimeObservationConflict('Retained system restart differs from its reviewed plan');
}

/** Hot handoff keeps the original ecosystem even if the first project was
 * registered later. Detect that difference before retiring either service. */
async function assertRegisteredStartup(plan: RuntimeUpdatePlan, watchConfig: IEcosystemConfig, digest: string) {
  const managed = await readManagedRuntime(plan.instance);
  if (managed?.scope !== plan.before.scope || !path.isAbsolute(managed.cwd))
    throw new RuntimeObservationConflict('The managed system startup directory is unavailable');
  // The boot loader can auto-register a new TypeScript project at cwd. A
  // read-only review must not create that registration.
  if (existsSync(path.join(managed.cwd, 'omnitron.config.ts')) && !isControlPlaneWorkspace(managed.cwd) &&
      !plan.stacks.some(stack => stack.path === managed.cwd))
    throw new RuntimeObservationConflict('Startup would inspect a project outside the reviewed system stacks');
  const { loadRegisteredStartupEcosystem } = await import('./startup-config.js');
  if (existsSync(path.join(plan.instance, 'projects/registry.json')))
    throw new RuntimeObservationConflict('Legacy project import must be resolved before the system transition');
  if (plan.systemPair?.emptySystem) {
    // A returning controller with no stack admission boots the normal
    // fallback. Prove both the durable catalogue and that exact fallback
    // without importing a newly arrived executable configuration.
    const { ProjectRegistry } = await import('../project/registry.js');
    const { CONFIG_FILE_NAMES } = await import('../config/loader.js');
    const { defineEcosystem } = await import('../config/define-ecosystem.js');
    const { readSavedDaemonConfig } = await import('../config/saved.js');
    const saved = readSavedDaemonConfig(path.join(plan.instance, 'config.json'));
    if (saved?.role !== 'slave' || saved.initialized !== true || saved.executionHost?.enabled !== true ||
        saved.webapp || saved.cluster?.enabled || CONFIG_FILE_NAMES.some(name => existsSync(path.join(managed.cwd, name))) ||
        !isDeepStrictEqual(defineEcosystem({ apps: [] }), watchConfig))
      throw new RuntimeObservationConflict('Dedicated system startup requires an empty standalone service configuration');
    ProjectRegistry.withRecoveryCatalogue(path.join(plan.instance, 'data/daemon-state.db'),
      { lifecycle: true, operationsCertifiedAt: new Date().toISOString() }, (record, projects, rows) => {
        if (record.registryDigest !== digest || projects.length || rows.length || !hash(record.operationDigest))
          throw new RuntimeObservationConflict('Dedicated system startup requires a vacant project and operation catalogue');
      });
    await assertNoSystemPairConsole(plan.instance, watchConfig);
    return;
  }
  const registered = await loadRegisteredStartupEcosystem(managed.cwd, { home: plan.instance, digest });
  // Use the same wire representation as the private restart digest. Omitted
  // optional fields disappear on transport, but property order is significant.
  const startup = JSON.stringify(registered);
  if (retained(plan)) {
    assertRestartOwnerDefaults(JSON.parse(startup), JSON.parse(JSON.stringify(watchConfig)));
  } else if (startup !== JSON.stringify(watchConfig)) {
    throw new RuntimeObservationConflict('The registered startup ecosystem differs from the serving watch configuration');
  }
}

/** Use the resident private control service in the service account's mount view.
 * runRuntimeUpdate owns the kernel lock and writes the only admission journal. */
export function createSystemPairAdmission(control: SystemPairAdmissionControl, scope: Manager = 'system') {
  const restartScopes = (plan: RuntimeUpdatePlan) => plan.stacks.map(stack => {
    const managed = scope === 'user' && plan.systemPair?.userStops?.find(s => s.stack === stackExecutionKey(stack.runtimeScope))?.managed;
    return managed ? { ...stack.runtimeScope, managed } : stack.runtimeScope;
  });
  const currentReceipt = (plan: RuntimeUpdatePlan, digest: string, phases: RuntimeUpdatePhase[]) => receiptFor(scope, plan, digest, phases);
  const validate = (plan: RuntimeUpdatePlan) => assertSystemPairRestart(plan, scope);
  let issued = false;
  let admitted: string | undefined;
  const status = async (plan: RuntimeUpdatePlan, live: RuntimeUpdateIdentity) => {
    const current = await control.status();
    const runtime = current.runtime;
    if (current.backupHandoffProtocol !== 1 ||
        current.runtimeRollbackAdmissionProtocol !== 1 || current.daemonSocket !== path.join(plan.instance, 'daemon.sock') ||
        current.entry !== path.join(plan.instance, 'runtime/releases', live.backend, 'packages/0/dist/daemon/daemon-entry.js') ||
        current.schemaScope !== plan.infrastructure.schemaScope || current.build?.dirty !== false ||
        current.build.commit !== live.backendCommit || runtime.ownerBuild?.dirty !== false ||
        runtime.ownerBuild.commit !== live.ownerCommit || runtime.supervision?.ownerUnit !== OWNER_SYSTEMD_UNIT ||
        runtime.supervision.backendUnit !== SYSTEMD_UNIT || runtime.supervision.guardianBuild?.dirty !== false ||
        runtime.supervision.guardianBuild.commit !== live.ownerCommit)
      throw new RuntimeObservationConflict('The serving system pair changed or cannot attest its roles');
    return current;
  };

  const capture = async (plan: RuntimeUpdatePlan, replacement?: RuntimeUpdateIdentity,
    observed?: readonly RuntimeUpdateStack[], stage?: (value: PairObservationStage) => void) => {
    const live = replacement ?? plan.before;
    const probe = { ...plan, before: { ...plan.before, ...live } };
    const readStatus = () => status(plan, live);
    stage?.('restart-snapshot');
    const configuration = await observeRestartProbe(probe, readStatus, async () => {
      const result = await control.runtimeRestartReview({ stacks: restartScopes(plan) });
      if (!Array.isArray(result.backups) || result.backups.length)
        throw new RuntimeObservationConflict('Backup operations changed before the system transition');
      return result.configuration;
    }, false, () => {});
    stage?.('restart-binding');
    const bound = bindConfiguration(plan, configuration, live, replacement !== undefined, observed);
    if (!replacement || plan.systemPair?.emptySystem)
      await assertRegisteredStartup(plan, configuration.watchConfig, configuration.registryDigest);
    await observeRestartProbe(probe, readStatus, async () => {}, false, () => {});
    return { bound, configuration };
  };

  return {
    async review(plan: RuntimeUpdatePlan, reviewed?: RuntimeUpdatePlan): Promise<RuntimeUpdatePlan> {
      assertPlan(plan, scope, true);
      if (reviewed) await validate(reviewed);
      const { bound, configuration } = await capture(plan);
      if (reviewed && (bound.instance !== reviewed.instance || !isDeepStrictEqual(bound.systemPair, reviewed.systemPair) ||
          !isDeepStrictEqual(bound.configuration, reviewed.configuration)))
        throw new RuntimeObservationConflict('The prepared system pair restart changed on review');
      if ((directPairConfiguration(bound) ?? bound.configuration?.sha256) && !reviewed && !plan.configuration && !plan.systemPair!.restartSha256)
        await saveRestartConfiguration(plan.instance, configuration);
      await validate(bound);
      return bound;
    },

    async admit(plan: RuntimeUpdatePlan, digest: string): Promise<void> {
      if (issued) throw new RuntimeObservationConflict('System restart admission was already issued');
      await currentReceipt(plan, digest, ['draining']);
      await validate(plan);
      const { bound, configuration } = await capture(plan);
      if (runtimeUpdatePlanDigest(bound) !== digest)
        throw new RuntimeObservationConflict('System restart review does not match the current launch inventory');
      const confirmed = await admitRestartOnce(plan, digest, configuration, {
        status: () => status(plan, plan.before),
        runtimeRestartPrepare: async request => {
          await currentReceipt(plan, digest, ['draining']);
          await validate(plan);
          if (issued) throw new RuntimeObservationConflict('System restart admission was already issued');
          issued = true;
          try { return await control.runtimeRestartPrepare({ ...request, stacks: restartScopes(plan) }); }
          catch { throw new RuntimeObservationUnconfirmed('System backup admission did not return a confirmed reply'); }
        },
      }, () => {});
      if (restartConfigurationDigest(confirmed) !== plan.systemPair!.restartSha256)
        throw new RuntimeObservationConflict('Restart admission did not confirm the reviewed system configuration');
      await validate(plan);
      await currentReceipt(plan, digest, ['draining']);
      admitted = digest;
    },

    async validateStop(plan: RuntimeUpdatePlan, digest: string): Promise<void> {
      if (admitted !== digest) throw new RuntimeObservationConflict('No confirmed system admission for this stop');
      await currentReceipt(plan, digest, ['draining']);
      await capture(plan);
      await validate(plan);
      await currentReceipt(plan, digest, ['draining']);
    },

    async releaseAdmission(plan: RuntimeUpdatePlan, digest: string, requested: boolean): Promise<void> {
      if (!requested) return;
      admitted = undefined;
      await currentReceipt(plan, digest, ['draining']);
      const current = await status(plan, plan.before);
      if (current.pid !== plan.before.backendPid || current.instanceHome !== plan.instance || current.retired !== false ||
          current.ticketId !== null || current.runtimeRestartAdmissionProtocol !== 1 ||
          current.runtime.owner?.id !== plan.before.ownerId || current.runtime.owner.pid !== plan.before.ownerPid ||
          current.runtime.supervision?.guardianPid !== plan.before.guardianPid ||
          current.runtime.epoch !== plan.before.processInventory!.epoch)
        throw new RuntimeObservationUnconfirmed('Cannot release an admission on a replacement controller');
      await control.runtimeRestartRelease({ planDigest: digest });
    },

    async verifyRestart(plan: RuntimeUpdatePlan, digest: string, direction: 'target' | 'previous',
      current: RuntimeUpdateIdentity, observed?: readonly RuntimeUpdateStack[], stage?: (value: PairObservationStage) => void): Promise<void> {
      assertIdentity(current, scope);
      const phases: RuntimeUpdatePhase[] = direction === 'target'
        ? ['starting', 'verifying', 'failed', 'recovery-required', 'accepted'] : ['restoring', 'rolled-back'];
      const receipt = await currentReceipt(plan, digest, phases);
      const forward = direction === 'target';
      const owner = forward ? plan.target.artifact : plan.before.owner;
      const backend = forward ? plan.target.artifact : plan.before.backend;
      validatePairRevision(plan, current.revision, direction);
      if (forward && (receipt.restoreAttempted || receipt.rollbackOwner) || !forward && !receipt.restoreAttempted ||
          !forward && plan.systemPair?.direct && receipt.rollbackOwner && current.revision === plan.before.revision ||
          current.ownerId === plan.before.ownerId || current.ownerId === receipt.rollbackOwner?.ownerId ||
          current.owner !== owner || current.backend !== backend || current.revision < plan.before.revision ||
          current.backend !== plan.before.backend && current.revision === plan.before.revision ||
          plan.configuration && current.revision !== plan.before.revision ||
          current.ownerCommit !== (forward ? plan.target.commit : plan.before.ownerCommit) ||
          current.backendCommit !== (forward ? plan.target.commit : plan.before.backendCommit))
        throw new RuntimeObservationConflict('The system pair did not start the reviewed owner and backend');
      await capture(plan, current, observed, stage);
      stage?.('restart-source');
      await validate(plan);
      await currentReceipt(plan, digest, [receipt.phase]);
    },
  };
}
