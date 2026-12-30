import { isCheckoutGatewayStartedAt } from '../shared/dto/project.js';

/** All startup durations are milliseconds. Docker reports each incarnation's own StartedAt. */
export const DEFAULT_STARTUP_MS = 120_000;
export const MAX_STARTUP_MS = 24 * 60 * 60_000;

/** Docker emits variable-width UTC fractions. Date.parse alone drops nanoseconds. */
export function laterContainerStart(current: string, previous: string) {
  const instant = (s: string) => s.slice(0, 19) + s.slice(20, -1).padEnd(9, '0');
  return isCheckoutGatewayStartedAt(current) && isCheckoutGatewayStartedAt(previous) && instant(current) > instant(previous);
}

/** Exact units used by Docker inspection and by the generated probe deadline. */
export const healthDurationNs = (value: string | undefined): number | undefined => {
  if (value === undefined) return undefined;
  const units: Record<string, number> = { ns: 1, us: 1e3, ms: 1e6, s: 1e9, m: 60e9, h: 3600e9 };
  const parts = [...value.matchAll(/(\d+(?:\.\d+)?)(ns|us|ms|s|m|h)/g)];
  const n = parts.reduce((sum, part) => sum + Number(part[1]) * units[part[2]!]!, 0);
  if (!parts.length || parts.map(part => part[0]).join('') !== value || !Number.isSafeInteger(n))
    throw Error('Health-check duration is not representable');
  return n;
};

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
