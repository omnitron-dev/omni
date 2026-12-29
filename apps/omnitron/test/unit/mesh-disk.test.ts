import { describe, expect, it, vi } from 'vitest';
import { readMeshDisk } from '../../src/flows/mesh-disk.js';
import type { SystemSnapshot } from '../../src/shared/dto/system-info.js';
import { NodeManagerRpcService } from '../../src/services/node-manager.rpc-service.js';

const volume = { mount: '/data', available: 0, size: 100 };
const snapshot = (changes = {}) =>
  ({ timestamp: Date.now(), disks: [volume], unanswered: {}, ...changes }) as SystemSnapshot;
describe('observations used to control a mesh flow', () => {
  function linux(status: { os?: { platform: string } } | null = { os: { platform: 'linux' } }) {
    const registry = {
      getNode: () => ({ isLocal: false, host: 'peer', daemonPort: 9700, status }),
      meshIdentity: () => 'enrolled',
      peerReviewTarget: () => ({ host: 'peer', port: 9700, pin: 'enrolled', managementIdentity: 'management' }),
      setSlaveConnector() {},
    };
    const service = new NodeManagerRpcService(registry as never);
    const path = { path: '/etc/os-release', exists: true, disk: { mount: '/', sizeBytes: 1024, availBytes: 0 } };
    const read = vi.fn().mockResolvedValue({ paths: [path] });
    const pinnedService = vi.fn(() => read);
    const invokeOnSlave = vi.fn().mockResolvedValue(snapshot({ daemon: { pid: 123 } }));
    service.setSlaveConnector({ pinnedService, invokeOnSlave } as never);
    const mesh = { identity: registry.meshIdentity, snapshot: service.readNodeDisks.bind(service) };
    return { mesh, path, read, pinnedService, invokeOnSlave, registry };
  }
  it('uses the registered Linux management link for / without a full inventory or directory scan', async () => {
    const { mesh, read, pinnedService, invokeOnSlave } = linux();
    expect(await readMeshDisk(mesh, 'worker', '/', 'enrolled')).toMatchObject({ totalBytes: 1024, freeBytes: 0 });
    expect(pinnedService).toHaveBeenCalledExactlyOnceWith('peer', 9700, 'worker', 'management', 'OmnitronInfra');
    expect(read).toHaveBeenCalledExactlyOnceWith('inspectHostServices', { services: {}, paths: ['/etc/os-release'] });
    expect(invokeOnSlave).not.toHaveBeenCalled();
  });
  it('retains the exact mount when an older peer returns a complete snapshot for the section selector', async () => {
    const { mesh, read, invokeOnSlave } = linux();
    expect(await readMeshDisk(mesh, 'worker', '/data', 'enrolled')).toMatchObject({ totalBytes: 100, freeBytes: 0 });
    expect(invokeOnSlave).toHaveBeenCalledExactlyOnceWith('peer', 9700, 'OmnitronSystemInfo', 'getSnapshot',
      [{ fresh: true, section: 'disks' }], { expectedNodeId: 'worker' });
    expect(read).not.toHaveBeenCalled();
  });
  it('keeps the root poll narrow on a cold controller and after a missed OS probe', async () => {
    for (const status of [null, {}, { os: { platform: 'Linux' } }]) {
      const { mesh, read, invokeOnSlave } = linux(status);
      expect((await readMeshDisk(mesh, 'worker', '/', 'enrolled')).totalBytes).toBe(1024);
      expect(read).toHaveBeenCalledTimes(1);
      expect(invokeOnSlave).not.toHaveBeenCalled();
    }
  });
  it('rejects ambiguous, stale or unbound root readings without surveying a different target', async () => {
    const { mesh, read, path, registry, invokeOnSlave } = linux();
    for (const paths of [[], [path, path], [{ ...path, path: '/other' }], [{ ...path, exists: false }],
      [{ ...path, disk: { ...path.disk, mount: '/usr' } }], [{ ...path, disk: { ...path.disk, availBytes: -1 } }]]) {
      read.mockResolvedValueOnce({ paths });
      await expect(readMeshDisk(mesh, 'worker', '/', 'enrolled')).rejects.toThrow();
    }
    read.mockRejectedValueOnce(Error('disconnected'));
    await expect(readMeshDisk(mesh, 'worker', '/', 'enrolled')).rejects.toThrow('disconnected');
    const time = vi.spyOn(Date, 'now').mockReturnValueOnce(10).mockReturnValue(20_000);
    try { await expect(readMeshDisk(mesh, 'worker', '/', 'enrolled')).rejects.toThrow('current'); }
    finally { time.mockRestore(); }
    registry.meshIdentity = () => 'different';
    await expect(readMeshDisk(mesh, 'worker', '/', 'enrolled')).rejects.toThrow('confirm');
    expect(invokeOnSlave).not.toHaveBeenCalled();
  });
  it('retains real zero bytes, the enrolled identity and the time of observation', async () => {
    const observed = snapshot();
    const mesh = { identity: () => 'approved', snapshot: vi.fn(async () => observed) };
    expect(await readMeshDisk(mesh, 'worker', '/data', 'approved')).toEqual({
      nodeId: 'worker',
      nodeIdentity: 'approved',
      mount: '/data',
      freeBytes: 0,
      totalBytes: 100,
      observedAt: observed.timestamp,
    });
    expect(mesh.snapshot).toHaveBeenCalledExactlyOnceWith('worker', 'mounts');
  });
  it.each([
    ['missed deadline', { unanswered: { disks: 'timeout' } }],
    ['previous sample', { timestamp: 1 }],
    ['unusable clock', { timestamp: Date.now() + 86400000 }],
    ['missing mount', { disks: [{ ...volume, mount: '/' }] }],
    ['ambiguous mount', { disks: [volume, volume] }],
    ['invalid free space', { disks: [{ ...volume, available: 999 }] }],
  ])('rejects a %s as a source error', async (_label, change) => {
    const mesh = { identity: () => 'approved', snapshot: async () => snapshot(change) };
    await expect(readMeshDisk(mesh, 'worker', '/data', 'approved')).rejects.toThrow();
  });
  it('discards an in-flight reading when the approved machine changes', async () => {
    let identity = 'approved';
    const mesh = {
      identity: () => identity,
      snapshot: async () => {
        identity = 'replacement';
        return snapshot();
      },
    };
    await expect(readMeshDisk(mesh, 'worker', '/data', 'approved')).rejects.toThrow('changed');
  });
});
