import { isDeepStrictEqual } from 'node:util';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { readOwnedServiceBytes } from '../commands/service-record.js';
import { inboxIdPattern } from '../commands/system-delivery-site.js';
import { parsePairPlan, type PairPlan } from '../commands/systemd-pair-plan.js';
import type { FleetTransitionRequest, FleetTransitionReceipt } from '../shared/dto/nodes.js';
import { shellEscape } from '../shared/shell-escape.js';
import { emptySystemIntent } from '../shared/system-preview.js';
import { fleetTransitionTiming } from '../shared/fleet-transition-timing.js';
import { checkDeliveryReply, deliveryCommand, type DeliveryAuthority } from './fleet-delivery.js';
import { loadDelivery, recordDelivery, sha } from './fleet-delivery-inputs.js';
import { deploymentExecuting } from './node-deploy-lease.js';
import { supervisedApply, transitionArgv } from './fleet-transition-argv.js';
import { retireAfterAcceptance, type RetentionAuthority } from './fleet-runtime-retention.js';
import { readPrepareDiagnostic } from './fleet-prepare-diagnostic.js';
import { stageFenceRecipient } from './legacy-stage-fence.js';
import type { RemoteDeployer } from './remote-deployer.service.js';

const digest = z.string().regex(/^[0-9a-f]{64}$/);
const external = 'observe-external';
export const transitionRequest = z.strictObject({
  operation: z.enum(['prepare', 'apply', 'recover', 'observe', 'observe-prepare', external]), inboxId: z.string().regex(inboxIdPattern),
  manifest: digest, recipientReview: digest, revision: z.int().positive().max(Number.MAX_SAFE_INTEGER - 2), review: digest.optional(),
}).refine(q => (q.operation === 'prepare' || q.operation === 'observe-prepare') === (q.review === undefined));
const receipt = z.strictObject({
  phase: z.enum(['prepared', 'accepted', 'rolled-back', 'aborted']),
  nativeReview: digest, residentReview: digest, review: digest, hostReview: digest,
  applications: z.int().nonnegative(), containers: z.int().nonnegative(), stacks: z.array(z.string()),
});
type Request = FleetTransitionRequest;
type Input = { q: Request; binding: PairPlan; delivery: Awaited<ReturnType<typeof loadDelivery>>;
  prepared?: FleetTransitionReceipt };
const read = (dir: string, name: string) => readOwnedServiceBytes(path.join(dir, name), process.getuid!(), 1024 ** 2, true);
const compact = (value: unknown) => Buffer.from(JSON.stringify(value));
const attempt = (op: Request['operation']) => 'transition-' + op + '-attempt.json';
const outcome = (op: Request['operation']) => 'transition-' + op + '-result.json';
const confirmed = (op: Request['operation']) => 'transition-' + op + '-confirmed.json';

function requireRecord(dir: string, file: string, expected: unknown) {
  if (!read(dir, file).equals(compact(expected))) throw Error('Original transition or delivery request changed');
}

export function checkTransitionReply({ q, binding, prepared }: Input, reply: unknown): FleetTransitionReceipt {
  const result = receipt.parse(reply);
  if (result.hostReview !== binding.hostReview || result.applications !== binding.apps.length ||
      (result.applications === 0 && (binding.ownerCommit !== binding.backendCommit || binding.previousBackend !== undefined ||
        binding.projects !== undefined || binding.stacks.length || binding.stackReviews.length ||
        binding.resources.schemaScope !== 'node' || binding.resources.database !== null ||
        binding.infrastructureDigest !== emptySystemIntent || result.containers !== 0)) ||
      result.containers !== binding.resources.containers.length ||
      !isDeepStrictEqual([...result.stacks].sort(), binding.stacks) ||
      (q.operation === 'prepare' || q.operation === 'observe-prepare' ? result.phase !== 'prepared' :
        q.operation === external ? binding.ownerCommit !== binding.backendCommit ||
          result.phase !== 'accepted' || result.review !== q.review :
        result.phase === 'prepared' || q.operation === 'recover' && result.phase === 'accepted' ||
        !prepared || result.review !== q.review ||
        !isDeepStrictEqual({ ...result, phase: 'prepared' }, prepared)))
    throw Error('Transition receipt does not match the reviewed host, selection and application inventory');
  return result;
}

/** No caller-supplied remote path, account or executable is accepted. */
async function transitionBinding(request: Request, home?: string) {
  const q = transitionRequest.parse(request);
  const { manifest, inboxId, recipientReview } = q;
  const delivery = await loadDelivery({ operation: 'inspect', manifest, inboxId, review: recipientReview }, home);
  const { dir, plan, b } = delivery;
  if (!plan || !b.planReview) throw Error('A separately delivered host plan is required');
  requireRecord(dir, 'attempt.json', { ...delivery.q, operation: 'plan' });
  const raw = read(dir, 'host.json');
  if (sha(raw) !== plan.planSha256) throw Error('Delivered host plan changed');
  const planData = JSON.parse(raw.toString('utf8'));
  const binding = parsePairPlan(planData, plan.hostReview);
  return { q, binding, delivery, planData };
}

const present = (dir: string, name: string) => !!fs.lstatSync(path.join(dir, name), { throwIfNoEntry: false });
function selectionFile({ b }: Input['delivery'], prepared: FleetTransitionReceipt) {
  const { nodeId, account, instance, state } = b;
  return 'resident-' + sha(JSON.stringify([nodeId, account, instance, state, prepared.residentReview])) + '.json';
}

/** Local controller evidence only. Never interpret a missing result as permission to dispatch. */
export async function readTransitionJournal(original: Request, home?: string) {
  const { q, binding, delivery, planData } = await transitionBinding(original, home);
  if (q.operation !== 'prepare') throw Error('Inspect the original selection without a new operation');
  const { dir, b } = delivery;
  const input: Input = { q, binding, delivery };
  const verified = JSON.parse(read(dir, 'verified.json').toString('utf8'));
  if (!isDeepStrictEqual(verified.request, { ...delivery.q, operation: 'plan' }))
    throw Error('Unconfirmed plan delivery request');
  checkDeliveryReply(delivery, 'inbox', verified.inbox);
  checkDeliveryReply(delivery, 'inspect', verified.observed);
  const files = ['prepare', 'apply', 'recover'] as const;
  const operations = [...files, external] as const;
  const snapshot = () => operations.map(op =>
    [present(dir, attempt(op)), present(dir, outcome(op)), present(dir, confirmed(op))]);
  const before = snapshot();
  const receipts: FleetTransitionReceipt[] = [];
  let pending: Request['operation'] | undefined;
  let appliedPhase: FleetTransitionReceipt['phase'] | undefined;
  let externalReview: string | undefined;
  const [issued, observed, auditedExternal] = before[files.length]!;
  // Never invent a Fleet prepare or apply. The native supervisor attested
  // the complete direct result from its own journal and the live instance.
  if (issued || (auditedExternal && !observed) || (observed && before.slice(0, files.length).some(row => row.some(Boolean))))
    throw Error('Conflicting external and controller transition records');
  if (observed) {
    const saved = JSON.parse(read(dir, outcome(external)).toString('utf8'));
    const request: Request = { ...q, operation: external, review: saved?.result?.review };
    const result = checkTransitionReply({ ...input, q: request }, saved?.result);
    const record = { request, result };
    requireRecord(dir, outcome(external), record);
    const file = selectionFile(delivery, result);
    if (auditedExternal || present(path.dirname(dir), file)) requireRecord(path.dirname(dir), file, request);
    if (auditedExternal) {
      requireRecord(dir, confirmed(external), sha(compact(record)));
      receipts.push(result);
    } else pending = external;
    externalReview = result.review;
  }
  for (const [index, op] of files.entries()) {
    const [started, finished, audited] = before[index]!;
    if (audited && !finished) throw Error('Orphan system transition confirmation');
    if (!started && !finished) continue;
    if (!started || index > 0 && !input.prepared ||
        op === 'recover' && !(before[1]![0] && (!before[1]![1] || appliedPhase === 'accepted')))
      throw Error('Inconsistent system transition journal');
    const expected: Request = op === 'prepare' ? q : { ...q, operation: op, review: input.prepared!.review };
    requireRecord(dir, attempt(op), expected);
    if (!finished) { pending = op; continue; }
    const result = checkTransitionReply({ ...input, q: expected }, JSON.parse(read(dir, outcome(op)).toString('utf8')));
    if (op === 'apply') appliedPhase = result.phase;
    if (!audited) { pending = op; continue; }
    requireRecord(dir, confirmed(op), { request: expected, result });
    if (op === 'prepare') input.prepared = result;
    receipts.push(result);
    pending = undefined;
  }
  // The consume-once record is flushed before the apply intent. A crash in
  // that gap must never authorize dispatch from another inbox or process.
  if (input.prepared) {
    const file = selectionFile(delivery, input.prepared);
    const parent = path.dirname(dir);
    if (present(parent, file)) {
      requireRecord(parent, file, { ...q, operation: 'apply', review: input.prepared.review });
      if (!before[1]![0]) pending = 'apply';
    } else if (before[1]![0]) throw Error('Missing selection consumption record');
  }
  if (!isDeepStrictEqual(before, snapshot())) throw Error('Transition journal changed while reading it');
  const last = receipts.at(-1);
  return {
    schema: 1, inboxId: q.inboxId, manifest: q.manifest, recipientReview: q.recipientReview, revision: q.revision,
    hostReview: binding.hostReview, nodeId: binding.nodeId, endpointSha256: b.endpointSha256, sshFingerprint: b.sshFingerprint,
    source: planData.host, ownerCommit: binding.ownerCommit, backendCommit: binding.backendCommit,
    targetCommit: binding.targetCommit, version: planData.publication.version,
    phase: pending ? 'unconfirmed' : last?.phase ?? 'delivered', ...(pending && { pending }),
    ...(last && { receipt: last }), ...(externalReview && { externalReview }),
  };
}

export async function loadTransition(request: Request, home?: string): Promise<Input> {
  const { q, binding, delivery } = await transitionBinding(request, home);
  const { manifest, inboxId, revision, recipientReview } = q;
  const { dir } = delivery;
  const initial: Request = { operation: 'prepare', inboxId, manifest, recipientReview, revision };
  const input: Input = { q, binding, delivery };
  if (q.operation === external) {
    const journal = await readTransitionJournal(initial, home);
    if (binding.ownerCommit !== binding.backendCommit ||
        (journal.phase !== 'delivered' && journal.externalReview !== q.review))
      throw Error('External acceptance requires an independently delivered direct plan without controller attempts');
    return input;
  }
  if ([attempt(external), outcome(external), confirmed(external)].some(file => present(dir, file)))
    throw Error('An external observation cannot authorize a controller transition');
  if (q.operation === 'observe-prepare') {
    if (binding.ownerCommit !== binding.backendCommit) throw Error('Only direct preparation supports observation');
    requireRecord(dir, attempt('prepare'), initial);
    const journal = await readTransitionJournal(initial, home);
    if (journal.pending !== 'prepare' && journal.phase !== 'prepared')
      throw Error('Only an unconsumed direct preparation may be observed');
  } else if (q.operation !== 'prepare') {
    requireRecord(dir, attempt('prepare'), initial);
    const prepared = checkTransitionReply({ ...input, q: initial }, JSON.parse(read(dir, outcome('prepare')).toString('utf8')));
    if (prepared.review !== q.review) throw Error('Use the original prepared transition digest');
    input.prepared = prepared;
    if (q.operation === 'apply' || q.operation === 'observe')
      requireRecord(dir, confirmed('prepare'), { request: initial, result: prepared });
    if (q.operation === 'observe') {
      if (binding.ownerCommit !== binding.backendCommit) throw Error('Only direct transitions support passive apply observation');
      const journal = await readTransitionJournal(initial, home);
      requireRecord(dir, attempt('apply'), { ...q, operation: 'apply' });
      const terminal = !journal.pending && ['accepted', 'rolled-back', 'aborted'].includes(journal.phase);
      if ((journal.pending !== 'apply' && !terminal) || present(dir, attempt('recover')))
        throw Error('Only the original direct apply may be observed');
    }
    if (q.operation === 'recover') {
      const apply = { ...q, operation: 'apply' as const };
      requireRecord(dir, attempt('apply'), apply);
      // Losing the apply reply must not disable explicit native recovery.
      if (fs.lstatSync(path.join(dir, outcome('apply')), { throwIfNoEntry: false })) {
        const applied = checkTransitionReply({ ...input, q: apply }, JSON.parse(read(dir, outcome('apply')).toString('utf8')));
        if (applied.phase !== 'accepted') throw Error('The original transition has already stopped or returned');
      }
    }
  }
  if (fs.lstatSync(path.join(dir, attempt(q.operation)), { throwIfNoEntry: false }))
    throw Error('Transition was already dispatched. Inspect the original receipts. Do not repeat the request.');
  return input;
}

type Authority = Pick<DeliveryAuthority, 'confirm' | 'resolve'> & RetentionAuthority & { audit(q: Request, phase: string): Promise<void> };
type Channel = Pick<RemoteDeployer, 'admitMaintenanceRuntime' | 'underLease' | 'readFromNode' | 'confirmLease'>;

const pending = { phase: 'pending' } as const;

export async function runFleetTransition(request: Request, authority: Authority, deployer: Channel, home?: string) {
  const input = await loadTransition(request, home);
  const { q, delivery } = input;
  const { dir, b } = delivery;
  const { nodeId, sshFingerprint, endpointSha256, account, instance, state } = b;
  const registration = { nodeId, sshFingerprint, endpointSha256 };
  const confirm = async () => {
    if (!isDeepStrictEqual(await authority.confirm(nodeId), registration))
      throw Error('System transition registration changed');
  };
  await confirm();
  const target = await authority.resolve(nodeId);
  if (target.username !== 'root' || !isDeepStrictEqual(stageFenceRecipient(target), registration))
    throw Error('Unconfirmed administrative endpoint');
  await deployer.admitMaintenanceRuntime(target, b.receiverArtifact);
  await confirm();
  await authority.audit(q, 'requested');
  const verifyingExternal = q.operation === external;
  const observing = q.operation === 'observe' || q.operation === 'observe-prepare' || verifyingExternal;
  const originalOperation = q.operation === 'observe-prepare' ? 'prepare' : 'apply';
  const direct = q.operation === 'apply' && input.binding.ownerCommit === input.binding.backendCommit;
  const confirmUnderLease = direct || (q.operation === 'prepare' && input.binding.ownerCommit === input.binding.backendCommit);
  let issued = false;
  let acquired = false;
  let diagnostic: string | undefined;
  try {
    const result = await deployer.underLease(target, 'system transition ' + q.operation + ' ' + q.inboxId, async () => {
      acquired = true;
      await confirm();
      // The original controller may have finished while the observer was
      // acquiring its lease. Reuse only that fully audited outcome.
      if (observing && !verifyingExternal && present(dir, confirmed(originalOperation))) {
        if (!isDeepStrictEqual(await loadTransition(q, home), input)) throw Error('The observed selection changed');
        const prior = checkTransitionReply(input, JSON.parse(read(dir, outcome(originalOperation)).toString('utf8')));
        requireRecord(dir, confirmed(originalOperation), { request: { ...q, operation: originalOperation }, result: prior });
        await confirm();
        await authority.audit(q, prior.phase);
        return prior;
      }
      const inspection = q.operation === 'recover' || q.operation === 'observe' || verifyingExternal ? 'inspect-return' : 'inspect';
      const check = await deployer.readFromNode(target, deliveryCommand(delivery, inspection), fleetTransitionTiming.inspection);
      await confirm();
      if (check.code !== 0 || Buffer.byteLength(check.stdout) > 65536) throw Error('Missing passive inspection');
      const inspected = JSON.parse(check.stdout);
      if (inspected?.ok !== true) throw Error('Unconfirmed inspection');
      if (observing && isDeepStrictEqual(inspected.data,
        { phase: 'pending', review: q.recipientReview, planReview: b.planReview })) return pending;
      const site = checkDeliveryReply(delivery, inspection, inspected.data);
      if (!('planFile' in site)) throw Error('Missing original operator or plan');
      const { node, cli, planFile, hostReview } = site;
      const command = (operation: Request['operation']) =>
        transitionArgv({ ...q, operation, node, cli, planFile, hostReview, account, instance, state }).map(shellEscape).join(' ');
      const current = await loadTransition(q, home);
      if (!isDeepStrictEqual(current, input)) throw Error('Local transition changed while inspecting the host');
      await confirm();
      // A resident publication may have a longer lifetime than this host review.
      // Even a different plan or inbox cannot apply a consumed selection twice.
      const detached = direct && supervisedApply({ ...q, node, cli, planFile, hostReview, account, instance, state },
        fleetTransitionTiming.operator).map(shellEscape).join(' ');
      if (!observing) {
        if (q.operation === 'apply')
          recordDelivery(path.dirname(dir), selectionFile(delivery, input.prepared!), compact(q));
        recordDelivery(dir, attempt(q.operation), compact(q));
        issued = true;
      }
      // The only forward invocation lives inside systemd, under the
      // execution fence. Its exit status alone cannot certify a transition.
      let exit: number | undefined;
      if (detached) {
        const supervisor = await deployer.readFromNode(target, detached, fleetTransitionTiming.operator);
        if (supervisor.stdout || ![0, 1].includes(supervisor.code)) throw Error('Unconfirmed direct operator completion');
        exit = supervisor.code;
        await confirm();
      }
      const reply = await deployer.readFromNode(target, command(direct || verifyingExternal ? 'observe' : q.operation),
        direct || observing ? 30_000 : fleetTransitionTiming.operator);
      await confirm();
      if (q.operation === 'observe-prepare' && reply.code !== 0) {
        const location = await readPrepareDiagnostic(hostReview, q.revision, cmd => deployer.readFromNode(target, cmd, 10_000))
          .catch(() => undefined);
        await confirm();
        if (location && isDeepStrictEqual(await loadTransition(q, home), input)) diagnostic = location;
        throw Error('Preparation observation failed');
      }
      if (Buffer.byteLength(reply.stdout) > 65536) throw Error('Unexpected transition reply');
      const body = JSON.parse(reply.stdout);
      if (body?.ok !== true) throw Error('No transition acknowledgement');
      if (observing && reply.code === 0 && isDeepStrictEqual(body.data, pending)) return pending;
      const checked = checkTransitionReply(input, body.data);
      const failed = checked.phase === 'aborted' || ((q.operation === 'apply' || observing) && checked.phase === 'rolled-back');
      if (reply.code !== (checked.phase === 'aborted' || (!observing && !direct && failed) ? 1 : 0) ||
          (direct && exit !== (failed ? 1 : 0))) throw Error('Inconsistent transition status');
      if (verifyingExternal) {
        // No dispatch intent. Retain the exact observation before reserving
        // the resident review. A crash can resume only the same observation.
        const parent = path.dirname(dir), file = selectionFile(delivery, checked);
        const record = { request: q, result: checked };
        const recheck = async () => {
          if (!isDeepStrictEqual(await loadTransition(q, home), input))
            throw Error('External observation inputs changed');
          await deployer.confirmLease(target, 'confirm observed external installation');
          await confirm();
        };
        await recheck();
        if (present(parent, file)) requireRecord(parent, file, q);
        if (present(dir, outcome(external))) requireRecord(dir, outcome(external), record);
        else recordDelivery(dir, outcome(external), compact(record));
        if (!present(parent, file)) recordDelivery(parent, file, compact(q));
        await authority.audit(q, checked.phase);
        await recheck();
        requireRecord(dir, outcome(external), record);
        requireRecord(parent, file, q);
        const proof = sha(compact(record));
        if (present(dir, confirmed(external))) requireRecord(dir, confirmed(external), proof);
        else recordDelivery(dir, confirmed(external), compact(proof));
        return checked;
      }
      if (checked.phase === 'rolled-back' || (observing && checked.phase === 'aborted')) {
        const restored = await deployer.readFromNode(target, deliveryCommand(delivery, 'inspect'), fleetTransitionTiming.inspection);
        await confirm();
        if (restored.code !== 0 || Buffer.byteLength(restored.stdout) > 65536)
          throw Error('Missing original unit inspection after recovery');
        const original = JSON.parse(restored.stdout);
        if (original?.ok !== true) throw Error('Recovery could not be confirmed');
        checkDeliveryReply(delivery, 'inspect', original.data);
      }
      if (observing) {
        const original: Request = { ...q, operation: originalOperation };
        const recheck = async () => {
          await confirm();
          if (!isDeepStrictEqual(await loadTransition(q, home), input))
            throw Error('Outstanding direct transition changed during observation');
          if (originalOperation === 'prepare' && present(path.dirname(dir), selectionFile(delivery, checked)))
            throw Error('The observed preparation has already been consumed');
        };
        await recheck();
        if (present(dir, outcome(originalOperation))) requireRecord(dir, outcome(originalOperation), checked);
        else recordDelivery(dir, outcome(originalOperation), compact(checked));
        await authority.audit(original, checked.phase);
        await authority.audit(q, checked.phase);
        await recheck();
        requireRecord(dir, outcome(originalOperation), checked);
        recordDelivery(dir, confirmed(originalOperation), compact({ request: original, result: checked }));
        return checked;
      }
      recordDelivery(dir, outcome(q.operation), compact(checked));
      // Keep direct confirmation inside the lease so an observer cannot
      // race the original audit or append a second confirmation.
      if (confirmUnderLease) {
        await confirm();
        await authority.audit(q, checked.phase);
        await confirm();
        recordDelivery(dir, confirmed(q.operation), compact({ request: q, result: checked }));
      }
      return checked;
    }).catch((error: unknown) => {
      if (observing && !acquired && deploymentExecuting(error)) return pending;
      throw error;
    });
    await confirm();
    if (observing || confirmUnderLease) {
      if (result.phase === 'pending') await authority.audit(q, 'pending');
      if (direct && result.phase === 'accepted') {
        const { ownerId, request: source } = input.binding;
        const retained = async () => {
          await confirm();
          requireRecord(dir, confirmed('apply'), { request: q, result });
          if (present(dir, attempt('recover')) || !isDeepStrictEqual(await loadDelivery(delivery.q, home), delivery))
            throw Error('Changed original installation after acceptance');
        };
        await retireAfterAcceptance(authority, deployer, target, {
          scope: 'system', review: result.review, hostReview: result.hostReview,
          after: { previous: source.owner, candidate: source.target, ownerId, selectionRevision: q.revision },
        }, retained, async (hex, timeout, recheck) => {
          const reply = await deployer.readFromNode(target, deliveryCommand(delivery, 'inspect-return'), timeout);
          const body = JSON.parse(reply.stdout);
          if (reply.code !== 0 || body?.ok !== true) throw Error('Unconfirmed independent operator');
          const site = checkDeliveryReply(delivery, 'inspect-return', body.data);
          if (!('planFile' in site)) throw Error('Missing retained plan');
          const { node, cli, planFile, hostReview } = site;
          await recheck();
          const argv = transitionArgv({ ...q, operation: 'retire', node, cli, planFile, hostReview, account, instance, state });
          return deployer.readFromNode(target, [...argv, '--retention', hex].map(shellEscape).join(' '), timeout);
        });
      }
      return result;
    }
    await authority.audit(q, result.phase);
    // Only confirm after registration and audit. Lease release is best-effort
    // and a subsequent operation must independently acquire its own lease.
    recordDelivery(dir, confirmed(q.operation), compact({ request: q, result }));
    return result;
  } catch {
    await authority.audit(q, 'unconfirmed');
    if (verifyingExternal) throw Error('No independently verified external acceptance. No transition was dispatched.');
    if (observing) throw Error('The original direct ' + originalOperation + ' could not be confirmed by its independent operator' +
      (diagnostic ? '. Diagnostic for this host review and revision: ' + diagnostic : ''));
    throw Error(issued ? 'Transition unconfirmed. Inspect the original host and operator receipts. Do not repeat the request.'
      : 'System transition refused before dispatch. Verify the original delivery, registration and selection.');
  }
}
