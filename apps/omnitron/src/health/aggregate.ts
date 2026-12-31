import type { AppHealthAnswer } from '../config/types.js';

type Checks = Readonly<NonNullable<AppHealthAnswer['checks']>>;
type Policy = {
  /** Actual process state independent of dependency health. */
  running: boolean;
  /** Exact check names whose failure a running process can tolerate. */
  nonCritical?: readonly string[];
};

export function appHealthStatus(checks: Checks | undefined, policy: Policy): AppHealthAnswer['status'] {
  if (policy.running !== true || !checks?.length) return 'unhealthy';
  let status: AppHealthAnswer['status'] = 'healthy';
  for (const check of checks) {
    if (check?.status === 'pass') continue;
    if (check?.status === 'warn' || (check?.status === 'fail' &&
      Array.isArray(policy.nonCritical) && policy.nonCritical.includes(check.name))) status = 'degraded';
    else return 'unhealthy';
  }
  return status;
}

/**
 * Summarize completed checks for onHealthCheck. Does no probing, scheduling
 * or heartbeat writes. A tolerated failure stays visible as a failed check.
 * The application decides whether to accept work when degraded.
 *
 * @example
 * const answer = aggregateAppHealth(checks, { running, nonCritical: ['optional-feed'] });
 * const accept = answer.status === 'healthy' ||
 *   (allowWarnings && answer.status === 'degraded' && checks.every(c => c.status !== 'fail'));
 */
export function aggregateAppHealth(checks: Checks | undefined, policy: Policy): AppHealthAnswer {
  return { status: appHealthStatus(checks, policy), checks: checks?.slice() ?? [] };
}
