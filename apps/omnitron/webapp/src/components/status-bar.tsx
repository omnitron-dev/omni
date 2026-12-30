import { consoleRoute } from 'src/routes/navigation';
import { stackApps, stackCounts, stackNodes, stacksInScope } from 'src/utils/stack-inventory';
import { useEffect, useLayoutEffect, useMemo, useRef } from 'react';
import { isDeploymentInFlight } from '@omnitron-dev/omnitron/release-reading';
import { Link as RouterLink, useLocation } from 'react-router-dom';
import { useAccess } from 'src/auth/access';
import Box from '@mui/material/Box';
import Typography from '@mui/material/Typography';
import { daemon, alerts, nodes as nodesRpc } from 'src/netron/client';
import { useRealtimeStore } from 'src/stores/realtime.store';
import { useBackendStatusStore } from 'src/stores/backend-status.store';
import { isAccessDenied } from 'src/utils/rpc-error';
import { usePolledResource } from 'src/hooks/use-polled-resource';
import { useProjectStore } from 'src/stores/project.store';
import { tally } from 'src/utils/app-address';

const tabVisible = () => document.visibilityState !== 'hidden';

function Dot({ color }: { color: string }) {
  return <Box aria-hidden sx={{ width: 6, height: 6, borderRadius: '50%', bgcolor: color, flexShrink: 0 }} />;
}

/** Format milliseconds to human-readable uptime */
function formatUptimeMs(ms: number): string {
  const totalSeconds = Math.floor(ms / 1000);
  if (totalSeconds < 60) return `${totalSeconds}s`;

  const days = Math.floor(totalSeconds / 86400);
  const hours = Math.floor((totalSeconds % 86400) / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);

  if (days > 0) return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
  if (hours > 0) return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
  return `${minutes}m`;
}

function StatusItem({ children, priority }: { children: React.ReactNode; priority?: 'detail' | 'extra' | 'context' | 'apps' }) {
  return (
    <Box
      data-priority={priority}
      sx={{ display: 'flex', alignItems: 'center', gap: 0.5, flexShrink: priority === 'context' || priority === 'apps' ? 1 : 0, whiteSpace: 'nowrap', minWidth: 0 }}
    >
      {children}
    </Box>
  );
}

function StatusText({ children, highlight }: { children: React.ReactNode; highlight?: boolean }) {
  return (
    <Typography
      variant="caption"
      sx={{
        fontSize: 'inherit',
        textOverflow: 'ellipsis',
        overflow: 'hidden',
        color: highlight ? 'text.primary' : 'text.secondary',
        fontWeight: highlight ? 600 : 400,
      }}
    >
      {children}
    </Typography>
  );
}

function StatusLabel({ label, value }: { label: string; value: string | number }) {
  return (
    <StatusText>
      {label}{' '}
      <Box component="span" sx={{ color: 'text.primary', fontWeight: 600 }}>
        {value}
      </Box>
    </StatusText>
  );
}

interface InventoryObservation {
  reached: boolean;
  lastReachedAt: number | null;
  apps: ReturnType<typeof tally> | null;
  stale: boolean;
  uptimeMs: number;
}

export function StatusBar({ docked = false }: { docked?: boolean }) {
  const { can, snapshot } = useAccess();
  const { pathname, search } = useLocation();
  const { project, stack, invalid } = consoleRoute(pathname, search);
  if (!snapshot || invalid) return null;
  const showStatus = can('OmnitronDaemon.status');
  const showStacks = can('OmnitronProject.listStacks');
  const showNodes = can('OmnitronNodes.listNodes');
  const showAlerts = can('OmnitronAlerts.getSummary') && can('OmnitronAlerts.getActiveAlerts');
  // A different reader must never see another reader's observations, even for one frame.
  const key = JSON.stringify([snapshot.userId, showStatus, showNodes, showStacks, showAlerts]);
  return <StatusBarReader key={key} activeProject={project} activeStack={stack} docked={docked} showStatus={showStatus} showNodes={showNodes}
    showStacks={showStacks} showAlerts={showAlerts} />;
}

type StatusBarProps = {
  activeProject: string | null;
  activeStack: string | null;
  docked: boolean;
  showStatus: boolean;
  showNodes: boolean;
  showStacks: boolean;
  showAlerts: boolean;
};

function StatusBarReader({
  activeProject, activeStack, docked, showStatus, showNodes: canReadNodes, showStacks, showAlerts,
}: StatusBarProps) {
  const wsConnected = useRealtimeStore(s => s.connected);
  const lastEvent = useRealtimeStore(({ lastEvent: event }) => {
    if (!event) return null;
    const { channel } = event;
    if (channel === 'stack.deploy_progress') {
      const status = (event.data as { status?: string } | null)?.status;
      return status && !isDeploymentInFlight(status) ? event : null;
    }
    if (channel === 'daemon.inbox_changed' || channel === 'app.health_changed') return null;
    return channel.startsWith('app.') || channel.startsWith('stack.') || channel.startsWith('alert.')
      || channel.startsWith('daemon.') || channel.startsWith('node.went_') ? event : null;
  });
  const seen = useRef(lastEvent);
  const initializeRealtime = useRealtimeStore(s => s.initialize);
  useEffect(initializeRealtime, [initializeRealtime]);

  const showApps = activeProject ? showStacks : showStatus;
  const showNodes = canReadNodes && (!activeProject || showStacks);
  const project = showStacks ? activeProject : null;
  const fetchStacks = useProjectStore(s => s.fetchStacks);
  const inventory = useProjectStore(s => project ? s.stacksByProject[project] : undefined);
  const inventoryError = useProjectStore(s => project ? s.stackReadErrors[project] : null);
  const intervalMs = wsConnected ? 30_000 : 10_000;
  const reader = useRef(0);
  useLayoutEffect(() => () => { reader.current++; }, [activeProject]);

  // One inventory per workspace. A stack choice only filters the existing project observation.
  const { data, refresh: refreshInventory } = usePolledResource<InventoryObservation>(
    async previous => {
      const generation = reader.current;
      const observation: InventoryObservation = {
        reached: false, lastReachedAt: previous?.lastReachedAt ?? null,
        apps: previous?.apps ?? null, stale: true, uptimeMs: 0,
      };
      if (!tabVisible()) return previous ?? observation;
      if (project) {
        observation.reached = (await fetchStacks(project)) != null;
      } else if (showApps) {
        try {
          const status = await daemon.status();
          observation.reached = true;
          if (status.apps) {
            observation.apps = tally(status.apps);
            observation.stale = false;
          }
          observation.uptimeMs = status.uptime;
        } catch (err) {
          if (isAccessDenied(err)) return { ...observation, apps: null };
        }
      }
      // Failed inventory is not evidence of an outage. Never start a second RPC for a retired reader.
      if (!observation.reached && reader.current === generation && tabVisible() &&
          useBackendStatusStore.getState().status !== 'online') {
        observation.reached = await daemon.ping().then(() => true, () => false);
      }
      if (observation.reached) observation.lastReachedAt = Date.now();
      return observation;
    },
    { intervalMs: showApps ? intervalMs : null, resourceKey: activeProject }
  );

  // Each source retains its own last success on a transient error and drops it on access denial.
  const { data: fleet, error: nodeError, refresh: refreshNodes } = usePolledResource<{ online: number; total: number } | null>(
    async previous => {
      if (!tabVisible()) return previous;
      const list = await nodesRpc.listNodes();
      return { online: list.filter(node => node.status?.omnitronConnected).length, total: list.length };
    },
    { intervalMs, enabled: showNodes && !activeProject }
  );
  const { data: firing, error: alertError, refresh: refreshAlerts } = usePolledResource<number | null>(
    async previous => !tabVisible() ? previous : (await alerts.getSummary()).firing,
    { intervalMs, enabled: showAlerts }
  );

  useEffect(() => {
    if (seen.current === lastEvent) return;
    seen.current = lastEvent;
    if (!lastEvent || !tabVisible()) return;
    const channel = lastEvent.channel;
    const daemonChanged = channel.startsWith('daemon.');
    const nodesChanged = channel.startsWith('node.went_');
    if (showAlerts && (daemonChanged || channel.startsWith('alert.'))) void refreshAlerts();
    if (showNodes && !activeProject && (daemonChanged || nodesChanged)) void refreshNodes();
    if (daemonChanged || showApps && (channel.startsWith('app.') || channel.startsWith('stack.') || (activeProject && nodesChanged))) {
      void refreshInventory();
    }
  }, [lastEvent, activeProject, showAlerts, showNodes, showApps, refreshAlerts, refreshNodes, refreshInventory]);

  // Only independent health observations can report offline. Newer successful reads supersede them.
  const daemonState = useBackendStatusStore(({ status, lastChecked }) => {
    if ((status === 'online' || status === 'offline') && lastChecked !== null &&
        (data?.lastReachedAt == null || lastChecked > data.lastReachedAt)) return status;
    return data?.reached ? 'online' : 'unknown';
  });
  const online = daemonState === 'online';
  const { currentInventory, runningStacks, totalStacks, unknownStacks, observedApps, unknownApps, nodes } = useMemo(() => {
    const selected = inventory ? stacksInScope(inventory, activeStack) : null;
    const currentInventory = selected && (!activeStack || selected.length) ? selected : null;
    const apps = currentInventory && stackApps(currentInventory);
    return {
      currentInventory,
      ...stackCounts(currentInventory ?? []),
      observedApps: apps && tally(apps),
      unknownApps: apps?.filter(app => app.status === 'unknown').length ?? 0,
      nodes: showNodes && currentInventory ? stackNodes(currentInventory) : null,
    };
  }, [inventory, activeStack, showNodes]);
  const unknownNodes = nodes?.filter(node => node.connected === null).length ?? 0;
  const nodeCount = activeProject
    ? nodes ? `${nodes.filter(node => node.connected).length}/${nodes.length}${inventoryError ? ' stale' : unknownNodes ? ` · ${unknownNodes} unknown` : ''}` : 'unknown'
    : fleet == null ? 'unknown' : `${fleet.online}/${fleet.total}${nodeError ? ' stale' : ''}`;
  const alertCount = firing === null ? 'Alerts unknown'
    : `${firing} ${activeProject ? 'fleet ' : ''}alert${firing === 1 ? '' : 's'}${alertError ? ' stale' : ''}`;
  const nodeNames = nodes?.map(node => `${node.name} (${node.connected === null ? 'unknown' : node.connected ? 'connected' : 'disconnected'})`).join(', ');
  const appCount = activeProject
    ? observedApps ? `${observedApps.appsOnline}/${observedApps.appsTotal}${inventoryError ? ' stale' : unknownApps ? ` · ${unknownApps} unknown` : ''}` : 'unknown'
    : data?.apps ? `${data.apps.appsOnline}/${data.apps.appsTotal}${data.stale ? ' stale' : ''}` : 'unknown';

  return (
    <Box
      role="group"
      aria-label={`Infrastructure status: ${daemonState}${showApps ? `, applications ${appCount}` : ''}${showNodes ? `, nodes ${nodeCount}` : ''}${showAlerts ? `, ${alertCount}` : ''}`}
      sx={{
        position: docked ? 'relative' : 'fixed',
        bottom: 0,
        left: 0,
        right: 0,
        height: 'calc(28px + env(safe-area-inset-bottom, 0px))',
        pb: 'env(safe-area-inset-bottom, 0px)',
        flexShrink: 0,
        minWidth: 0,
        overflow: 'hidden',
        containerType: 'inline-size',
        bgcolor: 'background.default',
        borderTop: '1px solid',
        borderColor: 'divider',
        display: 'flex',
        alignItems: 'center',
        px: { xs: 1, sm: 2 },
        gap: { xs: 1, md: 2.5 },
        zIndex: (theme) => theme.zIndex.appBar,
        fontSize: '0.75rem',
        fontVariantNumeric: 'tabular-nums',
        userSelect: 'none',
        '@container (max-width: 800px)': { '& [data-priority="detail"]': { display: 'none' } },
        '@container (max-width: 600px)': { '& [data-priority="context"]': { display: 'none' } },
        '@container (max-width: 420px)': { '& [data-priority="extra"]': { display: 'none' } },
      }}
    >
      {/* Daemon status */}
      <StatusItem>
        <Dot color={online ? 'success.main' : daemonState === 'offline' ? 'error.main' : 'warning.main'} />
        <StatusText highlight={online}>{online ? 'Online' : daemonState === 'offline' ? 'Offline' : 'Unknown'}</StatusText>
      </StatusItem>

      {project && (
        <StatusItem priority="context">
          <StatusText>
            {project}{activeStack && ` / ${activeStack}`}{' '}
            <span title={unknownStacks ? `${unknownStacks} stack states unknown` : 'Running / configured stacks'}>
              ({currentInventory ? `${runningStacks}/${totalStacks}` : 'unknown'} stacks{inventoryError ? ' · stale' : unknownStacks > 0 ? ' · unknown' : ''})
            </span>
          </StatusText>
        </StatusItem>
      )}

      {/* Apps */}
      {showApps && <StatusItem priority="apps">
        <StatusLabel label="Apps" value={appCount} />
      </StatusItem>}

      {/* Nodes */}
      {showNodes && (activeProject || fleet?.total !== 0 || nodeError) && (
        <StatusItem priority="extra">
          <Box component="span" title={nodeNames || undefined}><StatusLabel label="Nodes" value={nodeCount} /></Box>
        </StatusItem>
      )}

      {/* Alerts */}
      {showAlerts && (firing == null || !firing && alertError) && <StatusItem><StatusText>{alertCount}</StatusText></StatusItem>}
      {showAlerts && firing != null && firing > 0 && (
        <Box
          component={RouterLink}
          to="/alerts#firing"
          aria-label={`View ${firing} firing ${firing === 1 ? 'alert' : 'alerts'} across all workspaces${alertError ? ' (last available count)' : ''}`}
          sx={{
            display: 'inline-flex', alignItems: 'center', gap: 0.5, minHeight: 24, px: 0.5,
            whiteSpace: 'nowrap', flexShrink: 0, borderRadius: 0.5, textDecoration: 'none',
            color: 'error.main', fontWeight: 600,
            '&:hover': { textDecoration: 'underline' },
            '&:focus-visible': { outline: '2px solid currentColor', outlineOffset: -2 },
          }}
        >
          <Dot color="currentColor" />
          {alertCount}
        </Box>
      )}

      {/* Connection type */}
      <StatusItem priority="extra">
        <Dot color={wsConnected ? 'info.main' : 'text.disabled'} />
        <StatusText>{wsConnected ? 'Live' : 'Polling'}</StatusText>
      </StatusItem>

      {/* Spacer */}
      <Box sx={{ flex: 1 }} />

      {/* Uptime */}
      {online && data && data.uptimeMs > 0 && (
        <StatusItem priority="detail">
          <StatusLabel label="Uptime" value={formatUptimeMs(data.uptimeMs)} />
        </StatusItem>
      )}
    </Box>
  );
}
