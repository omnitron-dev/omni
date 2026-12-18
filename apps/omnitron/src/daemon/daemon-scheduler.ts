/**
 * DaemonScheduler — Periodic daemon tasks via titan-scheduler
 *
 * Jobs:
 *   - Session cleanup (5 min) — master only
 *   - Metrics collection (configurable, default 5s) — uses titan-metrics
 *   - Alert evaluation (at admission, then every health interval) — both roles
 *   - Fleet heartbeat sweep (30s) — master only
 *   - Log rotation check (60s)
 *   - Metrics replication (configurable) — slave only
 */

import type { ILogger } from '@omnitron-dev/titan/module/logger';
import type { IMetricsService } from '@omnitron-dev/titan-metrics';
import type { OrchestratorControl as OrchestratorService } from '../orchestrator/execution-contract.js';
import type { AuthService } from '../services/auth.service.js';
import type { AlertService } from '../services/alert.service.js';
import type { FleetService } from '../services/fleet.service.js';
import type { LogManager } from '../monitoring/log-manager.js';
import type { InfrastructureService } from '../infrastructure/infrastructure.service.js';
import type { SchedulerService } from '@omnitron-dev/titan-scheduler';
import type { RuntimeDiagnostics } from '../monitoring/runtime-diagnostics.js';
import { describeError } from '../shared/describe-error.js';

export function registerDaemonJobs(
  scheduler: SchedulerService,
  deps: {
    logger: ILogger;
    orchestrator: OrchestratorService;
    authService: AuthService | null;
    metricsService: IMetricsService;
    alertService: AlertService | null;
    fleetService: FleetService | null;
    logManager: LogManager;
    infraService: InfrastructureService | null;
    metricsInterval: number;
    healthCheckInterval: number;
    metricsInitiallyPaused?: boolean;
    diagnostics?: Pick<RuntimeDiagnostics, 'failure' | 'resolve'>;
  }
) {
  const { logger, orchestrator, authService, metricsService, alertService, fleetService, logManager } = deps;
  const failed = (job: string, title: string, error: unknown) => {
    if (deps.diagnostics) deps.diagnostics.failure(`runtime.job.${job}`, title, error);
    else logger.error({ error: describeError(error), job }, title);
  };
  const recovered = (job: string) => deps.diagnostics?.resolve(`runtime.job.${job}`);
  const jobs: string[] = [];
  // Three of the five jobs below register only when an optional service is
  // present — all of them "master only, requires PG". The log line at the end
  // used to name what DID register, which tells a reader five without telling
  // them whether five is all of them. A job that never registers is a sweep
  // that never runs, and this platform has already paid for one of those going
  // unnoticed for four months.
  const skipped: Array<{ job: string; because: string }> = [];

  // Session cleanup — every 5 minutes (master only — requires PG)
  if (authService) {
    scheduler.addInterval('session-cleanup', 5 * 60 * 1000, async () => {
      try {
        const removed = await authService.cleanupExpiredSessions();
        if (removed > 0) logger.debug({ removed }, 'Cleaned up expired sessions');
        recovered('session-cleanup');
      } catch (err) {
        failed('session-cleanup', 'Session cleanup failed', err);
      }
    }, { preventOverlap: true });
    jobs.push('session-cleanup');
  } else {
    skipped.push({ job: 'session-cleanup', because: 'no auth service (master only — requires PG)' });
  }

  // Metrics collection — poll app state and record via titan-metrics
  let metricsPaused = deps.metricsInitiallyPaused ?? false;
  let sampling: Promise<void> | undefined;
  const collectMetrics = async () => {
    try {
      const appList = orchestrator.list();
      const now = Date.now();

      for (const app of appList) {
        const labels = { app: app.name };

        metricsService.record({ name: 'cpu_percent', value: app.cpu, timestamp: now, labels });
        metricsService.record({ name: 'memory_bytes', value: app.memory, timestamp: now, labels });
        metricsService.record({ name: 'app_status', value: app.status === 'online' ? 1 : 0, timestamp: now, labels });
        metricsService.record({ name: 'app_restarts', value: app.restarts, timestamp: now, labels });
        metricsService.record({ name: 'app_instances', value: app.instances, timestamp: now, labels });

        // The app's traffic, as its processes reported it (the poller keeps
        // the last reading on the handle). Recorded only when reported: an
        // app with no server process has no request series, rather than a
        // series of zeros that reads as «no traffic».
        const traffic = orchestrator.getHandle(app.name)?.lastMetrics?.traffic;
        if (traffic) {
          metricsService.record({ name: 'requests_total', value: traffic.requests, timestamp: now, labels });
          metricsService.record({ name: 'errors_5xx_total', value: traffic.serverErrors, timestamp: now, labels });
          metricsService.record({ name: 'errors_4xx_total', value: traffic.clientErrors, timestamp: now, labels });
          if (traffic.latency) {
            metricsService.record({ name: 'latency_p50_ms', value: traffic.latency.p50, timestamp: now, labels });
            metricsService.record({ name: 'latency_p95_ms', value: traffic.latency.p95, timestamp: now, labels });
            metricsService.record({ name: 'latency_p99_ms', value: traffic.latency.p99, timestamp: now, labels });
          }
        }
      }

      // Drain rich MetricSample[] from child MetricsCollectors (push-via-pull)
      try {
        const childBatches = await orchestrator.drainChildSamples();
        for (const batch of childBatches) {
          metricsService.recordBatch(batch.samples);
        }
        recovered('child-metrics');
      } catch (error) {
        failed('child-metrics', 'Child metric samples could not be collected', error);
      }
      recovered('metrics-collection');
    } catch (error) {
      failed('metrics-collection', 'Daemon metrics could not be collected', error);
    }
  };
  scheduler.addInterval('metrics-collection', deps.metricsInterval, () => {
    if (!metricsPaused) sampling ??= collectMetrics().finally(() => { sampling = undefined; });
    return sampling;
  });
  jobs.push('metrics-collection');

  // The admitted backend owns evaluation and sink delivery. A replacement first samples when it takes ownership.
  let evaluating: Promise<void> | undefined;
  let alertAdmission = new AbortController();
  const evaluateAlerts = () => {
    const { signal } = alertAdmission;
    if (alertService && !metricsPaused) evaluating ??= alertService.evaluate(Date.now(), signal).then(
      () => { if (!signal.aborted) recovered('alert-evaluation'); },
      err => {
        // At `error`, with its cause. This is the loop whose whole job is to
        // notice that something is wrong: its own failure is the one no alert
        // can report, and an unreachable database would stop every alert on
        // the platform looking exactly like a platform with nothing to say.
        failed('alert-evaluation', 'Alert evaluation failed — no rules were checked this cycle', err);
      },
    ).finally(() => { evaluating = undefined; });
    return evaluating;
  };
  if (alertService) {
    scheduler.addInterval('alert-evaluation', deps.healthCheckInterval, evaluateAlerts, { immediate: true });
    jobs.push('alert-evaluation');
  } else {
    skipped.push({ job: 'alert-evaluation', because: 'no alert service' });
  }

  // Fleet heartbeat (master only — requires PG): keeps this daemon's own row
  // in `nodes` current.
  //
  // It sent `selfNodeId ?? 'self'`, and the id was never set on a default
  // master, so every interval ran `UPDATE nodes … WHERE id = 'self'` against a
  // uuid column and failed — 119 times in 30 minutes on 2026-09-22 — inside a
  // `catch` that said «non-critical» and nothing else. The job had never
  // written a row. A problem is said once at warn and quietly after, and a
  // heartbeat that succeeds clears it, so one that comes BACK is said again.
  if (fleetService) {
    let lastProblem: string | null = null;
    const problem = (msg: string, fields: Record<string, unknown>) => {
      if (deps.diagnostics) {
        failed('fleet-heartbeat', msg, fields['error'] ?? msg);
        return;
      }
      const key = `${msg} ${String(fields['error'] ?? '')}`;
      if (lastProblem === key) {
        logger.debug(fields, msg);
        return;
      }
      lastProblem = key;
      logger.warn(fields, msg);
    };
    scheduler.addInterval('fleet-heartbeat', deps.healthCheckInterval, async () => {
      const nodeId = fleetService.selfNodeId;
      if (!nodeId) {
        problem('Fleet heartbeat has nothing to beat — this daemon has not registered itself', {});
        return;
      }
      try {
        const reached = await fleetService.heartbeat(nodeId);
        if (reached === 0) {
          problem("Fleet heartbeat reached no row — this daemon's registration is gone", { nodeId });
          return;
        }
        lastProblem = null;
        recovered('fleet-heartbeat');
      } catch (err) {
        problem('Fleet heartbeat failed', { nodeId, error: (err as Error).message });
      }
    }, { preventOverlap: true });
    jobs.push('fleet-heartbeat');
  } else {
    skipped.push({ job: 'fleet-heartbeat', because: 'no fleet service (master only — requires PG)' });
  }

  // Log rotation check — every 60s
  scheduler.addInterval('log-rotation', 60_000, async () => {
    try {
      const results = await Promise.allSettled([
        logManager.checkRotation('omnitron', 'app'),
        logManager.checkRotation('omnitron', 'error'),
      ]);
      for (const result of results) if (result.status === 'rejected') throw result.reason;
      recovered('log-rotation');
    } catch (error) {
      failed('log-rotation', 'Daemon log rotation failed', error);
    }
  }, { preventOverlap: true });
  jobs.push('log-rotation');

  // Metric replication is a transactional SQLite outbox in DaemonModule.
  // A time-based polling watermark can skip delayed writes and cannot survive restart.

  logger.info({ jobs }, 'Daemon scheduler jobs registered');
  if (skipped.length > 0) {
    logger.info({ skipped }, `${skipped.length} daemon job(s) not registered — their service is absent`);
  }
  let handoffFlushes = 0;
  const flushAcceptedSamples = async () => {
    await sampling;
    handoffFlushes++;
    try { await metricsService.flush(); }
    finally { handoffFlushes--; }
  };
  const pause = () => {
    metricsPaused = true;
    alertAdmission.abort();
  };
  return {
    pause,
    async pauseAndFlush(): Promise<void> {
      pause();
      await Promise.all([flushAcceptedSamples(), evaluating]);
    },
    describeDrain(): string {
      const alertStage = alertService?.evaluationStage;
      const active = [
        ...(sampling ? ['child metric sampling'] : []),
        ...(evaluating ? [alertStage ?? 'alert evaluation or delivery'] : []),
        ...(handoffFlushes ? ['metric storage flush'] : []),
      ];
      const storage = metricsService.getStorageStatus();
      return `${active.join(', ') || 'no pending stage'} (pendingSamples=${storage.pendingSamples}, writing=${storage.writing})`;
    },
    resume(): void {
      const wasPaused = metricsPaused;
      metricsPaused = false;
      if (wasPaused) {
        alertAdmission = new AbortController();
        if (evaluating) void evaluating.then(evaluateAlerts);
        else void evaluateAlerts();
      }
    },
  };
}
