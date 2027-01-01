import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createDaemonClient, LONG_REQUEST_TIMEOUT } from '../daemon/daemon-client.js';
import { isSshHostFingerprint } from '../services/node-host-key.js';
import type { IOmnitronNodesService, KernelCatalogEntry, KernelRollout } from '../shared/dto/services.js';
import { requireDaemon } from './daemon-required.js';
import { emitError, emitInfo, emitJson } from './output.js';
import { resolveNodeArgument } from './node.js';

type Request =
  | { kind: 'delivery-recipient'; node: string }
  | { kind: 'recover-stage-fence'; node: string; inspector: string; action: 'prepare' | 'finish'; recordId: string }
  | { kind: 'inspect-stage-fence'; node: string; inspector: string; recordId?: string }
  | { kind: 'plan'; commit: string; nodes: string[]; apply: boolean; wait?: boolean; stage?: boolean; requestId?: string }
  | { kind: 'apply'; id: string; wait?: boolean }
  | { kind: 'reconcile'; id: string; supersededBy?: string }
  | { kind: 'status'; id: string | undefined; wait: boolean };

function builds(entries: KernelCatalogEntry[]) {
  if (emitJson(entries)) return;
  if (!entries.length) emitInfo('The controller catalog is empty. Import qualified builds with omnitron fleet rollout import <runtime>.');
  for (const entry of entries) emitInfo(`${entry.commit}  ${entry.platform}/${entry.arch}  ${entry.nodeVersion}  ${entry.artifact}`);
}

export async function importFleetBuilds(directories: string[]): Promise<void> {
  const imported: KernelCatalogEntry[] = [];
  try {
    const { importKernelBuild } = await import('../services/kernel-catalog.js');
    for (const directory of directories) imported.push(await importKernelBuild(path.resolve(directory)));
    builds(imported);
  } catch (error) { emitError((error as Error).message, { imported }); process.exitCode = 1; }
}

export async function listFleetBuilds(): Promise<void> {
  const client = createDaemonClient();
  try {
    if (!(await requireDaemon(client, 'cannot inspect the controller catalog'))) { process.exitCode = 1; return; }
    const nodes = await client.service<IOmnitronNodesService>('OmnitronNodes');
    builds(await nodes.listKernelBuilds());
  } catch (error) { emitError((error as Error).message); process.exitCode = 1; }
  finally { await client.disconnect(); }
}

function show(plan: KernelRollout): void {
  emitInfo(`Rollout ${plan.id} · ${plan.state} · ${plan.commit}`);
  for (const node of plan.targets) {
    const from = node.previous?.slice(0, 12) ?? '?';
    const to = node.candidate?.slice(0, 12) ?? '?';
    emitInfo(`  ${node.name}  ${node.state}  ${from} → ${to}${node.reason ? ' · ' + node.reason : ''}`);
    if (node.preflightSelectionRevision !== undefined)
      emitInfo(`    Selection revision at preflight ${node.preflightSelectionRevision}`);
    for (const backup of node.previous !== node.candidate ? node.backupOperations ?? [] : []) emitInfo(`    Reviewed backup cancellation: ${backup.id} · revision ${backup.revision} · ` +
      backup.resources.map(resource => [resource.project, resource.stack, resource.name].filter(Boolean).join('/')).join(', '));
  }
  if (plan.reason) emitInfo(plan.reason);
}

async function follow(nodes: IOmnitronNodesService, plan: KernelRollout, phase: 'planning' | 'running') {
  const id = plan.id;
  let lastUpdate: string | undefined;
  while (plan.state === phase) {
    if (plan.updatedAt !== lastUpdate) show(plan);
    lastUpdate = plan.updatedAt;
    await delay(2000);
    const next = await nodes.getKernelRollout({ id });
    if (!next || next.id !== id) throw new Error(`Controller could not confirm rollout ${id}`);
    plan = next;
  }
  return plan;
}

export async function fleetRolloutCommand(request: Request): Promise<void> {
  const client = createDaemonClient(undefined, LONG_REQUEST_TIMEOUT);
  let operationId = 'id' in request ? request.id : undefined;
  try {
    if (!(await requireDaemon(client, 'cannot inspect the fleet rollout'))) { process.exitCode = 1; return; }
    const nodes = await client.service<IOmnitronNodesService>('OmnitronNodes');
    if (request.kind === 'delivery-recipient' || request.kind === 'inspect-stage-fence' || request.kind === 'recover-stage-fence') {
      const match = resolveNodeArgument(request.node, await nodes.listNodes());
      if (match.kind !== 'found' || match.node.isLocal) throw Error('Select one unambiguous registered remote node');
      if (request.kind === 'delivery-recipient') {
        const { nodeId, sshFingerprint, endpointSha256 } = await nodes.getSystemDeliveryRecipient({ nodeId: match.node.id });
        if (nodeId !== match.node.id || !isSshHostFingerprint(sshFingerprint) ||
            typeof endpointSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(endpointSha256))
          throw Error('Controller did not confirm the requested delivery recipient');
        if (!emitJson({ nodeId, sshFingerprint, endpointSha256 })) emitInfo(`${nodeId}  ${sshFingerprint}  ${endpointSha256}`);
        return;
      }
      if (request.kind === 'recover-stage-fence') {
        const result = await nodes.recoverLegacyStageFence({ action: request.action, nodeId: match.node.id, inspectorArtifact: request.inspector, recordId: request.recordId });
        if (result.recordId !== request.recordId || result.nodeId !== match.node.id || result.inspectorArtifact !== request.inspector ||
            result.record.id !== request.recordId || (request.action === 'finish' && result.state !== 'interrupted'))
          throw Error('Controller did not confirm stage recovery');
        if (!emitJson(result)) emitInfo('Legacy passive stage ' + result.recordId + ': ' + result.state + (result.decision ? ', command outcome unknown' : ''));
        return;
      }
      const report = await nodes.inspectLegacyStageFence({ nodeId: match.node.id, inspectorArtifact: request.inspector,
        ...(request.recordId !== undefined && { recordId: request.recordId }) });
      if (report.nodeId !== match.node.id || report.inspectorArtifact !== request.inspector || report.state !== 'unresolved-legacy-stage' ||
          report.record?.id !== request.recordId || !/^[a-f0-9]{64}$/.test(report.endpointSha256))
        throw Error('Controller did not confirm the requested machine fence');
      if (!emitJson(report)) {
        if (report.record) emitInfo(`Observation ${report.record.id} recorded at ${report.record.at} by ${report.record.actorId}`);
        emitInfo(`Unresolved passive stage on ${report.nodeId}, boot ${report.bootId}, command ${report.commandId}`);
        emitInfo(`Lease SHA-256 ${report.leaseSha256}, execution SHA-256 ${report.executionSha256}`);
      }
      return;
    }
    let plan: KernelRollout | null;
    if (request.kind === 'plan') {
      const nodeIds: string[] = [];
      if (request.nodes.length) {
        const inventory = await nodes.listNodes();
        for (const name of request.nodes) {
          const match = resolveNodeArgument(name, inventory);
          if (match.kind !== 'found') throw new Error(`Node '${name}' is ${match.kind === 'ambiguous' ? 'ambiguous' : 'not registered'}`);
          if (match.node.isLocal) throw new Error('Use backend upgrade for the local controller; fleet rollout selects remote nodes');
          if (nodeIds.includes(match.node.id)) throw new Error(`Node '${name}' selects the same target more than once`);
          nodeIds.push(match.node.id);
        }
      }
      operationId = request.requestId ?? randomUUID();
      plan = await nodes.planKernelRollout({ requestId: operationId, commit: request.commit,
        ...(nodeIds.length > 0 && { nodeIds }), ...(request.stage && { stage: true }) });
      if (plan.id !== operationId) throw new Error(`Controller did not confirm the requested rollout ${operationId}`);
      if (request.apply || request.wait) plan = await follow(nodes, plan, 'planning');
      if (request.apply && plan.state === 'planned') plan = await nodes.startKernelRollout({ id: plan.id });
    } else if (request.kind === 'apply') {
      plan = await nodes.startKernelRollout({ id: request.id });
    } else if (request.kind === 'reconcile') {
      if (request.supersededBy === undefined) plan = await nodes.reconcileKernelRollout({ id: request.id });
      else {
        const commit = request.supersededBy;
        if (!/^[a-f0-9]{40}$/.test(commit)) throw Error('Supply the full installed replacement commit');
        plan = await nodes.reconcileSupersededKernelRollout({ id: request.id, commit });
        const observed = plan?.targets.filter(t => t.supersession);
        if (plan?.state !== 'failed' || observed?.length !== 1 || observed[0]!.state !== 'failed' ||
            observed[0]!.supersession?.commit !== commit)
          throw Error('Controller did not confirm the requested replacement');
      }
    } else {
      plan = await nodes.getKernelRollout(request.id ? { id: request.id } : {});
    }
    if (plan && operationId && plan.id !== operationId) throw new Error(`Controller returned another rollout receipt for ${operationId}`);
    operationId = plan?.id ?? operationId;
    if (request.kind !== 'reconcile' && request.wait && plan) {
      plan = await follow(nodes, plan, 'planning');
      plan = await follow(nodes, plan, 'running');
    }
    if (!plan) {
      if (operationId) throw new Error(`Rollout ${operationId} was not found`);
      if (!emitJson(null)) emitInfo('No kernel rollout has been planned.');
      return;
    }
    if (!emitJson(plan)) {
      show(plan);
      if (plan.state === 'planned') emitInfo(`Review full runtime hashes with --json. Start with omnitron fleet rollout apply ${plan.id}`);
      if (plan.state === 'running' || plan.state === 'planning') emitInfo(`Follow with omnitron fleet rollout status ${plan.id} --wait`);
      if (plan.state === 'uncertain') emitInfo(`Observe the recorded outcome without replaying activation with omnitron fleet rollout reconcile ${plan.id}`);
    }
    if (['blocked', 'failed', 'uncertain'].includes(plan.state) &&
        !(request.kind === 'reconcile' && request.supersededBy !== undefined)) process.exitCode = 1;
  } catch (error) {
    const message = (error as Error).message;
    if (operationId) {
      emitError(message + `. Check with omnitron fleet rollout status ${operationId}`, { rolloutId: operationId });
    } else emitError(message);
    process.exitCode = 1;
  } finally { await client.disconnect(); }
}
