import { createDaemonClient } from '../daemon/daemon-client.js';
import type { FleetNode, IOmnitronFleetService } from '../shared/dto/services.js';
import { requireDaemon } from './daemon-required.js';
import { emitError, emitInfo, emitJson } from './output.js';

type Request =
  | { kind: 'list' }
  | { kind: 'drain'; nodeId: string; apply: boolean }
  | { kind: 'resume' | 'release-offline'; nodeId: string; apply: boolean; revision?: string | undefined };

// Fleet membership and the remote server catalog use different identifiers.
// Return only the fields needed for a placement decision, never registration metadata.
function describe({ id, address, port, status, lastHeartbeat, heartbeatFresh, drainRevision }: FleetNode) {
  return { id, address, port, status, lastHeartbeat, heartbeatFresh, drainRevision };
}

function show(node: ReturnType<typeof describe>) {
  const heartbeat = node.heartbeatFresh === true ? 'fresh' : 'unconfirmed';
  emitInfo(
    `${node.id}  ${node.address}:${node.port}  ${node.status}  heartbeat ${heartbeat}` +
      (node.drainRevision ? `  revision ${node.drainRevision}` : '')
  );
}

export async function fleetMembershipCommand(request: Request): Promise<void> {
  const client = createDaemonClient();
  try {
    if (!(await requireDaemon(client, 'cannot inspect Fleet membership'))) {
      process.exitCode = 1;
      return;
    }
    const fleet = await client.service<IOmnitronFleetService>('OmnitronFleet');
    if (request.kind === 'list') {
      const nodes = (await fleet.listNodes()).map(describe);
      if (!emitJson({ nodes })) {
        if (!nodes.length) emitInfo('No registered Fleet members.');
        for (const node of nodes) show(node);
      }
      return;
    }

    const { nodeId } = request;
    const member = await fleet.getNode({ nodeId });
    if (!member || member.id !== nodeId) throw new Error('Use the exact Fleet member ID from fleet list');
    const node = describe(member);
    if (typeof node.heartbeatFresh !== 'boolean' || node.drainRevision === undefined)
      throw new Error('The controller does not report versioned Fleet holds');
    if (request.kind !== 'drain' && (node.status !== 'draining' || !node.drainRevision))
      throw new Error('This Fleet member has no placement hold');
    if (!request.apply) {
      if (!emitJson({ action: request.kind, applied: false, node })) {
        show(node);
        if (request.kind === 'drain')
          emitInfo('Review only. Use --apply to hold new placements. Existing processes and traffic are unchanged.');
        else if (request.kind === 'release-offline')
          emitInfo(
            'Review only. An administrator can clear the hold for an offline member with --apply --revision <revision>. New placements may target the endpoint.'
          );
        else emitInfo('Review only. A fresh heartbeat and --apply --revision <revision> are required to resume.');
      }
      return;
    }
    if (request.kind !== 'drain') {
      if (!request.revision || request.revision !== node.drainRevision)
        throw new Error('Use --revision matching the current Fleet hold');
      const offline = request.kind === 'release-offline';
      if (node.heartbeatFresh === offline)
        throw new Error(offline ? 'The Fleet member is still active' : 'Resume requires a fresh heartbeat');
      const decision = { nodeId, drainRevision: request.revision };
      const result = offline ? await fleet.releaseOfflineNode(decision) : await fleet.resumeNode(decision);
      if (result.success !== true) throw new Error('Fleet release was not confirmed');
      if (!emitJson({ action: request.kind, applied: true, ...decision }))
        emitInfo(`Cleared the reviewed placement hold on ${nodeId} as ${offline ? 'offline' : 'online'}.`);
    } else {
      const result = await fleet.drainNode({ nodeId });
      if (result.success !== true || !result.drainRevision) throw new Error('Fleet hold was not confirmed');
      if (!emitJson({ action: 'drain', applied: true, nodeId, drainRevision: result.drainRevision }))
        emitInfo(`Held new placements on ${nodeId}. Revision ${result.drainRevision}. Existing traffic is unchanged.`);
    }
  } catch (error) {
    emitError((error as Error).message);
    process.exitCode = 1;
  } finally {
    await client.disconnect();
  }
}
