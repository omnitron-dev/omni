import { setTimeout as delay } from 'node:timers/promises';
import { createDaemonClient } from '../daemon/daemon-client.js';
import { requireDaemon } from './daemon-required.js';
import { emitError, emitJson, emitStep, emitSuccess } from './output.js';
import { resolveNodeArgument } from './node.js';
import type { IOmnitronNodesService, IOmnitronAlertsService } from '../shared/dto/services.js';
import type { AlertDrillStart, AlertDrillEvidence } from '../shared/dto/alerts.js';

export async function alertDrillCommand(name: string, options: { reconnect?: boolean }) {
  const client = createDaemonClient(undefined, 90_000);
  let issued: AlertDrillStart | undefined;
  let evidence: AlertDrillEvidence | undefined;
  try {
    if (!await requireDaemon(client)) return;
    const nodes = await client.service<IOmnitronNodesService>('OmnitronNodes');
    const alerts = await client.service<IOmnitronAlertsService>('OmnitronAlerts');
    const lookup = resolveNodeArgument(name, await nodes.listNodes());
    if (lookup.kind !== 'found' || lookup.node.isLocal) throw Error('Select one registered remote node');
    const nodeId = lookup.node.id;
    const reconnect = options.reconnect === true;
    issued = await nodes.startAlertDrill({ nodeId, reconnect });
    if (issued.nodeId !== nodeId || !!issued.reconnect !== reconnect) throw Error('Unconfirmed drill admission');
    const ticket = issued.ticket;
    emitStep('Queued TEST incident ' + ticket.eventId);
    const end = Date.now() + 180_000;
    do {
      evidence = await nodes.inspectAlertDrill({ nodeId, ticket });
      if (evidence.nodeId !== nodeId || evidence.eventId !== ticket.eventId || evidence.state === 'failed')
        throw Error('Drill evidence was rejected or the node changed');
      if (evidence.state === 'confirmed') {
        const id = evidence.projectionId;
        const events = await alerts.getEvents({ limit: 200 });
        const matches = events.filter(e => e.id === id);
        const event = matches[0];
        if (matches.length !== 1 || event?.node !== nodeId || event.status !== 'resolved'
          || event.firedAt !== ticket.firedAt || event.resolvedAt !== ticket.resolvedAt || event.annotations?.['drill'] !== true)
          throw Error('The expected TEST incident is not visible in controller Alerts history');
        const result = { ...issued, evidence, history: { id, node: event.node, status: event.status, value: event.value } };
        if (!emitJson(result)) emitSuccess(JSON.stringify(result, null, 2));
        return;
      }
      await delay(2500);
    } while (Date.now() < end);
    throw Error('Timed out waiting for both retained drill receipts');
  } catch (e) {
    emitError((e as Error).message, { issued, evidence }); process.exitCode = 1;
  } finally { await client.disconnect(); }
}
