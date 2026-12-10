/**
 * A daemon's memory that was the apps' memory.
 *
 * `omnitron status` printed «Memory» in the «Omnitron Daemon» box — 1.8 GB,
 * then 2.4 GB — for a daemon whose own RSS was 233 MB and 254 MB. The field
 * was apps AND daemon: 2,808,774,656 = apps 2,555,019,264 + daemon
 * 253,755,392, byte for byte. The two are now answered apart, and the sum is
 * kept for readers that know only it.
 */
import { describe, it, expect, vi } from 'vitest';
import 'reflect-metadata';

import { log } from '@xec-sh/kit';
import { printDaemonStatus } from '../../src/commands/status-display.js';
import { DaemonRpcService } from '../../src/daemon/daemon.rpc-service.js';

vi.mock('@xec-sh/kit', async original => {
  const kit = await original<typeof import('@xec-sh/kit')>();
  return { ...kit, table: vi.fn(), log: { ...kit.log, info: vi.fn(), step: vi.fn(), success: vi.fn() } };
});

describe('the daemon status', () => {
  it('answers the daemon\'s own memory apart from the apps\'', async () => {
    const apps = [{ cpu: 1, memory: 1_000_000_000 }, { cpu: 2, memory: 555_019_264 }];
    const rpc = new DaemonRpcService({ list: () => apps } as never, {} as never, {} as never, {} as never,
      { backendRuntimeStatus: () => ({ mode: 'direct', handoffSupported: false }) } as never);

    const status = await rpc.status();

    expect(status.appsMemory).toBe(1_555_019_264);
    expect(status.daemonMemory).toBeGreaterThan(0);
    expect(status.totalMemory).toBe(status.appsMemory! + status.daemonMemory!);
  });

  it.each([
    { extra: { daemonMemory: 2 * 1024 ** 2, appsMemory: 1024 ** 2 }, expected: 'Daemon RSS 2.0MB · App memory 1.0MB' },
    { extra: {}, expected: 'Combined daemon and app memory 3.0MB' },
  ])('prints what the reporting daemon actually measured: $expected', ({ extra, expected }) => {
    const cli = { origin: 'build', pid: 1, version: '2', commit: null, dirty: null } as const;
    printDaemonStatus(cli, { target: 'local', nodeId: 'local', via: 'unix' }, {
      version: '1', pid: 10, uptime: 1000, apps: [], totalCpu: 0, totalMemory: 3 * 1024 ** 2, ...extra,
    });
    expect(log.info).toHaveBeenCalledWith(`${expected} · App CPU 0.0%`);
  });
});
