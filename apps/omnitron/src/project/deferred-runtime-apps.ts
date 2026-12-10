import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { ApplicationRuntime } from '../services/host-upgrade.js';
import type { RuntimeRestartStack, RuntimeUpdateReceipt } from '../shared/dto/runtime-update.js';
import type { IStackInfo } from '../shared/dto/project.js';
import { stackExecutionKey } from '../shared/dto/stack-execution.js';
import type { DaemonStateStore } from '../daemon/daemon-state-store.service.js';

export interface RuntimeApplicationResumeRequest {
  digest: string;
  project: string;
  stack: string;
  review?: string;
}

export function localRecoveryController(home: string, executable: string, pid: number) {
  const artifact = path.basename(path.dirname(executable));
  if (!/^[a-f0-9]{64}$/.test(artifact) || executable !== path.join(home, 'runtime/releases', artifact, 'node') ||
      !Number.isSafeInteger(pid) || pid <= 0) throw Error('Application recovery requires an installed local controller');
  return { artifact, pid };
}

export function interruptedApplicationStack(receipt: RuntimeUpdateReceipt | null, home: string, request: RuntimeApplicationResumeRequest) {
  if (!receipt || !/^[a-f0-9]{64}$/.test(request.digest) || receipt.digest !== request.digest ||
      receipt.plan.instance !== home || receipt.phase !== 'recovery-required' || !receipt.plan.configuration ||
      (request.review !== undefined && !/^[a-f0-9]{64}$/.test(request.review)))
    throw Error('Application recovery requires the exact interrupted local update');
  const previous = receipt.restoreAttempted === true;
  if (Boolean(receipt.rollbackOwner) !== previous) throw Error('The previous owner retirement has not settled');
  const stack = receipt.plan.stacks.find(s => s.project === request.project && s.stack === request.stack);
  if (!stack?.enabled || stack.selection.kind !== 'working-tree')
    throw Error('This update did not review an enabled local working tree for this stack');
  return { stack, configuration: receipt.plan.configuration.sha256, direction: previous ? 'previous' as const : 'target' as const,
    ownerArtifact: previous ? receipt.plan.before.owner : receipt.plan.target.artifact };
}

export function assertAttemptedApplicationOwner(store: Pick<DaemonStateStore, 'kvGetSync'>, receipt: RuntimeUpdateReceipt,
  stack: RuntimeRestartStack, direction: 'previous' | 'target', owner: NonNullable<ApplicationRuntime['execution']>) {
  const claim = store.kvGetSync<{ digest: string; previous?: unknown; target?: unknown }>(
    'lifecycle:cold-start:' + stackExecutionKey(stack), { strict: true });
  if (!owner.lifetime || claim?.digest !== receipt.digest || !isDeepStrictEqual(claim[direction], {
    ownerId: owner.ownerId, ownerPid: owner.pid, ownerLifetime: owner.lifetime,
  }) || owner.ownerId === receipt.plan.before.ownerId || owner.ownerId === receipt.rollbackOwner?.ownerId)
    throw Error('The current owner does not hold the recorded stack start');
}

/** Qualify only a skipped dependency wave. A registered, stopped or previously
 * attempted child belongs to normal application supervision. */
export function deferredRuntimeApplications(stack: RuntimeRestartStack, apps: IStackInfo['apps'],
  errors: Readonly<Record<string, string>>, registered: ReadonlySet<string>) {
  return stack.entries.flatMap(entry => {
    const app = apps.find(a => a.name === entry.name);
    if (!app || app.status !== 'stopped' || app.generation || app.pid || registered.has(app.handleKey)) return [];
    const dependencies = entry.dependsOn ?? [];
    if (!dependencies.some(name => errors[entry.name] === 'dependency ' + name + ' did not start')) return [];
    if (!dependencies.every(name => apps.some(a => a.name === name && a.status === 'online' && a.generation &&
        (a.health === 'healthy' || a.health === 'degraded')))) return [];
    return [app.handleKey];
  }).sort();
}
