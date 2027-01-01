import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { METADATA_KEYS } from '@omnitron-dev/titan/decorators';
import { afterEach, expect, it, vi } from 'vitest';
import { fleetSystemTransition } from '../../src/commands/fleet-system-transition.js';
import { fleetSystemPreview } from '../../src/commands/fleet-delivery.js';
import { previewFixture } from './systemd-preview.fixture.js';
import { runWithAuth } from '../../src/services/auth-context.js';
import type { runFleetTransition } from '../../src/services/fleet-system-transition.js';
import { NodeManagerRpcService } from '../../src/services/node-manager.rpc-service.js';
import type { FleetTransitionReceipt, FleetTransitionRequest } from '../../src/shared/dto/nodes.js';

const output = vi.hoisted(() => ({ emitJson: vi.fn(() => true), emitInfo: vi.fn(), emitError: vi.fn() }));
const service = vi.hoisted(() => ({ readTransitionJournal: vi.fn(), loadTransition: vi.fn(), runFleetTransition: vi.fn(), checkTransitionReply: vi.fn() }));
const client = vi.hoisted(() => ({ service: vi.fn(), disconnect: vi.fn(), transitionSystemPair: vi.fn() }));
const connect = vi.hoisted(() => vi.fn(() => client));
const requireDaemon = vi.hoisted(() => vi.fn(async () => true));
const preview = vi.hoisted(() => vi.fn());
vi.mock('../../src/services/fleet-system-preview.js', async original => ({
  ...await original<typeof import('../../src/services/fleet-system-preview.js')>(), previewRegisteredPair: preview,
}));
vi.mock('../../src/commands/output.js', () => output);
vi.mock('../../src/commands/daemon-required.js', () => ({ requireDaemon }));
vi.mock('../../src/daemon/daemon-client.js', () => ({ createDaemonClient: connect }));
vi.mock('../../src/services/fleet-system-transition.js', async original => ({
  ...await original<typeof import('../../src/services/fleet-system-transition.js')>(), ...service,
}));

const exitCode = process.exitCode;
afterEach(() => { process.exitCode = exitCode; vi.resetAllMocks(); });

const inboxId = randomUUID(), nodeId = randomUUID(), manifest = 'a'.repeat(64);
const recipientReview = 'b'.repeat(64), review = 'c'.repeat(64);
const options = { manifest, recipientReview, revision: '24' };
const apply = { operation: 'apply', inboxId, manifest, recipientReview, revision: 24, review } as const;
const receipt: FleetTransitionReceipt = {
  phase: 'accepted', review, hostReview: 'd'.repeat(64), nativeReview: 'e'.repeat(64), residentReview: 'f'.repeat(64),
  stacks: ['sample/main'], applications: 2, containers: 1,
};

function fixture(phase: FleetTransitionReceipt['phase'] = 'accepted', audited = true) {
  const principal = { userId: 'admin-one', roles: ['admin'], metadata: { sessionId: 'first' } };
  const validateSession = vi.fn().mockResolvedValue({ id: principal.userId, role: 'admin' });
  const record = vi.fn().mockResolvedValue(undefined);
  const manager = { meshIdentity: vi.fn(() => 'original'), nodeToDeployTarget: vi.fn().mockResolvedValue({
    registrationId: nodeId, username: 'root', host: 'machine.invalid', expectedHostFingerprint: 'SHA256:' + 'a'.repeat(43),
  }) };
  const rpc = new NodeManagerRpcService(manager as never, audited ? { record } as never : undefined, undefined, { validateSession });
  const deployer = {};
  rpc.setRemoteDeployer(deployer as never);
  const invoke = (q: FleetTransitionRequest = apply) => runWithAuth(principal as never, () => rpc.transitionSystemPair(q));
  const input = { plan: '/private/host.json' };
  const result = { ...receipt, phase };
  const dispatch = vi.fn();
  service.loadTransition.mockResolvedValue(input);
  client.service.mockResolvedValue(client);
  client.transitionSystemPair.mockImplementation(invoke);
  service.checkTransitionReply.mockReturnValue(result);
  service.runFleetTransition.mockImplementation(async (q: FleetTransitionRequest, authority: Parameters<typeof runFleetTransition>[1]) => {
    await authority.confirm(nodeId);
    await authority.resolve(nodeId);
    await authority.audit(q, 'requested');
    await authority.confirm(nodeId);
    dispatch();
    await authority.confirm(nodeId);
    await authority.audit(q, phase);
    return result;
  });
  return { principal, validateSession, record, manager, invoke, input, result, dispatch, deployer };
}

it.each(['healthy', 'different project', 'lost permission'] as const)(
  'wires both runtime previews to the authenticated fleet service with a bounded deadline (%s)', async fault => {
    const { principal, validateSession, record, deployer } = fixture();
    const { scope, data } = previewFixture();
    const q = { operation: 'preview' as const, inboxId, manifest, review, ...scope };
    const manager = { meshIdentity: () => 'original' };
    const rpc = new NodeManagerRpcService(manager as never, { record } as never, undefined, { validateSession });
    rpc.setRemoteDeployer(deployer as never);
    const previewSystemPair = vi.fn((request: typeof q) => runWithAuth(principal as never, () => rpc.previewSystemPair(request)));
    client.service.mockResolvedValue({ previewSystemPair });
    if (fault === 'different project') data.reports[1]!.project = 'other';
    if (fault === 'lost permission') validateSession.mockResolvedValue(null);
    preview.mockResolvedValue(data);
    await fleetSystemPreview(inboxId, { manifest, review, ...scope });
    expect(connect).toHaveBeenCalledExactlyOnceWith(undefined, 20 * 60_000);
    expect(client.service).toHaveBeenCalledExactlyOnceWith('OmnitronNodes');
    expect(previewSystemPair).toHaveBeenCalledExactlyOnceWith(q);
    if (fault === 'lost permission') expect(preview).not.toHaveBeenCalled();
    else expect(preview).toHaveBeenCalledExactlyOnceWith(q, expect.any(Object), deployer);
    if (fault === 'healthy') {
      expect(output.emitJson).toHaveBeenCalledExactlyOnceWith(data);
      expect(output.emitError).not.toHaveBeenCalled();
    } else {
      expect(output.emitJson).not.toHaveBeenCalled();
      expect(output.emitError).toHaveBeenCalledTimes(1);
      expect(process.exitCode).toBe(1);
    }
    expect(client.disconnect).toHaveBeenCalledTimes(1);
    expect(client.transitionSystemPair).not.toHaveBeenCalled();
  });

it.each([
  ['prepare', 'prepared', true], ['apply', 'accepted', true], ['recover', 'rolled-back', true],
  ['apply', 'aborted', false], ['apply', 'rolled-back', false], ['recover', 'accepted', false], ['recover', 'aborted', false],
] as const)('reports %s ending in %s consistently in the CLI and durable audit', async (operation, phase, success) => {
  const { input, result, manager, record, validateSession, deployer } = fixture(phase);
  const prepared: { review?: string } = operation === 'prepare' ? {} : { review };
  const q = { operation, inboxId, ...options, revision: 24, ...prepared };
  await fleetSystemTransition(operation, inboxId, { ...options, ...prepared });
  expect(service.loadTransition).toHaveBeenCalledExactlyOnceWith(q);
  expect(connect).toHaveBeenCalledExactlyOnceWith(undefined, 50 * 60_000);
  expect(client.service).toHaveBeenCalledExactlyOnceWith('OmnitronNodes');
  expect(client.transitionSystemPair).toHaveBeenCalledExactlyOnceWith(q);
  expect(service.runFleetTransition).toHaveBeenCalledExactlyOnceWith(q, expect.any(Object), deployer);
  expect(manager.nodeToDeployTarget).toHaveBeenCalledWith(nodeId, { registrationOnly: true });
  expect(validateSession.mock.calls.length).toBeGreaterThan(2);
  for (const step of ['requested', phase]) {
    expect(record).toHaveBeenCalledWith({
      action: 'node.system-transition.' + operation, resourceType: 'system-transition', resourceId: inboxId,
      outcome: step === 'requested' || success ? 'ok' : 'failed',
      details: { manifest, recipientReview, revision: 24, review: prepared.review, phase: step },
    }, true);
  }
  expect(service.checkTransitionReply).toHaveBeenCalledExactlyOnceWith(input, result);
  if (success) {
    expect(output.emitJson).toHaveBeenCalledExactlyOnceWith(result);
    expect(process.exitCode).toBe(exitCode);
  } else {
    expect(output.emitJson).toHaveBeenCalledExactlyOnceWith(result, expect.stringContaining(phase));
    expect(process.exitCode).toBe(1);
  }
  expect(client.disconnect).toHaveBeenCalledOnce();
});

it.each(['accepted', 'pending', 'unconfirmed', 'other approval', 'missing origin'])(
  'admits external acceptance only after the same audited observation in the local journal (%s)', async fault => {
    const { result, record } = fixture();
    const q = { ...apply, operation: 'observe-external' } as const;
    if (fault === 'pending') client.transitionSystemPair.mockResolvedValueOnce({ phase: 'pending' });
    service.readTransitionJournal.mockResolvedValue({
      phase: fault === 'unconfirmed' ? 'unconfirmed' : 'accepted', receipt: result,
      externalReview: fault === 'other approval' ? '0'.repeat(64) : fault === 'missing origin' ? undefined : review,
    });
    await fleetSystemTransition(q.operation, inboxId, { ...options, review });
    expect(client.transitionSystemPair).toHaveBeenCalledExactlyOnceWith(q);
    if (fault === 'pending') {
      expect(output.emitJson).not.toHaveBeenCalled();
      expect(service.readTransitionJournal).not.toHaveBeenCalled();
      expect(process.exitCode).toBe(1);
      return;
    }
    expect(record).toHaveBeenCalledWith(expect.objectContaining({
      action: 'node.system-transition.observe-external', outcome: 'ok', details: expect.objectContaining({ review, phase: 'accepted' }),
    }), true);
    if (fault === 'accepted') expect(output.emitJson).toHaveBeenCalledExactlyOnceWith(result);
    else {
      expect(output.emitJson).not.toHaveBeenCalled();
      expect(process.exitCode).toBe(1);
    }
  });

it('rejects invalid operations, reviews, revisions and changed local imports before connecting', async () => {
  for (const revision of ['0', '-1', '01', '1e2', '0x10', '2.5', ' 1', '9007199254740992'])
    await fleetSystemTransition('prepare', inboxId, { ...options, revision });
  await fleetSystemTransition('prepare', inboxId, { ...options, review });
  await fleetSystemTransition('apply', inboxId, options);
  await fleetSystemTransition('observe-external', inboxId, options);
  await fleetSystemTransition('recover', inboxId, options);
  await fleetSystemTransition('activate', inboxId, { ...options, review });
  await fleetSystemTransition('prepare', '../bad', options);
  await fleetSystemTransition('prepare', inboxId, { ...options, recipientReview: 'bad' });
  expect(service.loadTransition).not.toHaveBeenCalled();
  service.loadTransition.mockRejectedValueOnce(Error('changed local plan'));
  await fleetSystemTransition('apply', inboxId, { ...options, review });
  expect(output.emitError).toHaveBeenLastCalledWith('changed local plan');
  expect(process.exitCode).toBe(1);
  expect(connect).not.toHaveBeenCalled();
});

it('requires admin access, a durable audit service and strict selectors even for direct Netron calls', async () => {
  expect(Reflect.getMetadata(METADATA_KEYS.METHOD_AUTH, NodeManagerRpcService.prototype, 'transitionSystemPair')?.roles)
    .toEqual(['admin']);
  await expect(fixture('accepted', false).invoke()).rejects.toThrow('audited administrator');
  const { invoke, principal, validateSession } = fixture();
  principal.roles = ['operator'];
  await expect(invoke()).rejects.toThrow('admin');
  principal.roles = ['admin'];
  validateSession.mockResolvedValueOnce(null);
  await expect(invoke()).rejects.toThrow('Session expired');
  for (const extra of [{ nodeId }, { host: 'other.invalid' }, { plan: '/plan' }, { revision: '24' }, { revision: 0 },
    { operation: 'prepare' }, { operation: 'start' }, { manifest: 'bad' }, { recipientReview: 'bad' }, { review: undefined }])
    await expect(invoke({ ...apply, ...extra } as FleetTransitionRequest)).rejects.toThrow();
  expect(service.runFleetTransition).not.toHaveBeenCalled();
});

it('stops before dispatch on failed audit or a changed session or registration', async () => {
  const { record, invoke, principal, manager, dispatch } = fixture();
  record.mockRejectedValueOnce(Error('audit unavailable'));
  await expect(invoke()).rejects.toThrow('audit unavailable');
  record.mockImplementationOnce(() => { principal.metadata.sessionId = 'second'; });
  await expect(invoke()).rejects.toThrow('Administrator changed');
  record.mockImplementationOnce(() => { manager.meshIdentity.mockReturnValue('replacement'); });
  await expect(invoke()).rejects.toThrow('Registration changed');
  expect(dispatch).not.toHaveBeenCalled();
});

it.each([408, 'ETIMEDOUT', 'REQUEST_TIMEOUT'])('preserves only the transport code %s on a lost acknowledgement', async code => {
  fixture();
  client.transitionSystemPair.mockRejectedValueOnce(Object.assign(Error('disconnected'), { code, details: { internal: true } }));
  await fleetSystemTransition('apply', inboxId, { ...options, review });
  expect(output.emitError).toHaveBeenCalledExactlyOnceWith({ message: expect.stringContaining('Do not repeat'), code });
  expect(client.transitionSystemPair).toHaveBeenCalledTimes(1);
});

it('reports an unavailable daemon before invoking the transition', async () => {
  fixture();
  requireDaemon.mockResolvedValueOnce(false);
  await fleetSystemTransition('prepare', inboxId, options);
  expect(client.service).not.toHaveBeenCalled();
  expect(client.disconnect).toHaveBeenCalledOnce();
  expect(process.exitCode).toBe(1);
});

it.each(['lost', 'invalid', 'session changed'])('does not replay a request when confirmation is %s', async failure => {
  const { principal, dispatch } = fixture();
  if (failure === 'lost') client.transitionSystemPair.mockRejectedValueOnce(Error('lost reply'));
  if (failure === 'invalid') service.checkTransitionReply.mockImplementationOnce(() => { throw Error('invalid reply'); });
  if (failure === 'session changed') dispatch.mockImplementationOnce(() => { principal.metadata.sessionId = 'new'; });
  await fleetSystemTransition('apply', inboxId, { ...options, review });
  expect(client.transitionSystemPair).toHaveBeenCalledExactlyOnceWith(apply);
  expect(output.emitJson).not.toHaveBeenCalled();
  expect(output.emitError).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('Do not repeat'));
  expect(process.exitCode).toBe(1);
  expect(client.disconnect).toHaveBeenCalledOnce();
});

it.each(['prepared', 'pending', 'consumed', 'different'])('checks preparation observation against the local journal: %s', async phase => {
  const { result } = fixture('prepared');
  const journal = phase === 'pending' ? { phase: 'unconfirmed', pending: 'prepare' }
    : phase === 'consumed' ? { phase: 'unconfirmed', pending: 'apply', receipt: result }
      : { phase: 'prepared', receipt: phase === 'different' ? { ...result, review: manifest } : result };
  service.readTransitionJournal.mockResolvedValue(journal);
  if (phase === 'pending') client.transitionSystemPair.mockResolvedValueOnce({ phase: 'pending' });
  await fleetSystemTransition('observe-prepare', inboxId, options);
  expect(client.transitionSystemPair).toHaveBeenCalledExactlyOnceWith({ operation: 'observe-prepare', inboxId,
    manifest, recipientReview, revision: 24 });
  if (phase === 'prepared' || phase === 'pending') {
    expect(output.emitJson).toHaveBeenCalledExactlyOnceWith(journal);
    expect(output.emitError).not.toHaveBeenCalled();
  } else {
    expect(output.emitJson).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  }
});

it.each(['accepted', 'rolled-back', 'aborted', 'pending'] as const)('reads the controller journal after direct observation: %s', async phase => {
  const waiting = phase === 'pending';
  const { result } = fixture(waiting ? 'prepared' : phase);
  const journal = { phase: waiting ? 'unconfirmed' : phase, ...(waiting && { pending: 'apply' }), receipt: result };
  service.readTransitionJournal.mockResolvedValue(journal);
  if (waiting) client.transitionSystemPair.mockResolvedValueOnce({ phase: 'pending' });
  await fleetSystemTransition('observe', inboxId, { ...options, review });
  expect(client.transitionSystemPair).toHaveBeenCalledExactlyOnceWith({ ...apply, operation: 'observe' });
  expect(output.emitJson).toHaveBeenCalledExactlyOnceWith(journal);
  expect(output.emitError).not.toHaveBeenCalled();
  expect(process.exitCode).toBe(exitCode);
});
