import { useMemo, useState } from 'react';
import {
  Accordion,
  AccordionDetails,
  AccordionSummary,
  FormControlLabel,
  Grid,
  IconButton,
  MenuItem,
  Stack,
  Switch,
  TextField,
  Typography,
  useMediaQuery,
} from '@mui/material';
import { Alert } from '@omnitron-dev/prism/components/alert';
import { metricsStorageReading } from '@omnitron-dev/omnitron/metrics-storage-reading';
import { StatCard } from '@omnitron-dev/prism/components/card';
import { ComparisonBars } from 'src/components/comparison-bars';
import { Breadcrumbs } from 'src/components/page-breadcrumbs';
import { TelemetryResetAction } from 'src/components/telemetry-reset-action';
import { MetricComparison } from 'src/components/metric-comparison';
import { RefreshIcon } from 'src/assets/icons';
import { daemon, metrics, project, logs, nodes } from 'src/netron/client';
import { useAccess } from 'src/auth/access';
import { useStackContext } from 'src/hooks/use-stack-context';
import { usePolledResource } from 'src/hooks/use-polled-resource';
import { shownApps } from 'src/utils/app-address';
import {
  formatBytes,
  formatCpu,
  metricLines,
  metricScope,
  metricSources,
  METRIC_WINDOWS,
  resourceTotal,
  type MetricWindow,
} from 'src/utils/metric-series';

export { seriesLabel } from 'src/utils/metric-series';

/** Remount the reader when scope changes: a late answer cannot populate a new selection. */
export default function MetricsPage() {
  const { activeProject, activeStack } = useStackContext();
  const { snapshot } = useAccess();
  const [window, setWindow] = useState<MetricWindow>('5m');
  const [autoRefresh, setAutoRefresh] = useState(true);
  return (
    <MetricsReader
      key={JSON.stringify([activeProject, activeStack, snapshot?.userId])}
      window={window}
      setWindow={setWindow}
      autoRefresh={autoRefresh}
      setAutoRefresh={setAutoRefresh}
    />
  );
}

function MetricsReader({
  window,
  setWindow,
  autoRefresh,
  setAutoRefresh,
}: {
  window: MetricWindow;
  setWindow: (value: MetricWindow) => void;
  autoRefresh: boolean;
  setAutoRefresh: (value: boolean) => void;
}) {
  const { can } = useAccess();
  const compact = useMediaQuery('(max-width: 599px)');
  const canListApps = can('OmnitronDaemon.list');
  const { activeProject, activeStack, namespacePrefix } = useStackContext();
  const canInventory = activeProject ? can('OmnitronProject.getProjectApps') : canListApps;
  const canStacks = can('OmnitronProject.listStacks');
  const canNodes = can('OmnitronNodes.listNodes');
  const mayQuery = can('OmnitronMetrics.querySeries');
  const canSeries = mayQuery && (!activeProject || canStacks);
  const canStorage = can('OmnitronMetrics.getStorageStatus');
  const canIngestion = can('OmnitronLogs.getIngestionStats');
  const [includeProcesses, setIncludeProcesses] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [revision, setRevision] = useState(0);
  const readSnapshot = !activeProject && !canInventory && !canSeries && can('OmnitronMetrics.getSnapshot');
  const hasLive = canSeries || canInventory || canIngestion || canStorage || readSnapshot;
  const period = METRIC_WINDOWS[window];
  const storage = usePolledResource(() => metrics.getStorageStatus(), { intervalMs: 10_000, paused: !autoRefresh, enabled: canStorage, resourceKey: JSON.stringify([window, revision]) });
  const storageReading = metricsStorageReading(storage.error ? null : storage.data);

  const inventory = usePolledResource(
    async () => {
      // Project totals come from deployment observations. Fetching daemon.list
      // here only attached sub-process details we never used for these totals.
      const apps = activeProject
        ? shownApps(activeProject, activeStack, await project.getProjectApps({ project: activeProject }), [])!
        : shownApps(null, null, null, await daemon.list())!;
      const online = apps.filter(app => app.status === 'online');
      return {
        total: apps.length,
        online: online.length,
        cpu: online.length ? resourceTotal(online.map(app => app.cpu)) : null,
        memory: online.length ? resourceTotal(online.map(app => app.memory)) : null,
        at: Date.now(),
      };
    },
    { intervalMs: 10_000, paused: !autoRefresh, enabled: canInventory, resourceKey: window }
  );

  // Snapshot-only readers have no process inventory or labels. Its handles can
  // include children, so do not present aggregate values as application totals.
  const snapshot = usePolledResource(async () => {
    const result = await metrics.getSnapshot();
    return { count: Object.keys(result.apps).length, at: result.timestamp };
  }, { intervalMs: 10_000, paused: !autoRefresh, enabled: readSnapshot });

  const history = usePolledResource(
    async () => {
      const to = Date.now();
      const from = to - period.duration;
      // One bounded query for both metrics; filtering preserves metric/node identity.
      const [series, stacks, registry] = await Promise.all([
        metrics.querySeries({
          names: ['cpu_percent', 'memory_bytes'],
          from,
          to,
          interval: period.interval,
          limit: 120,
        }),
        activeProject && canStacks ? project.listStacks({ project: activeProject }) : Promise.resolve([]),
        canNodes ? nodes.listNodes() : [],
      ]);
      return {
        series,
        from,
        to,
        received: Date.now(),
        nodeNames: Object.fromEntries(registry.map((node) => [node.id, node.name])),
        scope: activeProject ? metricScope(activeProject, activeStack, stacks, registry) : undefined,
      };
    },
    { intervalMs: 10_000, paused: !autoRefresh, enabled: canSeries, resourceKey: JSON.stringify([window, canStacks, canNodes, revision]) }
  );

  const ingestion = usePolledResource<{ total: number; at: number; rate: number | null }>(
    async previous => {
      const stats = await logs.getIngestionStats();
      const at = Date.now();
      const delta = previous ? stats.ingestedTotal - previous.total : -1;
      const rate = previous && at > previous.at && delta >= 0 ? (delta * 1000) / (at - previous.at) : null;
      return { total: stats.ingestedTotal, at, rate };
    },
    { intervalMs: 10_000, paused: !autoRefresh, enabled: canIngestion, resourceKey: window }
  );

  // A new reader loads its scope once, including while paused. Manual refresh
  // then uses the same polling runner instead of scheduling a second mount read.
  const refresh = async () => {
    setRefreshing(true);
    try {
      await Promise.all([readSnapshot && snapshot.refresh(), canInventory && inventory.refresh(), canSeries && history.refresh(), canIngestion && ingestion.refresh(), canStorage && storage.refresh()]);
    } finally {
      setRefreshing(false);
    }
  };

  const from = history.data?.from ?? Date.now() - period.duration;
  const to = history.data?.to ?? Date.now();
  const historyKey = JSON.stringify([canStacks, canNodes, revision]);
  const sources = useMemo(() => {
    const group = history.data;
    if (!group) return [];
    const lines = (name: string) => metricLines(
      group.series, name, namespacePrefix, includeProcesses, group.nodeNames, period.bucket, group.scope
    );
    return metricSources(group.series, lines('cpu_percent'), lines('memory_bytes'), group.nodeNames);
  }, [history.data, namespacePrefix, includeProcesses, period.bucket]);
  const data = inventory.data;
  const logRate = ingestion.error || ingestion.data?.rate == null ? '—' : `${ingestion.data.rate.toFixed(1)}/s`;
  const summary = [
    ...(canInventory ? [
      { label: compact ? 'Online' : 'Applications', value: data ? `${data.online}/${data.total}` : '—', loading: inventory.loading },
      { label: 'CPU', value: formatCpu(data?.cpu), loading: inventory.loading },
      { label: compact ? 'Memory' : 'Resident memory', value: formatBytes(data?.memory), loading: inventory.loading },
    ] : []),
    ...(canIngestion && !compact ? [{ label: 'Log ingestion', value: logRate, loading: ingestion.loading }] : []),
  ];
  const caption = `${period.interval} averages · local time · ${includeProcesses ? 'apps and child processes' : 'application totals'}`;

  return (
    <Stack spacing={2} sx={{ minWidth: 0 }}>
      <Breadcrumbs
        heading="Metrics"
        links={[{ name: 'Metrics' }]}
        action={hasLive &&
          <Stack direction="row" spacing={1} useFlexGap>
            <FormControlLabel
              sx={{ m: 0 }}
              control={<Switch size="small" checked={autoRefresh} onChange={(_, value) => setAutoRefresh(value)} />}
              label={<Typography variant="caption">Live</Typography>}
            />
            <IconButton data-console-command="refresh" size="small" aria-label="Refresh metrics" disabled={refreshing} onClick={refresh}>
              <RefreshIcon />
            </IconButton>
            <TelemetryResetAction initialScope="metrics" onReset={() => setRevision(value => value + 1)} />
          </Stack>
        }
      />
      {canStorage && !storage.loading && <Alert severity={storageReading.severity} variant="outlined" sx={{ minWidth: 0, overflowWrap: 'anywhere' }}>
        <Typography variant="body2">{storageReading.summary}</Typography>
        <Typography variant="caption">{storageReading.detail}{storage.error ? `. ${storage.error}` : ''}</Typography>
      </Alert>}
      {inventory.error && (
        <Alert severity="warning" variant="outlined">
          Application readings: {inventory.error}.{' '}
          {data ? 'Showing the last received values.' : 'No readings available.'}
        </Alert>
      )}
      {readSnapshot && <Alert severity={snapshot.error ? 'warning' : 'info'} variant="outlined">
        {snapshot.error ?? (snapshot.data
          ? `Snapshot at ${new Date(snapshot.data.at).toLocaleTimeString()} · ${snapshot.data.count} reporting ${snapshot.data.count === 1 ? 'handle' : 'handles'}. Child processes may be included.`
          : 'Reading snapshot…')}
      </Alert>}
      {(canInventory || canIngestion) && <Stack spacing={0.75}>
        {summary.length > 0 && <Grid container spacing={1}>
          {summary.map(item => (
            <Grid key={item.label} size="grow" sx={{ minWidth: 0 }}>
              <StatCard {...item} color="primary"
                sx={{
                  height: '100%', overflowWrap: 'anywhere',
                  '& .MuiCardContent-root:last-child': { p: { xs: 1, sm: 1.5 } },
                  '& h4': { fontSize: { xs: 16, sm: 24 }, fontVariantNumeric: 'tabular-nums' },
                }} />
            </Grid>
          ))}
        </Grid>}
        <Stack direction="row" useFlexGap sx={{ alignItems: 'center', justifyContent: 'space-between', gap: 1, flexWrap: 'wrap' }}>
          {canInventory && <Typography variant="caption" color="text.secondary">
            Online apps only{data && ` · ${new Date(data.at).toLocaleTimeString()}`}
          </Typography>}
          {canIngestion && <Typography variant="caption" color="text.secondary">
            {compact && `Log ingestion ${logRate} · `}
            {ingestion.error ? 'Log counter unavailable' : compact ? 'All projects' : 'Log ingestion covers all projects'}
          </Typography>}
        </Stack>
      </Stack>}
      {!canSeries ? <Alert severity="info" variant="outlined">
        {mayQuery ? 'Project history needs access to the stack inventory.' : 'Your account cannot read metric history.'}
      </Alert> : <>
      <Stack direction="row" spacing={1.5} useFlexGap sx={{ flexWrap: 'wrap', alignItems: 'center' }}>
        <TextField
          select
          size="small"
          label="Time window"
          value={window}
          onChange={(event) => setWindow(event.target.value as MetricWindow)}
          sx={{ minWidth: 140 }}
        >
          {Object.entries(METRIC_WINDOWS).map(([value, item]) => (
            <MenuItem key={value} value={value}>
              {item.label}
            </MenuItem>
          ))}
        </TextField>
        <FormControlLabel
          sx={{ m: 0 }}
          control={
            <Switch size="small" checked={includeProcesses} onChange={(_, value) => setIncludeProcesses(value)} />
          }
          label={<Typography variant="caption">Include child processes</Typography>}
        />
        <Typography variant="caption" color="text.secondary" sx={{ ml: { sm: 'auto' } }}>
          {autoRefresh ? 'Every 10 s' : 'Paused'}
          {history.data ? ` · received ${new Date(history.data.received).toLocaleTimeString()}` : ''}
        </Typography>
      </Stack>
      {history.data?.scope?.remote.some(item => !item.nodeIds.length) && <Alert severity="warning" variant="outlined">
        Some remote sources cannot be matched to the node registry. Only confirmed sources appear here.
      </Alert>}
      <MetricComparison key={historyKey} description={caption} sources={sources} from={from} to={to}
        loading={history.loading} error={history.error} />
      <Typography variant="caption" color="text.secondary">
        Source values show the last available average in this window. A dash means no reading.
        CPU can exceed 100%. Gaps mark missing samples. Child processes already contribute to application totals.
      </Typography>
      </>}
      {can('OmnitronLogs.getLogStats') && <LogStoreSummary revision={revision} />}
    </Stack>
  );
}

/** An expensive cumulative store scan is opt-in, never part of the live metrics poll. */
function LogStoreSummary({ revision }: { revision: number }) {
  const [open, setOpen] = useState(false);
  const stats = usePolledResource(() => logs.getLogStats(), { intervalMs: 60_000, enabled: open, resourceKey: revision });
  const levels = stats.data?.byLevel ?? [];
  return (
    <Accordion
      expanded={open}
      onChange={(_, value) => setOpen(value)}
      disableGutters
      variant="outlined"
      sx={{ '&::before': { display: 'none' } }}
    >
      <AccordionSummary aria-controls="log-store-data" id="log-store-toggle">
        <Typography variant="body2">{open ? '−' : '+'} Log store · all projects</Typography>
      </AccordionSummary>
      <AccordionDetails id="log-store-data">
        <Typography variant="caption" color="text.secondary">
          Cumulative lines by level in this daemon’s log store. Independent of the selected project and time window.
          Refreshes every minute while expanded.
        </Typography>
        {stats.error && <Alert severity="warning">{stats.error}</Alert>}
        {levels.length ? (
          <ComparisonBars label="Cumulative log lines by level" items={levels.map(({ level, count }) => ({
            id: level, name: level, value: count,
          }))} format={value => value.toLocaleString()} />
        ) : (
          <Typography sx={{ py: 2 }} variant="body2">
            {stats.loading ? 'Reading log store…' : 'No log totals available'}
          </Typography>
        )}
      </AccordionDetails>
    </Accordion>
  );
}
