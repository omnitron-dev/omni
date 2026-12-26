import { workspaceHref } from 'src/routes/workspace';
import { processWorkspace } from 'src/utils/project-scope';
import { useEffect, useRef, useState } from 'react';
import { Link as RouterLink } from 'react-router-dom';
import { Box, Button, Chip, Stack, Typography, useMediaQuery } from '@omnitron-dev/prism/ui';
import { Alert } from '@omnitron-dev/prism/components/alert';
import { SearchInput } from '@omnitron-dev/prism/components/search-input';
import { Table, type TableColumn } from '@omnitron-dev/prism/components/table';
import { ApplicationHealthStatus } from 'src/components/stack-health-status';
import { useAccess } from 'src/auth/access';
import { Breadcrumbs } from 'src/components/page-breadcrumbs';
import { ApplicationLink, applicationDestination } from 'src/components/application-link';
import { ResourceBreakdown } from 'src/components/resource-breakdown';
import { usePolledResource } from 'src/hooks/use-polled-resource';
import { useStackContext } from 'src/hooks/use-stack-context';
import { daemon, metrics } from 'src/netron/client';
import { useProjectStore } from 'src/stores/project.store';
import { useRealtimeStore } from 'src/stores/realtime.store';
import { shownApps, type ShownApp } from 'src/utils/app-address';
import { statusColor } from 'src/utils/constants';
import { formatUptime } from 'src/utils/formatters';
import { formatBytes, formatCpu, resourceTotal } from 'src/utils/metric-series';
import { stackApps, stackCounts, stacksInScope } from 'src/utils/stack-inventory';

function attention(app: ShownApp) {
  return (
    statusColor(app.status) === 'error' ||
    app.status === 'degraded' ||
    app.health === 'unhealthy' ||
    app.health === 'degraded'
  );
}

function ApplicationInventory({
  apps,
  project,
  stack,
}: {
  apps: ShownApp[];
  project: string | null;
  stack: string | null;
}) {
  const [onlyAttention, setOnlyAttention] = useState(false);
  const [query, setQuery] = useState('');
  const search = useRef<HTMLDivElement>(null);
  const { can } = useAccess();
  const compact = useMediaQuery('(max-width: 699px)');
  const scope = (app: ShownApp) => project ? app.stack ?? '' : app.workspace
    ? app.workspace.project + '/' + app.workspace.stack
    : app.key.split('/').slice(0, -1).join('/');
  const filter = query.trim().toLowerCase();
  const matching = filter
    ? apps.filter(app => app.name.toLowerCase().includes(filter) || scope(app).toLowerCase().includes(filter))
    : apps;
  const issues = matching.filter(attention);
  // A stopped deployment can carry placeholder zeros even when no process exists.
  const hasProcess = (app: ShownApp) => app.status === 'online' || (app.status === 'degraded' && !!app.instances);
  const cpu = (app: ShownApp) => formatCpu(hasProcess(app) ? app.cpu : null);
  const memory = (app: ShownApp) => formatBytes(hasProcess(app) ? app.memory : null);
  const uptime = (app: ShownApp) => hasProcess(app) ? formatUptime(app.uptime) : '—';
  const restarts = (app: ShownApp) =>
    Number.isFinite(app.restarts) && (app.restarts > 0 || (hasProcess(app) && app.restarts === 0)) ? app.restarts : '—';
  const columns: TableColumn<ShownApp>[] = [
    {
      id: 'name',
      label: 'Application',
      rowHeader: true,
      render: (app) => {
        const owner = project && app.stack ? { project, stack: app.stack } : app.workspace;
        const destination = applicationDestination(app.name, app.key, owner, app.remote, can);
        const processes = app.processes?.length
          ? `${app.processes.filter((process) => process.status === 'online').length}/${app.processes.length} processes online`
          : app.instances && app.instances > 1
            ? `${app.instances} instances`
            : '';
        const detail = [!stack && scope(app), app.remote && 'Remote', processes].filter(Boolean).join(' · ');
        return (
          <>
            <ApplicationLink name={app.name} destination={destination} />
            {detail && (
              <Typography component="span" variant="caption" color="text.secondary" sx={{ display: 'block' }}>
                {detail}
              </Typography>
            )}
            {compact && (hasProcess(app) || app.restarts > 0) && <Typography component="span" variant="caption" color="text.secondary" sx={{ display: 'block' }}>
              {hasProcess(app) && <>CPU {cpu(app)} · {memory(app)}<br />Up {uptime(app)} · </>}Restarts {restarts(app)}
            </Typography>}
          </>
        );
      },
    },
    {
      id: 'status',
      label: compact ? 'Process / health' : 'Process',
      render: (app) => (
        <Stack spacing={0.5} sx={{ alignItems: 'flex-start' }}>
          <Chip size="small" variant="outlined" label={app.status} color={statusColor(app.status)} />
          {compact && <ApplicationHealthStatus status={app.health} />}
        </Stack>
      ),
    },
  ];
  if (!compact) columns.push(
    { id: 'health', label: 'Health', render: app => <ApplicationHealthStatus status={app.health} /> },
    { id: 'cpu', label: 'CPU', align: 'right', render: cpu },
    { id: 'memory', label: 'Memory', align: 'right', render: memory },
    { id: 'uptime', label: 'Uptime', align: 'right', render: uptime },
    {
      id: 'restarts',
      label: 'Restarts',
      align: 'right',
      render: restarts,
    },
  );

  const rows = (onlyAttention ? issues : [...matching]).sort(
    (a, b) => Number(attention(b)) - Number(attention(a)) || a.name.localeCompare(b.name) || a.key.localeCompare(b.key)
  );
  return (
    <Stack component="section" aria-labelledby="overview-applications" spacing={1}>
      <Stack direction="row" sx={{ alignItems: 'center', gap: 1, flexWrap: 'wrap' }}>
        <Typography component="h2" variant="h6" id="overview-applications" sx={{ marginInlineEnd: 'auto' }}>
          Applications
        </Typography>
        {(onlyAttention || apps.some(attention)) && (
          <Button
            size="small"
            variant={onlyAttention ? 'contained' : 'outlined'}
            aria-pressed={onlyAttention}
            onClick={() => setOnlyAttention((value) => !value)}
          >
            Needs attention ({issues.length})
          </Button>
        )}
        <Box ref={search} sx={{ minWidth: 0, width: { xs: '100%', sm: 260 } }}>
          <SearchInput
            value={query}
            aria-label="Filter applications"
            placeholder="Application or stack"
            clearTooltip="Clear application filter"
            onChange={value => {
              setQuery(value);
              if (!value) search.current?.querySelector('input')?.focus();
            }}
            onKeyDown={event => {
              if (event.key !== 'Escape' || !query || event.nativeEvent.isComposing) return;
              event.preventDefault();
              event.stopPropagation();
              setQuery('');
              search.current?.querySelector('input')?.focus();
            }}
            sx={{ '&.Mui-focused': { outline: '2px solid', outlineColor: 'primary.main' } }}
          />
        </Box>
      </Stack>
      {(filter || onlyAttention) && (
        <Typography variant="caption" color="text.secondary" role="status">
          Showing {rows.length} of {apps.length} applications
        </Typography>
      )}
      <Table
        aria-label="Applications"
        scrollLabel="Application inventory"
        rowKey="key"
        columns={columns}
        data={rows}
        dense
        emptyContent={
          matching.length ? 'No matching applications need attention.' : 'No applications match this filter.'
        }
        sx={{ '& td, & th': { whiteSpace: compact ? 'normal' : 'nowrap', fontVariantNumeric: 'tabular-nums' },
          '& tbody th': { whiteSpace: 'normal', overflowWrap: 'anywhere', minWidth: compact ? 0 : 120 },
          ...(compact && { '& td, & th.MuiTableCell-head:last-child': { width: 128, px: 1 } }),
        }}
      />
    </Stack>
  );
}

export default function DashboardPage() {
  const { activeProject, activeStack } = useStackContext();
  const { can, snapshot } = useAccess();
  const readProcesses = !activeProject && can('OmnitronDaemon.list');
  const readStacks = !!activeProject && can('OmnitronProject.listStacks');
  const readMetrics = can('OmnitronMetrics.getSnapshot');
  return (
    <DashboardReader
      key={JSON.stringify([activeProject, activeStack, snapshot?.userId, readStacks, readProcesses, readMetrics])}
      project={activeProject}
      stack={activeStack}
      readStacks={readStacks}
      readProcesses={readProcesses}
      readMetrics={readMetrics}
    />
  );
}

function DashboardReader({
  project,
  stack,
  readStacks,
  readProcesses,
  readMetrics,
}: {
  project: string | null;
  stack: string | null;
  readStacks: boolean;
  readProcesses: boolean;
  readMetrics: boolean;
}) {
  // The shell owns the project's inventory subscription. All project counts and rows
  // use that same observation, including a failed refresh and the last good result.
  const inventory = useProjectStore((s) => (readStacks && project ? s.stacksByProject[project] : undefined));
  const inventoryError = useProjectStore((s) => (readStacks && project ? s.stackReadErrors[project] : null));
  const projects = useProjectStore((s) => s.projects);
  const connected = useRealtimeStore((s) => s.connected);
  const lastAppEvent = useRealtimeStore((s) => s.appEvents[0]);
  const intervalMs = connected ? 15_000 : 5_000;
  const processes = usePolledResource(() => daemon.list({ workspaces: true }), { intervalMs, enabled: readProcesses });
  const refreshProcesses = processes.refresh;
  useEffect(() => {
    if (readProcesses && lastAppEvent && document.visibilityState === 'visible') void refreshProcesses();
  }, [readProcesses, lastAppEvent, refreshProcesses]);

  const selected = inventory && stacksInScope(inventory, stack);
  const missingStack = !!stack && selected?.length === 0;
  const apps = project
    ? selected && !missingStack
      ? shownApps(project, stack, stackApps(selected), [])
      : null
    : processes.data && shownApps(null, null, null, processes.data);
  const local = apps?.filter(app => !app.remote && app.status === 'online') ?? [];
  const sample = usePolledResource(() => metrics.getSnapshot(), {
    intervalMs,
    enabled: readMetrics && local.length > 0,
    resourceKey: JSON.stringify(local.map(app => [app.key, app.pid])),
  });
  const readings = apps?.map((app) => {
    const value = !app.remote && app.status === 'online' ? sample.data?.apps?.[app.key] : undefined;
    const row = value ? { ...app, cpu: value.cpu ?? app.cpu, memory: value.memory ?? app.memory } : app;
    return !project && app.workspace === undefined ? { ...row, workspace: processWorkspace(projects, app.key) } : row;
  });
  const online = readings?.filter((app) => app.status === 'online') ?? [];
  const counts = selected && stackCounts(selected);
  const loading = readStacks ? !inventory && !inventoryError : readProcesses && processes.loading;
  const failure = inventoryError || processes.error;
  const retry = () => {
    if (project && readStacks) void useProjectStore.getState().fetchStacks(project);
    if (readProcesses) void processes.refresh();
  };
  const summary = [
    { label: 'Apps online', value: readings?.length ? `${online.length}/${readings.length}` : '—' },
    counts
      ? {
          label: 'Stacks running',
          value: `${counts.runningStacks}/${counts.totalStacks}`,
          note: counts.unknownStacks ? `${counts.unknownStacks} unknown` : null,
        }
      : {
          label: 'Known stacks',
          value: new Set(readings?.flatMap(app => app.workspace ? [app.workspace.project + '/' + app.workspace.stack] : [])).size,
        },
    { label: 'Online CPU', value: formatCpu(online.length ? resourceTotal(online.map(app => app.cpu)) : null) },
    { label: 'Online memory', value: formatBytes(online.length ? resourceTotal(online.map(app => app.memory)) : null) },
  ];
  const viewStacks = readStacks && (
    <Button size="small" component={RouterLink} to={workspaceHref({ project, stack: null }, '/stacks')}>
      View all stacks
    </Button>
  );

  return (
    <Stack spacing={2} sx={{ minWidth: 0 }}>
      <Breadcrumbs
        heading="Overview"
        links={[{ name: 'Overview' }]}
        action={
          readMetrics ? (
            <Button size="small" component={RouterLink} to={workspaceHref({ project, stack }, '/metrics')}>
              Metrics
            </Button>
          ) : undefined
        }
      />
      {failure && (
        <Alert severity="warning" variant="outlined" action={<Button onClick={retry}>Retry</Button>}>
          {apps ? 'Showing the last available application inventory.' : 'Application inventory is unavailable.'}{' '}
          {failure}
        </Alert>
      )}
      {!readStacks && !readProcesses && (
        <Alert severity="info">Application inventory is unavailable with your current access.</Alert>
      )}
      {readMetrics && local.length > 0 && sample.error && (
        <Alert
          severity="warning"
          variant="outlined"
          action={<Button onClick={() => void sample.refresh()}>Retry</Button>}
        >
          Resource sampling is unavailable. {sample.data ? 'Showing the last samples.' : 'Showing inventory readings.'}{' '}
          {sample.error}
        </Alert>
      )}
      {loading && !failure && !readings && <Typography role="status">Loading application inventory…</Typography>}
      {missingStack && !failure && (
        <Alert severity="warning" variant="outlined" action={viewStacks}>
          The selected stack is missing from this project.
        </Alert>
      )}
      {readings && (readings.length > 0 || !!counts?.totalStacks) && (
        <Box
          component="section"
          aria-label="Workspace summary"
          sx={{
            display: 'grid',
            gridTemplateColumns: { xs: 'repeat(2, minmax(0, 1fr))', sm: 'repeat(4, minmax(0, 1fr))' },
            bgcolor: 'divider', border: 1, borderColor: 'divider', borderRadius: 1.5, gap: '1px', overflow: 'hidden',
          }}
        >
          {summary.map((stat, index) => (
            <Box key={stat.label} sx={{ bgcolor: 'background.paper', px: 1.5, py: 1, overflowWrap: 'anywhere' }}>
              <Typography variant="caption" color="text.secondary" id={`overview-stat-${index}`}>{stat.label}</Typography>
              <Typography component="h2" variant="h6" aria-describedby={`overview-stat-${index}`} sx={{ fontVariantNumeric: 'tabular-nums' }}>
                {stat.value}
              </Typography>
              {stat.note && <Typography variant="caption" color="text.secondary">{stat.note}</Typography>}
            </Box>
          ))}
        </Box>
      )}
      {readings?.length === 0 && (
        <Stack direction="row" sx={{ alignItems: 'center', gap: 1, flexWrap: 'wrap' }}>
          <Typography role="status">{project ? 'No applications in this selection.' : 'No applications on this daemon.'}</Typography>
          {viewStacks}
        </Stack>
      )}
      {!!readings?.length && <ApplicationInventory apps={readings} stack={stack} project={project} />}
      {online.length > 0 && <ResourceBreakdown apps={online} />}
    </Stack>
  );
}
