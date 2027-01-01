import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual as same } from 'node:util';
import { readOwnedServiceBytes } from '../commands/service-record.js';
import { sealSource } from '../commands/systemd-pair-seal.js';
import { shellEscape } from '../shared/shell-escape.js';
import { originalPrepare, sealRequest, sealResult, type SealRequest } from '../shared/system-preview.js';
import { checkDeliveryReply, deliveryCommand, type DeliveryAuthority } from './fleet-delivery.js';
import { loadDelivery, recordDelivery, sha } from './fleet-delivery-inputs.js';
import { loadTransition } from './fleet-system-transition.js';
import { stageFenceRecipient } from './legacy-stage-fence.js';
import type { RemoteDeployer } from './remote-deployer.service.js';

const attempt = 'transition-seal-attempt.json';
const confirmed = 'transition-seal-confirmed.json';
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
  if (sha(bytes) !== plan.planSha256 || !same(source.binding, binding) ||
      !read(dir, 'transition-prepare-attempt.json').equals(compact(initial)) ||
      fs.readdirSync(dir).some(name => name.startsWith('transition-') &&
        !['transition-prepare-attempt.json', attempt, confirmed].includes(name)))
    throw Error('Only an outstanding prepare without a result may be sealed');
  const intent = compact({ ...q, operation: 'seal' });
  if (q.operation === 'observe' ? !read(dir, attempt).equals(intent) :
    present(dir, attempt) || present(dir, confirmed))
    throw Error('Use the exact unconfirmed seal in observation mode');
  return { q, delivery, operator, before, after, pin: source.pin, source: source.source };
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

type Authority = Pick<DeliveryAuthority, 'confirm' | 'resolve'> & { audit(q: SealRequest, phase: string): Promise<void> };
type Channel = Pick<RemoteDeployer, 'admitMaintenanceRuntime' | 'underLease' | 'readFromNode' | 'confirmLease'>;

export async function runFleetSeal(request: SealRequest, authority: Authority, deployer: Channel, home?: string) {
  const q = sealRequest.parse(request);
  const input = await loadSeal(q, home);
  const { delivery, operator, before, after } = input;
  const { dir, b } = delivery;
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
    return await deployer.underLease(target, 'seal direct preparation ' + q.inboxId, async () => {
      const invoke = async (command: string, timeout: number) => {
        await confirm();
        const reply = await deployer.readFromNode(target, command, timeout);
        await confirm();
        if (reply.code !== 0 || Buffer.byteLength(reply.stdout) > 65536) throw Error('Unconfirmed response');
        const envelope = JSON.parse(reply.stdout);
        if (envelope?.ok !== true) throw Error('Missing host acknowledgement');
        return envelope.data;
      };
      for (const [files, expected] of [[delivery, before], [operator, after]] as const) {
        const inspected = checkDeliveryReply(files, 'inspect', await invoke(deliveryCommand(files, 'inspect'), 300_000));
        if (!same(expected, inspected)) throw Error('Delivered bytes changed');
      }
      if (!same(await loadSeal(q, home), input)) throw Error('Original preparation changed before review');
      const argv = ['/usr/bin/env', '-i', 'HOME=/root', 'PATH=/usr/sbin:/usr/bin:/sbin:/bin', after.node, after.cli,
        '--json', 'service', 'system-seal', '--account', account, '--instance', instance, '--state', state,
        '--plan-review', b.planReview!, '--request', compact(q).toString('base64url')];
      await deployer.confirmLease(target, 'confirm the direct seal input');
      if (q.operation === 'seal') recordDelivery(dir, attempt, compact(q));
      const result = checkSealReply(input, await invoke(argv.map(shellEscape).join(' '), 450_000));
      const check = async () => {
        await confirm();
        await deployer.confirmLease(target, 'confirm the direct seal receipt');
        const operation = q.operation === 'seal' ? 'observe' : q.operation;
        if (!same(await loadSeal({ ...q, operation }, home), { ...input, q: { ...q, operation } }))
          throw Error('Preparation changed during seal verification');
      };
      await check();
      await authority.audit(q, result.phase);
      await check();
      if (result.phase === 'sealed') {
        const bytes = compact(result);
        if (!present(dir, confirmed)) recordDelivery(dir, confirmed, bytes);
        if (!read(dir, confirmed).equals(bytes)) throw Error('Stored seal evidence changed');
      }
      return result;
    }, undefined, confirm);
  } catch {
    await authority.audit(q, 'unconfirmed');
    throw Error('Unconfirmed preparation seal. Inspect the original request. Never repeat preparation or seal.');
  }
}
