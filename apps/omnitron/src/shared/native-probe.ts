import type { ContainerState } from '../infrastructure/types.js';

type Observation = Pick<ContainerState, 'containerId' | 'startedAt' | 'status' | 'health' | 'healthCheck' | 'healthCheckDeclared'>;

export const DEFAULT_PROBE_AGE_MS = 60_000;

// Date.parse loses the sub-millisecond boundary between two Docker incarnations.
function dockerInstant(value: string | undefined): bigint | undefined {
  if (typeof value !== 'string') return undefined;
  const parts = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d{1,9}))?(Z|[+-]\d\d:\d\d)$/.exec(value);
  if (!parts) return undefined;
  const second = Date.parse(parts[1]! + parts[3]!);
  if (!Number.isFinite(second)) return undefined;
  return BigInt(second) * 1_000_000n + BigInt((parts[2] ?? '').padEnd(9, '0'));
}

/** Diagnostics only. A completed probe is neither a fresh observation nor a readiness verdict. */
export function currentInstanceProbe(state: Observation): ContainerState['healthCheck'] {
  if (state.status !== 'running' || !state.healthCheck || !/^[a-f0-9]{64}$/.test(state.containerId ?? '')) return undefined;
  const { completedAt, exitCode } = state.healthCheck;
  const start = dockerInstant(state.startedAt), end = dockerInstant(completedAt);
  if (start === undefined || end === undefined || end < start || !Number.isSafeInteger(exitCode)) return undefined;
  const { startedAt, failingStreak, retries, maxAgeMs } = state.healthCheck;
  if (startedAt !== undefined) {
    const probeStart = dockerInstant(startedAt);
    if (probeStart === undefined || probeStart < start || probeStart > end) return undefined;
  }
  return {
    completedAt, exitCode,
    ...(startedAt && { startedAt }),
    ...(Number.isSafeInteger(failingStreak) && failingStreak! >= 0 && { failingStreak: failingStreak! }),
    ...(Number.isSafeInteger(retries) && retries! > 0 && { retries: retries! }),
    ...(Number.isSafeInteger(maxAgeMs) && maxAgeMs! > DEFAULT_PROBE_AGE_MS && { maxAgeMs: maxAgeMs! }),
  };
}

/** A stale or failed sample on this still healthy generation can be observed
 * again. Missing, foreign or future evidence never establishes that fact. */
export function nativeProbeBlocker(state: Observation, required = false, now = Date.now()): { issue: string; pending: boolean } | null {
  if (!required && !state.healthCheckDeclared && (!state.health || state.health === 'none')) return null;
  if (state.health !== 'healthy') return { issue: 'native health is not ready', pending: false };
  const probe = currentInstanceProbe(state);
  if (!probe) return { issue: 'latest native probe is unknown', pending: false };
  const age = now - Date.parse(probe.completedAt);
  if (!Number.isFinite(age) || age < 0 || age > (probe.maxAgeMs ?? DEFAULT_PROBE_AGE_MS))
    return { issue: 'latest native probe is not fresh', pending: Number.isFinite(age) && age >= 0 };
  return probe.exitCode === 0 && !probe.failingStreak ? null : { issue: 'latest native probe failed', pending: true };
}

/** Admission only. An engine may still report healthy until the configured failure threshold.
 * Never reinterpret that aggregate or count failed observations as restart authority. */
export function nativeProbeIssue(state: Observation, required = false, now = Date.now()): string | null {
  return nativeProbeBlocker(state, required, now)?.issue ?? null;
}
