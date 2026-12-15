import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readinessTimeout, waitForStackHealth } from '../../src/commands/stack-readiness.js';
import type { IStackInfo } from '../../src/shared/dto/project.js';

const review = 'a'.repeat(64);
const selected = { id: 'service-1', manifestSha256: 'd'.repeat(64) };
function serving(at: number, generation = 'one') {
  const observedAt = new Date(at).toISOString();
  const app = { name: 'sample/deployed/api', pid: null, status: 'online', generation, restarts: 0,
    release: { state: 'confirmed', basis: 'verified-launch', releaseId: selected.id,
      manifestSha256: selected.manifestSha256, artifactSha256: 'e'.repeat(64), launchId: generation, observedAt } };
  return { type: 'remote', status: 'running', selectedRelease: selected,
    stopOperation: { id: 'stop-1', phase: 'stopped', intentCommitted: true, deploymentReview: review },
    deploymentOperation: { review, phase: 'confirmed', stopId: 'stop-1', release: selected.id, nodeId: 'worker', manifestSha256: selected.manifestSha256 },
    launchConfirmation: { ...selected, nodeId: 'worker', node: 'edge', confirmedAt: new Date(0).toISOString(),
      apps: [{ name: 'api', handle: app.name, generation, pid: app.pid, health: 'unknown' }] },
    placements: [{ nodeKey: 'edge', appsObserved: true, apps: [{ name: 'api', expected: true, process: app }] }],
    infrastructure: { ready: true }, apps: [{ ...app, name: 'api', handleKey: app.name, health: 'healthy' }], nodes: [],
    health: { status: 'healthy', observedAt, apps: [{ name: 'api', node: 'edge', status: 'healthy', checks: [{ name: 'storage', status: 'pass' }] }] },
  } as unknown as IStackInfo;
}

describe('stack readiness for a reviewed release', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });
  it('rejects an invalid deadline before a start can be submitted', () => {
    for (const t of ['0', '1s', '3e2', '-1', '3601', '']) expect(() => readinessTimeout(t)).toThrow(/seconds/);
    expect(readinessTimeout('120')).toBe(120000);
  });
  it('requires two distinct samples and resets when the launch generation changes', async () => {
    const read = vi.fn().mockResolvedValueOnce(serving(1)).mockResolvedValueOnce(serving(1))
      .mockResolvedValueOnce(serving(2, 'two')).mockResolvedValueOnce(serving(3, 'two'));
    const report = vi.fn();
    const result = waitForStackHealth(read, 10000, report, review);
    await vi.advanceTimersByTimeAsync(6000);
    expect(await result).toEqual(serving(3, 'two'));
    expect(read).toHaveBeenCalledTimes(4);
    expect(report).toHaveBeenCalledTimes(2);
  });
  const invalid: Array<(s: IStackInfo) => void> = [
    s => { s.infrastructure.ready = false; s.notUp = ['Check gateway']; },
    s => { s.health!.apps[0]!.node = 'other'; },
    s => { s.health!.apps[0]!.checks[0]!.status = 'warn'; },
    s => { s.health!.apps.push(s.health!.apps[0]!); },
    s => { s.placements![0]!.appsObserved = false; },
    s => { s.deploymentOperation!.phase = 'starting'; },
    s => { s.launchConfirmation!.manifestSha256 = 'c'.repeat(64); },
    s => { s.launchConfirmation!.node = 'other'; },
    s => { s.launchConfirmation!.apps[0]!.generation = 'earlier'; },
    s => { s.launchConfirmation!.apps[0]!.pid = 71; },
    s => { s.launchConfirmation!.apps[0]!.handle = 'other/deployed/api'; },
    s => { s.launchConfirmation!.apps.push({ ...s.launchConfirmation!.apps[0]!, name: 'extra' }); },
    s => { s.launchConfirmation!.apps = []; },
    s => { s.stopOperation!.deploymentReview = 'b'.repeat(64); },
    s => { s.deploymentOperation!.stopId = 'old-stop'; },
    s => { s.health!.apps[0]!.checks.push({ name: 'storage', status: 'pass' }); },
    s => { s.health!.apps.push({ ...s.health!.apps[0]!, name: 'extra' }); },
    s => { s.apps.push(s.apps[0]!); },
    s => { s.apps[0]!.pid = 10; },
    s => { s.apps[0]!.generation = 'restarted'; },
  ];
  it.each(invalid)('retains failure even if the summary says healthy (%#)', async change => {
    const check = waitForStackHealth(async () => {
      const s = serving(Date.now());
      change(s);
      return s;
    }, 5000, vi.fn(), review);
    const failed = expect(check).rejects.toThrow(/Health not confirmed/);
    await vi.advanceTimersByTimeAsync(5000);
    await failed;
  });
  it('bounds even a pending RPC and refuses a superseding operation', async () => {
    const failed = expect(waitForStackHealth(() => new Promise(() => {}), 1000, vi.fn())).rejects.toThrow(/within 1s/);
    await vi.advanceTimersByTimeAsync(1000);
    await failed;
    await expect(waitForStackHealth(async () => serving(1), 1000, vi.fn(), 'c'.repeat(64))).rejects.toThrow(/different deployment/);
  });
});
