/** All startup durations are milliseconds. Docker reports each incarnation's own StartedAt. */
export const DEFAULT_STARTUP_MS = 120_000;
export const MAX_STARTUP_MS = 24 * 60 * 60_000;

/** Match Xec DockerAdapter's maximum. Immediate termination is not a graceful shutdown. */
export function stopGrace(seconds: number): number {
  if (!Number.isSafeInteger(seconds) || seconds < 1 || seconds > 600)
    throw Error('stopTimeoutSeconds must be between 1 and 600 seconds');
  return seconds;
}

export function startupBudget(ms = DEFAULT_STARTUP_MS): number {
  if (!Number.isSafeInteger(ms) || ms < 1 || ms > MAX_STARTUP_MS)
    throw Error(`startupTimeout must be between 1 and ${MAX_STARTUP_MS} milliseconds`);
  return ms;
}

/** Evaluated on the recipient so clock skew with the controller cannot renew a deadline. */
export function remainingStartupMs(startedAt: string | undefined, timeout: number | undefined, now = Date.now()): number {
  const started = Date.parse(startedAt ?? '');
  if (!Number.isFinite(started) || started > now) return 0;
  return Math.max(0, startupBudget(timeout) - (now - started));
}
