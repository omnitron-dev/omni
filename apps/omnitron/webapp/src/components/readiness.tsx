import { useEffect, useState } from 'react';
import { Box, Chip, Typography } from '@omnitron-dev/prism/ui';
import type { AggregatedHealthDto } from '@omnitron-dev/omnitron/dto/services';

const MAX_AGE_MS = 30_000;
type Readiness = AggregatedHealthDto['apps'][string];

export function readinessForLaunch(report: AggregatedHealthDto | null, name: string, generation?: string) {
  if (!report || !Object.hasOwn(report.apps, name)) return null;
  const app = report.apps[name];
  if (!app || app.generation !== generation || (generation !== undefined && !generation.trim())) return null;
  return app;
}

/** Expire the displayed report even while a subsequent RPC is pending.
 * One timer per aggregate, independent of the number of applications. */
export function useReportFreshness(at?: number) {
  const [expired, setExpired] = useState<number>();
  useEffect(() => {
    if (at === undefined || !Number.isFinite(at)) return undefined;
    const remaining = at + MAX_AGE_MS - Date.now();
    if (remaining <= 0 || remaining > MAX_AGE_MS + 5_000) return undefined;
    const timer = setTimeout(() => setExpired(at), remaining);
    return () => clearTimeout(timer);
  }, [at]);
  const now = Date.now();
  return at !== undefined && expired !== at && Number.isFinite(at) &&
    now - at < MAX_AGE_MS && at <= now + 5_000;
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
