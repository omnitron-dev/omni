/**
 * A system page that waited for Docker.
 *
 * The daemon's system snapshot asked every section together and waited for
 * the slowest, with a 5-second timeout each. On the master (2026-09-23) Docker,
 * asked through systeminformation's socket client, never answered — so every
 * cold snapshot took 5113 ms, the console drew placeholders for five seconds,
 * the Docker card vanished as though there were no Docker, and each snapshot
 * left one more socket open, because a timeout around a promise ends the
 * waiting, not the question. Under a 5-second poll a 3-second cache made
 * nearly every snapshot cold.
 */

import { describe, it, expect, vi } from 'vitest';

import { SystemInfoService, type SectionReaders } from '../../src/services/system-info.service.js';
import { SystemInfoRpcService } from '../../src/services/system-info.rpc-service.js';

vi.mock('node:os', async (original) => ({
  ...await original<typeof import('node:os')>(),
  uptime: () => 12345,
}));
vi.mock('systeminformation', () => ({
  osInfo: async () => ({ hostname: 'court' }),
  cpu: async () => ({ cores: 4 }),
  cpuCurrentLoad: async () => ({ currentLoad: 33, cpus: [{ load: 11 }] }),
  cpuTemperature: async () => ({ main: null }),
}));

const logger: any = { debug() {}, info() {}, warn() {}, error() {}, trace() {}, fatal() {}, child: () => logger };

/** Every section answers at once, with nothing in it. */
const quiet: SectionReaders = {
  os: async () => ({ info: { platform: 'darwin', hostname: 'court' } as never, uptime: 1 }),
  cpu: async () => ({ info: { cores: 10 } as never, load: { currentLoad: 12, cpus: [] } as never, temperature: null }),
  memory: async () => ({ total: 100, available: 40, free: 10, used: 90 } as never),
  disks: async () => [],
  storage: async () => ({ status: 'unsupported', resources: [], issues: ['Linux sysfs is required'] }),
  network: async () => ({ interfaces: [], stats: [] }),
  docker: async () => ({ running: 2, paused: 0, stopped: 1 }),
};

/** A Docker that never answers, counting how often it is asked. */
function hungDocker() {
  let asked = 0;
  return {
    asked: () => asked,
    read: () => {
      asked += 1;
      return new Promise<never>(() => undefined);
    },
  };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('a system page that waited for Docker', () => {
  it('reads uptime and CPU load through the default readers', async () => {
    const { memory, disks, storage, network, docker } = quiet;
    const service = new SystemInfoService(logger, 'master', { readers: { memory, disks, storage, network, docker } });
    const snapshot = await service.getSnapshot();
    expect(snapshot.unanswered).toEqual({});
    expect(snapshot.os).toMatchObject({ hostname: 'court', uptime: 12345 });
    expect(snapshot.cpu).toMatchObject({ cores: 4, currentLoad: 33, loadPerCore: [11], temperature: null });
  });

  it('shares an active disk question and keeps the full inventory separate', async () => {
    const network = vi.fn(quiet.network);
    const disks = vi.fn<SectionReaders['disks']>().mockResolvedValue([
      { fs: 'dev', mount: '/', size: 100, used: 80, use: 80, available: 20, type: 'ext4' } as never,
    ]);
    const rpc = new SystemInfoRpcService(new SystemInfoService(logger, 'master', { readers: { ...quiet, network, disks } }));
    const query = () => rpc.getSnapshot({ fresh: true, section: 'disks' });
    const batch = await Promise.all(Array.from({ length: 32 }, query));
    expect(disks).toHaveBeenCalledTimes(1);
    expect(network).not.toHaveBeenCalled();
    expect(batch.every(s => !('network' in s) && s.disks[0]?.available === 20)).toBe(true);
    const [all, part] = await Promise.all([rpc.getSnapshot(), query()]);
    expect(part.disks).toEqual(all.disks);
    expect(disks).toHaveBeenCalledTimes(2);
    expect(network).toHaveBeenCalledTimes(1);
    await query();
    expect(disks).toHaveBeenCalledTimes(3);
    expect(await rpc.getSnapshot()).toBe(all);
  });
  it('does not retry an outstanding timed-out disk read or mistake a failure for an empty volume', async () => {
    const disks = vi.fn(() => new Promise<never>(() => {}));
    const service = new SystemInfoService(logger, 'master', { readers: { ...quiet, disks }, budgetMs: 15 });
    for (let n = 0; n < 2; n++) {
      const sample = await service.getDiskSnapshot();
      expect(sample.unanswered.disks).toMatch(/did not answer/);
      expect(sample.disks).toEqual([]);
    }
    expect(disks).toHaveBeenCalledTimes(1);
  });
  it.each([[null, 0], [0, null], [-1, 0]])('distinguishes %s/%s from measured zero across interfaces', async (rx, tx) => {
    let reads = 0;
    const network: SectionReaders['network'] = async () => {
      const initial = ++reads === 1;
      return {
        interfaces: ['en1', 'en0', 'lo'].map(iface => ({ iface, ifaceName: iface, internal: iface === 'lo',
          vendor: '', model: '', gateway: '', bridgeMembers: [],
          default: iface === 'en0', ip4: '', ip4subnet: '', ip6: '', ip6subnet: '', mac: '', virtual: false,
          operstate: 'up', type: 'wired', duplex: 'full', mtu: 1500, speed: 1000, dhcp: false,
          dnsSuffix: '', ieee8021xAuth: '', ieee8021xState: '', carrierChanges: 0 })),
        stats: [
          { iface: 'en1', rx_sec: initial ? 42 : 0, tx_sec: 0 },
          { iface: 'en0', rx_sec: initial ? rx : 0, tx_sec: initial ? tx : 0 },
          { iface: 'lo', rx_sec: 50, tx_sec: 100 },
        ].map(rate => ({ operstate: 'up', rx_bytes: 0, rx_packets: 0, tx_packets: 0,
          rx_dropped: 0, rx_errors: 0, tx_bytes: 0, tx_dropped: 0, tx_errors: 0, ms: 1000, ...rate })),
      };
    };
    const service = new SystemInfoService(logger, 'master', { readers: { ...quiet, network }, refreshAfterMs: 0 });
    expect((await service.getSnapshot()).network).toMatchObject({ rateAvailable: false, rxSec: 0, txSec: 0 });
    const [first,second] = await Promise.all([service.getSnapshot({ fresh: true }),service.getSnapshot({ fresh: true })]);
    expect(first).toBe(second);
    expect(first.network).toMatchObject({ rateAvailable: true, rxSec: 0, txSec: 0 });
    expect(reads).toBe(2);
  });

  it('answers without the section that did not answer, and says why', async () => {
    const docker = hungDocker();
    const service = new SystemInfoService(logger, 'master', { readers: { ...quiet, docker: docker.read }, budgetMs: 100 });

    const started = Date.now();
    const snapshot = await service.getSnapshot();

    expect(Date.now() - started).toBeLessThan(1_000);
    expect(snapshot.docker).toBeNull();
    expect(snapshot.unanswered.docker).toMatch(/did not answer within 100 ms/);
    expect(Object.keys(snapshot.unanswered)).toEqual(['docker']);
    expect(snapshot.cpu.cores).toBe(10);
  });

  it('asks a section that has not answered once, not once per snapshot', async () => {
    const docker = hungDocker();
    const service = new SystemInfoService(logger, 'master', {
      readers: { ...quiet, docker: docker.read },
      budgetMs: 50,
      refreshAfterMs: 0,
    });

    await service.getSnapshot();
    for (let i = 0; i < 3; i++) {
      await service.getSnapshot();
      await sleep(80);
    }

    expect(docker.asked()).toBe(1);
    expect((await service.getSnapshot()).unanswered.docker).toMatch(/still out/);
  });

  it('serves the last snapshot at once after the first, and collects the next behind it', async () => {
    const docker = hungDocker();
    const service = new SystemInfoService(logger, 'master', {
      readers: { ...quiet, docker: docker.read },
      budgetMs: 200,
      refreshAfterMs: 0,
    });
    const first = await service.getSnapshot();

    const started = Date.now();
    const served = await service.getSnapshot();
    expect(Date.now() - started, 'no wait for the section budget').toBeLessThan(50);
    expect(served.timestamp).toBe(first.timestamp);

    await sleep(300);
    expect((await service.getSnapshot()).timestamp).toBeGreaterThan(first.timestamp);
  });

  it('names a section that failed, with its own words', async () => {
    const service = new SystemInfoService(logger, 'master', {
      readers: { ...quiet, docker: async () => Promise.reject(new Error('Cannot connect to the Docker daemon')) },
      budgetMs: 100,
    });

    expect((await service.getSnapshot()).unanswered).toEqual({ docker: 'Cannot connect to the Docker daemon' });
  });

  it('reads Docker when it answers', async () => {
    const service = new SystemInfoService(logger, 'master', { readers: quiet, budgetMs: 100 });

    const snapshot = await service.getSnapshot();
    expect(snapshot.docker).toEqual({ running: 2, paused: 0, stopped: 1 });
    expect(snapshot.unanswered).toEqual({});
  });
});
