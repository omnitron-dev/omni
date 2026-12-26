import { useLayoutEffect, useRef, useState } from 'react';
import { useParams, Link as RouterLink, Navigate, useSearchParams } from 'react-router-dom';
import { Box, Button, Chip, Grid, IconButton, LinearProgress, Stack, Typography } from '@omnitron-dev/prism/ui';
import { DashboardBlock } from '@omnitron-dev/prism/blocks';
import { Alert } from '@omnitron-dev/prism/components/alert';
import { Skeleton } from '@omnitron-dev/prism/components/skeleton';
import { Tabs, TabPanel } from '@omnitron-dev/prism/components/tabs';
import { Table, type TableColumn } from '@omnitron-dev/prism/components/table';
import type { ProcessInfoDto, SubProcessInfoDto, AppDiagnosticsDto } from '@omnitron-dev/omnitron/dto/services';
import { RestartIcon, StopIcon, PlayIcon, RefreshIcon } from 'src/assets/icons';
import { Can, useAccess } from 'src/auth/access';
import { AppHealth } from 'src/components/app-health';
import { Breadcrumbs } from 'src/components/page-breadcrumbs';
import { usePolledResource } from 'src/hooks/use-polled-resource';
import { daemon } from 'src/netron/client';
import { appHref, useWorkspace, workspaceHref } from 'src/routes/workspace';
import { useProjectStore } from 'src/stores/project.store';
import { measuredProcess, qualifiedAppHandle } from 'src/utils/app-address';
import { statusColor } from 'src/utils/constants';
import { formatUptime } from 'src/utils/formatters';
import { formatBytes, formatCpu } from 'src/utils/metric-series';
import { ApplicationLogs } from './logs';
import { ApplicationMetrics, ApplicationStats } from './metrics';

function OverviewTab({ app, diagnostics }: { app: ProcessInfoDto; diagnostics: AppDiagnosticsDto | null }) {
  const measured = measuredProcess(app, diagnostics);
  const memory = diagnostics?.memory;
  const heap = memory && memory.heapTotal > 0 ? Math.round(memory.heapUsed / memory.heapTotal * 100) : null;
  const exit = diagnostics?.lastExit;
  const services = diagnostics?.children?.filter(child => child.serviceName) ?? [];
  const columns: TableColumn<SubProcessInfoDto>[] = [
    { id: 'name', label: 'Process', rowHeader: true },
    { id: 'status', label: 'Status', render: proc =>
      <Chip label={proc.status} size="small" color={statusColor(proc.status)} variant="outlined" /> },
    { id: 'type', label: 'Type' },
    { id: 'instances', label: 'Instances', align: 'right', render: proc =>
      proc.declaredInstances ? `${proc.instances}/${proc.declaredInstances}` : proc.instances ?? '—' },
    { id: 'pid', label: 'PID', align: 'right', render: proc => proc.pid ?? '—' },
    { id: 'uptime', label: 'Uptime', render: proc => formatUptime(proc.uptime) },
    { id: 'cpu', label: 'CPU', align: 'right', render: proc => formatCpu(proc.cpu) },
    { id: 'memory', label: 'Memory', align: 'right', render: proc => formatBytes(proc.memory) },
    { id: 'restarts', label: 'Restarts', align: 'right', render: proc => proc.restarts ?? '—' },
  ];
  const heading = { header: { headingComponent: 'h2' as const } };

  return <>
    {exit && <Alert variant="outlined" severity={exit.expected ? 'info' : 'error'}>
      {exit.expected ? 'Process stopped' : 'Unexpected exit'} · {new Date(exit.atIso).toLocaleString()}
      {exit.signal && ` · ${exit.signal}`}{exit.code !== null && ` · exit code ${exit.code}`}
    </Alert>}
    <ApplicationStats stats={[
      { label: 'CPU', value: formatCpu(app.cpu) },
      { label: 'Memory', value: formatBytes(app.memory) },
      { label: 'Uptime', value: formatUptime(app.uptime) },
      { label: 'Restarts', value: app.restarts >= 0 ? app.restarts : '—' },
      { label: 'Instances', value: app.instances },
    ]} />
    {memory && heap !== null && (
      <Stack spacing={0.75}>
        <Typography variant="body2">
          Heap{measured && ` of ${measured.name}`} · {formatBytes(memory.heapUsed)} / {formatBytes(memory.heapTotal)} · {heap}%
        </Typography>
        <LinearProgress variant="determinate" value={heap} aria-label="Heap usage" />
        <Typography variant="caption" color="text.secondary">
          RSS {formatBytes(memory.rss)} · External {formatBytes(memory.external)}
        </Typography>
      </Stack>
    )}
    {!!app.processes?.length && (
      <Box component="section" aria-label="Process topology">
        <Typography component="h2" variant="subtitle1" sx={{ mb: 1 }}>Processes</Typography>
        <Table columns={columns} data={app.processes} rowKey="name" dense scrollLabel="Process topology"
          aria-label="Processes" sx={{ '& td, & th': { whiteSpace: 'nowrap', fontVariantNumeric: 'tabular-nums' } }} />
      </Box>
    )}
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
            {measured && memory && <InfoRow label={`RSS of ${measured.name}`} value={formatBytes(memory.rss)} />}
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
  const { snapshot } = useAccess();
  if (routeProject && (!project || !stack || name.includes('/'))) {
    return <Alert severity="warning">Invalid project application address.</Alert>;
  }
  return <AppDetail key={JSON.stringify([project, stack, name, snapshot?.userId])} name={name} project={project} stack={stack} />;
}

function AppDetail({ name, project, stack }: { name: string; project: string | null; stack: string | null }) {
  const { can } = useAccess();
  const [error, setError] = useState<string | null>(null);
  const [actionLoading, setActionLoading] = useState(false);
  const [params, setParams] = useSearchParams();
  const selectedTab = params.get('tab');
  const setTab = (value: string) => {
    const next = new URLSearchParams(params);
    if (value === 'overview') next.delete('tab');
    else next.set('tab', value);
    setParams(next);
  };
  const root = useRef<HTMLDivElement>(null);
  const focusLogs = useRef(false);
  const [healthRefresh, setHealthRefresh] = useState(0);
  const inventory = useProjectStore(s => project && can('OmnitronProject.listStacks') ? s.stacksByProject[project] : undefined);
  const observed = inventory?.find(item => item.name === stack);
  const deployment = observed?.apps.find(item => item.name === name);
  const exact = observed?.type === 'local' && qualifiedAppHandle(deployment?.handleKey) ? deployment.handleKey : null;
  const process = usePolledResource(async () => {
    if (project && stack) {
      if (inventory && !exact) throw new Error('This application is absent from the local stack inventory.');
      // The inventory also addresses older controllers by the qualified handle they supplied.
      const info = exact ? await daemon.getApp({ name: exact, exact: true }) : await daemon.getApp({ project, stack, app: name });
      const ownerMatches = info.workspace?.project === project && info.workspace.stack === stack;
      const handleMatches = qualifiedAppHandle(info.name) && (exact ? info.name === exact : info.name.split('/')[2] === name);
      if (!handleMatches || (!exact || info.workspace !== undefined) && !ownerMatches)
        throw new Error('The controller could not confirm this application in the requested workspace.');
      return info;
    }
    const info = await daemon.getApp({ name, exact: true });
    if (info.name !== name) throw new Error('The controller did not return this exact process handle.');
    return info;
  }, { intervalMs: 5_000, resourceKey: JSON.stringify([project, stack, name, Boolean(inventory), exact]) });
  const app = process.error ? null : process.data;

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
  const handleAction = async (action: 'start' | 'stop' | 'restart') => {
    if (!qualifiedAppHandle(daemonName)) return;
    setActionLoading(true);
    setError(null);
    try {
      if (action === 'start') await daemon.startApp({ name: daemonName });
      else if (action === 'stop') {
        const result = await daemon.stopApp({ name: daemonName });
        if (!result.success) {
          setError(`Failed to stop "${name}": ${result.error ?? 'the daemon reported failure'}`);
          return;
        }
      } else await daemon.restartApp({ name: daemonName });
      await refresh();
    } catch (err) {
      setError(`Could not confirm ${action} for "${name}". Check the process before retrying. ${err instanceof Error ? err.message : ''}`);
    } finally {
      setActionLoading(false);
    }
  };

  const isStopped = app?.status === 'stopped' || app?.status === 'crashed' || app?.status === 'errored';
  return (
    <Stack ref={root} spacing={2} sx={{ minWidth: 0 }}>
      <Breadcrumbs
        linkComponent={RouterLink}
        links={[
          ...(project ? [{ name: 'Applications', ...(can('OmnitronProject.getProjectApps') && { href: workspaceHref({ project, stack }, '/apps') }) }] : []),
          { name: name.split('/').at(-1) ?? name },
        ]}
        action={app && (
          <Stack direction="row" spacing={1} useFlexGap sx={{ alignItems: 'center' }}>
            <Chip label={app.status} color={statusColor(app.status)} variant="outlined" size="small" />
            {!qualifiedAppHandle(daemonName) ? null : isStopped ? (
              <Can permission="OmnitronDaemon.startApp">
                <Button variant="outlined" color="success" size="small" startIcon={<PlayIcon />} disabled={actionLoading}
                  onClick={() => handleAction('start')}>Start</Button>
              </Can>
            ) : (
              <>
                <Can permission="OmnitronDaemon.restartApp">
                  <Button variant="outlined" color="warning" size="small" startIcon={<RestartIcon />} disabled={actionLoading}
                    onClick={() => handleAction('restart')}>Restart</Button>
                </Can>
                <Can permission="OmnitronDaemon.stopApp">
                  <Button variant="outlined" color="error" size="small" startIcon={<StopIcon />} disabled={actionLoading}
                    onClick={() => handleAction('stop')}>Stop</Button>
                </Can>
              </>
            )}
            {tab === 'overview' && <IconButton data-console-command="refresh" onClick={refresh} size="small" aria-label="Refresh application">
              <RefreshIcon />
            </IconButton>}
          </Stack>
        )}
      />
      {app && !project && <Alert severity="info" variant="outlined">
        {app.workspace === null ? 'This controller process has no registered local stack.' : 'This controller does not report a project for this handle.'}
      </Alert>}
      {error && <Alert closable severity="error" variant="outlined" onClose={() => setError(null)}>{error}</Alert>}
      {process.loading ? <Skeleton height={180} variant="rounded" /> : !app ? (
        <Alert severity="warning" variant="outlined" action={
          <Button data-console-command="refresh" onClick={() => void process.refresh()}>Retry</Button>
        }>{process.error ?? 'Application unavailable.'}</Alert>
      ) : (
        <Tabs value={tab} onChange={setTab} aria-label="Application details" keepMounted
          sx={{ '& .MuiTab-root': { minWidth: 0, px: { xs: 1.25, sm: 2 } } }}>
          <TabPanel value="overview" label="Overview">
            {tab === 'overview' && <Stack spacing={2}>
              {!isStopped && <Can permission="OmnitronDaemon.getHealth">
                <AppHealth key={launch} appName={app.name} generation={app.generation} refreshToken={healthRefresh}
                  onLogs={canReadLogs ? () => { focusLogs.current = true; setTab('logs'); } : undefined} />
              </Can>}
              {inspect && !diag.loading && !diag.data && <Alert variant="outlined" severity="warning" action={
                <Button onClick={() => void diag.refresh()}>Retry</Button>
              }>Diagnostics unavailable. {diag.error ?? 'The reply did not match the current process.'}</Alert>}
              {inspect && diag.data && diag.error && <Alert severity="warning" variant="outlined">
                Diagnostics refresh failed. Showing the last inspection. {diag.error}
              </Alert>}
              <OverviewTab app={app} diagnostics={inspect ? diag.data : null} />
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
