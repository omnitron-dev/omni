import { ApplicationHealthStatus } from 'src/components/stack-health-status';
import { stackHref } from 'src/routes/workspace';
import { Can, useAccess } from 'src/auth/access';
import { useState, useEffect, useRef } from 'react';
import { useNavigate, Link as RouterLink } from 'react-router-dom';
import Typography from '@mui/material/Typography';
import Stack from '@mui/material/Stack';
import { Alert } from '@omnitron-dev/prism/components/alert';
import { Breadcrumbs } from 'src/components/page-breadcrumbs';
import { ApplicationLink, applicationDestination } from 'src/components/application-link';
import { FilterToolbar, type FilterValues } from '@omnitron-dev/prism/components/admin-filters';
import { Table, type TableColumn } from '@omnitron-dev/prism/components/table';
import Chip from '@mui/material/Chip';
import IconButton from '@mui/material/IconButton';
import Tooltip from '@mui/material/Tooltip';
import Link from '@mui/material/Link';

import { RestartIcon, StopIcon, PlayIcon, RefreshIcon } from 'src/assets/icons';

import { daemon, project as projectRpc } from 'src/netron/client';
import { formatUptime, formatMemoryMb } from 'src/utils/formatters';
import { STATUS_COLORS } from 'src/utils/constants';
import { useStackContext } from 'src/hooks/use-stack-context';
import { useRealtimeStore } from 'src/stores/realtime.store';
import { usePolledResource } from 'src/hooks/use-polled-resource';
import { deploymentsIn, isLocal, qualifiedAppHandle } from 'src/utils/app-address';
import { isRpcTimeout } from 'src/utils/rpc-error';

import { isLostRpcAcknowledgement, type IProjectAppStatus } from '@omnitron-dev/omnitron/dto/services';

// ---------------------------------------------------------------------------
// Apps List Page
// ---------------------------------------------------------------------------

export default function AppsListPage() {
  const navigate = useNavigate();
  const { can } = useAccess();
  const [errors, setErrors] = useState(new Map<string, string>());
  const [filters, setFilters] = useState<FilterValues>({ search: '', status: '' });
  const inFlight = useRef(new Set<string>());
  const [pending, setPending] = useState(new Set<string>());

  // The route is behind ProjectRoute: there is always a project here.
  const { activeProject, activeStack } = useStackContext();
  const destinationFor = (app: IProjectAppStatus) =>
    applicationDestination(app.name, app.handleKey, { project: activeProject!, stack: app.stack }, !isLocal(app), can);

  const wsConnected = useRealtimeStore((s) => s.connected);
  const { data: allApps, loading, error: readError, refresh: fetchApps } = usePolledResource(
    () => projectRpc.getProjectApps({ project: activeProject! }),
    { enabled: Boolean(activeProject), resourceKey: activeProject, intervalMs: wsConnected ? 15_000 : 5_000 },
  );

  // One row per deployment. With a stack selected, that stack's; with all of
  // them, the same app appears once per stack and the Stack column tells the
  // rows apart.
  const apps = deploymentsIn(allApps ?? [], activeStack);
  const visibleApps = apps.filter(
    (app) =>
      `${app.name} ${app.stack}`.toLowerCase().includes(String(filters.search ?? '').toLowerCase()) &&
      (!filters['status'] || app.status === filters['status'])
  );

  // Subscribe to the realtime WS — same pattern as Dashboard. The
  // store's refcount keeps the shared socket alive across page
  // changes; the Apps page no longer has to wait up to 5s for the
  // next poll to surface a crashed/restarted app.
  const lastEvent = useRealtimeStore((s) => s.lastEvent);
  const initializeRealtime = useRealtimeStore((s) => s.initialize);

  useEffect(() => {
    const cleanup = initializeRealtime();
    return cleanup;
  }, [initializeRealtime]);

  // Any app-lifecycle event → refetch immediately so the table
  // reflects the new state without waiting for the next interval.
  useEffect(() => {
    if (lastEvent) fetchApps();
  }, [lastEvent, fetchApps]);

  // The public workspace can differ from the runtime namespace in the handle.
  // Keep failures with their visible deployment, but lock commands by the real handle.
  const errorKey = (app: IProjectAppStatus) => JSON.stringify([activeProject, app.stack, app.handleKey]);
  const actionError = (key: string, message?: string) => {
    setErrors(previous => {
      const next = new Map(previous);
      if (message) next.set(key, message);
      else next.delete(key);
      return next;
    });
  };

  const handleAction = async (app: IProjectAppStatus, action: 'start' | 'stop' | 'restart') => {
    const name = app.handleKey;
    // Guard synchronously as well as disabling the row. Another handle can still proceed.
    if (!qualifiedAppHandle(name) || inFlight.current.has(name)) return;
    const key = errorKey(app);
    inFlight.current.add(name);
    setPending(new Set(inFlight.current));
    actionError(key);
    try {
      if (action === 'stop') {
        const result = await daemon.stopApp({ name });
        if (!result.success) {
          actionError(key, `Failed to stop ${name}: ${result.error ?? 'the daemon reported failure'}`);
          return;
        }
      } else if (action === 'start') {
        await daemon.startApp({ name });
      } else {
        await daemon.restartApp({ name });
      }
      await fetchApps();
    } catch (error) {
      if (isRpcTimeout(error) || isLostRpcAcknowledgement(error)) {
        actionError(key, `Could not confirm ${action} for ${name}. Check the process before retrying.`);
        await fetchApps();
      } else {
        actionError(key, `Failed to ${action} ${name}: ${error instanceof Error ? error.message : 'Unknown error'}`);
      }
    } finally {
      inFlight.current.delete(name);
      setPending(new Set(inFlight.current));
    }
  };

  // Columns are data, so they live outside the JSX. `render` gets the whole
  // row, which is what every cell here needs.
  const columns: TableColumn<IProjectAppStatus>[] = [
    {
      id: 'name',
      label: 'Name',
      rowHeader: true,
      render: (app) => <ApplicationLink name={app.name} destination={destinationFor(app)} />,
    },
    ...(activeStack
      ? []
      : [
          {
            id: 'stack',
            label: 'Stack',
            render: (app: IProjectAppStatus) => isLocal(app) && can('OmnitronProject.listStacks') ? (
              <Link
                component={RouterLink}
                to={stackHref(activeProject!, app.stack)}
                variant="body2"
                underline="hover"
                onClick={(e) => e.stopPropagation()}
              >
                {app.stack}
              </Link>
            ) : isLocal(app) ? app.stack : `${app.stack} · ${app.stackType}`,
          },
        ]),
    {
      id: 'status',
      label: 'Process',
      render: (app) => (
        <Chip label={app.status} size="small" color={STATUS_COLORS[app.status] || 'default'} variant="outlined" />
      ),
    },
    { id: 'health', label: 'Health', render: (app) => <ApplicationHealthStatus status={app.health} /> },
    { id: 'instances', label: 'Instances', align: 'right' },
    {
      id: 'pid',
      label: 'PID',
      align: 'right',
      render: (app) => (
        <Typography variant="body2" sx={{ fontFamily: 'monospace' }}>
          {app.pid ?? '--'}
        </Typography>
      ),
    },
    { id: 'uptime', label: 'Uptime', render: (app) => formatUptime(app.uptime) },
    {
      id: 'cpu',
      label: 'CPU %',
      align: 'right',
      render: (app) => (app.cpu > 0 ? app.cpu.toFixed(1) : '--'),
    },
    {
      id: 'memory',
      label: 'Memory MB',
      align: 'right',
      render: (app) => formatMemoryMb(app.memory),
    },
    {
      id: 'actions',
      label: 'Actions',
      align: 'center',
      render: (app) =>
        !isLocal(app) ? (
          <Tooltip title="Runs on a node — started and stopped with its stack">
            <Typography variant="caption" sx={{ color: 'text.disabled' }}>
              on node
            </Typography>
          </Tooltip>
        ) : !qualifiedAppHandle(app.handleKey) ? 'Handle unavailable' : (
          // The handle, not the bare name: two local stacks running `main`
          // make `main` ambiguous, and the daemon refuses it.
          <Stack direction="row" spacing={0.5} sx={{ justifyContent: 'center' }} onClick={(e) => e.stopPropagation()}>
            {app.status === 'stopped' || app.status === 'crashed' || app.status === 'errored' ? (
              <Can permission="OmnitronDaemon.startApp">
                <Tooltip title="Start">
                  <IconButton
                    size="small"
                    color="success"
                    aria-label={`Start ${app.handleKey}`}
                    disabled={pending.has(app.handleKey)}
                    onClick={() => void handleAction(app, 'start')}
                  >
                    <PlayIcon sx={{ fontSize: 18 }} />
                  </IconButton>
                </Tooltip>
              </Can>
            ) : (
              <>
                <Can permission="OmnitronDaemon.restartApp">
                  <Tooltip title="Restart">
                    <IconButton
                      size="small"
                      color="warning"
                      aria-label={`Restart ${app.handleKey}`}
                      disabled={pending.has(app.handleKey)}
                      onClick={() => void handleAction(app, 'restart')}
                    >
                      <RestartIcon sx={{ fontSize: 18 }} />
                    </IconButton>
                  </Tooltip>
                </Can>
                <Can permission="OmnitronDaemon.stopApp">
                  <Tooltip title="Stop">
                    <IconButton
                      size="small"
                      color="error"
                      aria-label={`Stop ${app.handleKey}`}
                      disabled={pending.has(app.handleKey)}
                      onClick={() => void handleAction(app, 'stop')}
                    >
                      <StopIcon sx={{ fontSize: 18 }} />
                    </IconButton>
                  </Tooltip>
                </Can>
              </>
            )}
          </Stack>
        ),
    },
  ];

  return (
    <Stack spacing={3}>
      <Breadcrumbs
        linkComponent={RouterLink}
        links={[{ name: 'Applications' }]}
        action={
          <IconButton data-console-command="refresh" onClick={fetchApps} title="Refresh">
            <RefreshIcon />
          </IconButton>
        }
      />
      {readError && <Alert severity="error" variant="outlined" sx={{ mb: 2 }}>Application inventory unavailable · {readError}</Alert>}
      {errors.size > 0 && visibleApps.map(app => {
        const key = errorKey(app);
        const message = isLocal(app) && errors.get(key);
        return message ? (
          <Alert key={key} closable severity="error" variant="outlined" sx={{ mb: 2 }} onClose={() => actionError(key)}>
            {message}
          </Alert>
        ) : null;
      })}
      {/*
        prism's Table, not a hand-built one: the header, the hover/selected
        row styling, the empty state and the loading placeholders are the
        design system's, so this page describes its COLUMNS and nothing else.
      */}
      <FilterToolbar
        filters={[
          { key: 'search', type: 'search', label: 'Search applications', placeholder: 'Application or stack…' },
          {
            key: 'status',
            type: 'select',
            label: 'All statuses',
            options: [...new Set(apps.map((app) => app.status))].map((status) => ({ value: status, label: status })),
          },
        ]}
        values={filters}
        onChange={setFilters}
        total={visibleApps.length}
      />
      <Table<IProjectAppStatus>
        scrollLabel="Applications"
        sx={{ minWidth: 800 }}
        columns={columns}
        data={visibleApps}
        rowKey={(app) => `${app.stack}/${app.name}`}
        loading={loading}
        loadingRows={3}
        isRowClickable={app => Boolean(destinationFor(app))}
        onRowClick={app => {
          const destination = destinationFor(app);
          if (destination) void navigate(destination.href);
        }}
        emptyContent={
          <Stack spacing={1} sx={{ alignItems: 'center' }}>
            <Typography variant="body2" sx={{ color: 'text.secondary' }}>
              {apps.length ? 'No applications match these filters.' : 'No applications deployed yet.'}
            </Typography>
            <Typography variant="caption" sx={{ color: 'text.disabled' }}>
              {apps.length ? (
                'Change or reset the filters to see more applications.'
              ) : (
                <>
                  Use <code>omnitron deploy</code> to get started.
                </>
              )}
            </Typography>
          </Stack>
        }
      />
    </Stack>
  );
}
