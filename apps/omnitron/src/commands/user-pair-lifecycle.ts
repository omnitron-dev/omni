import { createHash } from 'node:crypto';
import path from 'node:path';
import { isDeepStrictEqual as same } from 'node:util';
import { readProcessLifetime } from '@omnitron-dev/common/process-identity';
import { releaseCommand } from '@xec-sh/ops/release';
import { OMNITRON_HOME } from '../config/defaults.js';
import type { BackendSupervisorService, SupervisorStatus } from '../daemon/backend-supervisor.js';
import { ExecutionJournal, readPrivateRecord } from '../daemon/execution-journal.js';
import { privateControlClient } from '../daemon/private-control-client.js';
import { RuntimeInstallation } from '../daemon/runtime-installation.js';
import { observeRuntimeUntil, RuntimeObservationPending, RuntimeObservationUnconfirmed } from '../daemon/runtime-observation.js';
import { readRuntimeUpdateReceipt } from '../daemon/runtime-update.js';
import { readColdBatch } from '../project/cold-stack-start.js';
import { readRestartConfiguration } from '../project/runtime-restart.js';
import { readOwnedServiceBytes } from './service-record.js';
import { confirmUnclaimedUserOwner, type ResidentPairRequest } from './service-resident-pair.js';
import { OWNER_SYSTEMD_UNIT, SYSTEMD_UNIT } from './service-units.js';
import { userLifecycleJournal, type UserLifecycleLease, type UserLifecycleResult } from './user-pair-journal.js';
import { prepareUserPairReceiver } from './user-pair-receiver.js';

export type { UserLifecycleLease, UserLifecycleResult, UserLifecycleIntent } from './user-pair-journal.js';

type Journal = ReturnType<typeof userLifecycleJournal>;
const updates = path.join(OMNITRON_HOME, 'runtime/local-updates');
const bytes = (file: string) => readOwnedServiceBytes(file, process.getuid!(), 4 * 1024 * 1024, true);
const hash = (file: string) => createHash('sha256').update(bytes(file)).digest('hex');

/** Runs under the independent cold operator's update lock. Never use a
 * historical receipt or start applications outside the retained batch. */
async function admission(j: Journal, lifetime: string, start: boolean) {
  const { intent, request } = j;
  const inverse = intent.action === 'restore';
  const phase = inverse ? start ? 'restoring' : 'stopping-candidate' : start ? 'starting' : 'stopping';
  const r = await readRuntimeUpdateReceipt(updates);
  const batch = await readColdBatch(OMNITRON_HOME);
  if (!r || !batch || r.phase !== phase || batch.phase !== phase || r.digest !== intent.coldReview || batch.digest !== r.digest ||
      !!r.rollbackOwner !== inverse || !!r.restoreAttempted !== (inverse && start) || r.preflightHealth?.length)
    throw Error('Missing current user restart admission');
  const { plan } = r;
  const { before, configuration } = plan;
  const retiring = r.rollbackOwner ?? before;
  const owner = inverse ? request.target : request.owner;
  if (!configuration || !plan.systemPair?.userStops?.length || plan.systemPair.direct || plan.systemPair.forwardBoot ||
      plan.systemPair.hostReview !== intent.hostReview || plan.systemPair.residentReview !== intent.review ||
      plan.systemPair.restartSha256 !== configuration.sha256 || plan.consolePublication || plan.consoleReservation || batch.console ||
      plan.backupOperations.length || plan.watches.length || plan.infrastructure.runtimeRestartProtocol !== 1 ||
      plan.infrastructure.coldStackAdmissionProtocol !== 1 || before.scope !== 'user' ||
      before.owner !== request.owner || before.guardian !== request.owner || before.backend !== request.target ||
      before.revision !== request.revision || before.backendCommit !== plan.target.commit || plan.target.artifact !== request.target ||
      retiring.scope !== 'user' || retiring.owner !== owner || retiring.guardian !== owner || retiring.backend !== request.target ||
      retiring.revision !== request.revision || retiring.backendCommit !== plan.target.commit ||
      retiring.ownerId !== intent.ownerId || retiring.ownerPid !== intent.ownerPid || retiring.ownerLifetime !== lifetime ||
      retiring.guardianPid !== intent.guardianPid || retiring.backendPid !== intent.backendPid ||
      retiring.processInventory?.epoch !== intent.epoch || batch.artifact !== request.target ||
      (start && batch.ownerArtifact !== (inverse ? request.owner : request.target)))
    throw Error('Different native user restart identity');
  const retained = await readRestartConfiguration(OMNITRON_HOME, configuration.sha256);
  if (retained.ownerId !== before.ownerId || retained.inventoryDigest !== before.processInventory?.digest ||
      retained.stacks.length !== plan.stacks.length || plan.stacks.some(stack => {
        const saved = retained.stacks.find(s => s.project === stack.runtimeScope.project && s.stack === stack.runtimeScope.stack);
        return !saved || saved.path !== stack.path || saved.review.digest !== stack.startReview || saved.review.infrastructure !== 'preserve' ||
          stack.selection.kind !== 'release' || stack.infrastructureMode !== 'preserve' || stack.preservationRenewal ||
          !same(stack.selection, stack.savedSelection);
      })) throw Error('Different retained user restart configuration');
  const check = () => {
    if (!same(JSON.parse(bytes(path.join(updates, 'current.json')).toString('utf8')), r) ||
        hash(path.join(updates, 'configuration-' + configuration.sha256 + '.json')) !== configuration.sha256)
      throw Error('User restart admission changed during dispatch');
    j.guard();
  };
  return { check, commit: inverse ? before.ownerCommit : plan.target.commit };
}

async function verifyLive(j: Journal, lease: UserLifecycleLease, generation: UserLifecycleResult['generation']) {
  const { intent, request } = j;
  const status = await prepareUserPairReceiver({ signal: lease.signal, current() {
    j.check();
    return { ...generation, hostReview: intent.hostReview, review: intent.review, commandId: intent.commandId,
      action: intent.action === 'apply' ? 'verify' : 'verify-restore' };
  } }, request);
  if (status.result.selectionRevision !== request.revision) throw Error('Different user pair selection');
}

/** Read-back never resumes an interrupted command or upgrades a partial effect. */
export async function readUserPairLifecycle(lease: UserLifecycleLease, request: ResidentPairRequest): Promise<UserLifecycleResult> {
  const j = userLifecycleJournal(lease, request);
  const result = j.terminal();
  await verifyLive(j, lease, result.generation);
  if (!same(result, j.terminal())) throw Error('User pair result changed during observation');
  return result;
}

async function once<T>(j: Journal, body: () => Promise<T>): Promise<T> {
  try { return await j.locked(body); }
  catch (error) {
    // A lost response is not permission to issue an inverse or another start.
    throw new RuntimeObservationUnconfirmed('User service dispatch is unconfirmed. Inspect the original lifecycle receipt.', error);
  }
}

/** Internal hooks for runRuntimeUpdate. All effects require a durable command
 * entry, an independent live lease and the corresponding current cold phase. */
export async function prepareUserPairLifecycle(lease: UserLifecycleLease, input: ResidentPairRequest) {
  const j = userLifecycleJournal(lease, input);
  const { intent, request } = j;
  const receiver = await prepareUserPairReceiver(lease, request);
  j.check();
  if (!receiver.writable || (intent.action === 'restore' && receiver.result.commandId !== intent.applyCommandId))
    throw Error('Missing exact user pair operation');
  const step = receiver;
  const control = async (verb: 'stop' | 'start' | 'daemon-reload', unit?: string) => {
    j.guard(true);
    await releaseCommand(OMNITRON_HOME, '/usr/bin/systemctl',
      ['--user', '--no-ask-password', ...(unit ? ['--job-mode=fail', verb, unit] : [verb])],
      { timeoutMs: 120_000, signal: lease.signal, outputLimit: 16 * 1024 });
    j.guard();
  };
  const stopped = async () => {
    j.guard();
    await step.assertStopped();
    j.guard();
  };
  return {
    stop: () => once(j, async () => {
      const { check } = await admission(j, step.ownerLifetime, false);
      step.beforeStop();
      await j.begin();
      check();
      await j.enter('stop-guardian');
      check();
      step.beforeStop();
      await control('stop', SYSTEMD_UNIT);
      step.beforeStop(true);
      await j.enter('stop-owner');
      check();
      step.beforeStop(true);
      await control('stop', OWNER_SYSTEMD_UNIT);
      await stopped();
      check();
      await j.enter('stopped');
    }),
    assertStopped: stopped,
    start: () => once(j, async () => {
      const { check, commit } = await admission(j, step.ownerLifetime, true);
      await stopped();
      await j.enter('publish');
      check();
      j.guard(true);
      const publication = await step.publish();
      check();
      const installation = await RuntimeInstallation.open(undefined, { existing: true });
      if (!installation) throw Error('Missing user runtime installation');
      const grant = new ExecutionJournal(path.join(step.directory, 'controller.json'));
      const launch = async () => {
        const artifact = await installation.artifact(publication.active.owner);
        if (artifact.build.dirty || artifact.build.commit !== commit) throw Error('Different user owner build');
        const checkPair = (count: 'reload' | 0 | 1 | 2) => {
          const selected = installation.selection();
          if (installation.activation() || selected?.revision !== request.revision || selected.current !== request.target ||
              selected.previous !== request.owner || selected.bootstrap !== request.target ||
              hash(path.join(OMNITRON_HOME, 'runtime/supervision.json')) !== publication.active.record)
            throw Error('Reviewed installation changed before user start');
          check();
          return step.checkStart(count);
        };
        await j.enter('reload');
        checkPair('reload');
        await control('daemon-reload');
        checkPair(0);
        await j.enter('start-owner');
        checkPair(0);
        await control('start', OWNER_SYSTEMD_UNIT);
        const ownerPid = checkPair(1)[0]!;
        const owner = await confirmUnclaimedUserOwner(ownerPid, commit, publication.active.owner);
        const idle = await grant.read();
        if (owner.ownerId === intent.ownerId || idle?.owner.id !== owner.ownerId || idle.owner.pid !== ownerPid ||
            idle.grant.epoch !== intent.epoch + 1 || idle.grant.controllerId !== 'unclaimed')
          throw Error('The new user owner already has a controller');
        await j.enter('start-guardian');
        const live = readProcessLifetime(ownerPid);
        if (live.state !== 'alive' || live.identity !== owner.ownerLifetime || !same(idle, await grant.read()) ||
            checkPair(1)[0] !== ownerPid) throw Error('New owner changed before controller start');
        await control('start', SYSTEMD_UNIT);
        const [running, guardianPid] = checkPair(2);
        if (running !== ownerPid || !guardianPid) throw Error('Missing user pair after native start');
        return { ...owner, ownerPid, guardianPid };
      };
      // Backend initialization needs this same installation lease.
      const started = await installation.exclusive(launch).finally(() => installation.close());
      await j.enter('verify');
      const generation = await observeRuntimeUntil(async () => {
        j.guard();
        const { ownerPid, ownerId, guardianPid } = started;
        const native = step.checkStart(2);
        const live = readProcessLifetime(ownerPid);
        if (native[0] !== ownerPid || native[1] !== guardianPid || live.state !== 'alive' || live.identity !== started.ownerLifetime)
          throw Error('The started user pair changed');
        const state = await readPrivateRecord<SupervisorStatus>(path.join(step.directory, 'supervisor-state.json'));
        // BackendSupervisor publishes recovering before its first cold fork.
        // Wait only for that exact startup shape, never a failed/retried backend.
        if (!state || state.pid === intent.guardianPid || state.pid === guardianPid &&
            (state.state === 'starting' || state.state === 'recovering' && state.ownerPid === ownerPid &&
              state.backendPid === null && state.reason === 'Checking resident ownership'))
          throw new RuntimeObservationPending('guardian', 'Waiting for the reviewed user guardian', guardianPid);
        if (state.pid !== guardianPid || state.ownerPid !== ownerPid || state.state !== 'ready' || !state.backendPid)
          throw Error('The reviewed user guardian did not confirm its first backend');
        const client = await privateControlClient<BackendSupervisorService>(path.join(step.directory, 'supervisor.sock'), 'OmnitronSupervisor', 5000);
        try {
          const observed = await client.service.status();
          const record = await grant.read();
          if (observed.pid !== guardianPid || observed.ownerPid !== ownerPid || state.backendPid !== observed.backendPid ||
              observed.state !== 'ready' || observed.operationPending !== false || observed.persistenceError ||
              observed.build?.dirty !== false || observed.build.commit !== commit || record?.owner.id !== ownerId ||
              record.owner.pid !== ownerPid || record.grant.epoch !== intent.epoch + 2 || record.grant.controllerId === 'unclaimed')
            throw Error('Different controller or generation after user pair startup');
          return { ownerId, ownerPid, guardianPid, backendPid: state.backendPid, epoch: record.grant.epoch };
        } finally { await client.close(); }
      }, 120_000, 'Cannot confirm the reviewed user guardian', 250);
      await verifyLive(j, lease, generation);
      check();
      await j.enter('verified', generation);
      return j.terminal();
    }),
  };
}
