import { useState } from 'react';
import { Alert } from '@omnitron-dev/prism/components/alert';
import { StatCard, type StatCardProps } from '@omnitron-dev/prism/components/card';
import { Button, FormControlLabel, Grid, MenuItem, Stack, Switch, TextField } from '@omnitron-dev/prism/ui';
import { useAccess } from 'src/auth/access';
import { RefreshIcon } from 'src/assets/icons';
import { MetricChart } from 'src/components/metric-chart';
import { usePolledResource } from 'src/hooks/use-polled-resource';
import { daemon, metrics } from 'src/netron/client';
import { countedTraffic, latencyCaption, requestsCaption } from 'src/utils/app-address';
import { formatBytes, formatCpu, metricLines, METRIC_WINDOWS, type MetricWindow } from 'src/utils/metric-series';

export function ApplicationStats({ stats, loading = false }: {
  stats: Pick<StatCardProps, 'label' | 'value' | 'subtitle' | 'color'>[];
  loading?: boolean;
}) {
  return (
    <Grid container spacing={1} columns={{ xs: 2, sm: 6, lg: 5 }}>
      {stats.map((stat, index) => (
        <Grid key={stat.label} size={{ xs: index === 4 ? 2 : 1, sm: index < 3 ? 2 : 3, lg: 1 }}>
          <StatCard {...stat} loading={loading} sx={{ height: '100%', overflowWrap: 'anywhere',
            '& h4': { fontSize: { xs: 20, sm: 24 }, fontVariantNumeric: 'tabular-nums', color: stat.color ? undefined : 'text.primary' } }} />
        </Grid>
      ))}
    </Grid>
  );
}

export function ApplicationMetrics({ appName, active }: { appName: string; active: boolean }) {
  const { can } = useAccess();
  const canSeries = can('OmnitronMetrics.querySeries');
  const [live, setLive] = useState(true);
  const [window, setWindow] = useState<MetricWindow>('5m');
  const period = METRIC_WINDOWS[window];
  const schedule = { intervalMs: 10_000, paused: !live, enabled: active };
  const aggregate = usePolledResource(async () => {
    const result = await daemon.getMetrics({ name: appName });
    return result.apps[appName] ?? null;
  }, { ...schedule, resourceKey: active ? appName : null });
  const history = usePolledResource(async () => {
    const to = Date.now();
    const from = to - period.duration;
    const series = await metrics.querySeries({
      names: ['cpu_percent', 'memory_bytes'], apps: [appName], from, to, interval: period.interval, limit: 120,
    });
    return { from, to, series: series.filter(item => item.app === appName && !item.labels?.['node']) };
  }, { ...schedule, enabled: active && canSeries, resourceKey: active && canSeries ? JSON.stringify([appName, window]) : null });

  if (!active) return null;
  const entry = aggregate.data;
  const counted = countedTraffic(entry);
  const unavailable = entry ? 'Not collected' : '—';
  const lines = (name: string) => metricLines(history.data?.series ?? [], name, '', true, {}, period.bucket);
  const to = history.data?.to ?? Date.now();
  const refresh = () => {
    void aggregate.refresh();
    if (canSeries) void history.refresh();
  };

  return (
    <Stack spacing={2} sx={{ minWidth: 0 }}>
      <Stack direction="row" spacing={1.5} useFlexGap sx={{ alignItems: 'center', flexWrap: 'wrap' }}>
        {canSeries && (
          <TextField select size="small" label="History" value={window} sx={{ minWidth: 132 }}
            onChange={event => setWindow(event.target.value as MetricWindow)}>
            {Object.entries(METRIC_WINDOWS).map(([key, item]) => <MenuItem key={key} value={key}>{item.label}</MenuItem>)}
          </TextField>
        )}
        <FormControlLabel sx={{ m: 0 }} label="Live" control={
          <Switch size="small" checked={live} onChange={(_, value) => setLive(value)} />
        } />
        <Button data-console-command="refresh" size="small" onClick={refresh} startIcon={<RefreshIcon />}>Refresh metrics</Button>
      </Stack>
      {aggregate.error && <Alert severity="warning" variant="outlined">
        {entry ? 'Metrics refresh failed. Showing the last received readings.' : 'Application metrics unavailable.'} {aggregate.error}
      </Alert>}
      {!entry && !aggregate.loading && !aggregate.error && <Alert severity="info" variant="outlined">
        The controller has no current readings for this application.
      </Alert>}
      <ApplicationStats loading={aggregate.loading} stats={[
        { label: 'CPU', value: formatCpu(entry?.cpu) },
        { label: 'Memory', value: formatBytes(entry?.memory) },
        { label: 'Requests', value: counted?.requests ?? unavailable, subtitle: counted ? requestsCaption(counted) : undefined },
        { label: 'Errors (5xx)', value: counted?.errors ?? unavailable, subtitle: counted ? 'since the process started' : undefined,
          color: counted?.errors ? 'error' : undefined },
        { label: 'Latency p95 (ms)', value: counted?.latency ? Math.round(counted.latency.p95)
            : counted?.latency === null ? 'No completions' : unavailable, subtitle: counted?.latency !== undefined ? latencyCaption(counted) : undefined },
      ]} />
      {canSeries && <Grid container spacing={2}>
        {[
          { name: 'cpu_percent', title: 'CPU usage', format: formatCpu },
          { name: 'memory_bytes', title: 'Resident memory', format: formatBytes },
        ].map(({ name, title, format }) => (
          <Grid key={name} size={{ xs: 12, lg: 6 }}>
            <MetricChart title={title} description={`${period.label} · ${period.interval} averages · local time`}
              format={format} lines={lines(name)} from={history.data?.from ?? to - period.duration}
              to={to} loading={history.loading} error={history.error} height={220} />
          </Grid>
        ))}
      </Grid>}
    </Stack>
  );
}
