import { workspaceHref } from 'src/routes/workspace';
import { processWorkspace } from 'src/utils/project-scope';
import { Link as RouterLink } from 'react-router-dom';
import { Box, Button, Stack, Typography } from '@omnitron-dev/prism/ui';
import { Alert } from '@omnitron-dev/prism/components/alert';
import { useAccess } from 'src/auth/access';
import { Breadcrumbs } from 'src/components/page-breadcrumbs';
import { ApplicationInventory } from 'src/components/application-inventory';
import { ResourceBreakdown } from 'src/components/resource-breakdown';
import { useAppEventRefresh } from 'src/hooks/use-app-event-refresh';
import { usePolledResource } from 'src/hooks/use-polled-resource';
import { useStackContext } from 'src/hooks/use-stack-context';
import { daemon, metrics } from 'src/netron/client';
import { useProjectStore } from 'src/stores/project.store';
import { useRealtimeStore } from 'src/stores/realtime.store';
import { shownApps } from 'src/utils/app-address';
import { formatBytes, formatCpu, resourceTotal } from 'src/utils/metric-series';
import { stackApps, stackCounts, stacksInScope } from 'src/utils/stack-inventory';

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
  const intervalMs = connected ? 15_000 : 5_000;
  const processes = usePolledResource(() => daemon.list({ workspaces: true }), { intervalMs, enabled: readProcesses });
  useAppEventRefresh(readProcesses ? processes.refresh : null);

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
      {!!readings?.length && <ApplicationInventory apps={readings} stack={stack} project={project} onInterrupted={retry} />}
      {online.length > 0 && <ResourceBreakdown apps={online} />}
    </Stack>
  );
}
