import { describe, expect, it, vi } from 'vitest';
import { NodeManagerRpcService } from '../../src/services/node-manager.rpc-service.js';

function fixture() {
  const registry = { getNode: (id: string) => id === 'missing' ? null : { isLocal: id === 'local', host: 'remote', daemonPort: 9700 }, setSlaveConnector() {} };
  const service = new NodeManagerRpcService(registry as never);
  const daemon = {
    status: vi.fn(async () => ({ apps: [{ name: 'api', status: 'online' }] })),
    getHealth: vi.fn(async () => ({ status: 'warn', indicators: { runtime: 'degraded' } })),
    getMetrics: vi.fn(async () => ({ cpu: 1 })),
  };
  service.setLocalDaemon(daemon as never);
  return { service, daemon };
}

describe('local node daemon readers', () => {
  it('returns the same live status, health and metrics as direct daemon readers', async () => {
    const { service, daemon } = fixture();
    expect(await service.getNodeDaemonStatus({ nodeId: 'local' })).toMatchObject({ reachable: true, answer: { apps: [{ name: 'api' }] } });
    expect(await service.getNodeDaemonHealth({ nodeId: 'local' })).toMatchObject({ reachable: true, answer: { status: 'warn' } });
    expect(await service.getNodeDaemonMetrics({ nodeId: 'local' })).toMatchObject({ reachable: true, answer: { cpu: 1 } });
    expect(daemon.getHealth).toHaveBeenCalledWith({});
    expect(daemon.getMetrics).toHaveBeenCalledWith({});
  });

  it('keeps remote reads on the mesh and does not substitute local data', async () => {
    const { service, daemon } = fixture();
    const invokeOnSlave = vi.fn(async () => ({ apps: [] }));
    service.setSlaveConnector({ invokeOnSlave } as never);
    expect(await service.getNodeDaemonStatus({ nodeId: 'remote' })).toMatchObject({ reachable: true, answer: { apps: [] } });
    expect(invokeOnSlave).toHaveBeenCalledWith('remote', 9700, 'OmnitronDaemon', 'status', [], { expectedNodeId: 'remote' });
    expect(daemon.status).not.toHaveBeenCalled();
  });

  it('requests a host snapshot through a fixed mesh method and keeps an unreachable peer unavailable', async () => {
    const { service } = fixture();
    const snapshot = { timestamp: 100, daemon: { pid: 56 } };
    const invokeOnSlave = vi.fn().mockResolvedValueOnce(snapshot).mockRejectedValueOnce(new Error('peer disconnected'));
    service.setSlaveConnector({ invokeOnSlave } as never);
    expect(await service.getNodeSystemSnapshot({ nodeId: 'remote' })).toEqual(snapshot);
    expect(invokeOnSlave).toHaveBeenCalledWith('remote', 9700, 'OmnitronSystemInfo', 'getSnapshot', [{ fresh: true }], { expectedNodeId: 'remote' });
    await expect(service.getNodeSystemSnapshot({ nodeId: 'remote' })).rejects.toThrow(/remote.*peer disconnected/);
    invokeOnSlave.mockRejectedValueOnce(new Error('Missing required role'));
    await expect(service.getNodeSystemSnapshot({ nodeId: 'remote' })).rejects.toThrow(/selected node refused the mesh credential/);
    await expect(service.getNodeSystemSnapshot({ nodeId: 'missing' })).rejects.toThrow(/No such node/);
  });
  it('reports a failed or missing local reader without claiming the daemon is healthy', async () => {
    const { service, daemon } = fixture();
    daemon.status.mockRejectedValueOnce(new Error('state unavailable'));
    expect(await service.getNodeDaemonStatus({ nodeId: 'local' })).toMatchObject({ reachable: false, answer: null, error: 'state unavailable' });
    service.setLocalDaemon(null);
    expect(await service.getNodeDaemonHealth({ nodeId: 'local' })).toMatchObject({ reachable: false, answer: null });
    expect(await service.getNodeDaemonStatus({ nodeId: 'missing' })).toMatchObject({ reachable: false, error: 'No such node' });
  });
  it('categorizes health failures at the relay before dropping the error code or returning private fields', async () => {
    const { service, daemon } = fixture();
    const invokeOnSlave = vi.fn().mockRejectedValueOnce({ code: 403, message: 'private', details: { args: ['private'] } })
      .mockRejectedValueOnce(Error('Execution read getHealth timed out; application state is unknown'))
      .mockResolvedValueOnce(null);
    service.setSlaveConnector({ invokeOnSlave } as never);
    for (const error of ['ACCESS_DENIED', 'OWNER_TIMEOUT', 'INVALID_RESPONSE']) {
      expect(await service.getNodeDaemonHealth({ nodeId: 'remote' })).toEqual({
        nodeId: 'remote', reachable: false, answer: null, error,
      });
    }
    expect(invokeOnSlave).toHaveBeenCalledWith('remote', 9700, 'OmnitronDaemon', 'getHealth', [{}], { expectedNodeId: 'remote' });
    daemon.getHealth.mockRejectedValueOnce(null);
    expect(await service.getNodeDaemonHealth({ nodeId: 'local' })).toEqual({
      nodeId: 'local', reachable: false, answer: null, error: 'RPC_ERROR',
    });
  });
});
