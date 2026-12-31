import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const runtime = vi.hoisted(() => ({ get: vi.fn(), remove: vi.fn(), restart: vi.fn() }));
vi.mock('../../src/infrastructure/container-runtime.js', async original => ({
  ...(await original<Record<string, unknown>>()), getContainerState: runtime.get, removeContainer: runtime.remove, restartContainer: runtime.restart,
}));
import { InfrastructureService } from '../../src/infrastructure/infrastructure.service.js';
import { resolveInfrastructureDefinition } from '../../src/infrastructure/infrastructure-definition.js';
import { containerSpecHash } from '../../src/infrastructure/container-runtime.js';
import { currentInstanceProbe, nativeProbeIssue } from '../../src/shared/native-probe.js';
import { nativeHealthCheck, observeUnhealthy } from '../../src/infrastructure/health-recovery.js';
import * as existing from '../../src/infrastructure/existing-containers.js';
import type { ContainerState, ResolvedContainer } from '../../src/infrastructure/types.js';

const logger: any = { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() };
const services: InfrastructureService[] = [];
beforeEach(() => { vi.clearAllMocks(); vi.useFakeTimers(); vi.setSystemTime(new Date('2026-01-02T00:00:00Z')); runtime.restart.mockResolvedValue(undefined); });
afterEach(() => { for (const service of services.splice(0)) service.dispose(); vi.useRealTimers(); });
function fixture(startupTimeout?: number) {
  const desired: ResolvedContainer = { name: 'fixture', image: 'fixture:1', ports: [], volumes: [], environment: {},
    labels: { 'omnitron.managed': 'true', 'omnitron.project': 'sample', 'omnitron.stack': 'dev', 'omnitron.service': 'fixture' },
    restart: 'unless-stopped', critical: false, ...(startupTimeout !== undefined && { startupTimeout }) } as ResolvedContainer;
  const service: any = new InfrastructureService(logger, resolveInfrastructureDefinition({ config: { services: {} }, normalizedServices: {}, appContainers: [desired] }));
 services.push(service);
  service.createAndStart = vi.fn().mockResolvedValue(undefined);
  const actual: ContainerState = { name: desired.name, image: desired.image, status: 'running', health: 'unhealthy',
    containerId: 'a'.repeat(64), startedAt: '2026-01-01T00:00:00Z', labels: desired.labels,
    specHash: containerSpecHash(desired), healthCheck: { completedAt: new Date().toISOString(), exitCode: 1 } };
  runtime.get.mockImplementation(async () => structuredClone(actual));
  const advance = (milliseconds: number, fresh = true) => {
    vi.setSystemTime(Date.now() + milliseconds);
    if (fresh) actual.healthCheck = { completedAt: new Date().toISOString(), exitCode: 1 };
  };
  return { service, actual, advance };
}

describe('native health evidence controls in-place recovery', () => {
  it('lets a restoring database finish its first probe without suppressing a later real outage', async () => {
    const { service, actual, advance } = fixture(1_800_000);
    actual.startedAt = new Date().toISOString();
    await service.healthSweep();
    advance(61_000); await service.healthSweep();
    advance(900_000); await service.healthSweep();
    expect(runtime.restart).not.toHaveBeenCalled();
    expect(service.getState().ready).toBe(false);
    actual.health = 'healthy';
    await service.healthSweep();
    expect(service.getState().ready).toBe(true);
    actual.health = 'unhealthy';
    advance(1_000); await service.healthSweep();
    advance(60_001); await service.healthSweep();
    expect(runtime.restart).toHaveBeenCalledExactlyOnceWith(actual.containerId);
  });

  it('gives a restart of the same ID its own bounded first-probe window', async () => {
    const { service, actual, advance } = fixture(120_000);
    actual.health = 'healthy'; await service.healthSweep();
    actual.health = 'unhealthy'; actual.startedAt = new Date().toISOString();
    await service.healthSweep(); advance(61_000); await service.healthSweep();
    expect(runtime.restart).not.toHaveBeenCalled();
    advance(60_000); await service.healthSweep();
    advance(60_000); await service.healthSweep();
    expect(runtime.restart).toHaveBeenCalledExactlyOnceWith(actual.containerId);
  });
  it.each(['docker restart', 'absent during backoff', 'foreign allocation', 'inspection failure'])(
    'revokes previously healthy readiness when the current observation is %s', async change => {
      const { service, actual } = fixture();
      actual.health = 'healthy';
      await service.healthSweep();
      expect(service.getState().ready).toBe(true);
      if (change === 'docker restart') actual.status = 'restarting';
      if (change === 'absent during backoff') {
        service.restartBackoff.set(actual.name, { failures: 1, nextAttemptAt: Date.now() + 60_000 });
        runtime.get.mockResolvedValue(null);
      }
      if (change === 'inspection failure') runtime.get.mockRejectedValue(new Error('Docker unavailable'));
      if (change === 'foreign allocation') {
        actual.containerId = 'b'.repeat(64);
        actual.labels = { ...actual.labels, 'omnitron.project': 'different' };
      }

      await service.healthSweep();
      expect(service.getState().ready).toBe(false);
      const recorded = service.getState().services[actual.name];
      if (change === 'docker restart') expect(recorded?.status).toBe('restarting');
      if (change === 'foreign allocation') expect(recorded?.error).toMatch(/another allocation/);
      if (change === 'inspection failure') expect(recorded?.error).toMatch(/Docker unavailable/);
      expect(runtime.remove).not.toHaveBeenCalled();
      expect(runtime.restart).not.toHaveBeenCalled();
      expect(service.createAndStart).not.toHaveBeenCalled();
    }
  );

  it('refuses a successful reconciliation when its native target disappears or is replaced before confirmation', async () => {
    const { service, actual } = fixture();
    actual.health = 'healthy';
    const desired = service.getDesiredContainers()[0];
    for (const changed of [null, { ...actual, containerId: 'b'.repeat(64) }]) {
      runtime.get.mockResolvedValueOnce(actual).mockResolvedValueOnce(changed);
      await expect(service.reconcileService(desired)).rejects.toThrow(/identity changed/);
    }
  });

  it('checks the same native identities when polling a preserved stack as when admitting it', async () => {
    const { service, actual } = fixture();
    actual.health = 'healthy';
    const review = { protocol: 1 as const, mode: 'preserve' as const, digest: 'd'.repeat(64), checks: [],
      scope: { project: 'sample', stack: 'dev' }, containers: [{ name: actual.name, id: actual.containerId!, fingerprint: 'e'.repeat(64) }] };
    const state = { ready: true, services: { [actual.name]: actual } };
    const reviewed = vi.spyOn(existing, 'inspectExistingInfrastructure').mockResolvedValue({ review, state });
    try {
      await service.preserveExisting(review.digest);
      expect(service.getState().ready).toBe(true);
      reviewed.mockResolvedValueOnce({
        review: { ...review, digest: 'c'.repeat(64) },
        state: { ready: true, services: { [actual.name]: { ...actual, containerId: 'b'.repeat(64) } } },
      });
      await service.healthSweep();
      expect(service.getState().ready).toBe(false);
      expect(service.getState().services[actual.name]?.containerId).toBe('b'.repeat(64));
      const handoff = await service.prepareHandoff();
      expect(handoff.state.ready).toBe(true);
      expect(handoff.state.services[actual.name]?.containerId).toBe(actual.containerId);
      service.resumeAfterHandoff();
      await service.healthSweep();
      expect(service.getState().ready).toBe(true);
      expect(runtime.get).not.toHaveBeenCalled();
      expect(runtime.remove).not.toHaveBeenCalled();
      expect(runtime.restart).not.toHaveBeenCalled();
    } finally { reviewed.mockRestore(); }
  });

  it('does not count repeated polls of one failed Docker probe as confirmations', async () => {
    const { service, advance } = fixture();
    await service.healthSweep();
    for (let n = 0; n < 15; n++) { advance(4000, false); await service.healthSweep(); }
    expect(runtime.restart).not.toHaveBeenCalled();
    expect(service.createAndStart).not.toHaveBeenCalled();
  });
  it('requires elapsed grace even when two real failures arrive four seconds apart', async () => {
    const { service, advance, actual } = fixture();
    await service.healthSweep(); advance(4000); await service.healthSweep();
    expect(runtime.restart).not.toHaveBeenCalled();
    advance(56_000); await service.healthSweep();
    expect(runtime.restart).toHaveBeenCalledExactlyOnceWith(actual.containerId);
    expect(runtime.remove).not.toHaveBeenCalled(); expect(service.createAndStart).not.toHaveBeenCalled();
    expect(service.restartBackoff.get(actual.name)?.failures).toBe(1);
  });
  it('does not treat old, malformed or successful native probes as a failed health confirmation', () => {
    const { actual } = fixture();
    for (const variant of [
      { healthCheck: undefined }, { startedAt: undefined }, { containerId: 'short' },
      { healthCheck: { completedAt: 'invalid', exitCode: 1 } },
      { healthCheck: { completedAt: new Date(Date.now() - 60_001).toISOString(), exitCode: 1 } },
      { healthCheck: { completedAt: new Date(Date.now() + 1).toISOString(), exitCode: 1 } },
      { healthCheck: { completedAt: new Date().toISOString(), exitCode: 0 } },
    ]) {
      const result = observeUnhealthy(undefined, { ...actual, ...variant }, Date.now());
      expect(result.restart).toBe(false);
      expect(result.evidence).toBeUndefined();
    }
  });
  it('starts new evidence after a changed native ID or process incarnation', () => {
    const { actual, advance } = fixture();
    const first = observeUnhealthy(undefined, actual, Date.now()).evidence;
    advance(60_000);
    for (const variant of [{ containerId: 'b'.repeat(64) }, { startedAt: new Date(Date.now() - 1000).toISOString() }]) {
      expect(observeUnhealthy(first, { ...actual, ...variant }, Date.now())).toMatchObject({ restart: false, evidence: { confirmations: 1, firstObservedAt: Date.now() } });
    }
  });
  it('keeps a container that recovered while the restart was being confirmed', async () => {
    const { service, actual, advance } = fixture();
    await service.healthSweep(); advance(60_000);
    runtime.get.mockResolvedValueOnce(structuredClone(actual)).mockResolvedValueOnce({ ...actual, health: 'healthy' });
    await service.healthSweep();
    expect(runtime.restart).not.toHaveBeenCalled();
    expect(service.createAndStart).not.toHaveBeenCalled();
  });
  it('applies the shared exponential backoff to failed unhealthy restarts', async () => {
    const { service, actual, advance } = fixture();
    runtime.restart.mockRejectedValue(new Error('Native restart refused'));
    for (let attempt = 1; attempt <= 3; attempt++) {
      await service.healthSweep(); advance(60_000); await service.healthSweep();
      expect(runtime.restart).toHaveBeenCalledTimes(attempt);
      advance(1000);
    }
    const backoff = service.restartBackoff.get(actual.name);
    expect(backoff.failures).toBe(3);
    await service.healthSweep(); advance(60_000); await service.healthSweep();
    expect(runtime.restart).toHaveBeenCalledTimes(3);
    expect(service.restartBackoff.get(actual.name)).toEqual(backoff);
    actual.health = 'starting'; await service.healthSweep();
    expect(service.restartBackoff.get(actual.name)).toEqual(backoff);
    actual.health = 'healthy'; await service.healthSweep();
    expect(service.restartBackoff.has(actual.name)).toBe(false);
  });
  it('does not mistake successful restart for recovered native health', async () => {
    // Exercise repeated failures after the first-probe grace on each new incarnation.
    const { service, actual, advance } = fixture(1_000);
    for (let attempt = 1; attempt <= 3; attempt++) {
      await service.healthSweep(); advance(60_000); await service.healthSweep();
      expect(runtime.restart).toHaveBeenCalledTimes(attempt); expect(runtime.remove).not.toHaveBeenCalled();
      actual.containerId = String(attempt).repeat(64);
      actual.startedAt = new Date().toISOString();
      actual.health = 'starting';
      await service.healthSweep();
      expect(service.restartBackoff.get(actual.name)?.failures).toBe(attempt);
      advance(1000); actual.health = 'unhealthy';
    }
    await service.healthSweep(); advance(60_000); await service.healthSweep();
    expect(runtime.restart).toHaveBeenCalledTimes(3);
  });
  it('serializes health recovery with ordinary reconciliation under the same native lock', async () => {
    const { service, advance } = fixture();
    await service.healthSweep(); advance(60_000);
    let release!: () => void, begun!: () => void;
    const removed = new Promise<void>(resolve => { release = resolve; });
    const removing = new Promise<void>(resolve => { begun = resolve; });
    runtime.restart.mockImplementationOnce(() => { begun(); return removed; });
    const recovery = service.healthSweep(); await removing;
    const reads = runtime.get.mock.calls.length;
    await service.reconcileService(service.getDesiredContainers()[0]);
    expect(runtime.get).toHaveBeenCalledTimes(reads);
    expect(runtime.restart).toHaveBeenCalledOnce();
    release(); await recovery;
    expect(runtime.remove).not.toHaveBeenCalled(); expect(service.createAndStart).not.toHaveBeenCalled();
    expect(service.reconcileTasks.size).toBe(0);
  });
  it.each(['replacement', 'restarted', 'older probe'])('refuses %s evidence during immediate recheck', async change => {
    const { service, actual, advance } = fixture();
    await service.healthSweep(); advance(60_000);
    const changed = structuredClone(actual);
    if (change === 'replacement') changed.containerId = 'b'.repeat(64);
    if (change === 'restarted') changed.startedAt = new Date().toISOString();
    if (change === 'older probe') changed.healthCheck!.completedAt = new Date(Date.now() - 30_000).toISOString();
    runtime.get.mockResolvedValueOnce(structuredClone(actual)).mockResolvedValueOnce(changed);
    await service.healthSweep();
    expect(runtime.restart).not.toHaveBeenCalled();
  });
  it('does not infer recovery from an unknown native health state', async () => {
    const { service, actual } = fixture();
    const delay = { failures: 3, nextAttemptAt: Date.now() + 120_000 };
    service.restartBackoff.set(actual.name, delay); actual.health = undefined;
    await service.healthSweep();
    expect(service.restartBackoff.get(actual.name)).toEqual(delay);
  });
  it('preserves confirmed observation history across handoff and ignores legacy poll counts', async () => {
    const { service, advance } = fixture();
    await service.healthSweep();
    const saved = await service.prepareHandoff();
    expect(saved.unhealthyTicks).toEqual([]);
    expect(saved.unhealthyEvidence).toHaveLength(1);
    const restored: any = await InfrastructureService.adoptHandoff(logger, saved); services.push(restored);
    restored.createAndStart = vi.fn().mockResolvedValue(undefined); restored.resumeAfterHandoff();
    advance(60_000); await restored.healthSweep();
    expect(runtime.restart).toHaveBeenCalledOnce();
    const legacy = { ...saved, unhealthyTicks: [['fixture', 99]] as Array<[string, number]> };
    delete legacy.unhealthyEvidence;
    const historical: any = await InfrastructureService.adoptHandoff(logger, legacy); services.push(historical);
    historical.resumeAfterHandoff(); runtime.restart.mockClear();
    await historical.healthSweep(); expect(runtime.restart).not.toHaveBeenCalled();
  });
});

it('extracts only the final completed Docker probe without leaking its command output', () => {
  const end = new Date().toISOString();
  expect(nativeHealthCheck({ Log: [{ End: end, ExitCode: -1, Output: 'private response' }] })).toEqual({ completedAt: end, exitCode: -1 });
  for (const value of [undefined, {}, { Log: [] }, { Log: [null] }, { Log: [{ End: end, ExitCode: 0 }, { End: 'invalid', ExitCode: 1 }] }])
    expect(nativeHealthCheck(value)).toBeUndefined();
});

describe('native admission evidence', () => {
  it('ties both boundaries to this incarnation and strips the check output', () => {
    const { actual } = fixture();
    actual.health = 'healthy';
    actual.startedAt = '2026-01-01T23:59:58.000000001Z';
    const completedAt = new Date().toISOString();
    const startedAt = '2026-01-01T23:59:58.000000002Z';
    const entry = { Start: startedAt, End: completedAt, ExitCode: -1, Output: 'private' };
    actual.healthCheck = nativeHealthCheck({ Log: [entry], FailingStreak: 3 }, { Retries: 5 });
    expect(currentInstanceProbe(actual)).toEqual({ startedAt, completedAt, exitCode: -1, failingStreak: 3, retries: 5 });
    expect(nativeProbeIssue(actual)).toBe('latest native probe failed');
    actual.healthCheck = nativeHealthCheck({ Log: [{ ...entry, Start: '2026-01-01T23:59:58.000000000Z', ExitCode: 0 }] });
    expect(currentInstanceProbe(actual)).toBeUndefined();
    expect(nativeProbeIssue(actual)).toBe('latest native probe is unknown');
    actual.healthCheck = nativeHealthCheck({ Log: [{ ...entry, ExitCode: 0 }] });
    expect(nativeProbeIssue(actual)).toBeNull();
    expect(currentInstanceProbe({ ...actual, containerId: 'a'.repeat(12) })).toBeUndefined();
    expect(nativeProbeIssue({ ...actual, healthCheck: { completedAt, exitCode: 0, failingStreak: 2 } })).toBeTruthy();
  });

  it('accounts for slow probes only at admission, never as authorization to restart', () => {
    const { actual } = fixture();
    const end = new Date(Date.now() - 70_000).toISOString();
    const schedule = { Interval: 60e9, Timeout: 30e9 };
    actual.healthCheck = nativeHealthCheck({ Log: [{ End: end, ExitCode: 1 }] }, schedule);
    expect(observeUnhealthy(undefined, actual, Date.now()).evidence).toBeUndefined();
    actual.health = 'healthy';
    actual.healthCheck = nativeHealthCheck({ Log: [{ End: end, ExitCode: 0 }] }, schedule);
    expect(nativeProbeIssue(actual)).toBeNull();
    expect(nativeProbeIssue(actual, false, Date.now() + 20_001)).toBe('latest native probe is not fresh');
    expect(nativeProbeIssue(actual, false, Date.now() - 70_001)).toBe('latest native probe is not fresh');
    actual.healthCheck = nativeHealthCheck({ Log: [{ End: end, ExitCode: 0 }] });
    expect(nativeProbeIssue(actual)).toBe('latest native probe is not fresh');
  });

  it('distinguishes an image probe without a reading from a service without checks', () => {
    const { actual } = fixture();
    actual.health = 'none';
    actual.healthCheck = undefined;
    expect(nativeProbeIssue(actual)).toBeNull();
    expect(nativeProbeIssue({ ...actual, healthCheckDeclared: true })).toBeTruthy();
    expect(nativeProbeIssue(actual, true)).toBeTruthy();
  });
});
