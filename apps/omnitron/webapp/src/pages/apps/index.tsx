import { useEffect, useReducer } from 'react';
import { Link as RouterLink } from 'react-router-dom';
import { Button, IconButton, Stack, Tooltip, Typography } from '@omnitron-dev/prism/ui';
import { Alert } from '@omnitron-dev/prism/components/alert';
import { EmptyContent } from '@omnitron-dev/prism/components/empty-content';
import { Skeleton } from '@omnitron-dev/prism/components/skeleton';
import { useAccess } from 'src/auth/access';
import { RefreshIcon } from 'src/assets/icons';
import { ApplicationInventory } from 'src/components/application-inventory';
import { Breadcrumbs } from 'src/components/page-breadcrumbs';
import { useAppEventRefresh } from 'src/hooks/use-app-event-refresh';
import { usePolledResource } from 'src/hooks/use-polled-resource';
import { project as projectRpc } from 'src/netron/client';
import { useWorkspace, workspaceHref } from 'src/routes/workspace';
import { useRealtimeStore } from 'src/stores/realtime.store';
import { qualifiedAppHandle, shownApps, type ShownApp } from 'src/utils/app-address';
import { commands, useApplicationCommands } from 'src/hooks/use-application-commands';
import { beginLocalAppRead } from 'src/stores/project.store';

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
  const [revisit, reload] = useReducer(value => value + 1, 0);
  const wsConnected = useRealtimeStore(state => state.connected);
  const { data, loading, error, refresh } = usePolledResource(
    async () => {
      const observe = beginLocalAppRead();
      const list = await projectRpc.getProjectApps({ project });
      if (observe) for (const app of list) if (app.stackType === 'local') observe(app.handleKey, app);
      return list;
    },
    { resourceKey: JSON.stringify([project, revisit]), intervalMs: wsConnected ? 15_000 : 5_000 },
  );
  const apps = shownApps(project, stack, data, []);
  const failed = error !== null;

  const initialize = useRealtimeStore(state => state.initialize);
  useEffect(initialize, [initialize]);
  useAppEventRefresh(refresh);

  const lifecycle = useApplicationCommands(project, refresh, failed);
  const controls = (app: ShownApp) => {
    if (app.remote) return <Typography variant="caption" color="text.secondary">Managed by stack</Typography>;
    if (!qualifiedAppHandle(app.key)) return <Typography variant="caption">Handle unavailable</Typography>;
    const allowed = lifecycle.allowed(app);
    if (!allowed.length) return null;
    const busy = lifecycle.busy(app);
    return <Stack direction="row" aria-busy={busy} onClick={event => event.stopPropagation()}
      sx={{ flexWrap: 'wrap', gap: 0.5 }}>
      {allowed.map(action => {
        const { label, Icon, color } = commands[action];
        return <Tooltip key={action} title={label}>
          <span>
            <IconButton color={color} aria-label={`${label} ${app.key}`} disabled={busy || failed}
              onClick={() => void lifecycle.run(app, action)} sx={{ width: 40, height: 40 }}>
              <Icon sx={{ fontSize: 19 }} />
            </IconButton>
          </span>
        </Tooltip>;
      })}
    </Stack>;
  };
  const hasCommands = apps?.some(app => lifecycle.allowed(app).length);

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
      const message = lifecycle.error(app);
      return message ? <Alert key={lifecycle.noticeKey(app)} closable={!lifecycle.busy(app)} severity="error" variant="outlined" sx={{ overflowWrap: 'anywhere' }}
        onClose={() => lifecycle.dismiss(app)}>{message}</Alert> : null;
    })}
    {apps && apps.length > 0 && <ApplicationInventory key={JSON.stringify([project, stack])} deployments
      apps={apps} project={project} stack={stack} actions={hasCommands ? controls : undefined} onInterrupted={reload} />}
    {!failed && apps?.length === 0 && <EmptyContent compact
      title={stack ? 'No applications reported for this stack' : 'No applications reported'}
      action={stack ? <Button component={RouterLink} to={workspaceHref({ project, stack: null }, '/apps')}>View all applications</Button>
        : can('OmnitronProject.listStacks') && <Button component={RouterLink} to={workspaceHref({ project, stack }, '/stacks')}>Inspect stacks</Button>} />}
  </Stack>;
}
