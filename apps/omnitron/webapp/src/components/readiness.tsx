import { useEffect, useReducer } from 'react';
import { Box, Chip, Typography } from '@omnitron-dev/prism/ui';
import type { AggregatedHealthDto } from '@omnitron-dev/omnitron/dto/services';

const MAX_AGE_MS = 30_000;
type Readiness = AggregatedHealthDto['apps'][string];

export function readinessForLaunch(report: AggregatedHealthDto | null, name: string, generation?: string) {
  if (!report || !Object.hasOwn(report.apps, name)) return null;
  const app = report.apps[name];
  if (!app || app.generation !== generation || (generation !== undefined && !generation.trim())) return null;
  // An owner may be returning a cached measurement in a new envelope.
  // Only older owners omit the time of the individual measurement.
  return { ...app, timestamp: app.observedAt === undefined ? report.timestamp : app.observedAt };
}

export function isReportFresh(at: number | undefined, now: number) {
  return at !== undefined && Number.isFinite(at) && now - at < MAX_AGE_MS && at <= now + 5_000;
}

/** Re-render once at the earliest expiry, then the next. No polling or per-row timers. */
export function useReportExpiry(oldest?: number) {
  const [tick, refresh] = useReducer(n => n + 1, 0);
  // Re-arm if the wall clock moved back before the timer fired.
  useEffect(() => {
    if (oldest === undefined) return undefined;
    const remaining = Math.max(0, Math.ceil(oldest + MAX_AGE_MS - Date.now()));
    const timer = setTimeout(refresh, remaining);
    return () => clearTimeout(timer);
  }, [oldest, tick]);
}

export function useReportFreshness(at?: number) {
  const fresh = isReportFresh(at, Date.now());
  useReportExpiry(fresh ? at : undefined);
  return fresh;
}

export function orderedChecks(items: Readiness['checks']) {
  const order = { fail: 0, warn: 1, pass: 2 };
  return [...items].sort((a, b) => order[a.status] - order[b.status]);
}

export function ReadinessChecks({ appName, items }: { appName: string; items: Readiness['checks'] }) {
  return items.map((check, index) => (
    <Box key={`${check.name}-${index}`} sx={{ display: 'grid', gridTemplateColumns: 'auto minmax(0, 1fr)', gap: 1, alignItems: 'start' }}>
      <Chip size="small" variant="outlined" label={check.status}
        color={check.status === 'pass' ? 'success' : check.status === 'fail' ? 'error' : 'warning'} />
      <Box sx={{ minWidth: 0, overflowWrap: 'anywhere' }}>
        <Typography variant="body2" sx={{ fontWeight: 600 }}>
          {check.name.startsWith(`${appName}/`) ? check.name.slice(appName.length + 1) : check.name}
        </Typography>
        {check.message && <Typography variant="body2" color="text.secondary">{check.message}</Typography>}
      </Box>
    </Box>
  ));
}
