import { useLayoutEffect, useRef, useState } from 'react';
import { useParams, Link as RouterLink, Navigate, useLocation, useSearchParams } from 'react-router-dom';
import { Box, Button, Chip, Grid, IconButton, LinearProgress, Stack, Typography } from '@omnitron-dev/prism/ui';
import { ArrowLeftIcon } from '@omnitron-dev/prism/icons';
import { DashboardBlock } from '@omnitron-dev/prism/blocks';
import { Alert } from '@omnitron-dev/prism/components/alert';
import { Skeleton } from '@omnitron-dev/prism/components/skeleton';
import { Tabs, TabPanel } from '@omnitron-dev/prism/components/tabs';
import type { ProcessInfoDto, AppDiagnosticsDto } from '@omnitron-dev/omnitron/dto/services';
import { RefreshIcon } from 'src/assets/icons';
import { Can, useAccess } from 'src/auth/access';
import { useApplicationTrail } from 'src/components/application-trail';
import { AppHealth } from 'src/components/app-health';
import { WatchDetails } from 'src/components/application-watch';
import { Breadcrumbs } from 'src/components/page-breadcrumbs';
import { usePolledResource } from 'src/hooks/use-polled-resource';
import { daemon } from 'src/netron/client';
import { appHref, useWorkspace, workspaceHref } from 'src/routes/workspace';
import { beginLocalAppRead, useProjectStore } from 'src/stores/project.store';
import { measuredProcess, qualifiedAppHandle } from 'src/utils/app-address';
import { statusColor } from 'src/utils/constants';
import { formatBytes } from 'src/utils/metric-series';
import { cpu, memory, restarts, running, uptime } from 'src/utils/process-readings';
import { ApplicationLogs } from './logs';
import { ApplicationMetrics } from './metrics';
import { ProcessTopology, WorkerPools } from './process-topology';
import { commands, useApplicationCommands } from 'src/hooks/use-application-commands';

function OverviewTab({ app, diagnostics, onLogs }: {
  app: ProcessInfoDto;
  diagnostics: AppDiagnosticsDto | null;
  onLogs?: () => void;
}) {
  const measured = measuredProcess(app, diagnostics);
  const sample = running(app) ? diagnostics?.memory : null;
  const heap = sample && sample.heapTotal > 0 && sample.heapUsed >= 0 && sample.heapUsed <= sample.heapTotal
    ? Math.round(sample.heapUsed / sample.heapTotal * 100) : null;
  const exit = diagnostics?.lastExit;
  const services = diagnostics?.children?.filter(child => child.serviceName) ?? [];
  const stats = [
    ['CPU', cpu(app)], ['Memory', memory(app)], ['Uptime', uptime(app)],
    ['Restarts', restarts(app)], ['Instances', app.instances ?? '—'],
  ] as const;
  const heading = { header: { headingComponent: 'h2' as const } };

  return <>
    {exit && <Alert variant="outlined" severity={exit.expected ? 'info' : 'error'}
      action={onLogs && <Button onClick={onLogs}>View logs</Button>}>
      {exit.expected ? 'Process stopped' : 'Unexpected exit'} · {new Date(exit.atIso).toLocaleString()}
      {exit.signal && ` · ${exit.signal}`}{exit.code !== null && ` · exit code ${exit.code}`}
    </Alert>}
    <Box component="dl" aria-label="Application readings" sx={{
      display: 'grid', gridTemplateColumns: { xs: 'repeat(2, minmax(0, 1fr))', sm: 'repeat(5, minmax(0, 1fr))' },
      gap: 1, m: 0, px: 1.5, py: 1, borderRadius: 1, bgcolor: 'action.hover',
    }}>
      {stats.map(([label, value]) => <Box key={label}>
        <Typography component="dt" variant="caption" color="text.secondary">{label}</Typography>
        <Typography component="dd" variant="subtitle1" sx={{ m: 0, overflowWrap: 'anywhere', fontVariantNumeric: 'tabular-nums' }}>
          {value}
        </Typography>
      </Box>)}
    </Box>
    {sample && heap !== null && (
      <Stack spacing={0.75}>
        <Typography variant="body2">
          Heap{measured && ` of ${measured.name}`} · {formatBytes(sample.heapUsed)} / {formatBytes(sample.heapTotal)} · {heap}%
        </Typography>
        <LinearProgress variant="determinate" value={heap} aria-label="Heap usage" />
        <Typography variant="caption" color="text.secondary">
          RSS {formatBytes(sample.rss)} · External {formatBytes(sample.external)}
        </Typography>
      </Stack>
    )}
    <ProcessTopology app={app} />
    {!!diagnostics?.pools?.length && <WorkerPools pools={diagnostics.pools} />}
    <Grid container spacing={2}>
      <Grid size={{ xs: 12, md: services.length ? 6 : 12 }}>
        <DashboardBlock title="Runtime" variant="outlined" size="small" slotProps={heading}>
          <Box component="dl" sx={{ m: 0, display: 'grid', gridTemplateColumns: 'auto minmax(0, 1fr)', gap: 1 }}>
            <InfoRow label="Runtime handle" value={app.name} />
            <InfoRow label="Mode" value={app.mode} />
            <InfoRow label="PID" value={app.pid ?? '—'} />
            <InfoRow label="Port" value={app.port ?? '—'} />
            <InfoRow label="Critical" value={app.critical ? 'Yes' : 'No'} />
            {app.generation && <InfoRow label="Generation" value={app.generation} />}
            {measured && sample && <InfoRow label={`RSS of ${measured.name}`} value={formatBytes(sample.rss)} />}
          </Box>
        </DashboardBlock>
      </Grid>
      {services.length > 0 && <Grid size={{ xs: 12, md: 6 }}>
        <DashboardBlock title="Exposed services" variant="outlined" size="small" slotProps={heading}>
          <Stack spacing={1.5}>
            {services.map(child => <Box key={child.name} sx={{ overflowWrap: 'anywhere' }}>
              <Typography variant="body2" sx={{ fontWeight: 600 }}>
                {child.serviceName}{child.serviceVersion && ` · ${child.serviceVersion}`}
              </Typography>
              <Typography variant="caption" color="text.secondary">{child.name}{child.pid && ` · PID ${child.pid}`}</Typography>
            </Box>)}
          </Stack>
        </DashboardBlock>
      </Grid>}
    </Grid>
  </>;
}

function InfoRow({ label, value }: { label: string; value: string | number }) {
  return <>
    <Typography component="dt" variant="body2" color="text.secondary">{label}</Typography>
    <Typography component="dd" variant="body2" sx={{ m: 0, overflowWrap: 'anywhere', fontFamily: 'monospace' }}>{value}</Typography>
  </>;
}

export default function AppDetailPage() {
  const { name = '', project: routeProject } = useParams();
  const { project, stack } = useWorkspace();
  const { can, snapshot } = useAccess();
  if (!can('OmnitronDaemon.getApp')) return <Alert severity="info">Application details are unavailable with your current access.</Alert>;
  if (routeProject && (!project || !stack || name.includes('/'))) {
    return <Alert severity="warning">Invalid project application address.</Alert>;
  }
  return <AppDetail key={JSON.stringify([project, stack, name, snapshot?.userId])} name={name} project={project} stack={stack} />;
}

function AppDetail({ name, project, stack }: { name: string; project: string | null; stack: string | null }) {
  const { can } = useAccess();
  const [params, setParams] = useSearchParams();
  const { visit } = useApplicationTrail();
  const location = useLocation();
  const source = visit && location.state?.inventory === visit.entry && visit.target === location.pathname ? visit : null;
  const selectedHandle = source && qualifiedAppHandle(source.handle) ? source.handle : null;
  const selectedTab = params.get('tab');
  const setTab = (value: string) => {
    const next = new URLSearchParams(params);
    if (value === 'overview') next.delete('tab');
    else next.set('tab', value);
    setParams(next, { state: source && { inventory: source.entry } });
  };
  const root = useRef<HTMLDivElement>(null);
  const focusLogs = useRef(false);
  const [healthRefresh, setHealthRefresh] = useState(0);
  const inventory = useProjectStore(s => project && can('OmnitronProject.listStacks') ? s.stacksByProject[project] : undefined);
  const observed = inventory?.find(item => item.name === stack);
  const deployment = observed?.apps.find(item => item.name === name);
  const exact = observed?.type === 'local' && qualifiedAppHandle(deployment?.handleKey) ? deployment.handleKey : null;
  const process = usePolledResource(async () => {
    const observe = beginLocalAppRead();
    if (project && stack) {
      if (inventory && !exact) throw new Error('This application is absent from the local stack inventory.');
      const changed = 'The deployment changed since you opened it. Return to the inventory to select it again.';
      if (exact && selectedHandle && exact !== selectedHandle) throw new Error(changed);
      // The inventory also addresses older controllers by the qualified handle they supplied.
      const info = exact ? await daemon.getApp({ name: exact, exact: true }) : await daemon.getApp({ project, stack, app: name });
      if (selectedHandle && info.name !== selectedHandle) throw new Error(changed);
      const ownerMatches = info.workspace?.project === project && info.workspace.stack === stack;
      const handleMatches = qualifiedAppHandle(info.name) && (exact ? info.name === exact : info.name.split('/')[2] === name);
      if (!handleMatches || (!exact || info.workspace !== undefined) && !ownerMatches)
        throw new Error('The controller could not confirm this application in the requested workspace.');
      observe?.(info.name, info);
      return info;
    }
    const info = await daemon.getApp({ name, exact: true });
    if (info.name !== name) throw new Error('The controller did not return this exact process handle.');
    observe?.(info.name, info);
    return info;
  }, { intervalMs: 5_000, resourceKey: JSON.stringify([project, stack, name, Boolean(inventory), exact, selectedHandle]) });
  const app = process.error !== null ? null : process.data;
  const lifecycle = useApplicationCommands(project, process.refresh, !app);
  const target = app && { key: app.name, generation: app.generation, status: app.status, remote: false, stack };
  const error = target && lifecycle.error(target);

  const canReadLogs = can('OmnitronLogs.streamLogs');
  const canReadMetrics = can('OmnitronDaemon.getMetrics');
  const tab = selectedTab === 'logs' && canReadLogs ? 'logs'
    : selectedTab === 'metrics' && canReadMetrics ? 'metrics' : 'overview';
  useLayoutEffect(() => {
    if (!focusLogs.current) return;
    focusLogs.current = false;
    root.current?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')?.focus();
  }, [tab]);

  const daemonName = app?.name;
  const launch = JSON.stringify([daemonName, app?.generation, app?.pid, app?.status]);
  const inspect = !!app && tab === 'overview' && can('OmnitronDaemon.inspect');
  const diag = usePolledResource(async () => {
    const result = await daemon.inspect({ name: daemonName! });
    if (!app || result.name !== daemonName || result.pid !== app.pid || result.status !== app.status) return null;
    return result;
  }, { intervalMs: 5_000, enabled: inspect, resourceKey: inspect ? launch : null });

  if (!project && app?.workspace) {
    const href = appHref(app.workspace.project, app.workspace.stack, app.name.split('/').at(-1)!);
    return <Navigate replace to={tab === 'overview' ? href : href + '?tab=' + tab} />;
  }

  const refresh = () => {
    if (inspect) void diag.refresh();
    setHealthRefresh(value => value + 1);
    return process.refresh();
  };
  const openLogs = canReadLogs ? () => { focusLogs.current = true; setTab('logs'); } : undefined;
  const isStopped = app?.status === 'stopped' || app?.status === 'crashed' || app?.status === 'errored';
  return (
    <Stack ref={root} spacing={2} sx={{ minWidth: 0 }}>
      <Breadcrumbs
        linkComponent={RouterLink}
        links={[
          ...(project ? [{ name: 'Applications', ...(can('OmnitronProject.getProjectApps') && { href: workspaceHref({ project, stack }, '/apps') }) }] : []),
          { name: name.split('/').at(-1) ?? name },
        ]}
        action={app && target && (
          <Stack direction="row" spacing={1} useFlexGap sx={{ alignItems: 'center' }}>
            <Chip label={app.status} color={statusColor(app.status)} variant="outlined" size="small" />
            {lifecycle.allowed(target).map(command => {
              const { Icon, color, label } = commands[command];
              return <Button key={command} variant="outlined" color={color} size="small" startIcon={<Icon />}
                disabled={lifecycle.busy(target)} onClick={() => void lifecycle.run(target, command)}>{label}</Button>;
            })}
            {tab === 'overview' && <IconButton data-console-command="refresh" onClick={refresh} size="small" aria-label="Refresh application">
              <RefreshIcon />
            </IconButton>}
          </Stack>
        )}
      />
      {(source || (app && tab !== 'overview')) && <Stack direction="row" useFlexGap
        sx={{ alignItems: 'center', gap: 1, flexWrap: 'wrap' }}>
        {source && <Button component={RouterLink} to={source.origin} state={{ inventory: source.entry }}
          size="small" startIcon={<ArrowLeftIcon />} sx={{ minHeight: 36 }}>
          Back to {source.deployments ? 'Applications' : 'Overview'}
        </Button>}
        {app && tab !== 'overview' && <Typography variant="caption" color="text.secondary"
          sx={{ fontFamily: 'monospace', overflowWrap: 'anywhere' }}>{app.name}</Typography>}
      </Stack>}
      {app && !project && <Alert severity="info" variant="outlined">
        {app.workspace === null ? 'This controller process has no registered local stack.' : 'This controller does not report a project for this handle.'}
      </Alert>}
      {target && error && <Alert closable={!lifecycle.busy(target)} severity="error" variant="outlined" sx={{ overflowWrap: 'anywhere' }}
        onClose={() => lifecycle.dismiss(target)}>{error}</Alert>}
      {process.loading ? <Skeleton height={180} variant="rounded" /> : !app ? (
        <Alert severity="warning" variant="outlined" action={
          <Button data-console-command="refresh" onClick={() => void process.refresh()}>Retry</Button>
        }>{process.error ?? 'Application unavailable.'}</Alert>
      ) : (
        <Tabs value={tab} onChange={setTab} aria-label="Application details" keepMounted
          sx={{ '& .MuiTab-root': { minWidth: 0, px: { xs: 1.25, sm: 2 } } }}>
          <TabPanel value="overview" label="Overview">
            {tab === 'overview' && <Stack spacing={2}>
              <WatchDetails key={app.name} app={app} />
              {!isStopped && <Can permission="OmnitronDaemon.getHealth">
                <AppHealth key={launch} appName={app.name} generation={app.generation} refreshToken={healthRefresh}
                  onLogs={openLogs} />
              </Can>}
              {inspect && !diag.loading && !diag.data && <Alert variant="outlined" severity="warning" action={
                <Button onClick={() => void diag.refresh()}>Retry</Button>
              }>Diagnostics unavailable. {diag.error ?? 'The reply did not match the current process.'}</Alert>}
              {inspect && diag.data && diag.error && <Alert severity="warning" variant="outlined">
                Diagnostics refresh failed. Showing the last inspection. {diag.error}
              </Alert>}
              <OverviewTab key={launch} app={app} diagnostics={inspect ? diag.data : null} onLogs={isStopped ? openLogs : undefined} />
            </Stack>}
          </TabPanel>
          {canReadLogs && <TabPanel value="logs" label="Logs">
            <ApplicationLogs key={app.name} appName={app.name} active={tab === 'logs'} />
          </TabPanel>}
          {canReadMetrics && <TabPanel value="metrics" label="Metrics">
            <ApplicationMetrics key={launch} appName={app.name} active={tab === 'metrics'} />
          </TabPanel>}
        </Tabs>
      )}
    </Stack>
  );
}
