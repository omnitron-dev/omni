import { describe, expect, it, vi } from 'vitest';
import { revalidateCheckoutRestart } from '../../src/commands/checkout-restart.js';
import { DEFAULT_SOCKET_PATH, OMNITRON_HOME } from '../../src/config/defaults.js';
import { backendConfigurationDigest } from '../../src/daemon/backend-handoff-types.js';
import { preservationDigest } from '../../src/infrastructure/existing-containers.js';
import { recoverCheckoutGateway, reviewCheckoutRestart } from '../../src/infrastructure/gateway-checkout.js';

vi.mock('@xec-sh/ops/utils/file-lock', () => ({ withKernelFileLock: (_file: string, run: () => unknown) => run() }));
vi.mock('../../src/daemon/pid-manager.js', () => ({ PidManager: class { getPid() { return 501; } } }));
vi.mock('../../src/daemon/runtime-update.js', () => ({ readRuntimeUpdateReceipt: async () => null }));
vi.mock('../../src/infrastructure/gateway-checkout.js', () => ({
  reviewCheckoutRestart: vi.fn(), recoverCheckoutGateway: vi.fn(),
}));

function fixture() {
  const scope = { project: 'sample', stack: 'dev' };
  const name = 'gateway', id = 'a'.repeat(64), registryDigest = 'd'.repeat(64), savedStart = 'c'.repeat(64);
  const containers = [{ name, labels: { 'omnitron.project': scope.project, 'omnitron.stack': scope.stack } }];
  const preservation = { scope, protocol: 1, mode: 'preserve', digest: '',
    containers: [{ name, id, fingerprint: 'f'.repeat(64) }],
    checks: [{ code: 'infrastructure.preserved', resource: name, state: 'pass' }] };
  preservation.digest = preservationDigest(containers as never, preservation as never);
  const monitor = { key: 'sample/dev', allocation: {}, infrastructure: {
    containers, preservation, monitoring: true, state: { services: { gateway: { containerId: id } } },
  } };
  const controller = { ownerId: 'owner', controllerId: 'controller', epoch: 4 };
  const record = { protocol: 1, previousPid: 501, previousEntry: '/bin/daemon.js', controller,
    runtimeHash: '7'.repeat(64), registryDigest, environment: { OMNITRON_HOME, private: 'never print this' },
    state: { protocol: 1, executionInventory: '2'.repeat(64), projects: { infrastructure: [monitor] } } };
  const control = {
    status: vi.fn(async () => ({ pid: 501, entry: record.previousEntry, instanceHome: OMNITRON_HOME,
      backendHandoffReviewProtocol: 1, daemonSocket: DEFAULT_SOCKET_PATH,
      runtime: { mode: 'resident', phase: 'active', epoch: controller.epoch,
        owner: { id: controller.ownerId, pid: 416, startedAt: '2026-01-11T11:04:55Z' } } })),
    handoffReview: vi.fn(async () => ({ record, admission: { backend: { pid: 501, controller }, backups: [],
      configuration: { registryDigest, sha256: backendConfigurationDigest(record as never, registryDigest) } } })),
  };
  const stack = { name: scope.stack, runtimeScope: { ...scope }, config: { type: 'local' }, type: 'local',
    status: 'degraded', infrastructureMode: 'preserve', infrastructureReview: savedStart, apps: [{ status: 'online' }] };
  const gateway = { digest: '6'.repeat(64), current: '8'.repeat(64),
    containers: [{ name, id, startedAt: '2026-01-12T00:20:11.000000000Z' }] };
  const read = vi.mocked(reviewCheckoutRestart).mockReset().mockResolvedValue(gateway);
  const write = vi.mocked(recoverCheckoutGateway).mockReset().mockImplementation(async (_scope, _containers, _prior, check, expected) => {
    expect(expected).toEqual(gateway.digest);
    await check(gateway, preservation.containers);
    await check(gateway, preservation.containers);
    return true;
  });
  const owner = { protocol: 1, scope, runtime: scope, previous: preservation.digest, current: gateway.current,
    savedStart, currentStart: 'e'.repeat(64), launch: 'separate-review-required', digest: '9'.repeat(64),
    containers: [{ id, name, changed: true }] };
  const projects = { getStack: async () => stack,
    revalidateStack: vi.fn(async ({ review }: { review?: string }) => ({ ...owner, applied: review === owner.digest })) };
  const invoke = (review?: string) => revalidateCheckoutRestart(projects as never, control as never, scope, review);
  return { invoke, scope, controller, stack, read, write, gateway, projects, owner, monitor };
}

describe('checkout restart on an older local controller', () => {
  it('binds the gateway and monitor to the same reviewed owner and never publishes the private checkpoint', async () => {
    const { invoke, projects, scope, owner, write } = fixture();
    const preview = await invoke();
    expect(JSON.stringify(preview)).not.toContain('never print this');
    expect(write).not.toHaveBeenCalled();
    expect(projects.revalidateStack).not.toHaveBeenCalled();
    expect(await invoke()).toEqual(preview);
    expect(await invoke(preview.digest)).toMatchObject({ ...preview, applied: true, launch: 'separate-review-required' });
    expect(write).toHaveBeenCalledTimes(1);
    expect(projects.revalidateStack.mock.calls).toEqual([[scope], [{ ...scope, review: owner.digest }]]);
  });
  it('refuses changed scope, owner, container ID or start generation before publication', async () => {
    const { invoke, controller, stack, gateway, write } = fixture();
    const { digest } = await invoke();
    stack.runtimeScope.stack = 'other';
    await expect(invoke(digest)).rejects.toThrow(/local checkout/);
    stack.runtimeScope.stack = 'dev';
    controller.epoch++;
    await expect(invoke(digest)).rejects.toThrow(/changed after review/);
    controller.epoch--;
    gateway.containers[0]!.startedAt = '2026-01-13T14:27:01.000000000Z';
    await expect(invoke(digest)).rejects.toThrow(/changed after review/);
    gateway.containers[0]!.id = '3'.repeat(64);
    await expect(invoke(digest)).rejects.toThrow(/original container/);
    expect(write).not.toHaveBeenCalled();
  });
  it('rechecks the live grant inside the gateway lock', async () => {
    const { invoke, controller, write, gateway, projects } = fixture();
    const { digest } = await invoke();
    write.mockImplementationOnce(async (_scope, _containers, _prior, verify) => {
      controller.controllerId = 'successor';
      await verify(gateway, []);
      return true;
    });
    await expect(invoke(digest)).rejects.toThrow(/ownership/);
    expect(projects.revalidateStack).not.toHaveBeenCalled();
  });
  it('never applies a stale monitor preview or replays an already renewed gateway', async () => {
    const { invoke, read, write, owner, projects } = fixture();
    const { digest } = await invoke();
    owner.containers[0]!.id = '4'.repeat(64);
    await expect(invoke(digest)).rejects.toThrow(/without --checkout-restart/);
    read.mockResolvedValueOnce(null);
    await expect(invoke(digest)).rejects.toThrow(/No pending/);
    expect(write).toHaveBeenCalledTimes(1);
    expect(projects.revalidateStack).toHaveBeenCalledTimes(1);
  });
});
