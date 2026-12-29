import { useWorkspace } from 'src/routes/workspace';
import { stackApps, stackCounts, stackNodes, stacksInScope } from 'src/utils/stack-inventory';
/**
 * Status Bar — Fixed bottom bar with real-time system health
 *
 * Displays: daemon status, project context, apps, nodes, alerts, connection, uptime
 * Auto-refreshes via polling (10s without WS, 30s with WS) + instant on WS events.
 */

import { useState, useEffect, useLayoutEffect, useRef } from 'react';
import { Link as RouterLink } from 'react-router-dom';
import { useAccess } from 'src/auth/access';
import Box from '@mui/material/Box';
import Typography from '@mui/material/Typography';
import { alpha } from '@mui/material/styles';
import { daemon, alerts, nodes as nodesRpc } from 'src/netron/client';
import { useRealtimeStore } from 'src/stores/realtime.store';
import { useBackendStatusStore } from 'src/stores/backend-status.store';
import { isAccessDenied } from 'src/utils/rpc-error';
import { usePolledResource } from 'src/hooks/use-polled-resource';
import { useProjectStore, useActiveProjectStacks } from 'src/stores/project.store';
import { tally } from 'src/utils/app-address';

// =============================================================================
// Helpers
// =============================================================================

function Dot({ color, pulse }: { color: string; pulse?: boolean }) {
  return (
    <Box
      sx={{
        width: 6,
        height: 6,
        borderRadius: '50%',
        bgcolor: color,
        flexShrink: 0,
        ...(pulse && {
          boxShadow: `0 0 4px ${color}`,
          animation: 'pulse 2s ease-in-out infinite',
          '@keyframes pulse': {
            '0%, 100%': { opacity: 1 },
            '50%': { opacity: 0.5 },
          },
        }),
      }}
    />
  );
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

function StatusItem({ children, priority }: { children: React.ReactNode; priority?: 'detail' | 'extra' | 'context' }) {
  return (
    <Box
      data-priority={priority}
      sx={{ display: 'flex', alignItems: 'center', gap: 0.5, flexShrink: 0, whiteSpace: 'nowrap', minWidth: 0 }}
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

// =============================================================================
// Types
// =============================================================================

interface StatusData {
  daemonOnline: boolean;
  lastReachedAt: number | null;
  appsCurrent: boolean;
  appsKnown: boolean;
  appsOnline: number;
  appsTotal: number;
  nodesOnline: number;
  nodesTotal: number | null;
  nodesCurrent: boolean;
  firingAlerts: number | null;
  alertsCurrent: boolean;
  uptimeMs: number;
  version: string;
  pid: number;
  lastFetch: number;
}

// =============================================================================
// Status Bar
// =============================================================================

export function StatusBar({ docked = false }: { docked?: boolean }) {
  const { project, stack } = useWorkspace();
  const { can, snapshot } = useAccess();
  const showStatus = can('OmnitronDaemon.status');
  const showStacks = can('OmnitronProject.listStacks');
  const showNodes = can('OmnitronNodes.listNodes') && (!project || showStacks);
  const showAlerts = can('OmnitronAlerts.getSummary') && can('OmnitronAlerts.getActiveAlerts');
  const key = JSON.stringify([snapshot?.userId, project, stack, showStatus, showNodes, showStacks, showAlerts]);
  return <StatusBarReader key={key} docked={docked} showStatus={showStatus} showNodes={showNodes}
    showStacks={showStacks} showAlerts={showAlerts} />;
}

type StatusBarGrants = { docked: boolean; showStatus: boolean; showNodes: boolean; showStacks: boolean; showAlerts: boolean };

function StatusBarReader({ docked, showStatus, showNodes, showStacks, showAlerts }: StatusBarGrants) {
  // Retain observations across a failed poll only within this reader's grants and workspace.
  const lastKnown = useRef<Pick<StatusData, 'nodesOnline' | 'nodesTotal' | 'firingAlerts' | 'appsOnline' | 'appsTotal' | 'appsKnown'>>({
    nodesOnline: 0, nodesTotal: null, firingAlerts: null, appsOnline: 0, appsTotal: 0, appsKnown: false,
  });
  const wsConnected = useRealtimeStore((s) => s.connected);
  const lastEvent = useRealtimeStore((s) => s.lastEvent);
  const seen = useRef(lastEvent);
  const active = useRef(false);
  useLayoutEffect(() => {
    active.current = true;
    return () => { active.current = false; };
  }, []);
  const initializeRealtime = useRealtimeStore((s) => s.initialize);
  // Fleet status is visible on every authenticated route, including direct
  // entry into Access or Terminal where no page owns an event subscription.
  useEffect(initializeRealtime, [initializeRealtime]);
  const { project: activeProject, stack: activeStack } = useWorkspace();
  const fetchStacks = useProjectStore(s => s.fetchStacks);
  const inventory = useProjectStore(s => activeProject ? s.stacksByProject?.[activeProject] : undefined);
  const inventoryError = useProjectStore(s => activeProject ? s.stackReadErrors?.[activeProject] : null);

  // The status bar sits on every page, so its loop is the one that runs the
  // most — and it was the last hand-written one: three RPCs every ten seconds
  // from a hidden tab, forever, with no guard against a slow daemon making
  // them overlap.
  //
  // Application inventory depends on the resident owner. Its failure does
  // not establish that the backend is offline: use the independent ping,
  // and mark retained application counts as stale.
  const { data, refresh } = usePolledResource<StatusData>(
    async (previous) => {
      // An event queued during a slow poll may run after visibility changed.
      if (previous && document.visibilityState === 'hidden') return previous;
      const [status, , nodesList, alertsResult] = await Promise.allSettled([
        showStatus ? daemon.status().then(value => ({ value, at: Date.now() })) : null,
        activeProject && showStacks ? fetchStacks(activeProject) : null,
        showNodes && !activeProject ? nodesRpc.listNodes() : null,
        showAlerts ? alerts.getSummary() : null,
      ]);

      const response = status.status === 'fulfilled' ? status.value : null;
      const st = response?.value;
      // The reader may have left while the other requests settled.
      const reachedAt = st ? response.at : active.current && document.visibilityState !== 'hidden'
        ? await daemon.ping().then(() => Date.now(), () => null) : null;
      const nd = nodesList.status === 'fulfilled' ? nodesList.value : null;
      const al = alertsResult.status === 'fulfilled' ? alertsResult.value : null;

      // These RPCs settle independently. A rejected grant invalidates only
      // its own cached count, even if other readings timed out.
      if (status.status === 'rejected' && isAccessDenied(status.reason))
        Object.assign(lastKnown.current, { appsKnown: false, appsOnline: 0, appsTotal: 0 });
      if (nodesList.status === 'rejected' && isAccessDenied(nodesList.reason))
        Object.assign(lastKnown.current, { nodesOnline: 0, nodesTotal: null });
      if (alertsResult.status === 'rejected' && isAccessDenied(alertsResult.reason))
        lastKnown.current.firingAlerts = null;
      const apps = st?.apps ?? null;
      if (apps) Object.assign(lastKnown.current, tally(apps), { appsKnown: true });

      // A sub-query that failed contributes nothing rather than zero.
      if (nodesList.status === 'fulfilled' && Array.isArray(nd)) {
        lastKnown.current.nodesOnline = nd.filter(node => node.status?.omnitronConnected).length;
        lastKnown.current.nodesTotal = nd.length;
      }
      if (al) lastKnown.current.firingAlerts = al.firing;

      return {
        daemonOnline: reachedAt !== null,
        lastReachedAt: reachedAt ?? previous?.lastReachedAt ?? null,
        appsCurrent: !!apps,
        appsKnown: lastKnown.current.appsKnown,
        appsOnline: lastKnown.current.appsOnline,
        appsTotal: lastKnown.current.appsTotal,
        nodesOnline: lastKnown.current.nodesOnline,
        nodesTotal: lastKnown.current.nodesTotal,
        nodesCurrent: Array.isArray(nd),
        firingAlerts: lastKnown.current.firingAlerts,
        alertsCurrent: al != null,
        uptimeMs: st?.uptime ?? 0,
        version: st?.version ?? '',
        pid: st?.pid ?? 0,
        lastFetch: Date.now(),
      };
    },
    { intervalMs: wsConnected ? 30_000 : 10_000 }
  );

  // Instant re-fetch on relevant WS events.
  //
  // `alert.` is in the list of channels that trigger this, and the body used
  // to refresh only the daemon status — so an alert firing woke the bar and
  // left the alert count exactly as it was, until the 30-second poll came
  // round. The one event the chip exists for was the one it ignored.
  useEffect(() => {
    // The initial poll and the poll on visibility return cover earlier events.
    if (seen.current === lastEvent) return;
    seen.current = lastEvent;
    if (!lastEvent || document.visibilityState === 'hidden') return;
    const ch = lastEvent.channel;
    if (!(ch.startsWith('app.') || ch.startsWith('alert.') || ch.startsWith('daemon.') || ch.startsWith('stack.'))) {
      return;
    }
    void refresh();
  }, [lastEvent, refresh]);

  // A missed ping cannot establish an outage. Only the shared health
  // observation can report offline, and a newer successful RPC supersedes it.
  const daemonState = useBackendStatusStore(({ status, lastChecked }) => {
    if ((status === 'online' || status === 'offline') && lastChecked !== null &&
        (data?.lastReachedAt == null || lastChecked > data.lastReachedAt)) return status;
    return data?.daemonOnline ? 'online' : 'unknown';
  });
  if (!data) return null;
  const online = daemonState === 'online';
  const showApps = activeProject ? showStacks : showStatus;
  const selected = inventory ? stacksInScope(inventory, activeStack) : null;
  const currentInventory = selected && (!activeStack || selected.length) ? selected : null;
  const selectedApps = currentInventory ? stackApps(currentInventory) : null;
  const nodes = showNodes && currentInventory ? stackNodes(currentInventory) : null;
  const unknownNodes = nodes?.filter(node => node.connected === null).length ?? 0;
  const nodeCount = activeProject
    ? nodes ? `${nodes.filter(node => node.connected).length}/${nodes.length}${inventoryError ? ' stale' : unknownNodes ? ` · ${unknownNodes} unknown` : ''}` : 'unknown'
    : data.nodesTotal === null ? 'unknown' : `${data.nodesOnline}/${data.nodesTotal}${data.nodesCurrent ? '' : ' stale'}`;
  const alertCount = data.firingAlerts === null ? 'Alerts unknown'
    : `${data.firingAlerts} ${activeProject ? 'fleet ' : ''}alert${data.firingAlerts === 1 ? '' : 's'}${data.alertsCurrent ? '' : ' stale'}`;
  const nodeNames = nodes?.map(node => `${node.name} (${node.connected === null ? 'unknown' : node.connected ? 'connected' : 'disconnected'})`).join(', ');
  const unknownApps = selectedApps?.filter(app => app.status === 'unknown').length ?? 0;
  const observedApps = selectedApps ? tally(selectedApps) : null;
  const appCount = activeProject
    ? observedApps ? `${observedApps.appsOnline}/${observedApps.appsTotal}${inventoryError ? ' stale' : unknownApps ? ` · ${unknownApps} unknown` : ''}` : 'unknown'
    : data.appsKnown ? `${data.appsOnline}/${data.appsTotal}${data.appsCurrent ? '' : ' stale'}` : 'unknown';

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
        bgcolor: (theme) => alpha(theme.palette.background.default, 0.96),
        backdropFilter: 'blur(12px)',
        borderTop: '1px solid',
        borderColor: 'divider',
        display: 'flex',
        alignItems: 'center',
        px: { xs: 1, sm: 2 },
        gap: { xs: 1, md: 2.5 },
        zIndex: (theme) => theme.zIndex.appBar,
        fontSize: '0.68rem',
        userSelect: 'none',
        '@container (max-width: 800px)': { '& [data-priority="detail"]': { display: 'none' } },
        '@container (max-width: 600px)': { '& [data-priority="context"]': { display: 'none' } },
        '@container (max-width: 420px)': { '& [data-priority="extra"]': { display: 'none' } },
      }}
    >
      {/* Daemon status */}
      <StatusItem>
        <Dot color={online ? '#22c55e' : daemonState === 'offline' ? '#ef4444' : 'warning.main'} pulse={online} />
        <StatusText highlight={online}>{online ? 'Online' : daemonState === 'offline' ? 'Offline' : 'Unknown'}</StatusText>
      </StatusItem>

      {/* Separator */}
      <Box sx={{ width: '1px', height: 12, bgcolor: 'divider' }} />

      {/* Project context */}
      {showStacks && <ProjectStackIndicator />}

      {/* Apps */}
      {showApps && <StatusItem>
        <StatusLabel label="Apps" value={appCount} />
      </StatusItem>}

      {/* Nodes */}
      {showNodes && (activeProject || data.nodesTotal !== 0 || !data.nodesCurrent) && (
        <StatusItem priority="extra">
          <Box component="span" title={nodeNames || undefined}><StatusLabel label="Nodes" value={nodeCount} /></Box>
        </StatusItem>
      )}

      {/* Alerts */}
      {showAlerts && !data.firingAlerts && !data.alertsCurrent && <StatusItem><StatusText>{alertCount}</StatusText></StatusItem>}
      {showAlerts && data.firingAlerts != null && data.firingAlerts > 0 && (
        <Box
          component={RouterLink}
          to="/alerts#firing"
          aria-label={`View ${data.firingAlerts} firing ${data.firingAlerts === 1 ? 'alert' : 'alerts'} across all workspaces${data.alertsCurrent ? '' : ' (last available count)'}`}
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
        <Dot color={wsConnected ? '#3b82f6' : '#6b7280'} />
        <StatusText>{wsConnected ? 'Live' : 'Polling'}</StatusText>
      </StatusItem>

      {/* Spacer */}
      <Box sx={{ flex: 1 }} />

      {/* Uptime */}
      {online && data.uptimeMs > 0 && (
        <StatusItem priority="detail">
          <StatusLabel label="Uptime" value={formatUptimeMs(data.uptimeMs)} />
        </StatusItem>
      )}

      {/* Server clock */}
      <DaemonClock serverTimestamp={data.lastFetch} />

      {/* Cmd+K */}
      <Box
        data-priority="detail"
        sx={{
          px: 0.75,
          py: 0.1,
          borderRadius: 0.5,
          border: '1px solid',
          borderColor: 'divider',
          fontSize: 'inherit',
          color: 'text.disabled',
          lineHeight: 1,
        }}
      >
        ⌘K
      </Box>
    </Box>
  );
}

// =============================================================================
// Project + Stack Context
// =============================================================================

/**
 * Server clock — syncs offset with daemon timestamp, ticks locally.
 * On each status fetch, we compute the delta between server and client time.
 * Between fetches, we tick locally with that offset applied.
 */
function DaemonClock({ serverTimestamp }: { serverTimestamp: number }) {
  const [offset] = useState(() => (serverTimestamp ? serverTimestamp - Date.now() : 0));
  const [now, setNow] = useState(() => Date.now() + offset);

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now() + offset), 1000);
    return () => clearInterval(timer);
  }, [offset]);

  const d = new Date(now);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');

  return (
    <StatusItem priority="detail">
      <StatusText>
        {hh}:{mm}:{ss}
      </StatusText>
    </StatusItem>
  );
}

function ProjectStackIndicator() {
  const { project: activeProject, stack: activeStack } = useWorkspace();
  const stacks = useActiveProjectStacks();

  const stale = useProjectStore(s => activeProject ? s.stackReadErrors?.[activeProject] : null);
  const known = useProjectStore(s => !!activeProject && s.stacksByProject[activeProject] !== undefined);
  const { runningStacks, totalStacks, unknownStacks } = stackCounts(stacksInScope(stacks, activeStack));
  if (!activeProject) return null;

  return (
    <StatusItem priority="context">
      <StatusText>
        <Box component="span" sx={{ color: 'text.primary', fontWeight: 600 }}>
          {activeProject}
        </Box>
        {activeStack && (
          <Box component="span" sx={{ color: 'info.main' }}>
            {' '}
            / {activeStack}
          </Box>
        )}
        {(
          <span title={unknownStacks ? `${unknownStacks} stack states unknown` : 'Running / configured stacks'}>
            {' '}
            ({known ? `${runningStacks}/${totalStacks}` : 'unknown'} stacks{stale ? ' · stale' : unknownStacks > 0 ? ' · unknown' : ''})
          </span>
        )}
      </StatusText>
    </StatusItem>
  );
}
