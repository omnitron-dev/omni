import { useEffect, useRef, useState } from 'react';
import { Link as RouterLink } from 'react-router-dom';
import { Button, IconButton, Stack, Tooltip, Typography } from '@omnitron-dev/prism/ui';
import { Alert } from '@omnitron-dev/prism/components/alert';
import { EmptyContent } from '@omnitron-dev/prism/components/empty-content';
import { Skeleton } from '@omnitron-dev/prism/components/skeleton';
import { isLostRpcAcknowledgement } from '@omnitron-dev/omnitron/dto/services';
import { useAccess } from 'src/auth/access';
import { RestartIcon, StopIcon, PlayIcon, RefreshIcon } from 'src/assets/icons';
import { ApplicationInventory } from 'src/components/application-inventory';
import { Breadcrumbs } from 'src/components/page-breadcrumbs';
import { useAppEventRefresh } from 'src/hooks/use-app-event-refresh';
import { usePolledResource } from 'src/hooks/use-polled-resource';
import { daemon, project as projectRpc } from 'src/netron/client';
import { useWorkspace, workspaceHref } from 'src/routes/workspace';
import { useRealtimeStore } from 'src/stores/realtime.store';
import { qualifiedAppHandle, shownApps, type ShownApp } from 'src/utils/app-address';
import { isRpcTimeout } from 'src/utils/rpc-error';

const commands = {
  start: { permission: 'OmnitronDaemon.startApp', label: 'Start', color: 'success', Icon: PlayIcon },
  restart: { permission: 'OmnitronDaemon.restartApp', label: 'Restart', color: 'warning', Icon: RestartIcon },
  stop: { permission: 'OmnitronDaemon.stopApp', label: 'Stop', color: 'error', Icon: StopIcon },
} as const;
type Action = keyof typeof commands;

function available(app: ShownApp): Action[] {
  if (app.remote || !qualifiedAppHandle(app.key)) return [];
  if (app.status === 'stopped' || app.status === 'crashed' || app.status === 'errored') return ['start'];
  return app.status === 'online' || app.status === 'degraded' ? ['restart', 'stop'] : [];
}

export default function AppsListPage() {
  const { project, stack } = useWorkspace();
  const { can, snapshot } = useAccess();
  if (!project || !can('OmnitronProject.getProjectApps')) {
    return <Alert severity="info">Application inventory is unavailable with your current access.</Alert>;
  }
  return <ProjectApplications key={snapshot?.userId} project={project} stack={stack} />;
}

function ProjectApplications({ project, stack }: { project: string; stack: string | null }) {
  const { can } = useAccess();
  const [errors, setErrors] = useState(new Map<string, string>());
  const inFlight = useRef(new Set<string>());
  const [pending, setPending] = useState(new Set<string>());
  const wsConnected = useRealtimeStore(state => state.connected);
  const { data, loading, error, refresh } = usePolledResource(
    () => projectRpc.getProjectApps({ project }),
    { resourceKey: project, intervalMs: wsConnected ? 15_000 : 5_000 },
  );
  const apps = shownApps(project, stack, data, []);
  const failed = error !== null;

  const initialize = useRealtimeStore(state => state.initialize);
  useEffect(initialize, [initialize]);
  useAppEventRefresh(refresh);

  // Notices follow the public deployment, locks follow the underlying runtime.
  const noticeKey = (app: ShownApp) => JSON.stringify([project, app.stack, app.key]);
  const actionError = (key: string, message?: string) => {
    setErrors(previous => {
      const next = new Map(previous);
      if (message) next.set(key, message);
      else next.delete(key);
      return next;
    });
  };

  const handleAction = async (app: ShownApp, action: Action) => {
    const name = app.key;
    if (failed || !available(app).includes(action) || !can(commands[action].permission) || inFlight.current.has(name)) return;
    const key = noticeKey(app);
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
      await refresh();
    } catch (reason) {
      if (isRpcTimeout(reason) || isLostRpcAcknowledgement(reason)) {
        actionError(key, `Could not confirm ${action} for ${name}. Check the process before retrying.`);
        await refresh();
      } else {
        actionError(key, `Failed to ${action} ${name}: ${reason instanceof Error ? reason.message : 'Unknown error'}`);
      }
    } finally {
      inFlight.current.delete(name);
      setPending(new Set(inFlight.current));
    }
  };

  const controls = (app: ShownApp) => {
    if (app.remote) return <Typography variant="caption" color="text.secondary">Managed by stack</Typography>;
    if (!qualifiedAppHandle(app.key)) return <Typography variant="caption">Handle unavailable</Typography>;
    const allowed = available(app).filter(action => can(commands[action].permission));
    if (!allowed.length) return null;
    const busy = pending.has(app.key);
    return <Stack direction="row" aria-busy={busy} onClick={event => event.stopPropagation()}
      sx={{ flexWrap: 'wrap', gap: 0.5 }}>
      {allowed.map(action => {
        const { label, Icon, color } = commands[action];
        return <Tooltip key={action} title={label}>
          <span>
            <IconButton color={color} aria-label={`${label} ${app.key}`} disabled={busy || failed}
              onClick={() => void handleAction(app, action)} sx={{ width: 40, height: 40 }}>
              <Icon sx={{ fontSize: 19 }} />
            </IconButton>
          </span>
        </Tooltip>;
      })}
    </Stack>;
  };
  const hasCommands = apps?.some(app => available(app).some(action => can(commands[action].permission)));

  return <Stack spacing={2} sx={{ minWidth: 0 }}>
    <Breadcrumbs links={[{ name: 'Applications' }]} action={
      <IconButton data-console-command="refresh" onClick={() => void refresh()} aria-label="Refresh applications" title="Refresh">
        <RefreshIcon />
      </IconButton>
    } />
    {failed && <Alert severity={data ? 'warning' : 'error'} variant="outlined" sx={{ overflowWrap: 'anywhere' }}
      action={<Button onClick={() => void refresh()}>Retry</Button>}>
      {data ? 'Showing the last application inventory. Refresh before issuing commands.' : 'Application inventory unavailable.'}
      {' '}{error}
    </Alert>}
    {loading && <Stack role="status" aria-busy spacing={1}>
      <Typography variant="body2">Loading application inventory…</Typography>
      {[1, 2, 3].map(row => <Skeleton key={row} variant="rounded" height={60} />)}
    </Stack>}
    {apps?.map(app => {
      const key = noticeKey(app);
      const message = !app.remote && errors.get(key);
      return message ? <Alert key={key} closable severity="error" variant="outlined" sx={{ overflowWrap: 'anywhere' }}
        onClose={() => actionError(key)}>{message}</Alert> : null;
    })}
    {apps && apps.length > 0 && <ApplicationInventory key={JSON.stringify([project, stack])} deployments
      apps={apps} project={project} stack={stack} actions={hasCommands ? controls : undefined} />}
    {!failed && apps?.length === 0 && <EmptyContent compact
      title={stack ? 'No applications reported for this stack' : 'No applications reported'}
      action={stack ? <Button component={RouterLink} to={workspaceHref({ project, stack: null }, '/apps')}>View all applications</Button>
        : can('OmnitronProject.listStacks') && <Button component={RouterLink} to={workspaceHref({ project, stack }, '/stacks')}>Inspect stacks</Button>} />}
  </Stack>;
}
