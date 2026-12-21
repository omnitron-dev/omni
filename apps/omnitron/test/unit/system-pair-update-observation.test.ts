import fs from 'node:fs/promises';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { OWNER_SYSTEMD_UNIT, SYSTEMD_UNIT } from '../../src/commands/service-units.js';
import { observePairCompiler } from '../../src/daemon/system-pair-compiler.js';
import { assertSystemPairMembers, observeSystemPair } from '../../src/daemon/system-pair-update-observation.js';
import type { RuntimeUpdateStatusObservation } from '../../src/shared/dto/runtime-update.js';

const live = vi.hoisted(() => ({
  managed: vi.fn(), stamp: vi.fn(), processes: vi.fn(), close: vi.fn(),
}));
vi.mock('../../src/daemon/system-pair-compiler.js', () => ({ observePairCompiler: vi.fn() }));
vi.mock('../../src/daemon/managed-runtime.js', () => ({ readManagedRuntime: live.managed, verifyManagedIsolation: vi.fn() }));
vi.mock('../../src/daemon/runtime-update-host.js', () => ({ assertLocalIdle: vi.fn() }));
vi.mock('../../src/daemon/runtime-update-processes.js', () => ({ readRetiringRuntimeProcesses: live.processes }));
vi.mock('../../src/shared/build-stamp.js', () => ({ readBuildStamp: live.stamp }));
vi.mock('../../src/daemon/private-control-client.js', () => ({
  privateControlClient: async () => ({ close: live.close }),
}));
vi.mock('@omnitron-dev/common/process-identity', () => ({
  readProcessLifetime: () => ({ state: 'alive', identity: '01234567-0000-0000-0000-000000000001:1234' }),
}));

const home = '/srv/instance', owner = 'a'.repeat(64), backend = 'b'.repeat(64);
const ownerPid = 11, guardianPid = 12, backendPid = 13, worker = 14;
const retiredPids = [guardianPid, backendPid, worker];
const compiler = (pid: number) => ({ pid, packageIndex: 3, version: '2.1.3', sha256: 'c'.repeat(64),
  lifetime: '01234567-0000-0000-0000-000000000001:' + pid });
const stamp = (id: string) => ({ dirty: false, commit: id.slice(0, 40) });
const status = {
  pid: backendPid, build: stamp(backend), apps: [],
  execution: { owner: { id: 'owner', pid: ownerPid }, ownerBuild: stamp(owner), supervision: { guardianPid } },
} as unknown as RuntimeUpdateStatusObservation;
const read = () => observeSystemPair(home, status, async <T>(args: readonly string[]) => {
  expect(args).toEqual(['backend', 'installation']);
  return { directory: home + '/runtime', selection: { current: backend, revision: 2 }, activation: null } as T;
});

beforeEach(() => {
  vi.mocked(observePairCompiler).mockReset().mockResolvedValue(undefined);
  live.close.mockClear();
  vi.spyOn(fs, 'readFile').mockResolvedValue('PPid:\t' + guardianPid + '\n');
  live.managed.mockResolvedValue({ scope: 'system', directory: home + '/execution',
    owner: { unit: OWNER_SYSTEMD_UNIT, artifact: owner }, backend: { unit: SYSTEMD_UNIT, artifact: owner } });
  live.stamp.mockImplementation((dir: string) => stamp(dir.split('/').at(-4)!));
  live.processes.mockResolvedValue({ retiredPids, processInventory: { epoch: 1, digest: 'd'.repeat(64) } });
});
afterEach(() => { vi.restoreAllMocks(); });

it('observes the selected backend and owner independently and never looks for a guardian compiler', async () => {
  vi.mocked(observePairCompiler).mockResolvedValueOnce(compiler(21)).mockResolvedValueOnce(compiler(22));
  const observed = await read();
  expect(vi.mocked(observePairCompiler).mock.calls).toEqual([
    [home, owner, ownerPid, retiredPids], [home, backend, backendPid, []],
  ]);
  expect(observed).toMatchObject({ ownerCompiler: compiler(21), backendCompiler: compiler(22), retiredPids });
  expect(() => assertSystemPairMembers(observed, [])).not.toThrow();
  expect(live.close).toHaveBeenCalledOnce();
});

it('accepts a backend compiler alone and omits absent evidence', async () => {
  vi.mocked(observePairCompiler).mockResolvedValueOnce(undefined).mockResolvedValueOnce(compiler(22));
  const observed = await read();
  expect(observed).not.toHaveProperty('ownerCompiler');
  expect(observed.backendCompiler).toEqual(compiler(22));
  expect(await read()).not.toHaveProperty('backendCompiler');
});

it('requires the ordinary guardian-to-backend parent relationship before investigating any compiler', async () => {
  vi.mocked(fs.readFile).mockResolvedValueOnce('PPid:\t' + ownerPid + '\n');
  await expect(read()).rejects.toThrow('Native parent');
  expect(observePairCompiler).not.toHaveBeenCalled();
});

it('propagates failed compiler attestation instead of treating it as absence', async () => {
  vi.mocked(observePairCompiler).mockResolvedValueOnce(undefined).mockRejectedValueOnce(Error('Changed backend image'));
  await expect(read()).rejects.toThrow('Changed backend image');
  expect(live.close).toHaveBeenCalledOnce();
});

it.each([0, 1, 2.5, ownerPid, guardianPid, backendPid, worker, 21])('refuses backend compiler PID %s both live and from a receipt', async pid => {
  const initial = await read();
  const pair = { ownerCompiler: compiler(21), backendCompiler: compiler(pid) };
  expect(() => assertSystemPairMembers({ ...initial, ...pair }, [])).toThrow('compiler');
  vi.mocked(observePairCompiler).mockResolvedValueOnce(pair.ownerCompiler).mockResolvedValueOnce(pair.backendCompiler);
  await expect(read()).rejects.toThrow('compiler');
  expect(live.close).toHaveBeenCalledTimes(2);
});
