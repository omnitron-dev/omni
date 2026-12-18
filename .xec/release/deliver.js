import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { getExecutionSignal } from '@xec-sh/core';
import { withKernelFileLock } from '@xec-sh/ops/utils/file-lock';
import { saveEvidence } from '../evidence.js';

const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const ref = (nodeId, path) => ({ nodeId, rootId: 'system', path });
const hash = data => createHash('sha256').update(data).digest('hex');
const read = file => readFile(file, 'utf8').then(JSON.parse, e => {
  if (e.code !== 'ENOENT') throw e;
  return undefined;
});

// A copy can outlive the requesting connection. Record intent before the RPC,
// then bind to one exact source generation and publication. Never submit twice.
async function transfer(files, request, journal, notify, signal, resume) {
  const identity = hash(JSON.stringify(request));
  const saved = await read(journal);
  if (saved && saved.identity !== identity) throw Error('Files transfer inputs changed');
  const observe = async () => {
    const rows = (await files.transfers()).filter(row =>
      isDeepStrictEqual(row.source, request.sources) && isDeepStrictEqual(row.destination, request.destination));
    if (rows.length > 1 || (rows.length && (!rows[0].id || !isDeepStrictEqual(rows[0].archive, request.archive))))
      throw Error('Ambiguous Files publication');
    return rows[0];
  };
  let id = saved?.id;
  let row = await observe();
  if (!row && !saved) {
    await saveEvidence(journal, { identity });
    signal?.throwIfAborted();
    try { id = (await files.copy(request)).id; }
    catch (error) {
      // Only a matching controller observation can resolve an unknown outcome.
      for (let i = 0; i < 4 && !(row = await observe()); i++) await delay(2500, undefined, { signal });
      if (!row) throw Error('Files outcome unknown. Check the original transfer and repeat intake to observe it', { cause: error });
    }
  }
  const deadline = performance.now() + 60 * 60_000;
  let previous, resumes = saved?.resumes ?? 0;
  for (;;) {
    signal?.throwIfAborted();
    row ??= await observe();
    if (!row || (id && row.id !== id)) throw Error('Original Files transfer not found. Inspect the Files queue');
    id = row.id;
    if (!previous && !saved?.id) await saveEvidence(journal, { identity, id });
    const progress = { transfer: id, phase: row.phase, state: row.state, bytes: row.bytes,
      totalBytes: row.totalBytes, files: row.completedFiles, totalFiles: row.totalFiles,
      ...(row.reusedBytes && { reusedBytes: row.reusedBytes }),
      // The wire counter stops moving before extraction starts. Compare bytes
      // restored against the uncompressed source, not the padded tar length.
      ...(row.sourceBytes !== undefined && { sourceBytes: row.sourceBytes }),
      ...(row.preparedBytes !== undefined && { preparedBytes: row.preparedBytes }),
      ...(row.restoredBytes !== undefined && { restoredBytes: row.restoredBytes }),
      ...(row.publication !== undefined && { publication: row.publication }) };
    if (!isDeepStrictEqual(progress, previous)) notify(progress);
    previous = progress;
    if (row.state === 'completed') {
      if (!(row.totalFiles > 0) || row.completedFiles !== row.totalFiles || row.bytes !== row.totalBytes ||
          (request.archive && row.publication !== 'complete')) throw Error('Incomplete Files publication ' + id);
      return id;
    }
    // Respect deliberate pauses and cancellations. Only continue this exact
    // copy, on the original controller cursor, with a durable retry budget.
    if (resume && resumes < 3 && !row.cleanupPending && performance.now() < deadline &&
        (row.state === 'interrupted' || (row.state === 'failed' &&
          /ECONNRESET|ETIMEDOUT|broken pipe|connection (lost|closed|reset)|mesh disconnected/i.test(row.error ?? '')))) {
      await delay(2000 * 2 ** resumes, undefined, { signal });
      const current = await observe();
      if (current?.id !== id || current.state !== row.state || current.updatedAt !== row.updatedAt) {
        row = current;
        continue;
      }
      await saveEvidence(journal, { identity, id, resumes: ++resumes });
      signal?.throwIfAborted();
      await files.controlTransfer({ id, action: 'resume' });
      row = undefined;
      continue;
    }
    if (!['running', 'planning'].includes(row.state) || performance.now() >= deadline)
      throw Error('Inspect transfer ' + id + ' in Files before resuming intake');
    await delay(5000, undefined, { signal });
    row = undefined;
  }
}

async function prepare(projects, scope, issued, nodeId, fileTransferId, journal, onVerified) {
  const { release, commit, storeRoot, sourceRoot, manifestSha256, declarationsSha256 } = issued;
  const input = { ...scope, release, fileTransferId, input: { storeRoot, sourceRoot, nodeId, manifestSha256, declarationsSha256 } };
  const identity = hash(JSON.stringify(input));
  const saved = await read(journal);
  if (saved && saved.identity !== identity) throw Error('Release preparation inputs changed');
  const find = async () => {
    const attempts = (await projects.listRemoteReleasePreparations(scope)).filter(a =>
      a.project === scope.project && a.stack === scope.stack && a.nodeId === nodeId &&
      a.release === release && a.fileTransferId === fileTransferId);
    if (attempts.length > 1) throw Error('Ambiguous release preparation');
    return attempts[0];
  };
  let attempt = await find();
  if (!attempt && !saved) {
    await saveEvidence(journal, { identity });
    try { await projects.prepareRemoteReleaseSource(input); }
    catch (error) {
      attempt = await find();
      if (!attempt) throw Error('Inspect the original preparation in Deployments before resuming', { cause: error });
    }
    attempt ??= await find();
  }
  // The original RPC may have disconnected while the recipient was still
  // expanding the release. Observe that exact attempt, never reissue it.
  if (attempt?.state === 'checking') {
    const signal = getExecutionSignal();
    const deadline = performance.now() + 60 * 60_000;
    const attemptId = attempt.attemptId;
    if (!attemptId || attempt.manifestSha256 !== manifestSha256 || (saved?.attemptId && saved.attemptId !== attemptId))
      throw Error('The pending release preparation does not match this delivery');
    if (!saved?.attemptId) await saveEvidence(journal, { identity, attemptId });
    do {
      await delay(2000, undefined, { signal });
      attempt = await find();
      if (attempt?.attemptId !== attemptId || attempt.manifestSha256 !== manifestSha256)
        throw Error('The original release preparation changed while awaiting its receipt');
    } while (attempt.state === 'checking' && performance.now() < deadline);
  }
  if (attempt?.state !== 'prepared' || !digest(attempt.preparedDigest) || !attempt.attemptId ||
      (saved?.attemptId && saved.attemptId !== attempt.attemptId) ||
      attempt.manifestSha256 !== manifestSha256 || attempt.producer?.gates?.length !== issued.gates ||
      !attempt.producer.gates.every(gate => gate.status === 'passed'))
    throw Error('Inspect release preparation in Deployments: ' + (attempt?.state ?? 'no confirmed outcome'));
  const receipt = await projects.checkRemoteReleaseSource({ ...scope, release, digest: attempt.preparedDigest });
  if (receipt.protocol !== 1 || receipt.project !== scope.project || receipt.stack !== scope.stack ||
      receipt.release !== release || receipt.commit !== commit || receipt.digest !== attempt.preparedDigest ||
      receipt.manifestSha256 !== manifestSha256 || receipt.declarationsSha256 !== declarationsSha256 || receipt.nodeId !== nodeId)
    throw Error('Controller receipt differs from the accepted issuer run');
  const publication = { identity, digest: receipt.digest, attemptId: attempt.attemptId, fileTransferId };
  if (saved?.digest && !isDeepStrictEqual(publication, saved)) throw Error('Controller changed the prepared release');
  await saveEvidence(journal, publication);
  onVerified?.(receipt);
  return publication;
}

// Staging a repair must also work before a partial launch has a confirmation.
// Only the same recorded recipient may receive bytes. The deployment admission
// and launch confirmation remain separate controller operations.
export async function deliveryRecipient(current, profile, release) {
  const { project, stack, nodeId } = profile;
  const { launchConfirmation, selectedRelease: selected, deploymentOperation: op,
    stopOperation: stop, runtimeScope, placements, apps } = current;
  if (launchConfirmation) {
    if (launchConfirmation.nodeId !== nodeId) throw Error('Delivery requires the registered serving recipient');
    return { nodeId, launch: launchConfirmation.id, manifest: launchConfirmation.manifestSha256 };
  }
  const target = stop?.nodes?.[0], placement = placements?.[0];
  if (runtimeScope?.project !== project || runtimeScope.stack !== stack ||
      !selected?.id || selected.id === release || !digest(selected.manifestSha256) ||
      op?.phase !== 'starting' || op.nodeId !== nodeId || !digest(op.review) ||
      op.release !== selected.id || op.manifestSha256 !== selected.manifestSha256 ||
      stop?.phase !== 'stopped' || stop.intentCommitted !== true || !stop.id ||
      stop.id !== op.stopId || stop.deploymentReview !== op.review || stop.nodes?.length !== 1 ||
      target?.outcome !== 'stopped' || target.nodeId !== nodeId || !target.node ||
      !placement?.appsObserved || placement.errors?.length || !apps?.length ||
      placement.apps?.length !== apps.length || new Set(apps.map(app => app.name)).size !== apps.length ||
      !apps.every(app => placement.apps.some(item => item.name === app.name)))
    throw Error('Delivery requires the registered serving recipient or its reviewed partial start');
  const { accountsForPartialStart } = await import('../../apps/omnitron/dist/project/remote-release-deployment.js');
  if (!accountsForPartialStart(current, selected, target.node))
    throw Error('The recipient owner did not verify the partial launch');
  return { nodeId, review: op.review, stop: stop.id, node: target.node, release: selected.id, manifest: selected.manifestSha256 };
}

export async function deliver(profile, issued, destination, services, notify = () => {}) {
  const { project, stack, nodeId } = profile;
  const { release, declarationsSha256 } = issued;
  if (typeof destination !== 'string' || !/^(?:[\w.-]+\/)*\.omnitron\/releases$/.test(destination) ||
      destination.split('/').some(part => part === '.' || part === '..')) throw Error('Expected the node-relative Omnitron releases directory');
  const { projects, files } = services;
  const scope = { project, stack };
  const signal = getExecutionSignal();
  const key = hash(JSON.stringify({ ...scope, nodeId, release }));
  const journal = issued.storeRoot + '.delivery-' + key;
  return withKernelFileLock(journal + '.lock', async () => {
    const inspect = async () => deliveryRecipient(await projects.getStack(scope), profile, release);
    const recipient = await inspect();
    const recheck = async () => {
      if (!isDeepStrictEqual(recipient, await inspect())) throw Error('Delivery recipient changed during staging');
    };
    const copy = async (path, target, archive) => {
      const source = ref('local', issued.storeRoot.slice(1) + '/' + path);
      const { version } = await files.stat(source);
      if (!digest(version)) throw Error('Files did not confirm the source version');
      const request = { sources: [{ ...source, version }], destination: ref(nodeId, target),
        ...(archive && { archive: { format: 'tar', output: 'directory', name: release } }) };
      return transfer(files, request, journal + (archive ? '.archive' : '.declaration'), notify, signal, services.resume);
    };
    const declaration = '.remote-sources/' + declarationsSha256 + '.json';
    await copy(declaration, destination + '/.remote-sources', false);
    const remote = await files.readText(ref(nodeId, destination + '/' + declaration));
    if (hash(remote.content) !== declarationsSha256) throw Error('Delivered declaration differs from the producer');
    await recheck();
    const id = await copy(release, destination, true);
    signal?.throwIfAborted();
    await recheck();
    return prepare(projects, scope, issued, nodeId, id, journal + '.prepared', services.onVerified);
  });
}
