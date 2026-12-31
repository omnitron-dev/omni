import { DEFAULT_PROBE_AGE_MS } from '../shared/native-probe.js';
import type { ContainerState } from './types.js';

/** Evidence belongs to one native incarnation, never just a container name. */
export interface UnhealthyEvidence {
  containerId: string;
  startedAt: string;
  firstObservedAt: number;
  lastProbeAt: number;
  confirmations: number;
}

export const UNHEALTHY_GRACE_MS = 60_000;

/** Docker's completed probe, not the time at which we polled its cached status. */
export interface NativeProbeSchedule {
  Test?: unknown;
  Interval?: number;
  Timeout?: number;
  Retries?: number;
}

export function nativeHealthCheck(value: unknown, schedule?: NativeProbeSchedule): ContainerState['healthCheck'] {
  if (!value || typeof value !== 'object') return undefined;
  const log = (value as { Log?: unknown }).Log;
  if (!Array.isArray(log) || !log.length) return undefined;
  const last = log.at(-1) as { Start?: unknown; End?: unknown; ExitCode?: unknown } | null;
  if (!last || typeof last.End !== 'string' || !Number.isFinite(Date.parse(last.End)) ||
      !Number.isSafeInteger(last.ExitCode)) return undefined;
  const streak = (value as { FailingStreak?: unknown }).FailingStreak;
  const retries = schedule?.Retries;
  // Docker uses nanoseconds. A zero or missing value inherits the 30 s default.
  const millis = (ns: number | undefined) => ns && Number.isSafeInteger(ns) && ns > 0 ? Math.ceil(ns / 1e6) : 30_000;
  const maxAgeMs = millis(schedule?.Interval) + millis(schedule?.Timeout);
  if (last.Start !== undefined && (typeof last.Start !== 'string' || !Number.isFinite(Date.parse(last.Start)))) return undefined;
  return { completedAt: last.End, exitCode: last.ExitCode as number,
    ...(typeof last.Start === 'string' && { startedAt: last.Start }),
    ...(maxAgeMs > DEFAULT_PROBE_AGE_MS && { maxAgeMs }),
    ...(typeof streak === 'number' && Number.isSafeInteger(streak) && streak >= 0 && { failingStreak: streak }),
    ...(typeof retries === 'number' && Number.isSafeInteger(retries) && retries > 0 && { retries }),
  };
}

/** Unknown, stale or repeated probes cannot authorize a destructive recovery. */
export function observeUnhealthy(previous: UnhealthyEvidence | undefined, actual: ContainerState, now: number): {
  evidence?: UnhealthyEvidence;
  restart: boolean;
  reason: string;
} {
  const probeAt = Date.parse(actual.healthCheck?.completedAt ?? '');
  const startedAt = Date.parse(actual.startedAt ?? '');
  if (actual.status !== 'running' || actual.health !== 'unhealthy' || !/^[a-f0-9]{64}$/.test(actual.containerId ?? '') ||
      !Number.isFinite(startedAt) || !Number.isFinite(probeAt) || probeAt < startedAt ||
      now < probeAt || now - probeAt > DEFAULT_PROBE_AGE_MS ||
      !Number.isSafeInteger(actual.healthCheck?.exitCode) || actual.healthCheck?.exitCode === 0) {
    return { restart: false, reason: 'A fresh failed native health check for this container incarnation is required' };
  }
  const same = previous !== undefined && previous !== null && previous.containerId === actual.containerId && previous.startedAt === actual.startedAt &&
    Number.isFinite(previous.firstObservedAt) && previous.firstObservedAt >= startedAt && previous.firstObservedAt <= now &&
    Number.isFinite(previous.lastProbeAt) && previous.lastProbeAt >= startedAt && previous.lastProbeAt <= probeAt &&
    Number.isSafeInteger(previous.confirmations) && previous.confirmations >= 1;
  const evidence: UnhealthyEvidence = same ? { ...previous,
    lastProbeAt: probeAt, confirmations: Math.min(2, previous.confirmations + Number(probeAt > previous.lastProbeAt)),
  } : { containerId: actual.containerId!, startedAt: actual.startedAt!, firstObservedAt: now, lastProbeAt: probeAt, confirmations: 1 };
  const freshConfirmation = same && probeAt > previous.lastProbeAt;
  const restart = freshConfirmation && evidence.confirmations >= 2 && now - evidence.firstObservedAt >= UNHEALTHY_GRACE_MS;
  return { evidence, restart,
    reason: restart ? 'Distinct failed native checks persisted through the recovery grace period'
      : !freshConfirmation ? 'Waiting for another completed native health check' : 'Waiting for the recovery grace period' };
}
