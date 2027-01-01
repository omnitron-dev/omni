import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { METADATA_KEYS } from '@omnitron-dev/titan/decorators';
import { afterEach, expect, it, vi } from 'vitest';
import { fleetReceiver, fleetReceiverCompletion, importFleetReceiver, importFleetReceiverCatalog } from '../../src/commands/fleet-receiver.js';
import { completionDigest, completionReceipt, type ReceiverCompletionRequest } from '../../src/shared/dto/receiver-completion.js';
import { runWithAuth } from '../../src/services/auth-context.js';
import { scrubDetails } from '../../src/services/audit.service.js';
import type { deliverReceiver } from '../../src/services/fleet-receiver.js';
import { NodeManagerRpcService } from '../../src/services/node-manager.rpc-service.js';
import type { FleetReceiverRequest } from '../../src/shared/dto/nodes.js';

const output = vi.hoisted(() => ({ emitJson: vi.fn(() => true), emitInfo: vi.fn(), emitError: vi.fn() }));
const local = vi.hoisted(() => ({ importReceiver: vi.fn(), loadReceiver: vi.fn(), receiverCatalogReview: vi.fn() }));
const receiver = vi.hoisted(() => ({ deliverReceiver: vi.fn(), checkReceiverReply: vi.fn(),
  receiverCompletionInputs: vi.fn(), completeFleetReceiver: vi.fn() }));
const client = vi.hoisted(() => ({ service: vi.fn(), disconnect: vi.fn(), deliverSystemReceiver: vi.fn(), completeSystemReceiver: vi.fn() }));
const connect = vi.hoisted(() => vi.fn(() => client));
const catalog = vi.hoisted(() => vi.fn());
vi.mock('../../src/services/receiver-catalog.js', () => ({ importReceiverCatalog: catalog }));
vi.mock('../../src/commands/output.js', () => output);
vi.mock('../../src/commands/daemon-required.js', () => ({ requireDaemon: async () => true }));
vi.mock('../../src/daemon/daemon-client.js', () => ({ LONG_REQUEST_TIMEOUT: 600_000, createDaemonClient: connect }));
vi.mock('../../src/services/fleet-receiver-inputs.js', async original => ({
  ...await original<typeof import('../../src/services/fleet-receiver-inputs.js')>(), ...local,
}));
vi.mock('../../src/services/fleet-receiver.js', () => receiver);

const exitCode = process.exitCode;
afterEach(() => { process.exitCode = exitCode; vi.resetAllMocks(); });

const inboxId = randomUUID(), nodeId = randomUUID(), manifest = 'a'.repeat(64), review = 'b'.repeat(64);
const imported = { inboxId, manifest, receiverArtifact: 'c'.repeat(64), activationAuthorized: false };
const install = { operation: 'install', inboxId, manifest, review } as const;
const receipt = { inboxId, review, receiverArtifact: imported.receiverArtifact,
  phase: 'installed', activationAuthorized: false, selected: false } as const;
const paths = { inventoryDirectory: '/inventory', qualification: '/qualification.json', operatorDirectory: '/operator' };

it('admits the original archive locally without an RPC call', async () => {
  const result = { catalogEntry: '/catalog/build.json', catalogReview: manifest, entry: { archive: review } };
  catalog.mockResolvedValueOnce(result);
  local.receiverCatalogReview.mockReturnValueOnce({ catalogReview: manifest });
  await importFleetReceiverCatalog('/qualified', review, '/proof', manifest);
  expect(local.receiverCatalogReview).toHaveBeenCalledExactlyOnceWith('/qualified', review, '/proof', manifest);
  expect(catalog).toHaveBeenCalledExactlyOnceWith('/qualified', review, manifest);
  expect(output.emitJson).toHaveBeenCalledExactlyOnceWith(result);
  expect(connect).not.toHaveBeenCalled();
});

it('imports the three private sources locally without creating a daemon client', async () => {
  local.importReceiver.mockResolvedValue(imported);
  await importFleetReceiver('/binding.json', paths);
  expect(local.importReceiver).toHaveBeenCalledExactlyOnceWith('/binding.json', paths);
  expect(output.emitJson).toHaveBeenCalledExactlyOnceWith(imported);
  expect(connect).not.toHaveBeenCalled();
});

it('refuses invalid requests and an invalid local import before connecting', async () => {
  await fleetReceiver('review', inboxId, { manifest, review });
  await fleetReceiver('install', inboxId, { manifest });
  await fleetReceiver('inspect', inboxId, { manifest });
  await fleetReceiver('activate', inboxId, { manifest, review });
  await fleetReceiver('review', inboxId, { manifest, ...paths });
  expect(local.loadReceiver).not.toHaveBeenCalled();
  local.loadReceiver.mockRejectedValueOnce(Error('changed import'));
  await fleetReceiver('review', inboxId, { manifest });
  expect(output.emitError).toHaveBeenLastCalledWith('changed import');
  expect(connect).not.toHaveBeenCalled();
  expect(process.exitCode).toBe(1);
});

function fixture(audited = true) {
  const principal = { userId: 'admin-one', roles: ['admin'], metadata: { sessionId: 'first' } };
  const validateSession = vi.fn().mockResolvedValue({ id: principal.userId, role: 'admin' });
  const record = vi.fn().mockResolvedValue(undefined);
  const manager = { meshIdentity: vi.fn(() => 'original'), nodeToDeployTarget: vi.fn().mockResolvedValue({
    registrationId: nodeId, username: 'root', host: 'machine.invalid', expectedHostFingerprint: 'SHA256:' + 'a'.repeat(43),
  }) };
  const rpc = new NodeManagerRpcService(manager as never, audited ? { record } as never : undefined, undefined, { validateSession });
  rpc.setRemoteDeployer({} as never);
  const invoke = (q: FleetReceiverRequest = install) => runWithAuth(principal as never, () => rpc.deliverSystemReceiver(q));
  const finish = (q: ReceiverCompletionRequest) => runWithAuth(principal as never, () => rpc.completeSystemReceiver(q));
  receiver.deliverReceiver.mockImplementation(async (q: FleetReceiverRequest, authority: Parameters<typeof deliverReceiver>[1]) => {
    await authority.confirm(nodeId);
    await authority.resolve(nodeId);
    await authority.audit(q, 'requested');
    await authority.confirm(nodeId);
    await authority.audit(q, receipt.phase);
    return receipt;
  });
  return { principal, validateSession, record, manager, invoke, finish };
}

it('accepts only a strictly selected admin completion and never retries an unconfirmed reply', async () => {
  expect(Reflect.getMetadata(METADATA_KEYS.METHOD_AUTH, NodeManagerRpcService.prototype, 'completeSystemReceiver')?.roles)
    .toEqual(['admin']);
  const selector = { inboxId, manifest, review, inspector: randomUUID(), inspectorManifest: review, inspectorReview: manifest };
  const plan = { schema: 1, kind: 'passive-receiver-completion', activationAuthorized: false, selector,
    nodeId, endpointSha256: manifest, sshFingerprint: 'SHA256:' + 'a'.repeat(43), receiverArtifact: '1'.repeat(64),
    inspectorArtifact: '2'.repeat(64), previousArtifact: '3'.repeat(64), manifestSha256: manifest, archive: review, bytes: 512 } as const;
  const command = { operation: 'complete', plan, completion: completionDigest(plan) } as const;
  const request = { ...selector, operation: command.operation, completion: command.completion };
  const { finish, principal } = fixture();
  await expect(fixture(false).finish(request)).rejects.toThrow('audited administrator');
  principal.roles = ['operator'];
  await expect(finish(request)).rejects.toThrow('admin');
  principal.roles = ['admin'];
  for (const extra of [{ completion: undefined }, { inspector: inboxId }, { source: '/tmp' }, { operation: 'install' }]) {
    await expect(finish({ ...request, ...extra } as ReceiverCompletionRequest)).rejects.toThrow();
  }
  expect(receiver.completeFleetReceiver).not.toHaveBeenCalled();
  receiver.receiverCompletionInputs.mockResolvedValue({ command });
  client.service.mockResolvedValue(client);
  client.completeSystemReceiver.mockImplementation(finish);
  receiver.completeFleetReceiver.mockResolvedValue({ ...completionReceipt(command), selected: true });
  await fleetReceiverCompletion(request);
  expect(receiver.completeFleetReceiver).toHaveBeenCalledOnce();
  expect(client.deliverSystemReceiver).not.toHaveBeenCalled();
  expect(output.emitJson).not.toHaveBeenCalled();
  expect(output.emitError).toHaveBeenCalledWith(expect.stringContaining('receiver-completion inspect'));
  expect(client.disconnect).toHaveBeenCalledOnce();
});

it('sends only the validated selector to the audited RPC and checks its reply against the local input', async () => {
  const { invoke, record, manager, validateSession } = fixture();
  const input = { q: install, descriptor: { entry: { bytes: 124_595_154 } }, ...paths };
  local.loadReceiver.mockResolvedValue(input);
  client.service.mockResolvedValue(client);
  client.deliverSystemReceiver.mockImplementation(invoke);
  receiver.checkReceiverReply.mockReturnValue(receipt);
  await fleetReceiver('install', inboxId, { manifest, review });
  expect(connect).toHaveBeenCalledExactlyOnceWith(undefined, 9_526_000);
  expect(client.service).toHaveBeenCalledExactlyOnceWith('OmnitronNodes');
  expect(client.deliverSystemReceiver).toHaveBeenCalledExactlyOnceWith(install);
  expect(manager.nodeToDeployTarget).toHaveBeenCalledWith(nodeId, { registrationOnly: true });
  expect(validateSession.mock.calls.length).toBeGreaterThan(2);
  for (const phase of ['requested', 'installed']) {
    expect(record).toHaveBeenCalledWith({ action: 'node.system-receiver.install', resourceType: 'system-receiver',
      resourceId: inboxId, outcome: 'ok', details: { manifest, review, phase } }, true);
  }
  expect(receiver.checkReceiverReply).toHaveBeenCalledExactlyOnceWith(input, receipt);
  expect(output.emitJson).toHaveBeenCalledExactlyOnceWith(receipt);
  expect(client.disconnect).toHaveBeenCalledOnce();
});

it.each([undefined, 0, -1, 1.25, 2 ** 31 + 1])('rejects unverified archive size %s before RPC', async bytes => {
  local.loadReceiver.mockResolvedValue({ q: install, descriptor: { entry: { bytes } } });
  await fleetReceiver('install', inboxId, { manifest, review });
  expect(connect).not.toHaveBeenCalled();
  expect(process.exitCode).toBe(1);
});

it('retains the verified point-in-time vacancy in the failed inspection audit without accepting caller evidence', async () => {
  const { invoke, record } = fixture();
  const inspect = { ...install, operation: 'inspect' } as const;
  const observation = {
    schema: 1, kind: 'passive-receiver-vacancy', observedAt: new Date().toISOString(),
    nodeId, endpointSha256: '1'.repeat(64), attemptSha256: '2'.repeat(64),
    receiverArtifact: receipt.receiverArtifact, previousArtifact: '3'.repeat(64),
    archiveSha256: '4'.repeat(64), sourceTreeSha256: '5'.repeat(64),
    slot: 'vacant', installStaging: 'absent', selection: null, activation: null,
    originalOutcome: 'unknown', replayAuthorized: false, activationAuthorized: false,
  } as const;
  await expect(invoke({ ...inspect, observation } as FleetReceiverRequest)).rejects.toThrow();
  expect(record).not.toHaveBeenCalled();
  receiver.deliverReceiver.mockImplementationOnce(async (q: FleetReceiverRequest, authority: Parameters<typeof deliverReceiver>[1]) => {
    await authority.audit(q, 'unconfirmed', observation);
    throw Error('Do not repeat install');
  });
  await expect(invoke(inspect)).rejects.toThrow('Do not repeat install');
  expect(record).toHaveBeenCalledExactlyOnceWith({ action: 'node.system-receiver.inspect', resourceType: 'system-receiver',
    resourceId: inboxId, outcome: 'failed', details: { manifest, review, phase: 'unconfirmed', observation } }, true);
  expect(scrubDetails({ observation })).toEqual({ observation });
});

it.each([['review', 600_000], ['inspect', 1_680_000]] as const)('budgets one receiver %s call within its client deadline', async (operation, timeout) => {
  client.service.mockResolvedValue(client);
  await fleetReceiver(operation, inboxId, operation === 'review' ? { manifest } : { manifest, review });
  expect(connect).toHaveBeenCalledExactlyOnceWith(undefined, timeout);
  expect(client.deliverSystemReceiver).toHaveBeenCalledOnce();
});

it('requires admin authorization, an audit service and a strict RPC selector before delivery', async () => {
  expect(Reflect.getMetadata(METADATA_KEYS.METHOD_AUTH, NodeManagerRpcService.prototype, 'deliverSystemReceiver')?.roles)
    .toEqual(['admin']);
  await expect(fixture(false).invoke()).rejects.toThrow('audited administrator');
  const { principal, invoke } = fixture();
  principal.roles = ['operator'];
  await expect(invoke()).rejects.toThrow('admin');
  principal.roles = ['admin'];
  for (const extra of [{ ...paths }, { nodeId }, { host: 'other.invalid' }, { selected: true }, { operation: 'activate' },
    { inboxId: '../bad' }, { manifest: 'bad' }, { review: undefined }]) {
    await expect(invoke({ ...install, ...extra } as FleetReceiverRequest)).rejects.toThrow();
  }
  expect(receiver.deliverReceiver).not.toHaveBeenCalled();
});

it('fails closed when durable audit is unavailable or the administrator, session or registration changes', async () => {
  const { principal, invoke, validateSession, record, manager } = fixture();
  record.mockRejectedValueOnce(Error('audit unavailable'));
  await expect(invoke()).rejects.toThrow('audit unavailable');
  record.mockImplementationOnce(() => { principal.metadata.sessionId = 'second'; });
  await expect(invoke()).rejects.toThrow('Administrator changed');
  record.mockImplementationOnce(() => { manager.meshIdentity.mockReturnValue('replacement'); });
  await expect(invoke()).rejects.toThrow('Registration changed');
  record.mockImplementationOnce(() => {
    principal.userId = 'admin-two';
    validateSession.mockResolvedValue({ id: principal.userId, role: 'admin' });
  });
  await expect(invoke()).rejects.toThrow('Administrator changed');
});

it.each(['lost', 'invalid'])('directs the operator to inspect a %s install receipt without a second attempt', async failure => {
  local.loadReceiver.mockResolvedValue({ q: install, descriptor: { entry: { bytes: 124_595_154 } } });
  client.service.mockResolvedValue(client);
  if (failure === 'lost') client.deliverSystemReceiver.mockRejectedValueOnce(Error('reply lost'));
  else {
    client.deliverSystemReceiver.mockResolvedValueOnce({ ...receipt, selected: true });
    receiver.checkReceiverReply.mockImplementationOnce(() => { throw Error('mismatched reply'); });
  }
  await fleetReceiver('install', inboxId, { manifest, review });
  expect(client.deliverSystemReceiver).toHaveBeenCalledExactlyOnceWith(install);
  expect(output.emitJson).not.toHaveBeenCalled();
  expect(output.emitError).toHaveBeenCalledWith(expect.stringContaining('inspect'));
  expect(process.exitCode).toBe(1);
  expect(client.disconnect).toHaveBeenCalledOnce();
});
