import { stackHref, useWorkspace } from 'src/routes/workspace';
import { useAccess } from 'src/auth/access';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import Box from '@mui/material/Box';
import Typography from '@mui/material/Typography';
import Stack from '@mui/material/Stack';
import Chip from '@mui/material/Chip';
import Button from '@mui/material/Button';
import IconButton from '@mui/material/IconButton';
import Dialog from '@mui/material/Dialog';
import DialogTitle from '@mui/material/DialogTitle';
import DialogContent from '@mui/material/DialogContent';
import DialogActions from '@mui/material/DialogActions';
import useMediaQuery from '@mui/material/useMediaQuery';

import {
  RefreshIcon,
  PlayIcon,
  StopIcon,
  LogsIcon,
} from 'src/assets/icons';
import { AdminDataTable, type ColumnDef } from '@omnitron-dev/prism/components/admin-filters';
import { Alert } from '@omnitron-dev/prism/components/alert';
import { Breadcrumbs } from 'src/components/page-breadcrumbs';
import { ConfirmDialog } from '@omnitron-dev/prism/components/confirm-dialog';
import { SearchInput } from '@omnitron-dev/prism/components/search-input';
import { infra } from 'src/netron/client';
import { Link as RouterLink } from 'react-router-dom';
import Link from '@mui/material/Link';
import { useStackContext } from 'src/hooks/use-stack-context';
import { StackInfrastructure } from 'src/components/stack-infrastructure';
import { ContainerStorage } from 'src/components/container-storage';
import { formatBytes } from 'src/utils/metric-series';
import { changeContainerOperation, type ContainerOperation, useScopedStacks, useProjectStore } from 'src/stores/project.store';
import { usePolledResource } from 'src/hooks/use-polled-resource';
import { isRpcTimeout } from 'src/utils/rpc-error';
import { formatDuration } from 'src/utils/formatters';
import { isLostRpcAcknowledgement } from '@omnitron-dev/omnitron/dto/services';
import { currentInstanceProbe, nativeProbeIssue } from '../../../src/shared/native-probe';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

// The daemon's own shape. The page used to declare a lookalike with `id`,
// `createdAt` and `ports: string[]`; the service actually returns
// `containerId`, `startedAt` and `ports` as a name→port map, so half these
// fields were always undefined at runtime.
type Container = import('@omnitron-dev/omnitron/dto/services').ManagedContainer & {
  probeIssue: string | null;
  observedAt: number;
};

/**
 * "80/tcp→9800, 443/tcp→9443" — or '--' when the container publishes nothing.
 *
 * The service left `ports` unset until now, so this column read '--' on a
 * host where every container published something. '--' is a legitimate answer
 * for a container that publishes nothing, which is why it went unquestioned.
 */
function formatPorts(ports: Container['ports']): string {
  const entries = Object.entries(ports ?? {});
  if (entries.length === 0) return '--';
  return entries
    .sort(([, a], [, b]) => a - b)
    .map(([containerPort, hostPort]) => `${containerPort}→${hostPort}`)
    .join(', ');
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const STATUS_COLORS: Record<string, 'success' | 'error' | 'default' | 'warning' | 'info'> = {
  running: 'success',
  exited: 'error',
  created: 'default',
  restarting: 'warning',
  paused: 'info',
};

const HEALTH_COLORS: Record<string, 'success' | 'error' | 'default' | 'warning'> = {
  healthy: 'success',
  unhealthy: 'error',
  none: 'default',
  starting: 'warning',
};

const FILTERS = ['Local total', 'Running', 'Stopped', 'Not ready'] as const;
type Filter = typeof FILTERS[number];
const LOG_TAIL = 200;

function inFilter(container: Container, filter: Filter): boolean {
  switch (filter) {
    case 'Running': return container.status === 'running';
    case 'Stopped': return container.status === 'exited' || container.status === 'dead';
    case 'Not ready':
      return container.status !== 'running' || container.networkAttached === false ||
        Boolean(container.probeIssue) || Boolean(container.error) ||
        (container.provisioning !== undefined && container.provisioning !== 'ready');
    default: return true;
  }
}

function targetOf(container: Container) {
  const expectedContainerId = container.containerId;
  return container.supportsExpectedContainerId && expectedContainerId && /^[a-f0-9]{64}$/.test(expectedContainerId)
    ? { name: container.name, expectedContainerId } : null;
}

function sameInstance(reviewed: Container, current?: Container) {
  return current && reviewed.containerId === current.containerId && reviewed.startedAt === current.startedAt &&
    reviewed.project === current.project && reviewed.stack === current.stack && reviewed.image === current.image;
}

function logLines(text: string) {
  if (!text) return [];
  return text.replace(/\r?\n$/, '').split(/\r?\n/);
}

function ContainerLogs({ container, blocked, onClose }: {
  container: Container;
  blocked: string | null;
  onClose: () => void;
}) {
  const target = targetOf(container);
  const [query, setQuery] = useState('');
  // The reader belongs to exactly one open dialog. Closing, losing access or
  // replacing the container retires its pending response.
  const logs = usePolledResource(async () => {
    if (!target) throw Error('Container identity unavailable.');
    const response = await infra.getContainerLogs({ ...target, tail: LOG_TAIL });
    if (typeof response?.logs !== 'string') throw Error('The controller returned invalid container logs.');
    return logLines(response.logs);
  }, { enabled: !blocked && !!target, intervalMs: 10_000, paused: true });

  const term = query.trim().toLowerCase();
  const matches = logs.data?.filter(line => !term || line.toLowerCase().includes(term)) ?? [];
  return (
    <Dialog open onClose={onClose} maxWidth="md" fullWidth aria-labelledby="container-logs-title"
      sx={{ '& .MuiDialog-paper': { m: { xs: 1, sm: 4 }, width: { xs: 'calc(100% - 16px)', sm: 'calc(100% - 64px)' } } }}>
      <DialogTitle id="container-logs-title" sx={{ overflowWrap: 'anywhere' }}>Logs · {container.name}</DialogTitle>
      <DialogContent dividers sx={{ minHeight: 0, overflowWrap: 'anywhere' }}>
        {blocked ? <Alert severity="warning">{blocked}</Alert> : (
          <Stack spacing={1.5}>
            {logs.error && <Alert severity="warning">
              {logs.data && 'Showing the last available log snapshot. '}{logs.error}
            </Alert>}
            {logs.loading && <Typography role="status">Loading container logs…</Typography>}
            {logs.data && (
              <>
                <SearchInput aria-label="Search container logs" placeholder="Find a line" value={query}
                  clearTooltip="Clear log search" onChange={setQuery}
                  onKeyDown={event => {
                    if (event.key !== 'Escape' || !query || event.nativeEvent.isComposing) return;
                    event.preventDefault();
                    event.stopPropagation();
                    setQuery('');
                  }} />
                <Typography role="status" variant="caption" color="text.secondary">
                  {logs.data.length === 0 ? 'No logs available.' : matches.length === 0
                    ? 'No matching lines in this snapshot.'
                    : `${matches.length} of ${logs.data.length} lines · Latest ${LOG_TAIL} requested`}
                </Typography>
                {matches.length > 0 && (
                  <Box component="pre" role="region" aria-label="Container output" tabIndex={0}
                    sx={{ m: 0, p: 1.5, bgcolor: 'background.default', borderRadius: 1, color: 'text.primary',
                      whiteSpace: 'pre-wrap', fontSize: 12, lineHeight: 1.6, overflowWrap: 'anywhere',
                      overflow: 'auto', maxHeight: 'min(48dvh, 520px)', '&:focus-visible': { outline: '2px solid', outlineColor: 'primary.main' } }}>
                    {matches.join('\n')}
                  </Box>
                )}
              </>
            )}
          </Stack>
        )}
      </DialogContent>
      <DialogActions>
        {!blocked && <Button size="small" onClick={logs.refresh} disabled={logs.loading}>Refresh logs</Button>}
        <Button size="small" onClick={onClose}>Close</Button>
      </DialogActions>
    </Dialog>
  );
}

function ContainerCondition({ container, stale }: { container: Container; stale: boolean }) {
  const { status, health, provisioning, probeIssue } = container;
  const probe = stale ? undefined : container.healthCheck;
  const uncertain = health === 'healthy' && (stale || !!probeIssue);
  const passed = probe?.exitCode === 0;
  const ended = probe ? Date.parse(probe.completedAt) : NaN;
  const age = container.observedAt - ended;
  return (
    <Stack spacing={0.5} sx={{ minWidth: 0, overflowWrap: 'anywhere', whiteSpace: 'normal' }}>
      <Stack direction="row" sx={{ gap: 0.75, flexWrap: 'wrap', alignItems: 'center' }}>
        <Chip label={status} size="small" color={STATUS_COLORS[status] ?? 'default'} sx={{ textTransform: 'capitalize' }} />
        <Typography variant="caption" color="text.secondary">Engine</Typography>
        <Chip label={!health || health === 'none' ? 'Not reported' : health} size="small" variant="outlined"
          color={uncertain ? 'warning' : HEALTH_COLORS[health ?? 'none']} sx={{ textTransform: 'capitalize' }} />
      </Stack>
      {probe ? (
        <>
          <Typography variant="caption" color={!passed ? 'error.main' : uncertain ? 'warning.main' : 'text.secondary'}>
            Last probe {passed ? 'passed' : 'failed'} · exit {probe.exitCode}{probeIssue === 'latest native probe is not fresh' && ' · not fresh'}
          </Typography>
          <Typography variant="caption" color="text.secondary">
            Ended <time dateTime={probe.completedAt}>{probe.completedAt}</time>
          </Typography>
          {(!passed || health !== 'healthy' || uncertain) && (
            <>
              <Typography variant="caption" color="text.secondary">
                Age at read {age >= 0 ? formatDuration(age) : 'unknown'} · Duration {probe.startedAt ? `${ended - Date.parse(probe.startedAt)} ms` : 'unknown'}
              </Typography>
              <Typography variant="caption">Consecutive failures {probe.failingStreak ?? 'unknown'} · Threshold {probe.retries ?? 'unknown'}</Typography>
            </>
          )}
        </>
      ) : status === 'running' && (
        <Typography variant="caption" color={uncertain ? 'warning.main' : 'text.secondary'}>Last probe unknown</Typography>
      )}
      <Stack direction="row" sx={{ gap: 0.75, flexWrap: 'wrap', alignItems: 'center' }}>
        <Typography variant="caption" color="text.secondary">Setup</Typography>
        <Typography variant="caption" color={provisioning === 'failed' ? 'error.main' : 'text.primary'}>
          {provisioning ?? 'Not verified'}
        </Typography>
      </Stack>
      {container.networkAttached === false && <Typography variant="caption" color="error.main">Network detached</Typography>}
      {container.error && <Typography variant="caption" color="error.main">{container.error}</Typography>}
    </Stack>
  );
}

function ContainerIdentity({ container, scope, pending }: {
  container: Container;
  scope: string;
  pending: ContainerOperation | undefined;
}) {
  return (
    <Stack spacing={0.5} sx={{ minWidth: 0, overflowWrap: 'anywhere', whiteSpace: 'normal' }}>
      <Typography variant="body2" sx={{ fontWeight: 600 }}>{container.name}</Typography>
      <Typography variant="caption" color="text.secondary">{scope}</Typography>
      {pending && <Typography variant="caption" role="status">
        {pending.state === 'pending' ? pending.action + '…' : pending.action + ': acknowledgement unavailable. Commands are paused.'}
      </Typography>}
      <Box component="details" sx={{ fontSize: 13, '& summary': { cursor: 'pointer', color: 'primary.main' } }}>
        <summary aria-label={`Runtime details for ${container.name}`}>Runtime details</summary>
        <Stack spacing={0.5} sx={{ mt: 1 }}>
          <Typography variant="caption">Image · <code>{container.image}</code></Typography>
          <Typography variant="caption">ID · <code>{container.containerId || 'Not reported'}</code></Typography>
          <Typography variant="caption">Ports · <code>{formatPorts(container.ports)}</code></Typography>
          {container.startedAt && <Typography variant="caption">Started · <time dateTime={container.startedAt}>{container.startedAt}</time></Typography>}
          {container.exit && (
            <Typography variant="caption">Exit · {container.exit.code} at {container.exit.finishedAt}
              {container.exit.oomKilled && ' · Out of memory'}{container.exit.engineError && ' · Engine error'}
            </Typography>
          )}
        </Stack>
      </Box>
    </Stack>
  );
}

export default function ContainersPage() {
  const { project: activeProject, stack: activeStack } = useWorkspace();
  const { snapshot, can } = useAccess();
  const scope = [activeProject, activeStack, snapshot?.userId, can('OmnitronProject.listStacks'), can('OmnitronInfra.listContainers'),
    can('OmnitronInfra.getContainerLogs'), can('OmnitronInfra.startContainer'), can('OmnitronInfra.stopContainer'),
    can('OmnitronInfra.removeContainer'), can('OmnitronInfra.storageActivity')];
  return <ContainerInventory key={JSON.stringify(scope)} />;
}

function ContainerInventory() {
  const { activeProject, activeStack, visibleStackName, namespacePrefixes } = useStackContext();
  const { can } = useAccess();
  const canReadStacks = can('OmnitronProject.listStacks');
  const fetchStacks = useProjectStore((state) => state.fetchStacks);
  const inventory = useProjectStore((state) => activeProject ? state.stacksByProject[activeProject] : undefined);
  const inventoryError = useProjectStore((state) => activeProject ? state.stackReadErrors[activeProject] : null);
  // The status bar owns ongoing refresh. Direct entry only fills an unknown
  // scope, through the same store action that deduplicates concurrent readers.
  useEffect(() => {
    if (activeProject && canReadStacks && inventory === undefined) void fetchStacks(activeProject);
  }, [activeProject, canReadStacks, inventory, fetchStacks]);
  const selected = activeStack && canReadStacks ? inventory?.find(stack => stack.name === activeStack) : undefined;
  const readLocal = can('OmnitronInfra.listContainers') && (!activeStack || selected?.type === 'local');
  const stacks = useScopedStacks();
  const remoteStacks = stacks.filter(s => canReadStacks && s.type !== 'local');
  const localStacks = stacks.filter(s => canReadStacks && s.type === 'local');
  const readActivity = readLocal && can('OmnitronInfra.storageActivity');
  // One shared polling loop (see `use-polled-resource`): no overlapping
  // requests when the daemon is slow, no polling from a hidden tab, and a
  // failed poll no longer blanks the table — it used to set `[]`, so the view
  // an operator was reading disappeared exactly when something went wrong.
  const {
    data: snapshot,
    loading,
    error,
    refresh: fetchContainers,
  } = usePolledResource(
    async () => {
      // Only a read begun after the missing acknowledgement can settle it.
      const operations = useProjectStore.getState().containerOperations;
      // The owner already has the job ledger. This never executes a filesystem probe.
      const [result, activity] = await Promise.all([
        infra.listContainers(),
        readActivity && typeof infra.storageActivity === 'function'
          ? infra.storageActivity().catch(() => null) : undefined,
      ]);
      if (!Array.isArray(result) || result.some(item => !item?.name || typeof item.name !== 'string' || typeof item.status !== 'string') ||
          new Set(result.map(item => item.name)).size !== result.length) {
        throw Error('The controller returned an invalid container inventory');
      }
      const ids = result.map(item => item.containerId).filter(Boolean);
      if (new Set(ids).size !== ids.length) throw Error('The controller returned duplicate container IDs');
      // Bind diagnostics to this inventory only. A previous run can still
      // appear in the engine's health log after a restart of the same ID.
      const now = Date.now();
      const items = result.map(item => ({
        ...item, observedAt: now, healthCheck: currentInstanceProbe(item), probeIssue: nativeProbeIssue(item, false, now),
      }));
      return { items, operations, activity };
    },
    {
      intervalMs: 10_000,
      enabled: readLocal,
      discardSuperseded: true,
      describeError: (err) =>
        `Could not ask the container runtime: ${err instanceof Error ? err.message : String(err)}`,
    }
  );

  const allContainers = snapshot?.items ?? null;
  const pending = useProjectStore(state => state.containerOperations);
  // Reconcile only an accepted, complete local read, never a filtered list or
  // a late response belonging to an unmounted reader.
  useLayoutEffect(() => {
    if (error || !snapshot?.operations.size) return;
    const byId = new Map(snapshot.items.flatMap(item => {
      const target = targetOf(item);
      return target ? [[target.expectedContainerId, item.status] as const] : [];
    }));
    for (const [id, request] of snapshot.operations) {
      if (request.state !== 'unconfirmed') continue;
      const status = byId.get(id);
      const confirmed = status === undefined ? byId.size === snapshot.items.length
        : request.action === 'Starting' ? status === 'running'
        : request.action === 'Stopping' && (status === 'exited' || status === 'dead');
      if (confirmed) changeContainerOperation(id, request);
    }
  }, [snapshot, error]);

  const [actionError, setActionError] = useState<string | null>(null);
  const [confirmRemove, setConfirmRemove] = useState<Container | null>(null);
  const [logsFor, setLogsFor] = useState<Container | null>(null);
  const [page, setPage] = useState(0);
  const [pageSize, setPageSize] = useState(25);
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<Filter>('Local total');
  const compact = useMediaQuery('(max-width:899px)');
  const search = useRef<HTMLInputElement>(null);

  function refresh() {
    return Promise.all([readLocal && fetchContainers(), activeProject && canReadStacks && fetchStacks(activeProject)]);
  }

  // Resolve deployment labels through the public registration. Container
  // names are user supplied and need not include a project or stack prefix.
  const containers = (allContainers ?? []).filter(container => {
    if (!activeProject) return true;
    if (!container.project || !container.stack) return !activeStack && container.project === activeProject;
    return visibleStackName(container.project, container.stack) !== null;
  });
  function owner(container: Container) {
    if (!container.project) return container.labels?.['omnitron.internal'] === 'true' ? 'Control plane' : 'Unassigned';
    if (!container.stack) return container.project;
    return activeProject ? `${activeProject} / ${visibleStackName(container.project, container.stack) ?? container.stack}`
      : `${container.project} / ${container.stack}`;
  }

  const loadingScope = Boolean(activeProject && canReadStacks && inventory === undefined);
  const stale = Boolean(error || loadingScope || (activeProject && canReadStacks && inventoryError));
  const canLog = can('OmnitronInfra.getContainerLogs');
  const canRemove = can('OmnitronInfra.removeContainer');
  const canStart = can('OmnitronInfra.startContainer');
  const canStop = can('OmnitronInfra.stopContainer');
  const byName = new Map(containers.map(item => [item.name, item]));
  function blocked(reviewed: Container, mutation: boolean) {
    if (stale) return 'Refresh the container inventory and stack locations before continuing.';
    const current = byName.get(reviewed.name);
    if (!current || !sameInstance(reviewed, current) || !targetOf(current)) {
      return 'This container was removed, restarted or replaced. Close this dialog and review the current inventory.';
    }
    if (!mutation) return null;
    if (current.lifecycleRestriction) return current.lifecycleRestriction;
    if (current.status !== reviewed.status) return 'The container status changed. Review it again before continuing.';
    return null;
  }

  async function operate(container: Container, operation: ContainerOperation['action']) {
    const target = targetOf(container);
    const { name } = container;
    if (!target || blocked(container, true)) return;
    const id = target.expectedContainerId;
    const request: ContainerOperation = { action: operation, state: 'pending' };
    if (!changeContainerOperation(id, undefined, request)) return;
    const current = () => useProjectStore.getState().containerOperations.get(id) === request;
    let lost = false;
    setActionError(null);
    try {
      const receipt = operation === 'Starting' ? await infra.startContainer(target)
        : operation === 'Stopping' ? await infra.stopContainer(target) : await infra.removeContainer(target);
      lost = typeof receipt?.success !== 'boolean';
      if (!lost && !receipt.success && current()) setActionError(`${operation} ${name} was not confirmed. Review the current container state.`);
    } catch (err) {
      lost = isRpcTimeout(err) || isLostRpcAcknowledgement(err);
      if (!lost && current()) setActionError(`${operation} ${name} failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      // Observe after both success and a lost receipt. Never replay the mutation.
      if (lost ? changeContainerOperation(id, request, { ...request, state: 'unconfirmed' }) : current()) {
        try { await fetchContainers(); }
        finally {
          if (operation === 'Removing') setConfirmRemove(review => review === container ? null : review);
          changeContainerOperation(id, request);
        }
      }
    }
  }

  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const matched = terms.length === 0 ? containers : containers.filter(item => {
    const text = [item.name, item.image, item.containerId, item.service, item.app, owner(item),
      formatPorts(item.ports), item.status, item.health, item.provisioning, item.error].join(' ').toLowerCase();
    return terms.every(term => text.includes(term));
  });
  const filtered = matched.filter(container => inFilter(container, filter));
  const currentPage = Math.min(page, Math.max(0, Math.ceil(filtered.length / pageSize) - 1));
  const pageRows = filtered.slice(currentPage * pageSize, (currentPage + 1) * pageSize);
  const filtering = terms.length > 0 || filter !== 'Local total';
  function clearFilters() {
    setQuery('');
    setFilter('Local total');
    setPage(0);
    search.current?.focus();
  }

  const identity = (container: Container) => (
    <ContainerIdentity container={container} scope={owner(container)} pending={pending.get(container.containerId ?? '')} />
  );
  const actions = (container: Container) => {
    const { name, lifecycleRestriction, status } = container;
    const operation = pending.get(container.containerId ?? '');
    const busy = stale || !!operation;
    const target = targetOf(container);
    const start = canStart && (status === 'exited' || status === 'created');
    const stop = canStop && status === 'running';
    const reason = lifecycleRestriction ?? (!container.containerId
      ? 'Immutable container ID unavailable.' : !target ? 'This daemon cannot verify the selected container.' : null);
    return (
      <Stack sx={{ gap: 0.5, minWidth: 0, whiteSpace: 'normal', alignItems: compact ? 'flex-start' : 'flex-end' }}>
        <Stack direction="row" sx={{ alignItems: 'center', justifyContent: compact ? 'flex-start' : 'flex-end', gap: 0.5, flexWrap: 'wrap' }}>
          {canLog && target && (
            <Button size="small" disabled={stale || operation?.state === 'pending'} aria-label={`Logs for ${name}`} startIcon={<LogsIcon />}
              onClick={() => setLogsFor(container)}>Logs</Button>
          )}
          {!reason && start && (
            <Button size="small" disabled={busy} aria-label={`Start container ${name}`} startIcon={<PlayIcon />}
              onClick={() => void operate(container, 'Starting')}>Start</Button>
          )}
          {!reason && stop && (
            <Button size="small" disabled={busy} aria-label={`Stop container ${name}`} startIcon={<StopIcon />}
              onClick={() => void operate(container, 'Stopping')}>Stop</Button>
          )}
          {!reason && canRemove && (
            <Button size="small" disabled={busy} color="error" aria-label={`Remove container ${name}`}
              onClick={() => setConfirmRemove(container)}>Remove</Button>
          )}
        </Stack>
        {reason && (
          <Box component="details" sx={{ overflowWrap: 'anywhere', fontSize: 13, '& summary': { cursor: 'pointer' } }}>
            <summary aria-label={`Read only. ${reason}`}>Read only</summary>
            <Typography variant="caption" color="text.secondary">{reason}</Typography>
          </Box>
        )}
      </Stack>
    );
  };

  const columns: ColumnDef<Container>[] = compact
    ? [{ key: 'summary', header: 'Container', render: item => (
      <Stack spacing={1} sx={{ py: 0.75, minWidth: 0, whiteSpace: 'normal' }}>
        {identity(item)}
        <ContainerCondition container={item} stale={stale} />
        {actions(item)}
      </Stack>
    ) }]
    : [
      { key: 'name', header: 'Container', render: identity },
      { key: 'status', header: 'Condition', render: item => <ContainerCondition container={item} stale={stale} /> },
      { key: 'actions', header: 'Actions', align: 'right', render: actions },
    ];

  const removeBlocked = confirmRemove && blocked(confirmRemove, true);
  return (
    <Stack spacing={2.5} sx={{ minWidth: 0, overflowWrap: 'anywhere' }}>
      {canRemove && readLocal && (
        <ConfirmDialog open={confirmRemove !== null} onClose={() => setConfirmRemove(null)}
          onConfirm={() => confirmRemove ? operate(confirmRemove, 'Removing') : undefined}
          disabled={!confirmRemove || !!removeBlocked || pending.has(confirmRemove.containerId ?? '')}
          title="Remove container?" confirmLabel="Remove" confirmColor="error"
          content={confirmRemove && (
            <Stack spacing={1} sx={{ overflowWrap: 'anywhere' }}>
              <Typography>Removing <b>{confirmRemove.name}</b> discards its writable layer. Mounted data is retained.</Typography>
              <Typography variant="body2">{owner(confirmRemove)} · {confirmRemove.image}</Typography>
              <Typography variant="caption" component="code">{confirmRemove.containerId}</Typography>
              {removeBlocked && <Alert severity="warning">{removeBlocked}</Alert>}
            </Stack>
          )} />
      )}
      {/* Header */}
      <Breadcrumbs
        links={[{ name: 'Containers' }]}
        action={
          <IconButton data-console-command="refresh" size="small" onClick={refresh} title="Refresh" aria-label="Refresh container inventory">
            <RefreshIcon />
          </IconButton>
        }
      />
      {readLocal && <Stack direction="row" spacing={1} useFlexGap sx={{ alignItems: 'center', flexWrap: 'wrap' }}>
        <Chip size="small" variant="outlined" label="Local node" />
        <Typography variant="caption" sx={{ color: 'text.secondary', flex: '1 1 15rem' }}>
          {activeProject ? `Containers owned by ${[activeProject, activeStack].filter(Boolean).join(' / ')} on this controller.` : "This controller's Docker engine, including control-plane and unassigned containers."}
        </Typography>
        {can('OmnitronInfra.observeStorage') && (!activeProject || (!inventoryError && localStacks.length > 0)) &&
          <ContainerStorage
            key={JSON.stringify([namespacePrefixes, localStacks.map(s => [s.name, s.runtimeScope])])}
            scopeLabel={(project, stack) => {
              if (!activeProject) return [project, stack].filter(Boolean).join(' / ');
              if (!project || !stack) return null;
              const name = visibleStackName(project, stack);
              const local = localStacks.find(s => s.name === name);
              if (!local || (local.runtimeScope && (local.runtimeScope.project !== project || local.runtimeScope.stack !== stack))) return null;
              return activeProject + ' / ' + name;
            }}
          />}
      </Stack>}
      {activeProject && (!canReadStacks || inventory === undefined || inventoryError) && (
        <Alert severity={inventoryError ? 'warning' : 'info'} variant="outlined">
          {!canReadStacks ? 'Stack locations are unavailable with your current permissions.'
            : inventoryError ? `Stack locations unavailable: ${inventoryError}` : 'Loading stack locations…'}
          {canReadStacks && inventoryError && <Button size="small" onClick={() => void fetchStacks(activeProject)}>Retry stack locations</Button>}
        </Alert>
      )}
      {readActivity && snapshot?.activity === null &&
        <Alert severity="warning">Storage activity unavailable. Batch reservations could not be verified.</Alert>}
      {readActivity && snapshot?.activity?.filter(item =>
        !activeProject || visibleStackName(item.project, item.stack) !== null
      ).map(({ project, stack, job, batch, lastCommitted, measuredAt, phase, pressure }) => (
        <Alert key={JSON.stringify([project, stack, job, batch])} severity={pressure || phase === 'reconcile' ? 'warning' : 'info'} variant="outlined">
          <Typography variant="subtitle2">
            {activeProject ?? project} / {activeProject ? visibleStackName(project, stack) : stack} · {job} · {phase === 'reconcile' ? 'Verify the last write before retrying'
              : pressure ? 'Storage admission paused' : phase === 'submitted' ? 'Write pending confirmation' : 'Space reserved'}
          </Typography>
          {pressure && <Typography variant="body2">
            {pressure.resource} · {pressure.reason}
            {pressure.requiredBytes != null && pressure.availableBytes != null &&
              ` · ${formatBytes(pressure.requiredBytes)} needed, ${formatBytes(pressure.availableBytes)} available after reserves`}
          </Typography>}
          <Typography variant="caption">
            Batch {batch} · Last confirmed {lastCommitted ?? '—'} · {error && 'Last known · '}
            <time dateTime={measuredAt}>{new Date(measuredAt).toLocaleString()}</time>
          </Typography>
        </Alert>
      ))}
      {actionError && (
        <Alert closable severity="warning" variant="outlined" onClose={() => setActionError(null)}>
          {actionError}
        </Alert>
      )}
      {selected && selected.type !== 'local' && <StackInfrastructure stack={selected} />}
      {activeProject && activeStack && canReadStacks && inventory && !inventoryError && !selected && (
        <Alert severity="warning">The selected stack is no longer listed. Select another stack to see its containers.</Alert>
      )}
      {!activeStack && remoteStacks.length > 0 && (
        <Typography variant="body2" sx={{ color: 'text.secondary' }}>
          Remote infrastructure:{' '}
          {remoteStacks.map((s, i) => (
            <span key={s.name}>
              {i > 0 && ', '}
              <Link component={RouterLink} to={stackHref(activeProject!, s.name)}>
                {s.name}
              </Link>
            </span>
          ))}
        </Typography>
      )}
      {!readLocal && (!activeStack || selected?.type === 'local') && <Alert severity="info">Your account cannot read this controller&apos;s container inventory.</Alert>}
      {readLocal && (
        <>
          <Stack spacing={1.25}>
            <Box data-console-command="search" sx={{ minWidth: 0, maxWidth: '38rem' }}>
              <SearchInput ref={search} aria-label="Search local containers" placeholder="Name, image, stack or port"
                value={query} onChange={value => { setQuery(value); setPage(0); }} clearTooltip="Clear container search"
                onKeyDown={event => {
                  if (event.key !== 'Escape' || !query || event.nativeEvent.isComposing) return;
                  event.preventDefault();
                  event.stopPropagation();
                  setQuery('');
                  setPage(0);
                }}
                sx={{ '&.Mui-focused': { outline: '2px solid', outlineColor: 'primary.main' } }} />
            </Box>
            <Stack direction="row" role="group" aria-label="Filter local containers"
              sx={{ gap: 0.75, flexWrap: 'wrap', alignItems: 'center' }}>
              {FILTERS.map(label => (
                <Button key={label} size="small" aria-pressed={filter === label}
                  variant={filter === label ? 'contained' : 'outlined'}
                  onClick={() => { setFilter(label); setPage(0); }} sx={{ gap: 0.75 }}>
                  <span>{label}</span>
                  <b>{allContainers === null || stale ? '—' : matched.filter(item => inFilter(item, label)).length}</b>
                </Button>
              ))}
              {filtering && <Button size="small" onClick={clearFilters}>Clear filters</Button>}
            </Stack>
            {loading && <Typography variant="caption" role="status">Reading local containers…</Typography>}
            {allContainers && !stale && (
              <Typography variant="caption" color="text.secondary" role="status">
                {filtered.length} of {containers.length} local containers
              </Typography>
            )}
            {stale && allContainers && (
              <Alert severity="warning">
                Container actions are paused until the inventory is current.
                <Button size="small" onClick={refresh}>Retry inventory</Button>
              </Alert>
            )}
          </Stack>
          <AdminDataTable<Container>
            scrollLabel="Local containers"
            columns={columns}
            data={pageRows}
            total={filtered.length}
            loading={loading}
            loadError={error}
            loadErrorLabels={{ partial: 'Showing the last available containers' }}
            emptyMessage={filtering ? 'No local containers match these filters.' : 'No local containers in this scope.'}
            rowKey={item => item.containerId ?? item.name}
            page={currentPage}
            pageSize={pageSize}
            onPageChange={setPage}
            onPageSizeChange={size => {
              setPageSize(size);
              setPage(0);
            }}
            dense
          />
          {canLog && logsFor && (
            <ContainerLogs key={logsFor.containerId} container={logsFor}
              blocked={blocked(logsFor, false)} onClose={() => setLogsFor(null)} />
          )}
        </>
      )}
    </Stack>
  );
}
