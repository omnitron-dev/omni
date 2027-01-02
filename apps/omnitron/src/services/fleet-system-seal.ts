import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual as same } from 'node:util';
import { readOwnedServiceBytes } from '../commands/service-record.js';
import { sealSource } from '../commands/systemd-pair-seal.js';
import { shellEscape } from '../shared/shell-escape.js';
import { originalPrepare, originalSeal, revalidateRequest, revalidateResult, sealRequest, sealResult,
  type RevalidateRequest, type RevalidateResult, type SealRequest, type SealResult } from '../shared/system-preview.js';
import { checkDeliveryReply, deliveryCommand, type DeliveryAuthority } from './fleet-delivery.js';
import { loadDelivery, recordDelivery, sha } from './fleet-delivery-inputs.js';
import { loadTransition } from './fleet-system-transition.js';
import { stageFenceRecipient } from './legacy-stage-fence.js';
import type { RemoteDeployer } from './remote-deployer.service.js';

const attempt = 'transition-seal-attempt.json';
const confirmed = 'transition-seal-confirmed.json';
const renewalAttempt = 'transition-revalidate-attempt.json';
const renewalConfirmed = 'transition-revalidate-confirmed.json';
const compact = (value: unknown) => Buffer.from(JSON.stringify(value));
const read = (dir: string, name: string) => readOwnedServiceBytes(path.join(dir, name), process.getuid!(), 1024 ** 2, true);
const present = (dir: string, name: string) => Boolean(fs.lstatSync(path.join(dir, name), { throwIfNoEntry: false }));
type Delivery = Awaited<ReturnType<typeof loadDelivery>>;

function verified(input: Delivery, operation: 'operator' | 'plan') {
  const { dir } = input;
  const request = { ...input.q, operation };
  const bytes = read(dir, 'verified.json');
  const record = JSON.parse(bytes.toString('utf8'));
  const inbox = checkDeliveryReply(input, 'inbox', record.inbox);
  const observed = checkDeliveryReply(input, 'inspect', record.observed);
  if (!('node' in observed) || !read(dir, 'attempt.json').equals(compact(request)) ||
      !same(record.request, request) || !same(record, { request, inbox, observed }) || !bytes.equals(compact(record)))
    throw Error('The original delivery confirmation is incomplete');
  return observed;
}

export async function loadSeal(q: SealRequest, home?: string) {
  const initial = originalPrepare(q);
  const { delivery, binding } = await loadTransition({ ...initial, operation: 'observe-prepare' }, home);
  const { dir, plan, b } = delivery;
  const before = verified(delivery, 'plan');
  const operator = await loadDelivery({ operation: 'inspect', inboxId: q.operatorInbox,
    manifest: q.operatorManifest, review: q.operatorRecipient }, home);
  const after = verified(operator, 'operator');
  if (!plan || !b.planReview || !('planFile' in before) || 'planFile' in after ||
      b.receiverArtifact !== operator.b.receiverArtifact || before.operatorDigest === after.operatorDigest ||
      !same(before.recipient, { ...after.recipient, operatorReview: b.operatorReview }) ||
      !same(delivery.operator.builds, operator.operator.builds) || delivery.operator.builds.length !== 2 ||
      binding.hostReview !== q.hostReview || plan.hostReview !== q.hostReview)
    throw Error('Use the independently verified operator for the exact recipient and direct runtime pair');
  const bytes = read(dir, 'host.json');
  const source = sealSource(JSON.parse(bytes.toString('utf8')), q);
  const files = ['transition-prepare-attempt.json', attempt, confirmed];
  if (q.operation === 'observe' && present(dir, confirmed)) files.push(renewalAttempt, renewalConfirmed);
  if (sha(bytes) !== plan.planSha256 || !same(source.binding, binding) ||
      !read(dir, 'transition-prepare-attempt.json').equals(compact(initial)) ||
      fs.readdirSync(dir).some(name => name.startsWith('transition-') && !files.includes(name)))
    throw Error('Only an outstanding prepare without a result may be sealed');
  const intent = compact({ ...q, operation: 'seal' });
  if (q.operation === 'observe' ? !read(dir, attempt).equals(intent) :
    present(dir, attempt) || present(dir, confirmed))
    throw Error('Use the exact unconfirmed seal in observation mode');
  return { q, delivery, operator, before, after, pin: source.pin, source: source.source, scope: source.scope, resources: binding.resources };
}

export function checkSealReply(input: Awaited<ReturnType<typeof loadSeal>>, data: unknown) {
  const result = sealResult.parse(data);
  const { ownerUnitSha256, guardianUnitSha256 } = input.before.recipient;
  const { q, pin, source } = input;
  const { evidence } = result;
  if (result.phase !== (q.operation === 'review' ? 'reviewed' : 'sealed') ||
      q.operation !== 'review' && q.sealReview !== result.sealReview ||
      !same(evidence, { ...evidence, ...pin, sourceUnits: { ownerUnitSha256, guardianUnitSha256 } }) ||
      evidence.boot.source !== source)
    throw Error('The seal does not correspond to the reviewed release and original preparation');
  return result;
}

/** The original preparation remains sealed and is never converted into a new plan. */
export async function loadRevalidation(q: RevalidateRequest, home?: string) {
  const input = await loadSeal(originalSeal(q), home);
  const { delivery, before, after } = input;
  const { dir, b } = delivery;
  const bytes = read(dir, confirmed);
  const seal = checkSealReply(input, JSON.parse(bytes.toString('utf8')));
  if (!bytes.equals(compact(seal))) throw Error('The original seal confirmation changed');
  const renewal = await loadDelivery({ operation: 'inspect', inboxId: q.renewalInbox,
    manifest: q.renewalManifest, review: q.renewalRecipient }, home);
  const installed = verified(renewal, 'operator');
  if ('planFile' in installed || b.receiverArtifact !== renewal.b.receiverArtifact ||
      [before.operatorDigest, after.operatorDigest].includes(installed.operatorDigest) ||
      !same(before.recipient, { ...installed.recipient, operatorReview: b.operatorReview }) ||
      !same(delivery.operator.builds, renewal.operator.builds))
    throw Error('Expected an independent revalidation operator for the sealed host and runtime pair');
  if (q.operation === 'observe' ? !read(dir, renewalAttempt).equals(compact({ ...q, operation: 'apply' })) :
    present(dir, renewalAttempt) || present(dir, renewalConfirmed))
    throw Error('Use only observation of the exact original revalidation');
  const result = { ...input, q, seal, renewal, installed };
  if (present(dir, renewalConfirmed)) {
    const saved = read(dir, renewalConfirmed);
    const receipt = checkRevalidationReply(result, JSON.parse(saved.toString('utf8')));
    if (!saved.equals(compact(receipt))) throw Error('Stored revalidation changed');
  }
  return result;
}

export function checkRevalidationReply(input: Awaited<ReturnType<typeof loadRevalidation>>, data: unknown): RevalidateResult {
  const result = revalidateResult.parse(data);
  const { q, seal, scope, resources } = input;
  const { evidence: { renewal, ...origin } } = result;
  const { renewalInbox, renewalManifest, renewalRecipient } = q;
  if (result.phase !== (q.operation === 'review' ? 'reviewed' : 'confirmed') ||
      q.operation !== 'review' && q.revalidationReview !== result.revalidationReview ||
      !same(origin, { seal, renewalInbox, renewalManifest, renewalRecipient }) ||
      !same(renewal.scope, scope) || !same(renewal.runtime, scope) ||
      renewal.containers.some(({ name, id }) => !resources.containers.some(row => row.name === name && row.id === id)))
    throw Error('Revalidation does not match the original seal, new operator and retained stack');
  return result;
}

/** The CLI accepts a confirmed reply only with its exact durable, audited controller receipt. */
export async function checkedRevalidationReceipt(input: Awaited<ReturnType<typeof loadRevalidation>>,
  data: unknown, home?: string) {
  const result = checkRevalidationReply(input, data);
  const q = input.q.operation === 'apply' ? { ...input.q, operation: 'observe' as const } : input.q;
  if (!same(await loadRevalidation(q, home), { ...input, q }) ||
      result.phase === 'confirmed' && !read(input.delivery.dir, renewalConfirmed).equals(compact(result)))
    throw Error('Unconfirmed revalidation receipt');
  return result;
}

type Authority<Q> = Pick<DeliveryAuthority, 'confirm' | 'resolve'> & { audit(q: Q, phase: string): Promise<void> };
type Channel = Pick<RemoteDeployer, 'admitMaintenanceRuntime' | 'underLease' | 'readFromNode' | 'confirmLease'>;

export async function runFleetSeal(request: SealRequest, authority: Authority<SealRequest>, deployer: Channel, home?: string) {
  const q = sealRequest.parse(request);
  const input = await loadSeal(q, home);
  return dispatch(q, input, authority, deployer, next => loadSeal(next, home), data => checkSealReply(input, data));
}

export async function runFleetRevalidation(request: RevalidateRequest, authority: Authority<RevalidateRequest>,
  deployer: Channel, home?: string) {
  const q = revalidateRequest.parse(request);
  const input = await loadRevalidation(q, home);
  return dispatch(q, input, authority, deployer, next => loadRevalidation(next, home), data => checkRevalidationReply(input, data));
}

type Review = Awaited<ReturnType<typeof loadSeal>> | Awaited<ReturnType<typeof loadRevalidation>>;
async function dispatch<Q extends SealRequest | RevalidateRequest, R extends SealResult | RevalidateResult>(
  q: Q, input: Review, authority: Authority<Q>, deployer: Channel, load: (next: Q) => Promise<Review>,
  validate: (data: unknown) => R,
) {
  const { delivery, operator, before, after } = input;
  const { dir, b } = delivery;
  const checks: [Delivery, ReturnType<typeof verified>][] = [[delivery, before], [operator, after]];
  const revalidating = 'renewal' in input;
  if (revalidating) checks.push([input.renewal, input.installed]);
  const runner = revalidating ? input.installed : after;
  const service = revalidating ? 'system-revalidate' : 'system-seal';
  const commandTimeout = revalidating ? (q.operation === 'apply' ? 1_200_000 : 600_000) : 450_000;
  const writing = q.operation === 'apply' || q.operation === 'seal';
  const { nodeId, sshFingerprint, endpointSha256, account, instance, state } = b;
  const pin = { nodeId, sshFingerprint, endpointSha256 };
  const confirm = async () => {
    if (!same(await authority.confirm(nodeId), pin)) throw Error('System transition registration changed');
  };
  await confirm();
  const target = await authority.resolve(nodeId);
  if (target.username !== 'root' || !same(stageFenceRecipient(target), pin)) throw Error('Unconfirmed registration');
  await deployer.admitMaintenanceRuntime(target, b.receiverArtifact);
  await confirm();
  await authority.audit(q, 'requested');
  try {
    return await deployer.underLease(target, service + ' ' + q.inboxId, async () => {
      const invoke = async (command: string, timeout: number) => {
        await confirm();
        const reply = await deployer.readFromNode(target, command, timeout);
        await confirm();
        if (reply.code !== 0 || Buffer.byteLength(reply.stdout) > 65536) throw Error('Unconfirmed response');
        const envelope = JSON.parse(reply.stdout);
        if (envelope?.ok !== true) throw Error('Missing host acknowledgement');
        return envelope.data;
      };
      for (const [files, expected] of checks) {
        const inspected = checkDeliveryReply(files, 'inspect', await invoke(deliveryCommand(files, 'inspect'), 300_000));
        if (!same(expected, inspected)) throw Error('Delivered bytes changed');
      }
      const argv = ['/usr/bin/env', '-i', 'HOME=/root', 'PATH=/usr/sbin:/usr/bin:/sbin:/bin', runner.node, runner.cli,
        '--json', 'service', service, '--account', account, '--instance', instance, '--state', state,
        '--plan-review', b.planReview!, '--request', compact(q).toString('base64url')];
      const check = async (next: Q) => {
        await confirm();
        await deployer.confirmLease(target, 'confirm ' + service);
        if (!same(await load(next), { ...input, q: next }))
          throw Error('Preparation changed during verification');
      };
      await check(q);
      if (writing) recordDelivery(dir, revalidating ? renewalAttempt : attempt, compact(q));
      const result = validate(await invoke(argv.map(shellEscape).join(' '), commandTimeout));
      const next = writing ? { ...q, operation: 'observe' as const } : q;
      await check(next);
      await authority.audit(q, result.phase);
      await check(next);
      if (result.phase !== 'reviewed') {
        const bytes = compact(result);
        const file = revalidating ? renewalConfirmed : confirmed;
        if (!present(dir, file)) recordDelivery(dir, file, bytes);
        if (!read(dir, file).equals(bytes)) throw Error('Stored evidence changed');
      }
      return result;
    }, undefined, confirm);
  } catch {
    await authority.audit(q, 'unconfirmed');
    if (revalidating) throw Error('Unconfirmed system revalidation. Observe the original request. Never repeat apply.');
    throw Error('Unconfirmed preparation seal. Inspect the original request. Never repeat preparation or seal.');
  }
}
