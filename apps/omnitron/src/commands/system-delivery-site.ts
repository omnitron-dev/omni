import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { isSshHostFingerprint } from '../services/node-host-key.js';
import { readOwnedServiceBytes } from './service-record.js';
import { systemInstanceAnchor, systemPairHost, systemPairUnit } from './systemd-pair.js';

export const deliveryRoot = '/var/lib/omnitron-system-delivery';
export const inboxRoot = '/var/lib/omnitron-system-inbox';
export const inboxIdPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4})-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export const sha256 = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');
const digest = (value: unknown) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const absolute = (value: string) => typeof value === 'string' && value !== '/' && /^\/[a-zA-Z0-9._/-]+$/.test(value) &&
  path.resolve(value) === value;
const overlaps = (a: string, b: string) => a === b || a.startsWith(b + '/') || b.startsWith(a + '/');

export interface DeliveryOptions {
  nodeId: string;
  fingerprint: string;
  endpoint: string;
  account: string;
  instance: string;
  state: string;
  operatorReview: string;
  planReview?: string;
  review?: string;
  input?: string;
  inboxId?: string;
}

export function checkDeliveryRequest(operation: string, options: DeliveryOptions) {
  const { nodeId, fingerprint, endpoint, account, instance, state, operatorReview, planReview, review, input } = options;
  const issuing = operation === 'inbox' || operation === 'inbox-status';
  const consuming = operation === 'operator' || operation === 'plan';
  if (!['review', 'operator', 'plan', 'inspect', 'inspect-return'].includes(operation) && !issuing ||
      !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(nodeId) ||
      !isSshHostFingerprint(fingerprint) || !digest(endpoint) || !digest(operatorReview) ||
      !/^[a-z_][a-z0-9_.-]*\$?$/.test(account) || !absolute(instance) || !absolute(state) ||
      [inboxRoot, deliveryRoot].some(root => overlaps(state, root) || overlaps(instance, root) ||
        (state !== instance && overlaps(path.dirname(instance), root))) ||
      (operation === 'review' ? review !== undefined : !digest(review)) ||
      (issuing ? typeof options.inboxId !== 'string' || !inboxIdPattern.test(options.inboxId) : options.inboxId !== undefined) ||
      (consuming
        ? !input || !absolute(input) || path.dirname(input) !== inboxRoot || !inboxIdPattern.test(path.basename(input))
        : input !== undefined) ||
      (operation === 'plan' || operation === 'inspect-return' || ((issuing || operation === 'inspect') && planReview !== undefined)
        ? !digest(planReview) : planReview !== undefined))
    throw Error('Use the exact administrative binding, inbox and independent delivery reviews');
}

// Check each parent before opening the next one. No unprivileged directory
// may redirect an administrative input or an immutable destination.
export function adminDirectory(directory: string, mode?: number) {
  if (!absolute(directory)) throw Error('Expected an absolute administrative directory');
  let current = '';
  for (const part of directory.slice(1).split('/')) {
    current += '/' + part;
    const st = fs.lstatSync(current);
    if (!st.isDirectory() || st.uid !== 0 || (st.mode & 0o022) ||
        (mode !== undefined && current === directory && (st.mode & 0o7777) !== mode))
      throw Error('Untrusted administrative directory');
  }
}

/** Compare only the public component of a locally provisioned host key. */
export function sshPublicPin(publicKey: string) {
  const [type, body] = publicKey.trim().split(/\s+/);
  if (!type || !body || !/^(?:ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(?:256|384|521))$/.test(type))
    throw Error('Unexpected SSH host public key type');
  const bytes = Buffer.from(body, 'base64');
  if (bytes.toString('base64') !== body || bytes.length <= 4 + type.length ||
      bytes.readUInt32BE() !== type.length || bytes.toString('utf8', 4, 4 + type.length) !== type)
    throw Error('Invalid SSH host public key');
  return 'SHA256:' + createHash('sha256').update(bytes).digest('base64').replace(/=+$/, '');
}

export function checkHostPin(fingerprint: string) {
  adminDirectory('/etc/ssh');
  for (const key of ['ed25519', 'ecdsa', 'rsa']) {
    const file = '/etc/ssh/ssh_host_' + key + '_key.pub';
    if (fs.lstatSync(file, { throwIfNoEntry: false }) &&
        sshPublicPin(readOwnedServiceBytes(file, 0, 16_384).toString('utf8')) === fingerprint) return;
  }
  throw Error('The registered SSH host key differs from the receiving machine');
}

export function deliverySite(options: DeliveryOptions) {
  const { account, state, instance, nodeId, fingerprint, endpoint, operatorReview } = options;
  const { uid, gid, group, machine } = systemPairHost.identity(account);
  checkHostPin(fingerprint);
  const anchor = systemInstanceAnchor(state, uid);
  const owner = systemPairHost.unit('owner'), guardian = systemPairHost.unit('backend');
  const binding = { schema: 1, kind: 'system-delivery-recipient', activationAuthorized: false,
    nodeId, sshFingerprint: fingerprint, endpointSha256: endpoint, operatorReview,
    machineSha256: sha256(machine), account, uid, gid, group, instance, state, anchor,
    ownerUnitSha256: sha256(owner), guardianUnitSha256: sha256(guardian) };
  const bytes = Buffer.from(JSON.stringify(binding));
  const review = sha256(bytes);
  if (options.review !== undefined && review !== options.review) throw Error('The reviewed administrative recipient changed');
  return { review, bytes, binding, owner, guardian };
}

export function checkDeliveryUnits(site: ReturnType<typeof deliverySite>, original: string, target: string, returnReview?: string) {
  const { account, instance, state, group } = site.binding;
  const request = { account, state, home: instance, record: '',
    from: { owner: original, backend: original }, to: { owner: target, backend: target } };
  const owner = systemPairUnit(site.owner, 'owner', request, group);
  const guardian = systemPairUnit(site.guardian, 'backend', request, group);
  if (!owner.home || owner.home !== guardian.home ||
      (returnReview === undefined && (owner.current !== original || guardian.current !== original)) ||
      !isDeepStrictEqual(owner.mounts, guardian.mounts) ||
      owner.mounts.some(mount => [inboxRoot, deliveryRoot].some(root =>
        overlaps(mount.destination, root) || overlaps(mount.source, root))))
    throw Error('The native services do not describe this operator delivery');
  if (returnReview === undefined) return site;

  // Each unit may have reached C independently. Reconstruct only the three
  // installer directives and bind all other bytes and host facts to review A.
  const binding = { ...site.binding, ownerUnitSha256: sha256(owner.before), guardianUnitSha256: sha256(guardian.before) };
  const bytes = Buffer.from(JSON.stringify(binding));
  if (sha256(bytes) !== returnReview) throw Error('The reviewed administrative recipient changed');
  return { review: returnReview, bytes, binding, owner: owner.before, guardian: guardian.before };
}
