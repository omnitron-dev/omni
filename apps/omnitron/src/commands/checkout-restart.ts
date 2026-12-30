import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { withKernelFileLock } from '@xec-sh/ops/utils/file-lock';
import { instanceLifecycleSocket, OMNITRON_HOME } from '../config/defaults.js';
import type { BackendControlService } from '../daemon/backend-control.js';
import { assertBackendHandoffReview } from '../daemon/backend-handoff-types.js';
import { PidManager } from '../daemon/pid-manager.js';
import { readRuntimeUpdateReceipt } from '../daemon/runtime-update.js';
import { reviewPreservedInventory } from '../infrastructure/existing-containers.js';
import { recoverCheckoutGateway, reviewCheckoutRestart } from '../infrastructure/gateway-checkout.js';
import { ownsStackInfrastructure } from '../project/infrastructure-ownership.js';
import { provisionedInventory, stackDefinitionFingerprint } from '../project/node-stack-stop.js';
import type { RuntimeStackScope } from '../shared/dto/project.js';
import { RUNTIME_UPDATE_TERMINAL_PHASES } from '../shared/dto/runtime-update.js';
import type { IProjectRpcService } from '../shared/dto/services.js';
import { stackExecutionKey } from '../shared/dto/stack-execution.js';

const directory = join(OMNITRON_HOME, 'runtime', 'local-updates');
const hash = /^[a-f0-9]{64}$/;

/** Bridge a previous backend that cannot verify a restarted checkout until its
 * worker receipt is renewed. Only the live owner can renew the stack monitor.
 * The private handoff snapshot never leaves the sealed reader. */
export async function revalidateCheckoutRestart(
  projects: Pick<IProjectRpcService, 'getStack' | 'revalidateStack'>,
  control: Pick<BackendControlService, 'status' | 'handoffReview'>,
  scope: RuntimeStackScope, review?: string,
) {
  const key = stackExecutionKey(scope);
  if (review !== undefined && !hash.test(review)) throw Error('Use the full checkout restart review digest');
  const observe = async () => {
    const status = await control.status();
    const pid = new PidManager(join(OMNITRON_HOME, 'daemon.pid')).getPid();
    const owner = status.runtime.owner;
    if (!pid || status.pid !== pid || status.retired || status.ticketId || status.instanceHome !== OMNITRON_HOME ||
        status.runtime.mode !== 'resident' || status.runtime.phase !== 'active' || !owner ||
        !Number.isSafeInteger(owner.pid) || owner.pid < 1 || !Number.isFinite(Date.parse(owner.startedAt)) ||
        status.daemonSocket !== instanceLifecycleSocket() || status.backendHandoffReviewProtocol !== 1)
      throw Error('Checkout restart requires the selected live local controller');
    const stack = await projects.getStack(scope);
    if (stack.name !== scope.stack || !isDeepStrictEqual(stack.runtimeScope, scope) ||
        stack.type !== 'local' || stack.config.managedOrigin || !ownsStackInfrastructure(stack.config) ||
        stack.selectedRelease || stack.infrastructureMode !== 'preserve' || !stack.infrastructureReview ||
        !hash.test(stack.infrastructureReview) || !['running', 'degraded'].includes(stack.status) ||
        !stack.apps.length || stack.apps.some(app => app.status !== 'online'))
      throw Error('Expected a running local checkout with its own preserved infrastructure');
    const snapshot = await control.handoffReview();
    assertBackendHandoffReview(snapshot, { pid, entry: status.entry, instanceHome: OMNITRON_HOME,
      ownerId: owner.id, epoch: status.runtime.epoch });
    const { record, admission } = snapshot;
    const matches = record.state.projects.infrastructure.filter(item => item.key === key);
    const monitor = matches[0]?.infrastructure;
    if (matches.length !== 1 || !matches[0]?.allocation || !monitor?.monitoring || !monitor.preservation ||
        monitor.preservationPending || monitor.retiredStacks?.includes(key) || admission.backups.length)
      throw Error('The preserved inventory requires one active owner and no pending transfer or backup');
    const { containers, preservation } = monitor;
    const prior = reviewPreservedInventory(scope, containers, preservation);
    const authority = { scope, pid, controller: { ...record.controller }, runtimeHash: record.runtimeHash,
      ownerPid: owner.pid, ownerStartedAt: owner.startedAt,
      configuration: admission.configuration.sha256, previous: prior.digest, savedStart: stack.infrastructureReview };
    return { authority, containers, preservation, inventory: provisionedInventory(prior.containers) };
  };
  const run = async () => {
    const update = await readRuntimeUpdateReceipt(directory);
    if (update && !RUNTIME_UPDATE_TERMINAL_PHASES.some(phase => update.phase === phase))
      throw Error('Complete the active local runtime update before checkout restart recovery');
    const { authority, containers, preservation, inventory } = await observe();
    const gateway = await reviewCheckoutRestart(scope, containers, preservation);
    if (!gateway) throw Error('No pending gateway restart. Inspect stack revalidate without --checkout-restart.');
    if (!inventory || inventory !== provisionedInventory(gateway.containers))
      throw Error('Checkout restart requires the original container names and IDs');
    const digest = stackDefinitionFingerprint(['omnitron/checkout-restart/v1', authority, gateway]);
    const report = { protocol: 1, digest, scope, backendPid: authority.pid,
      ownerId: authority.controller.ownerId, ownerPid: authority.ownerPid, ownerStartedAt: authority.ownerStartedAt,
      epoch: authority.controller.epoch,
      previous: authority.previous, current: gateway.current, containers: gateway.containers };
    if (review === undefined) return { ...report, applied: false };
    if (review !== digest) throw Error('Checkout restart changed after review. Request a fresh preview.');
    const verify = async () => {
      if (!isDeepStrictEqual((await observe()).authority, authority))
        throw Error('Controller ownership or stack configuration changed during checkout restart recovery');
    };
    if (!await recoverCheckoutGateway(scope, containers, preservation, verify, gateway.digest))
      throw Error('The reviewed checkout restart is no longer pending');
    // A lost confirmation can be reconciled with the ordinary revalidate RPC.
    // Never replay a receipt write or manufacture a replacement launch grant.
    try {
      const preview = await projects.revalidateStack(scope);
      if (preview.protocol !== 1 || preview.applied !== false || !hash.test(preview.digest) ||
          !isDeepStrictEqual(preview.scope, scope) || !isDeepStrictEqual(preview.runtime, scope) ||
          preview.previous !== authority.previous || preview.current !== gateway.current ||
          preview.savedStart !== authority.savedStart || provisionedInventory(preview.containers) !== inventory)
        throw Error('Owner preview did not confirm the reviewed restart');
      await verify();
      const applied = await projects.revalidateStack({ ...scope, review: preview.digest });
      if (!isDeepStrictEqual(applied, { ...preview, applied: true })) throw Error('Unconfirmed owner response');
      return { ...report, applied: true, launch: applied.launch, revalidation: applied.digest };
    } catch (cause) {
      throw Error('Gateway receipt confirmed. Inspect stack revalidate without --checkout-restart before continuing.', { cause });
    }
  };
  return review === undefined ? run() : withKernelFileLock(join(directory, 'update.lock'), run, 0);
}
