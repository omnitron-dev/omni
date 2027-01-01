/**
 * MetricsBridge unit tests.
 *
 * The real metrics service with in-memory storage exercises both
 * Prometheus output and the archive path:
 *   - definition pre-registration produces the expected HELP lines
 *   - event-driven recorders bump the right counters/histograms
 *   - refreshAppGauges() polls the orchestrator and updates per-app
 *     gauges to (1, 0) for the (matching, non-matching) status
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { MemoryMetricsStorage, MetricsService, type MetricsRegistry } from '@omnitron-dev/titan-metrics';
import { MetricsBridge } from '../../src/observability/metrics-bridge.js';
import type { ProcessInfoDto } from '../../src/config/types.js';
import type { OrchestratorService } from '../../src/orchestrator/orchestrator.service.js';

function fakeOrchestrator(apps: ProcessInfoDto[]): OrchestratorService {
  return {
    list: () => apps,
  } as unknown as OrchestratorService;
}

describe('MetricsBridge', () => {
  let registry: MetricsRegistry;
  let metrics: MetricsService;
  let bridge: MetricsBridge;

  beforeEach(() => {
    metrics = new MetricsService({ appName: 'control', collection: { enabled: false } }, new MemoryMetricsStorage(64));
    registry = metrics.getRegistry();
    bridge = new MetricsBridge(metrics);
  });

  it('pre-registers all definitions on construction', () => {
    const text = registry.toPrometheusText();
    expect(text).toContain('# HELP omnitron_app_status');
    expect(text).toContain('# HELP omnitron_workers_orphans_killed_total');
    expect(text).toContain('# HELP resilient_handle_resets_total');
    expect(text).toContain('# HELP omnitron_esbuild_duration_seconds');
    expect(text).toContain('# HELP lifecycle_shutdown_phase_duration_seconds');
  });

  it('publishes one timestamped inventory to Prometheus and history, keeping each status distinct', async () => {
    const batch = vi.spyOn(metrics, 'recordBatch');
    const typed = vi.spyOn(metrics, 'recordTyped');
    const orchestrator = fakeOrchestrator([
      makeApp('payments', 'online', 5),
      makeApp('main', 'errored', 2),
    ]);
    bridge.attachOrchestrator(orchestrator);
    bridge.refreshAppGauges();

    expect(batch).toHaveBeenCalledTimes(1);
    expect(typed).not.toHaveBeenCalled();
    const samples = batch.mock.calls[0]![0];
    expect(samples).toHaveLength(20);
    expect(new Set(samples.map(sample => sample.timestamp)).size).toBe(1);
    expect(samples.every(sample => sample.id === undefined)).toBe(true);
    const text = registry.toPrometheusText();
    expect(text).toMatch(/omnitron_app_status{app="payments",status="online"} 1/);
    expect(text).toMatch(/omnitron_app_status{app="payments",status="errored"} 0/);
    expect(text).toMatch(/omnitron_app_status{app="main",status="errored"} 1/);
    expect(text).toMatch(/omnitron_app_status{app="main",status="online"} 0/);
    expect(text).toMatch(/omnitron_app_restarts{app="payments"} 5/);
    expect(text).toMatch(/omnitron_app_restarts{app="main"} 2/);
    await metrics.flush();
    const series = await metrics.querySeries({ apps: ['payments'], names: ['omnitron_app_status'] });
    expect(series).toHaveLength(6);
    expect(series.find(s => s.labels['status'] === 'online')?.points)
      .toEqual([{ timestamp: samples[0]!.timestamp, value: 1 }]);
  });

  it('reports a failed scrape batch once without retrying or losing the next scrape', () => {
    const warn = vi.fn();
    const reporter = new MetricsBridge(metrics, { warn });
    const batch = vi.spyOn(metrics, 'recordBatch').mockImplementationOnce(() => { throw new Error('unavailable'); });
    reporter.attachOrchestrator(fakeOrchestrator([]));
    reporter.refreshAppGauges();
    expect(batch).not.toHaveBeenCalled();
    reporter.attachOrchestrator(fakeOrchestrator([makeApp('main', 'online', 0)]));
    expect(() => reporter.refreshAppGauges()).not.toThrow();
    expect(batch).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledTimes(1);
    reporter.refreshAppGauges();
    expect(registry.toPrometheusText()).toContain('omnitron_app_status{app="main",status="online"} 1');
  });

  it('recordJanitorSweep gauges current orphan/owned counts and bumps the total', () => {
    bridge.recordJanitorSweep({
      swept: true,
      scannedAt: new Date(),
      forkWorkersAlive: 12,
      ownedPids: 10,
      orphansFound: 2,
      orphansKilled: 2,
      killErrors: 0,
    });

    const text = registry.toPrometheusText();
    expect(text).toMatch(/omnitron_workers_alive 12/);
    expect(text).toMatch(/omnitron_workers_owned 10/);
    expect(text).toMatch(/omnitron_workers_orphans_killed_total 2/);
  });

  it('recordResilientHandleReset increments the per-name counter', () => {
    bridge.recordResilientHandleReset({
      name: 'esbuild',
      attempt: 1,
      lastError: new Error('service is no longer running'),
      at: new Date(),
    });
    bridge.recordResilientHandleReset({
      name: 'esbuild',
      attempt: 2,
      lastError: new Error('service is no longer running'),
      at: new Date(),
    });

    const text = registry.toPrometheusText();
    expect(text).toMatch(/resilient_handle_resets_total{name="esbuild"} 2/);
  });

  it('recordEsbuildBuild populates the duration histogram + outcome counter', () => {
    bridge.recordEsbuildBuild('payments', 'build', 1500, true);
    bridge.recordEsbuildBuild('payments', 'rebuild', 200, false);

    const text = registry.toPrometheusText();
    expect(text).toMatch(/omnitron_esbuild_duration_seconds_bucket{[^}]*app="payments"/);
    expect(text).toMatch(
      /omnitron_esbuild_builds_total{[^}]*app="payments",[^}]*kind="build",[^}]*outcome="success"/,
    );
    expect(text).toMatch(
      /omnitron_esbuild_builds_total{[^}]*app="payments",[^}]*kind="rebuild",[^}]*outcome="failure"/,
    );
  });

  it('recordAppRestart bumps the per-reason counter and gauge', () => {
    bridge.recordAppRestart('payments', 3, 'crash');
    bridge.recordAppRestart('payments', 4, 'crash');

    const text = registry.toPrometheusText();
    expect(text).toMatch(
      /omnitron_app_restarts_total{app="payments",reason="crash"} 2/,
    );
    expect(text).toMatch(/omnitron_app_restart_attempt{app="payments"} 4/);
  });

  it('recordLifecyclePhase populates the duration histogram and the timeout counter', () => {
    bridge.recordLifecyclePhase('stop-runtime', 1200, 'finish');
    bridge.recordLifecyclePhase('dispose', 5000, 'timeout');

    const text = registry.toPrometheusText();
    expect(text).toMatch(/lifecycle_shutdown_phase_duration_seconds_count{phase="stop-runtime"} 1/);
    expect(text).toMatch(/lifecycle_shutdown_phase_timeouts_total{phase="dispose"} 1/);
  });

  it('swallows registry errors via the optional logger', () => {
    const warn = vi.fn();
    vi.spyOn(registry, 'gauge').mockImplementation(() => { throw new Error('boom'); });
    const b = new MetricsBridge(metrics, { warn });

    expect(() => b.recordJanitorSweep({
      swept: true,
      scannedAt: new Date(),
      forkWorkersAlive: 1,
      ownedPids: 1,
      orphansFound: 0,
      orphansKilled: 0,
      killErrors: 0,
    })).not.toThrow();
    expect(warn).toHaveBeenCalled();
  });
});

function makeApp(name: string, status: ProcessInfoDto['status'], restarts: number): ProcessInfoDto {
  return {
    name,
    pid: 1234,
    status,
    cpu: 0,
    memory: 0,
    uptime: 60,
    restarts,
  } as ProcessInfoDto;
}
