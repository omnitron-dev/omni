import { useEffect, useRef } from 'react';
import { Box, Button, Card, CardContent, Chip, Stack, Typography } from '@omnitron-dev/prism/ui';
import { Alert } from '@omnitron-dev/prism/components/alert';
import { daemon } from 'src/netron/client';
import { usePolledResource } from 'src/hooks/use-polled-resource';
import { statusColor } from 'src/utils/constants';
import { orderedChecks, readinessForLaunch, ReadinessChecks, useReportFreshness } from './readiness';

/** A delayed or cached answer must never certify a different launch. */
export function AppHealth({ appName, generation, refreshToken, onLogs }: {
  appName: string;
  generation?: string;
  refreshToken: number;
  onLogs?: () => void;
}) {
  const { data, error, loading, refresh } = usePolledResource(async () => {
    const report = await daemon.getHealth({ name: appName });
    const app = readinessForLaunch(report, appName, generation);
    return app ? { ...app, timestamp: report.timestamp } : null;
  }, { intervalMs: 5_000, resourceKey: JSON.stringify([appName, generation]) });
  const previous = useRef(refreshToken);
  useEffect(() => {
    if (previous.current !== refreshToken) void refresh();
    previous.current = refreshToken;
  }, [refreshToken, refresh]);

  const at = data?.timestamp;
  const fresh = useReportFreshness(at);
  const stale = data !== null && !fresh;
  const verified = data && !error && !stale;
  const status = loading ? 'Checking' : verified ? data.status : 'Unverified';
  const ordered = data ? orderedChecks(data.checks) : [];
  const passed = ordered.filter(check => check.status === 'pass');
  const findings = ordered.filter(check => check.status !== 'pass');
  const checks = (items: typeof ordered) => <ReadinessChecks appName={appName} items={items} />;

  return (
    <Card variant="outlined" component="section" aria-label="Application readiness" sx={{ minWidth: 0 }}>
      <CardContent sx={{ p: 2, '&:last-child': { pb: 2 } }}>
        <Stack spacing={1.5}>
          <Stack direction="row" useFlexGap spacing={1} sx={{ alignItems: 'center', flexWrap: 'wrap' }}>
            <Typography component="h2" variant="subtitle1">Readiness</Typography>
            <Box role="status"><Chip size="small" variant="outlined" color={verified ? statusColor(status) : 'default'} label={status} /></Box>
            {ordered.length > 0 && <Typography variant="body2">{passed.length}/{ordered.length} checks passed</Typography>}
            {at !== undefined && Number.isFinite(at) && <Typography variant="caption" color="text.secondary">
              {verified ? 'Reported' : 'Last report'} {new Date(at).toLocaleTimeString()}
            </Typography>}
            {onLogs && <Button size="small" variant="outlined" onClick={onLogs} sx={{ ml: 'auto' }}>View logs</Button>}
          </Stack>
          {!loading && !verified && <Alert severity="warning" variant="outlined" action={<Button onClick={() => void refresh()}>Retry</Button>}>
            {error ?? (stale ? 'The health report has expired.' : 'No health report matches this application launch.')}
            {data && ' The checks below are from the last report.'}
          </Alert>}
          {data && !ordered.length && <Typography variant="body2" color="text.secondary">
            The application reported {data.status} without individual checks.
          </Typography>}
          {checks(findings)}
          {passed.length > 0 && (findings.length || passed.length > 3 ? (
            <Box component="details" sx={{ '& summary': { cursor: 'pointer', color: 'text.secondary', typography: 'body2', py: 0.75 } }}>
              <summary>Passed checks ({passed.length})</summary>
              <Stack spacing={1} sx={{ mt: 1 }}>{checks(passed)}</Stack>
            </Box>
          ) : checks(passed))}
        </Stack>
      </CardContent>
    </Card>
  );
}
