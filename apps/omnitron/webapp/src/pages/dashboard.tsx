import { useMemo } from 'react';
import { stackHref, workspaceHref } from 'src/routes/workspace';
import { processWorkspace } from 'src/utils/project-scope';
import { Link as RouterLink } from 'react-router-dom';
import { Box, Button, Link, Stack, Typography } from '@omnitron-dev/prism/ui';
import { AlertIcon, AppsIcon, ChipIcon, MetricsIcon, StacksIcon } from 'src/assets/icons';
import { healthLabel } from '@omnitron-dev/omnitron/stack-reading';
import type { IStackInfo } from '@omnitron-dev/omnitron/dto/services';
import { inventoryReading } from './stacks/readings';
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

// Surface a concrete reason even when all processes are online. Missing
// health data alone remains unknown in the table, not a failed check.
function stackFindings(stacks: IStackInfo[]) {
  return stacks.flatMap(item => {
    const { issue, missing, health } = inventoryReading(item);
    const failed = item.apps.find(app => app.health === 'unhealthy' || app.health === 'degraded');
    const offline = item.status === 'running' && item.apps.find(app => app.status !== 'online');
    const reason = issue || missing || (failed && failed.name + ' · ' + healthLabel(failed.health)) ||
      (offline && offline.name + ' · ' + offline.status) ||
      (['unhealthy', 'degraded'].includes(health.status) && health.label) ||
      (['degraded', 'error', 'unknown'].includes(item.status) && 'Stack ' + item.status);
    return reason ? [{ name: item.name, reason }] : [];
  });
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
  const intervalMs = connected ? 15_000 : 5_000;
  const processes = usePolledResource(() => daemon.list({ workspaces: true }), { intervalMs, enabled: readProcesses });
  useAppEventRefresh(readProcesses ? processes.refresh : null);

  const selected = useMemo(() => inventory && stacksInScope(inventory, stack), [inventory, stack]);
  const findings = useMemo(() => selected ? stackFindings(selected) : [], [selected]);
  const missingStack = !!stack && selected?.length === 0;
  const apps = useMemo(() => project
    ? selected && !missingStack
      ? shownApps(project, stack, stackApps(selected), [])
      : null
    : processes.data && shownApps(null, null, null, processes.data),
  [project, stack, selected, missingStack, processes.data]);
  const local = useMemo(() => apps?.filter(app => !app.remote && app.status === 'online') ?? [], [apps]);
  const sample = usePolledResource(() => metrics.getSnapshot(), {
    intervalMs,
    enabled: readMetrics && local.length > 0,
    resourceKey: JSON.stringify(local.map(app => [app.key, app.pid, app.generation])),
  });
  const readings = useMemo(() => apps?.map((app) => {
    const value = !app.remote && app.status === 'online' ? sample.data?.apps?.[app.key] : undefined;
    const row = value ? { ...app, cpu: value.cpu ?? app.cpu, memory: value.memory ?? app.memory } : app;
    return !project && app.workspace === undefined ? { ...row, workspace: processWorkspace(projects, app.key) } : row;
  }), [apps, sample.data, projects, project]);
  const online = useMemo(() => readings?.filter((app) => app.status === 'online') ?? [], [readings]);
  const counts = selected && stackCounts(selected);
  const loading = readStacks ? !inventory && !inventoryError : readProcesses && processes.loading;
  const failure = inventoryError || processes.error;
  const retry = () => {
    if (project && readStacks) void useProjectStore.getState().fetchStacks(project);
    if (readProcesses) void processes.refresh();
  };
  const summary = [
    { label: 'Apps online', icon: AppsIcon, value: readings?.length ? `${online.length}/${readings.length}` : '—' },
    counts
      ? {
          label: 'Stacks running',
          icon: StacksIcon,
          value: `${counts.runningStacks}/${counts.totalStacks}`,
          note: counts.unknownStacks ? `${counts.unknownStacks} unknown` : null,
        }
      : {
          label: 'Known stacks',
          icon: StacksIcon,
          value: new Set(readings?.flatMap(app => app.workspace ? [app.workspace.project + '/' + app.workspace.stack] : [])).size,
        },
    { label: 'Online CPU', icon: MetricsIcon, value: formatCpu(online.length ? resourceTotal(online.map(app => app.cpu)) : null) },
    { label: 'Online memory', icon: ChipIcon, value: formatBytes(online.length ? resourceTotal(online.map(app => app.memory)) : null) },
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
            <Box key={stat.label} sx={{ bgcolor: 'background.paper', px: { xs: 1.5, md: 2 }, py: 1.5, overflowWrap: 'anywhere' }}>
              <Stack direction="row" spacing={0.75} sx={{ alignItems: 'center', color: 'text.secondary' }}>
                <stat.icon aria-hidden sx={{ fontSize: 18, color: 'primary.main' }} />
                <Typography variant="caption" id={`overview-stat-${index}`}>{stat.label}</Typography>
              </Stack>
              <Typography component="h2" variant="h5" aria-describedby={`overview-stat-${index}`} sx={{ mt: 0.5, fontVariantNumeric: 'tabular-nums' }}>
                {stat.value}
              </Typography>
              {stat.note && <Typography variant="caption" color="text.secondary">{stat.note}</Typography>}
            </Box>
          ))}
        </Box>
      )}
      {project && findings.length > 0 && (
        <Box component="section" aria-labelledby="stack-findings" sx={{
          bgcolor: 'background.paper', border: 1, borderColor: 'divider', borderRadius: 1.5, px: 1.5, py: 1,
        }}>
          <Stack direction="row" sx={{ alignItems: 'center', columnGap: 1, flexWrap: 'wrap' }}>
            <AlertIcon aria-hidden sx={{ fontSize: 18, color: 'warning.main' }} />
            <Typography variant="subtitle2" component="h2" id="stack-findings" sx={{ marginInlineEnd: 'auto' }}>
              {failure ? 'Last known stack issues' : 'Stack issues'} ({findings.length})
            </Typography>
            {findings.length > 3 && viewStacks}
          </Stack>
          <Box component="ul" sx={{ m: 0, p: 0, listStyle: 'none' }}>
            {findings.slice(0, 3).map(({ name, reason }) => (
              <Box component="li" key={name} sx={{
                display: 'flex', alignItems: 'baseline', flexWrap: 'wrap', columnGap: 1.5, py: 0.5,
                overflowWrap: 'anywhere', '& + &': { borderTop: 1, borderColor: 'divider' },
              }}>
                <Link component={RouterLink} to={stackHref(project, name)} variant="subtitle2" underline="hover"
                  sx={{ display: 'inline-flex', alignItems: 'center', minHeight: 32, minWidth: 32, maxWidth: '100%' }}
                  aria-label={'Inspect stack ' + name}>{name}</Link>
                <Typography variant="body2" sx={{ flex: '1 1 14rem', minWidth: 0, display: '-webkit-box',
                  WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden' }}>{reason}</Typography>
              </Box>
            ))}
          </Box>
        </Box>
      )}
      {readings?.length === 0 && (
        <Stack direction="row" sx={{ alignItems: 'center', gap: 1, flexWrap: 'wrap' }}>
          <Typography role="status">{project ? 'No applications in this selection.' : 'No applications on this daemon.'}</Typography>
          {findings.length <= 3 && viewStacks}
        </Stack>
      )}
      {!!readings?.length && <ApplicationInventory apps={readings} stack={stack} project={project} onInterrupted={retry} />}
      {online.length > 0 && <ResourceBreakdown apps={online} />}
    </Stack>
  );
}
