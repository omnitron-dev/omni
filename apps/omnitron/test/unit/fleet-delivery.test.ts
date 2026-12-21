import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { METADATA_KEYS } from '@omnitron-dev/titan/decorators';
import { afterEach, expect, it, vi } from 'vitest';
import { checkDeliveryReply, deliverToRegisteredHost } from '../../src/services/fleet-delivery.js';
import { importDelivery, loadDelivery, sha, type DeliveryRequest } from '../../src/services/fleet-delivery-inputs.js';
import { stageFenceRecipient } from '../../src/services/legacy-stage-fence.js';
import { runWithAuth } from '../../src/services/auth-context.js';
import { NodeManagerRpcService } from '../../src/services/node-manager.rpc-service.js';
import type { RemoteDeployer } from '../../src/services/remote-deployer.service.js';
import { systemPairHandoffFixture } from './systemd-pair-plan.fixture.js';

const local = vi.hoisted(() => ({ home: '' }));
vi.mock('../../src/config/defaults.js', async importOriginal => ({
  ...await importOriginal<typeof import('../../src/config/defaults.js')>(),
  get OMNITRON_HOME() { return local.home; },
}));
const temp: string[] = [];
afterEach(() => { for (const dir of temp.splice(0)) fs.rmSync(dir, { recursive: true }); });
const compact = (value: unknown) => Buffer.from(JSON.stringify(value));
const pretty = (value: unknown) => Buffer.from(JSON.stringify(value, null, 2) + '\n');

async function setup(isPlan = false) {
  const home = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'fleet-inputs-'));
  temp.push(home);
  const source = path.join(home, 'operator');
  fs.mkdirSync(source, { mode: 0o700 });
  const write = (file: string, bytes: Buffer) => {
    fs.writeFileSync(file, bytes, { mode: 0o600 });
    return file;
  };
  const { raw } = systemPairHandoffFixture();
  const bytes = Buffer.from('opaque archive bytes');
  const operator = sha('operator').slice(0, 40), operatorDigest = sha('runtime');
  const native = compact({ schema: 1, commit: operator, previous: raw.candidate.commit, runId: 42, attempt: 1,
    node: raw.candidate.node, runtime: operatorDigest, platform: 'linux', arch: 'x64', archive: sha(bytes), bytes: bytes.length });
  const proof = pretty({ schema: 2, intent: randomUUID(), workflow: operator, run: '43', attempt: '2',
    mixed: { hostReview: sha('a'), review: sha('b'), stacks: 2, applications: 2, revisions: [10, 11, 12] },
    retained: { hostReview: sha('c'), review: sha('d'), stacks: 3, applications: 3, revisions: [13, 13, 13] },
    finalRevision: 14, operator, operatorDigest, builds: [raw.ownerBaseline, raw.baseline, raw.candidate],
    applied: true, restored: true, resultSha256: sha('result') });
  const descriptor = compact({ schema: 1, kind: 'system-transition-operator', activationAuthorized: false,
    operator, operatorDigest, nativeSha256: sha(native), archiveSha256: sha(bytes), bytes: bytes.length, proofSha256: sha(proof) });
  for (const [name, data] of Object.entries({ 'runtime.tgz': bytes, 'operator.json': descriptor,
    'NATIVE.json': native, 'system-transition-proof.json': proof })) write(path.join(source, name), data);
  const target = { registrationId: raw.host.nodeId, host: 'machine.invalid', username: 'root', expectedHostFingerprint: 'SHA256:' + 'a'.repeat(43) };
  const pin = stageFenceRecipient(target);
  const hostReview = sha(compact(raw)), planSha256 = sha(pretty(raw));
  const plan = compact({ schema: 1, kind: 'system-transition-plan', activationAuthorized: false,
    operator, operatorDigest, planSha256, hostReview });
  const options = isPlan ? { planDescriptor: write(path.join(home, 'descriptor'), plan),
    hostPlan: write(path.join(home, 'host'), pretty(raw)) } : {};
  const inboxId = randomUUID(), receiverArtifact = sha('inspector'), operatorReview = sha(descriptor);
  const account = 'worker', state = '/srv/work', instance = '/srv/work';
  const binding = { schema: 1, inboxId, receiverArtifact, operatorReview, ...pin, account, state, instance,
    ...(isPlan && { planReview: sha(plan) }) };
  const file = write(path.join(home, 'binding'), pretty(binding));
  const { manifest } = await importDelivery(file, source, options, home);
  const recipient = { schema: 1, kind: 'system-delivery-recipient', activationAuthorized: false, ...pin, operatorReview,
    machineSha256: sha('machine'), account, uid: 1001, gid: 1001, group: 'group', instance, state, anchor: '1:22',
    ownerUnitSha256: sha('owner'), guardianUnitSha256: sha('guardian') };
  const review = sha(compact(recipient));
  const base = { activationAuthorized: false, review, recipient };
  const root = '/var/lib/omnitron-system-delivery/';
  const dir = root + 'operator-' + review;
  const final = { ...base, inboxId, operator, operatorDigest, node: dir + '/node', cli: dir + '/runtime/packages/0/dist/cli/omnitron.js',
    ...(isPlan ? { phase: 'plan-verified', planReview: sha(plan), hostReview, planSha256,
      planFile: root + 'plan-' + review + '-' + sha(plan) + '/host.json' } : { phase: 'operator-verified' }) };
  const steps: string[] = [];
  const authority = { confirm: vi.fn(async () => pin), resolve: vi.fn(async () => target), audit: vi.fn(async () => {}) };
  const respond = vi.fn((op: string) => {
    if (op === 'review') return { ...base, phase: 'reviewed' };
    if (op === 'inbox' || op === 'inbox-status') return { ...base, phase: 'inbox-ready', inboxId,
      ...(isPlan && { planReview: sha(plan) }) };
    return final;
  });
  const channel = {
    admitMaintenanceRuntime: vi.fn(async () => {}),
    underLease: async (_target, _purpose, run) => { steps.push('lease'); return run(); },
    readFromNode: async (_, cmd) => {
      expect(cmd).toContain('/root/.omnitron-maintenance/runtime/releases/' + receiverArtifact + '/node');
      const op = /service system-delivery ([-a-z]+)/.exec(cmd)![1]!;
      expect(cmd.includes('--inbox-id')).toBe(op.startsWith('inbox'));
      expect(cmd.includes('--input')).toBe(['operator', 'plan'].includes(op));
      steps.push(op);
      return { code: 0, stdout: JSON.stringify({ ok: true, data: respond(op) }), stderr: '' };
    },
    uploadToNode: async (_, local, remote) => {
      expect(remote).toBe('/var/lib/omnitron-system-inbox/' + inboxId + '/' + path.basename(local));
      expect(fs.statSync(local).mode & 0o7777).toBe(0o600);
      steps.push(path.basename(local));
    },
  } satisfies Pick<RemoteDeployer, 'admitMaintenanceRuntime' | 'underLease' | 'uploadToNode' | 'readFromNode'>;
  const request: DeliveryRequest = { operation: isPlan ? 'plan' : 'operator', manifest, inboxId, review };
  const send = (override: Partial<DeliveryRequest> = {}) =>
    deliverToRegisteredHost({ ...request, ...override }, authority, channel, home);
  return { send, steps, authority, pin, target, request, respond, channel, home, final, file, source, options };
}

it('requires the exact receiver in the Linux catalog before taking the deployment lease', async () => {
  const { channel, target, steps, send } = await setup();
  channel.admitMaintenanceRuntime.mockRejectedValueOnce(Error('unverified receiver'));
  await expect(send()).rejects.toThrow('unverified receiver');
  expect(channel.admitMaintenanceRuntime).toHaveBeenCalledExactlyOnceWith(target, sha('inspector'));
  expect(steps).toEqual([]);
});

it.each([false, true])('binds the checked CLI reply to the exact original inbox and operation (plan %s)', async isPlan => {
  const { request, home, final, respond, send } = await setup(isPlan);
  const input = await loadDelivery(request, home);
  expect(checkDeliveryReply(input, request.operation, final)).toEqual(final);
  for (const drift of [{ inboxId: randomUUID() }, { phase: 'reviewed' }, { planReview: sha('other') },
    { activationAuthorized: true }, { recipient: { ...final.recipient, account: 'other' } }]) {
    expect(() => checkDeliveryReply(input, request.operation, { ...final, ...drift })).toThrow();
  }
  const status = respond('inbox-status');
  expect(() => checkDeliveryReply(input, 'inbox-status', { ...status, inboxId: randomUUID() })).toThrow();
  const original = respond.getMockImplementation()!;
  respond.mockImplementation(op => op === 'inspect' ? { ...final, inboxId: randomUUID() } : original(op));
  await expect(send({ operation: 'inspect' })).rejects.toThrow('No verified');
});

it('requires administrator authorization and never accepts a source or endpoint in RPC', async () => {
  expect(Reflect.getMetadata(METADATA_KEYS.METHOD_AUTH, NodeManagerRpcService.prototype, 'deliverSystemInputs').roles).toEqual(['admin']);
  const { send, steps, request, file, source, options, home } = await setup();
  await expect(send({ ...request, source } as DeliveryRequest)).rejects.toThrow();
  await expect(send({ inboxId: '../bad' })).rejects.toThrow();
  await expect(send({ manifest: sha('different') })).rejects.toThrow();
  await expect(send({ operation: 'plan' })).rejects.toThrow();
  await expect(importDelivery(file, source, options, home)).rejects.toThrow();
  expect(steps).toEqual([]);
});

it.each([false, true])('delivers exactly one inventory under one lease and independently inspects it (plan %s)', async isPlan => {
  const { send, steps, final } = await setup(isPlan);
  await expect(send({ operation: 'review', review: undefined })).resolves.toMatchObject({ phase: 'reviewed' });
  expect(steps.splice(0)).toEqual(['lease', 'review']);
  await expect(send()).resolves.toEqual(final);
  expect(steps.splice(0)).toEqual(['lease', 'review', 'inbox', ...(isPlan ? ['plan.json', 'host.json', 'plan'] :
    ['operator.json', 'NATIVE.json', 'system-transition-proof.json', 'runtime.tgz', 'operator']), 'inspect']);
  await expect(send()).rejects.toThrow('Do not resend');
  expect(steps).toEqual(['lease', 'review']);
});

it('stops if the registration changes mid-transfer and never invokes the installer', async () => {
  const { send, steps, channel, authority, pin } = await setup();
  const upload = channel.uploadToNode;
  channel.uploadToNode = async (...args) => {
    await upload(...args);
    authority.confirm.mockResolvedValue({ ...pin, endpointSha256: sha('drift') });
  };
  await expect(send()).rejects.toThrow('Unconfirmed');
  expect(steps).toEqual(['lease', 'review', 'inbox', 'operator.json']);
});

it('rejects revoked authority, a changed destination and a wrong review before inbox allocation', async () => {
  const { send, steps, target, authority } = await setup();
  authority.confirm.mockRejectedValueOnce(Error('expired'));
  await expect(send()).rejects.toThrow('expired');
  authority.resolve.mockResolvedValueOnce({ ...target, host: 'different.invalid' });
  await expect(send()).rejects.toThrow('endpoint');
  await expect(send({ review: sha('wrong') })).rejects.toThrow();
  expect(steps).toEqual(['lease', 'review']);
});

it('rejects an altered archive and a symlink before resolving a target', async () => {
  const { home, request, authority, send } = await setup();
  const { dir } = await loadDelivery(request, home);
  const file = path.join(dir, 'runtime.tgz');
  fs.writeFileSync(file, 'changed');
  await expect(send()).rejects.toThrow();
  fs.renameSync(file, file + '.old');
  fs.symlinkSync(file + '.old', file);
  await expect(send()).rejects.toThrow();
  expect(authority.confirm).not.toHaveBeenCalled();
});

it.each(['inbox', 'operator'])('a lost %s acknowledgement permits only observation', async lost => {
  const { respond, send, steps } = await setup();
  const original = respond.getMockImplementation()!;
  respond.mockImplementation(op => {
    if (op === lost) throw Error('lost');
    return original(op);
  });
  await expect(send()).rejects.toThrow();
  steps.splice(0);
  await expect(send()).rejects.toThrow();
  expect(steps.splice(0)).toEqual(['lease', 'review']);
  await send({ operation: lost === 'inbox' ? 'inbox-status' : 'inspect' });
  expect(steps).toEqual(['lease', 'review', lost === 'inbox' ? 'inbox-status' : 'inspect']);
});

it('runs the administrative RPC through the enrolled endpoint with a required audit and session rechecks', async () => {
  const { home, target, request, channel, steps, final } = await setup();
  local.home = home;
  const record = vi.fn(async () => {});
  const principal = { userId: 'admin', roles: ['admin'], metadata: { sessionId: 'first' } };
  const validateSession = vi.fn(async () => ({ id: 'admin', role: 'admin' }));
  const manager = { meshIdentity: () => 'stable', nodeToDeployTarget: async () => target };
  const rpc = new NodeManagerRpcService(manager as never, { record } as never, undefined, { validateSession } as never);
  rpc.setRemoteDeployer(channel as unknown as RemoteDeployer);
  const invoke = () => runWithAuth(principal as never, () => rpc.deliverSystemInputs(request));
  record.mockRejectedValueOnce(Error('audit unavailable'));
  await expect(invoke()).rejects.toThrow('audit unavailable');
  expect(steps).toEqual([]);
  await expect(invoke()).resolves.toEqual(final);
  expect(validateSession.mock.calls.length).toBeGreaterThan(10);
  expect(record).toHaveBeenLastCalledWith(expect.objectContaining({
    action: 'node.system-delivery.operator', resourceId: request.inboxId, outcome: 'ok',
    details: expect.objectContaining({ phase: 'operator-verified' }),
  }), true);
  expect(steps.at(-1)).toBe('inspect');
});

it('requires a separately confirmed inspection and withholds success on a mismatched operator', async () => {
  const { respond, send, final, home, request } = await setup();
  const original = respond.getMockImplementation()!;
  respond.mockImplementation(op => op === 'inspect' ? { ...final, operatorDigest: sha('different') } : original(op));
  await expect(send()).rejects.toThrow('Unconfirmed delivery');
  const { dir } = await loadDelivery(request, home);
  expect(fs.existsSync(path.join(dir, 'attempt.json'))).toBe(true);
  expect(fs.existsSync(path.join(dir, 'verified.json'))).toBe(false);
});
