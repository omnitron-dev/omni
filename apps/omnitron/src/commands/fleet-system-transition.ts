import { isDeepStrictEqual } from 'node:util';
import { createDaemonClient } from '../daemon/daemon-client.js';
import { checkTransitionReply, loadTransition, readTransitionJournal, transitionRequest } from '../services/fleet-system-transition.js';
import { fleetTransitionSucceeded } from '../shared/dto/nodes.js';
import { fleetTransitionTiming, transitionTransportCode } from '../shared/fleet-transition-timing.js';
import type { IOmnitronNodesService } from '../shared/dto/services.js';
import { requireDaemon } from './daemon-required.js';
import { emitError, emitInfo, emitJson } from './output.js';
import { revalidateRequest, sealRequest } from '../shared/system-preview.js';

export async function fleetSystemSeal(operation: string, inboxId: string, options: { revision: string }) {
  let client: ReturnType<typeof createDaemonClient> | undefined;
  try {
    if (!/^[1-9]\d*$/.test(options.revision)) throw Error('Invalid selection revision');
    const request = sealRequest.parse({ ...options, operation, inboxId, revision: Number(options.revision) });
    const { loadSeal, checkSealReply } = await import('../services/fleet-system-seal.js');
    const input = await loadSeal(request);
    client = createDaemonClient(undefined, fleetTransitionTiming.rpc);
    if (!(await requireDaemon(client, 'cannot verify the preparation seal'))) { process.exitCode = 1; return; }
    const nodes = await client.service<IOmnitronNodesService>('OmnitronNodes');
    const response = checkSealReply(input, await nodes.sealSystemPreparation(request));
    const next = { ...request, operation: request.operation === 'seal' ? 'observe' as const : request.operation };
    if (!isDeepStrictEqual(await loadSeal(next), { ...input, q: next }))
      throw Error('The original seal inputs changed');
    if (!emitJson(response)) emitInfo('Preparation seal ' + response.phase + ' · ' + response.sealReview);
  } catch {
    emitError('Unconfirmed direct preparation seal. Inspect the original request. Never repeat preparation or seal.');
    process.exitCode = 1;
  } finally { await client?.disconnect(); }
}

export async function fleetSystemRevalidation(operation: string, inboxId: string, options: { revision: string }) {
  let client: ReturnType<typeof createDaemonClient> | undefined;
  try {
    if (typeof options.revision !== 'string' || !/^[1-9]\d*$/.test(options.revision)) throw Error('Invalid selection revision');
    const request = revalidateRequest.parse({ ...options, operation, inboxId, revision: Number(options.revision) });
    const { loadRevalidation, checkedRevalidationReceipt } = await import('../services/fleet-system-seal.js');
    const input = await loadRevalidation(request);
    client = createDaemonClient(undefined, fleetTransitionTiming.rpc);
    if (!(await requireDaemon(client, 'cannot revalidate the sealed preparation'))) { process.exitCode = 1; return; }
    const nodes = await client.service<IOmnitronNodesService>('OmnitronNodes');
    const response = await checkedRevalidationReceipt(input, await nodes.revalidateSystemPreparation(request));
    if (!emitJson(response)) emitInfo('Preserved stack revalidation ' + response.phase + ' · ' + response.revalidationReview);
  } catch {
    emitError('Unconfirmed system revalidation. Observe the original request after an uncertain apply. Never repeat apply.');
    process.exitCode = 1;
  } finally { await client?.disconnect(); }
}

export async function fleetSystemTransition(operation: string, inboxId: string, options: {
  manifest: string; recipientReview: string; revision: string; review?: string;
}) {
  let client: ReturnType<typeof createDaemonClient> | undefined;
  let awaitingReceipt = false;
  try {
    if (typeof options.revision !== 'string' || !/^[1-9]\d*$/.test(options.revision) ||
        !Number.isSafeInteger(Number(options.revision))) throw Error('Use a positive integer selection revision');
    const request = transitionRequest.parse({ ...options, operation: operation === 'status' ? 'prepare' : operation,
      inboxId, revision: Number(options.revision) });
    if (operation === 'status') {
      const journal = await readTransitionJournal(request);
      if (!emitJson(journal)) emitInfo(JSON.stringify(journal, null, 2));
      return;
    }
    const input = await loadTransition(request);
    client = createDaemonClient(undefined, fleetTransitionTiming.rpc);
    if (!(await requireDaemon(client, 'cannot verify the system transition'))) { process.exitCode = 1; return; }
    const nodes = await client.service<IOmnitronNodesService>('OmnitronNodes');
    awaitingReceipt = true;
    const response = await nodes.transitionSystemPair(request);
    if (operation === 'observe-external') {
      if (response.phase === 'pending') throw Error('The native acceptance is still unconfirmed.');
      const result = checkTransitionReply(input, response);
      const journal = await readTransitionJournal({ operation: 'prepare', inboxId, manifest: request.manifest,
        recipientReview: request.recipientReview, revision: request.revision });
      if (journal.phase !== 'accepted' || journal.externalReview !== request.review ||
          !isDeepStrictEqual(result, journal.receipt))
        throw Error('Missing audited external acceptance for the selected inbox');
      if (!emitJson(result)) emitInfo('Verified external acceptance · ' + result.review);
      return;
    }
    if (operation === 'observe' || operation === 'observe-prepare') {
      const journal = await readTransitionJournal({ operation: 'prepare', inboxId, manifest: request.manifest,
        recipientReview: request.recipientReview, revision: request.revision });
      const waiting = isDeepStrictEqual(response, { phase: 'pending' });
      if (waiting && !journal.pending) await loadTransition(request);
      const preparing = operation === 'observe-prepare';
      const outstanding = journal.pending === (preparing ? 'prepare' : 'apply');
      const terminal = preparing ? journal.phase === 'prepared' : ['accepted', 'rolled-back', 'aborted'].includes(journal.phase);
      if ((!preparing && journal.receipt?.review !== request.review) || (waiting ? !outstanding && !terminal
        : !terminal || !isDeepStrictEqual(checkTransitionReply(input, response), journal.receipt) || journal.phase !== response.phase))
        throw Error('The observed direct operation does not match the original controller journal');
      if (!emitJson(journal)) emitInfo(JSON.stringify(journal, null, 2));
      return;
    }
    const result = checkTransitionReply(input, response);
    awaitingReceipt = false;
    const summary = `System transition ${request.operation} returned ${result.phase} · review ${result.review}`;
    if (!fleetTransitionSucceeded(request.operation, result.phase)) {
      process.exitCode = 1;
      if (!emitJson(result, summary)) emitError(summary);
    } else if (!emitJson(result)) emitInfo(summary);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const reason = awaitingReceipt ? message + ' Check the original instance and operator receipts. Do not repeat the request.' : message;
    const code = awaitingReceipt ? transitionTransportCode(error) : undefined;
    emitError(code === undefined ? reason : { message: reason, code });
    process.exitCode = 1;
  } finally {
    await client?.disconnect();
  }
}
