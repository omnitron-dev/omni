import 'reflect-metadata';
import { METADATA_KEYS } from '@omnitron-dev/titan/decorators';
import { afterEach, expect, it, vi } from 'vitest';
import { fleetRolloutCommand } from '../../src/commands/fleet-rollout.js';
import { runWithAuth } from '../../src/services/auth-context.js';
import { stageFenceRecipient } from '../../src/services/legacy-stage-fence.js';
import { nodeHostPinKey, nodeSshIdentity } from '../../src/services/node-host-key.js';
import { NodeManagerRpcService } from '../../src/services/node-manager.rpc-service.js';
import { NodeManagerService } from '../../src/services/node-manager.service.js';

const client = vi.hoisted(() => ({ listNodes: vi.fn(), getSystemDeliveryRecipient: vi.fn() }));
const output = vi.hoisted(() => ({ emitJson: vi.fn(() => true), emitInfo: vi.fn(), emitError: vi.fn() }));
vi.mock('../../src/commands/output.js', () => output);
vi.mock('../../src/commands/daemon-required.js', () => ({ requireDaemon: async () => true }));
vi.mock('../../src/daemon/daemon-client.js', () => ({
  LONG_REQUEST_TIMEOUT: 60000,
  createDaemonClient: () => ({ service: async () => client, disconnect: async () => {} }),
}));

const nodeId = '50d50955-099c-4f07-8616-d27d40aae43a';
const fingerprint = 'SHA256:' + 'a'.repeat(43);
const originalExit = process.exitCode;
afterEach(() => { process.exitCode = originalExit; vi.clearAllMocks(); });

function fixture() {
  const node = { id: nodeId, host: 'example.test', name: 'example', isLocal: false, sshPort: 2201,
    daemonPort: 9700, sshUser: 'root', createdAt: '2026-10-01T12:00:00.000Z', hasPrivateKey: true, hasPassword: true };
  const pin = { target: nodeSshIdentity(node), fingerprint };
  const store = { kvGetSync: vi.fn((key: string) => key === nodeHostPinKey(nodeId) ? pin : null) };
  // Exercise the actual registration code against an in-memory node, without starting a manager.
  const manager = Object.create(NodeManagerService.prototype) as NodeManagerService;
  const changingNodes = new Set<string>();
  Object.assign(manager, { nodes: new Map([[nodeId, node]]), changingNodes, store });
  const ssh = vi.spyOn(manager, 'nodeToSshTarget').mockRejectedValue(Error('Unexpected credential resolution'));
  const resolve = vi.spyOn(manager, 'nodeToDeployTarget');
  const principal = { userId: 'admin-one', roles: ['admin'], metadata: { sessionId: 'session' } };
  const validateSession = vi.fn().mockResolvedValue({ id: principal.userId, role: 'admin' });
  const rpc = new NodeManagerRpcService(manager, undefined, undefined, { validateSession });
  const read = (data = { nodeId }) => runWithAuth(principal as never, () => rpc.getSystemDeliveryRecipient(data));
  const target = { registrationId: nodeId, host: node.host, sshPort: node.sshPort, daemonPort: node.daemonPort,
    username: node.sshUser, expectedHostFingerprint: fingerprint };
  return { node, pin, changingNodes, principal, resolve, ssh, validateSession, read, target };
}

it('reads the pinned admin endpoint twice and returns only the same public binding as stage inspection', async () => {
  const { read, target, validateSession, resolve, ssh } = fixture();
  expect(Reflect.getMetadata(METADATA_KEYS.METHOD_AUTH, NodeManagerRpcService.prototype, 'getSystemDeliveryRecipient')?.roles)
    .toEqual(['admin']);
  await expect(read()).resolves.toStrictEqual(stageFenceRecipient(target));
  expect(validateSession.mock.calls).toEqual([['session'], ['session']]);
  expect(resolve.mock.calls).toEqual([[nodeId, { registrationOnly: true }], [nodeId, { registrationOnly: true }]]);
  expect(ssh).not.toHaveBeenCalled();
});

it('rejects insufficient roles, a revoked session and a different validated administrator', async () => {
  const { principal, validateSession, resolve, read } = fixture();
  principal.roles = ['operator'];
  await expect(read()).rejects.toThrow('admin');
  expect(resolve).not.toHaveBeenCalled();
  principal.roles = ['admin'];
  validateSession.mockResolvedValueOnce({ id: principal.userId, role: 'admin' }).mockResolvedValueOnce(null);
  await expect(read()).rejects.toThrow('Session');
  validateSession.mockImplementationOnce(() => {
    const id = principal.userId;
    return { id, role: 'admin' };
  }).mockImplementationOnce(() => {
    principal.userId = 'admin-two';
    return { id: principal.userId, role: 'admin' };
  });
  await expect(read()).rejects.toThrow('Administrator changed');
});

it('rejects local, changing, unpinned and mismatched registrations without resolving credentials', async () => {
  const { node, changingNodes, pin, ssh, read } = fixture();
  await expect(read({ nodeId: node.name })).rejects.toThrow('by ID');
  node.isLocal = true;
  await expect(read()).rejects.toThrow('enrolled');
  node.isLocal = false;
  changingNodes.add(nodeId);
  await expect(read()).rejects.toThrow('enrolled');
  changingNodes.clear();
  node.sshPort++;
  await expect(read()).rejects.toThrow('host key');
  pin.target = nodeSshIdentity(node);
  pin.fingerprint = 'not-approved';
  await expect(read()).rejects.toThrow('Invalid stored');
  expect(ssh).not.toHaveBeenCalled();
});

it('refuses changed lifecycle, substituted endpoints and non-administrative targets', async () => {
  const { resolve, read, node, target, validateSession } = fixture();
  validateSession.mockImplementationOnce(() => ({ id: 'admin-one', role: 'admin' })).mockImplementationOnce(() => {
    node.createdAt = '2026-10-01T13:00:00.000Z';
    return { id: 'admin-one', role: 'admin' };
  });
  await expect(read()).rejects.toThrow('recipient changed');
  for (const change of [{ host: 'another.test' }, { expectedHostFingerprint: 'SHA256:' + 'b'.repeat(43) },
    { sshPort: 22 }, { registrationId: 'another' }, { username: 'service' }, { daemonPort: 9710 },
    { [Symbol('verified deployment account')]: { uid: 1001 } }]) {
    resolve.mockResolvedValueOnce(target).mockResolvedValueOnce({ ...target, ...change });
    await expect(read()).rejects.toThrow(/recipient changed|administrative|daemon port/);
  }
});

it('resolves one remote by name and prints only the three public fields', async () => {
  const { node, target } = fixture();
  const result = stageFenceRecipient(target);
  client.listNodes.mockResolvedValue([node]);
  client.getSystemDeliveryRecipient.mockResolvedValue({ ...result, host: node.host });
  await fleetRolloutCommand({ kind: 'delivery-recipient', node: node.name });
  expect(client.getSystemDeliveryRecipient).toHaveBeenCalledExactlyOnceWith({ nodeId });
  expect(output.emitJson).toHaveBeenCalledExactlyOnceWith(result);
  expect(output.emitInfo).not.toHaveBeenCalled();
  expect(output.emitError).not.toHaveBeenCalled();
});

it('rejects ambiguous names, local nodes and replies for another or malformed recipient', async () => {
  const { node, target } = fixture();
  const result = stageFenceRecipient(target);
  const command = () => fleetRolloutCommand({ kind: 'delivery-recipient', node: node.name });
  client.listNodes.mockResolvedValueOnce([node, { ...node, id: 'other' }]).mockResolvedValueOnce([{ ...node, isLocal: true }]);
  await command();
  await command();
  expect(client.getSystemDeliveryRecipient).not.toHaveBeenCalled();
  client.listNodes.mockResolvedValue([node]);
  for (const change of [{ nodeId: 'other' }, { sshFingerprint: 'invalid' }, { endpointSha256: 'invalid' }]) {
    client.getSystemDeliveryRecipient.mockResolvedValueOnce({ ...result, ...change });
    await command();
  }
  expect(output.emitError).toHaveBeenCalledTimes(5);
  expect(output.emitJson).not.toHaveBeenCalled();
  expect(process.exitCode).toBe(1);
});
