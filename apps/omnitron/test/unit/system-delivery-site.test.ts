import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { checkDeliveryRequest, deliverySite, sshPublicPin, type DeliveryOptions } from '../../src/commands/system-delivery-site.js';

const host = vi.hoisted(() => ({
  identity: vi.fn(() => ({ uid: 930, gid: 940, group: 'testgroup', machine: '1'.repeat(32) })),
  anchor: vi.fn(() => '1:100'),
  unit: vi.fn((role: string) => 'unit-' + role),
  key: vi.fn(),
}));
vi.mock('../../src/commands/systemd-pair.js', () => ({
  systemPairHost: host, systemInstanceAnchor: host.anchor,
}));
vi.mock('../../src/commands/service-record.js', () => ({ readOwnedServiceBytes: host.key }));

const digest = 'a'.repeat(64);
const key = Buffer.concat([Buffer.from([0, 0, 0, 11]), Buffer.from('ssh-ed25519'),
  Buffer.from([0, 0, 0, 32]), Buffer.alloc(32, 1)]);
const pin = 'SHA256:' + createHash('sha256').update(key).digest('base64').replace(/=+$/, '');
const args: DeliveryOptions = {
  nodeId: '11111111-1111-1111-1111-111111111111', fingerprint: pin, endpoint: digest, operatorReview: digest,
  account: 'service', state: '/srv/tenant/data', instance: '/home/service/.omnitron',
};
const publicKey = 'ssh-ed25519 ' + key.toString('base64') + ' test-host\n';
afterEach(() => { vi.restoreAllMocks(); });

describe('passive administrative recipient', () => {
  it('hashes the native public key blob and rejects mismatched types and partial bytes', () => {
    expect(sshPublicPin(publicKey)).toBe(pin);
    expect(() => sshPublicPin('ssh-rsa ' + key.toString('base64'))).toThrow();
    expect(() => sshPublicPin('ssh-ed25519 !!!!')).toThrow();
    expect(() => sshPublicPin('ssh-ed25519 AAAA')).toThrow();
  });

  it('keeps delivery and inspection separate from review and activation', () => {
    checkDeliveryRequest('review', args);
    const inboxId = '00112233-4455-4677-8899-aabbccddeeff';
    const operator = { ...args, input: '/var/lib/omnitron-system-inbox/' + inboxId, review: digest };
    const inbox = { ...args, review: digest, inboxId };
    for (const operation of ['inbox', 'inbox-status']) {
      checkDeliveryRequest(operation, inbox);
      checkDeliveryRequest(operation, { ...inbox, planReview: digest });
      expect(() => checkDeliveryRequest(operation, { ...args, review: digest })).toThrow();
      expect(() => checkDeliveryRequest(operation, { ...args, inboxId })).toThrow();
      for (const change of [{ inboxId: args.nodeId }, { inboxId: inboxId.toUpperCase() },
        { inboxId: '../' + inboxId }, { planReview: 'short' }, { input: operator.input }])
        expect(() => checkDeliveryRequest(operation, { ...inbox, ...change })).toThrow();
    }
    for (const action of ['operator', 'plan', 'inspect', 'review'])
      expect(() => checkDeliveryRequest(action, { ...operator, inboxId })).toThrow();
    checkDeliveryRequest('operator', operator);
    checkDeliveryRequest('plan', { ...operator, planReview: digest });
    checkDeliveryRequest('inspect', { ...args, review: digest, planReview: digest });
    const returning = { ...args, review: digest, planReview: digest };
    checkDeliveryRequest('inspect-return', returning);
    for (const request of [{ ...args, review: digest }, { ...args, planReview: digest },
      { ...returning, planReview: 'short' }, { ...returning, inboxId }, { ...returning, input: operator.input }])
      expect(() => checkDeliveryRequest('inspect-return', request)).toThrow();
    for (const action of ['apply', 'start', 'recover', 'review', 'inspect', 'plan'])
      expect(() => checkDeliveryRequest(action, operator)).toThrow();
    expect(() => checkDeliveryRequest('operator', { ...args, input: '/var/lib/inbox' })).toThrow();
    expect(() => checkDeliveryRequest('operator', { ...operator, planReview: digest })).toThrow();
    for (const input of ['/srv', '/home/service', '/var/lib/omnitron-system-delivery', '/a/../b', 'relative', '/',
      '/var/lib/inbox', operator.input + '/other', operator.input.replace('4677', '3677')])
      expect(() => checkDeliveryRequest('operator', { ...operator, input })).toThrow();
  });

  it('changes the binding for a different enrollment, identity, instance, unit, or operator', () => {
    host.key.mockReturnValue(Buffer.from(publicKey));
    vi.spyOn(fs, 'lstatSync').mockReturnValue({ uid: 0, mode: 0o755, isDirectory: () => true } as fs.Stats);
    const site = deliverySite(args);
    expect(site.binding.activationAuthorized).toBe(false);
    expect(site.bytes.toString()).not.toContain('1'.repeat(32));
    expect(createHash('sha256').update(JSON.stringify(site.binding)).digest('hex')).toBe(site.review);
    const approved = { ...args, review: site.review };
    expect(deliverySite(approved).review).toEqual(site.review);
    for (const change of [
      { nodeId: '22222222-2222-2222-2222-222222222222' }, { account: 'other' }, { instance: '/home/new' },
      { state: '/srv/other' }, { endpoint: 'c'.repeat(64) }, { operatorReview: 'd'.repeat(64) },
    ]) expect(() => deliverySite({ ...approved, ...change })).toThrow(/recipient changed/);
    host.anchor.mockReturnValueOnce('1:101');
    expect(() => deliverySite(approved)).toThrow(/recipient changed/);
    host.unit.mockReturnValueOnce('changed unit');
    expect(() => deliverySite(approved)).toThrow(/recipient changed/);
    host.identity.mockReturnValueOnce({ uid: 930, gid: 940, group: 'testgroup', machine: '3'.repeat(32) });
    expect(() => deliverySite(approved)).toThrow(/recipient changed/);
    expect(() => deliverySite({ ...approved, fingerprint: 'SHA256:' + 'a'.repeat(43) })).toThrow(/host key differs/);
  });

  it('refuses a mutable host key directory before reading a public key', () => {
    host.key.mockClear();
    vi.spyOn(fs, 'lstatSync').mockReturnValue({ uid: 0, mode: 0o775, isDirectory: () => true } as fs.Stats);
    expect(() => deliverySite(args)).toThrow(/administrative directory/);
    expect(host.key).not.toHaveBeenCalled();
  });
});
