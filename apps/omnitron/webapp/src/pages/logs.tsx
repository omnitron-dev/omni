import { ArrowUpIcon } from '@omnitron-dev/prism/icons';
import { readLogIngestion } from '../../../src/shared/log-ingestion-reading';
import { readLogTail, type LogTail } from 'src/utils/log-tail';
/**
 * Logs Page — Production-grade streaming log viewer.
 *
 * Terminal-style dark log viewer with rich filtering, live streaming,
 * expandable row detail, a bounded live buffer, and level-based stats.
 *
 * This is the most-used page in the Omnitron Console.
 */

import { useState, useEffect, useCallback, useRef, useMemo } from 'react';
import { useSearchParams } from 'react-router-dom';
import Box from '@mui/material/Box';
import Typography from '@mui/material/Typography';
import Stack from '@mui/material/Stack';
import TextField from '@mui/material/TextField';
import MenuItem from '@mui/material/MenuItem';
import Button from '@mui/material/Button';
import ButtonGroup from '@mui/material/ButtonGroup';
import Chip from '@mui/material/Chip';
import IconButton from '@mui/material/IconButton';
import Tooltip from '@mui/material/Tooltip';
import Collapse from '@mui/material/Collapse';
import InputAdornment from '@mui/material/InputAdornment';
import { alpha, keyframes, useTheme } from '@mui/material/styles';

import { SearchIcon, RefreshIcon, PlayIcon, StopIcon, CloseIcon, TerminalIcon } from 'src/assets/icons';
import { Alert } from '@omnitron-dev/prism/components/alert';
import { Breadcrumbs } from 'src/components/page-breadcrumbs';
import { LogEntryRowView, logLevelColor } from 'src/components/log-entry-row';
import { Skeleton } from '@omnitron-dev/prism/components/skeleton';
import { useCopyToClipboard, useDebounce } from '@omnitron-dev/prism/core';
import { logs, daemon, nodes as nodesRpc } from 'src/netron/client';
import { useStackContext } from 'src/hooks/use-stack-context';
import { useActiveProjectStacks } from 'src/stores/project.store';
import { stacksInScope } from 'src/utils/stack-inventory';
import { useAccess } from 'src/auth/access';
import { usePolledResource } from 'src/hooks/use-polled-resource';
import { LogLevelFilter } from 'src/components/log-level-filter';
import { DEFAULT_LOG_LEVELS } from 'src/utils/log-levels';
import { legacyLogTargets, logCommand } from 'src/utils/log-location';

import type { LogQueryResult, LevelCount } from '@omnitron-dev/omnitron/dto/services';

// =============================================================================
// Constants
// =============================================================================

/**
 * The known levels in severity order, then any other a writer recorded, as
 * recorded — `medium`, `None`: an app that logs its own `level` field
 * overwrites the record's. Dropping those made the breakdown fall short of
 * the total beside it.
 */
function inLevelOrder(counts: readonly LevelCount[]): LevelCount[] {
  const rank = (level: string) => {
    const known = DEFAULT_LOG_LEVELS.indexOf(level);
    return known === -1 ? DEFAULT_LOG_LEVELS.length : known;
  };
  return [...counts].sort((a, b) => rank(a.level) - rank(b.level));
}

const MONO = "'JetBrains Mono', 'Fira Code', 'Cascadia Code', 'SF Mono', monospace";

const TIME_RANGES = [
  { key: 'live', label: 'Live', minutes: 0 },
  { key: '15m', label: '15m', minutes: 15 },
  { key: '1h', label: '1h', minutes: 60 },
  { key: '6h', label: '6h', minutes: 360 },
  { key: '24h', label: '24h', minutes: 1440 },
  { key: 'custom', label: 'Custom', minutes: -1 },
] as const;

type TimeRangeKey = (typeof TIME_RANGES)[number]['key'];
type HistoryPage = LogQueryResult & { bounds: { from?: string; to: string } };

function historyBounds(range: TimeRangeKey, from: string, to: string): HistoryPage['bounds'] {
  const now = Date.now();
  if (range === 'custom') {
    return {
      ...(from && { from: new Date(from).toISOString() }),
      to: new Date(to || now).toISOString(),
    };
  }
  const { minutes } = TIME_RANGES.find(item => item.key === range)!;
  return { from: new Date(now - minutes * 60_000).toISOString(), to: new Date(now).toISOString() };
}

const PAGE_SIZE = 100;
const STREAM_INTERVAL = 2000;
const SEARCH_DEBOUNCE = 300;
const SCROLL_THRESHOLD = 80; // px from bottom to consider "at bottom"

// Animations
const pulse = keyframes`
  0%, 100% { opacity: 1; }
  50%      { opacity: 0.5; }
`;

// =============================================================================
// Helpers
// =============================================================================

function parseLabelInput(input: string): Record<string, string> | undefined {
  if (!input.trim()) return undefined;
  const labels: Record<string, string> = {};
  for (const pair of input.split(',')) {
    const [k, v] = pair.split('=').map((s) => s.trim());
    if (k && v) labels[k] = v;
  }
  return Object.keys(labels).length > 0 ? labels : undefined;
}

function shortAppName(name: string): string {
  return name.slice(name.lastIndexOf('/') + 1);
}

// =============================================================================
// LogsPage — Main component
// =============================================================================

export default function LogsPage() {
  const { snapshot } = useAccess();
  const { activeProject, activeStack } = useStackContext();
  return <LogsReader key={JSON.stringify([snapshot?.userId, activeProject, activeStack])} />;
}

function LogsReader() {
  const { can } = useAccess();
  const canStream = can('OmnitronLogs.streamLogs');
  const canIngestion = can('OmnitronLogs.getIngestionStats');
  const canStats = can('OmnitronLogs.getLogStats');
  const ingestion = usePolledResource(() => logs.getIngestionStats(), {
    enabled: canIngestion, intervalMs: 5_000, resourceKey: Number(canIngestion),
  });
  const ingestionReading = readLogIngestion(ingestion.error ? null : ingestion.data);
  const theme = useTheme();
  const { activeProject, activeStack, namespacePrefixes, matchesNamespace } = useStackContext();
  const stacks = useActiveProjectStacks();
  const daemonMode = !activeProject;
  const canListDaemonApps = daemonMode && can('OmnitronDaemon.list');
  const daemonApps = usePolledResource(() => daemon.list(), {
    enabled: canListDaemonApps, paused: true, intervalMs: 15_000, resourceKey: canListDaemonApps ? 'daemon' : null,
  });
  const canReadNodes = can('OmnitronNodes.listNodes');
  const registry = usePolledResource(async () => (await nodesRpc.listNodes()).filter(node => !node.isLocal), {
    enabled: canReadNodes, paused: true, intervalMs: 15_000, resourceKey: canReadNodes ? 'nodes' : null,
  });
  const [params, setParams] = useSearchParams();
  const clipboard = useCopyToClipboard();

  // ---- Filters ----
  const app = params.get('app') ?? (daemonMode ? 'omnitron' : '');
  const nodeFilter = params.get('node') ?? '';
  const setApp = (value: string) => setParams((previous) => {
    const next = new URLSearchParams(previous);
    next.set('app', value);
    return next;
  }, { replace: true });
  const setNodeFilter = (value: string) => setParams((previous) => {
    const next = new URLSearchParams(previous);
    if (value) next.set('node', value); else next.delete('node');
    if (app.split('/')[1] === 'deployed') next.set('app', '');
    return next;
  }, { replace: true });
  const nodeNames = canReadNodes ? registry.data : null;
  const legacy = useMemo(() => legacyLogTargets(activeProject ?? '', activeStack, stacks, nodeNames ?? [], nodeFilter),
    [activeProject, activeStack, stacks, nodeNames, nodeFilter]);
  const legacyApp = Boolean(nodeFilter && app && legacy.available.has(app));
  const logNamespaces = useMemo(() => legacyApp ? [app.slice(0, app.lastIndexOf('/') + 1)] : namespacePrefixes,
    [app, legacyApp, namespacePrefixes]);
  // Keep an explicit deep link while the imported namespace or node inventory is loading.
  // The query always includes the workspace prefixes as well as the exact handle.
  /** The same list the Node dropdown shows, keyed for the row detail. */
  const nodeNameById = useMemo(
    () => Object.fromEntries((nodeNames ?? []).map(n => [n.id, n.name])),
    [nodeNames],
  );
  const selectedLevels = useMemo(() => [...new Set(params.getAll('level'))], [params]);
  const [searchInput, setSearchInput] = useState('');
  const debouncedSearch = useDebounce(searchInput.trim(), SEARCH_DEBOUNCE);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [labelInput, setLabelInput] = useState('');
  const [selectedTimeRange, setTimeRangeKey] = useState<TimeRangeKey>('live');
  const timeRangeKey = selectedTimeRange === 'live' && !canStream ? '1h' : selectedTimeRange;
  const [customFrom, setCustomFrom] = useState('');
  const [customTo, setCustomTo] = useState('');

  const isLive = timeRangeKey === 'live';
  const [paused, setPaused] = useState(false);
  const [newCount, setNewCount] = useState(0);
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const [isAtBottom, setIsAtBottom] = useState(true);
  const isAtTopRef = useRef(true);

  // Grouping the entire store is only needed at entry and on explicit refresh.
  const stats = usePolledResource(async () => (await logs.getLogStats()).byApp.map(item => item.app), {
    enabled: canStats, paused: true, intervalMs: 15_000, resourceKey: Number(canStats),
  });
  const loggedApps = stats.data;

  // ---- App filter options ----
  //
  const appOptions = useMemo(() => {
    // Project inventory includes remote applications before their first log reaches this controller.
    const known = daemonMode
      ? (canListDaemonApps ? daemonApps.data ?? [] : []).map(item => item.name)
      : stacksInScope(stacks, activeStack).flatMap(stack => stack.apps.map(item => item.handleKey));
    const values = [...new Set([...known, ...(loggedApps ?? []), ...legacy.available, ...(app ? [app] : [])])]
      .filter(name => matchesNamespace(name) || legacy.available.has(name)).sort();

    // Two values can render to one label — `main` and `acme/dev/main` both
    // display as `main`. Where that happens, show the full value: a dropdown
    // with two identical entries querying different data is worse than a long
    // one.
    const labelCounts = new Map<string, number>();
    for (const value of values) {
      const label = shortAppName(value);
      labelCounts.set(label, (labelCounts.get(label) ?? 0) + 1);
    }

    return values.map((value) => {
      const label = shortAppName(value);
      return { value, label: daemonMode || labelCounts.get(label)! > 1 ? value : label };
    });
  }, [daemonMode, canListDaemonApps, daemonApps.data, stacks, activeStack, loggedApps, legacy, app, matchesNamespace]);

  // Rows, counts and the inclusive live cursor share one identity. A denied
  // read clears them together, including when loading the next history page.
  const labels = parseLabelInput(labelInput);
  const filter = {
    ...(app && { app }),
    ...(activeProject && { appPrefixes: logNamespaces }),
    ...(selectedLevels.length && { level: selectedLevels }),
    ...(debouncedSearch && { search: debouncedSearch }),
    ...(nodeFilter && { nodeId: nodeFilter }),
    ...(labels && { labels }),
  };
  const ready = searchInput.trim() === debouncedSearch;
  const key = ready ? JSON.stringify([filter, timeRangeKey, customFrom, customTo]) : null;
  const live = usePolledResource<LogTail>(previous => readLogTail({ ...filter, tail: 100 }, previous), {
    intervalMs: STREAM_INTERVAL, enabled: ready && isLive, paused, resourceKey: isLive ? key : null,
  });

  // Pagination is an explicit continuation of this exact page. A refresh or
  // a new scope starts at offset zero and cannot consume an old continuation.
  const append = useRef<HistoryPage | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const history = usePolledResource<HistoryPage>(async previous => {
    const page = previous && append.current === previous ? previous : null;
    append.current = null;
    // Keep both ends of the original window. An offset alone cannot detect a
    // delayed insert or retention inside that window, so reread one boundary row.
    const bounds = page?.bounds ?? historyBounds(timeRangeKey, customFrom, customTo);
    const boundary = page?.entries.at(-1);
    const result = await logs.queryLogs({
      ...filter, ...bounds,
      limit: boundary ? PAGE_SIZE + 1 : PAGE_SIZE,
      offset: page && boundary ? page.entries.length - 1 : 0,
    });
    if (!page || !boundary) return { ...result, bounds };
    if (result.entries[0]?.id !== boundary.id || result.total !== page.total) {
      throw new Error('Log history changed during pagination. Refresh logs to read the updated list.');
    }
    return { ...result, bounds, entries: [...page.entries, ...result.entries.slice(1)] };
  }, { intervalMs: STREAM_INTERVAL, paused: true, enabled: ready && !isLive, resourceKey: isLive ? null : key });

  const loadMore = async () => {
    append.current = history.data;
    setLoadingMore(true);
    try { await history.refresh(); } finally { setLoadingMore(false); }
  };
  const { loading, error, refresh } = isLive ? live : history;
  const logRows = useMemo(() => live.data?.rows ?? history.data?.entries ?? [], [live.data, history.data]);
  const { total = 0, hasMore = false, byLevel: levelCounts = [] } = history.data ?? {};
  const tailLimited = live.data?.limited;
  useEffect(() => {
    const fresh = live.data?.newIds.size;
    if (!live.data) setNewCount(0);
    else if (fresh && !isAtTopRef.current) setNewCount(value => value + fresh);
  }, [live.data]);

  // Auto-scroll to top when new entries arrive (newest first)
  useEffect(() => {
    if (isAtTopRef.current && scrollContainerRef.current) {
      const el = scrollContainerRef.current;
      requestAnimationFrame(() => {
        el.scrollTop = 0;
      });
    }
  }, [logRows]);

  // ---- Scroll tracking ----
  const handleScroll = useCallback(() => {
    const el = scrollContainerRef.current;
    if (!el) return;
    const atTop = el.scrollTop < SCROLL_THRESHOLD;
    isAtTopRef.current = atTop;
    setIsAtBottom(atTop); // reuse state name for "at newest position"
    if (atTop) setNewCount(0);
  }, []);

  const scrollToTop = useCallback(() => {
    const el = scrollContainerRef.current;
    if (!el) return;
    el.scrollTo({ top: 0, behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
    setNewCount(0);
  }, []);

  // ---- Level toggle ----
  const setLevels = (levels: string[]) => setParams(previous => {
    const next = new URLSearchParams(previous);
    next.delete('level');
    for (const level of levels) next.append('level', level);
    return next;
  }, { replace: true });

  // ---- Clear all filters ----
  const clearFilters = () => {
    setParams(previous => {
      const next = new URLSearchParams(previous);
      next.delete('level');
      next.delete('node');
      // An absent app defaults to this daemon's own logs in the global view.
      if (daemonMode) next.set('app', '');
      else next.delete('app');
      return next;
    }, { replace: true });
    setSearchInput('');
    setLabelInput('');
    setTimeRangeKey('1h');
    setCustomFrom('');
    setCustomTo('');
  };

  const hasActiveFilters =
    app !== '' ||
    nodeFilter !== '' ||
    selectedLevels.length > 0 ||
    debouncedSearch !== '' ||
    labelInput !== '';

  // ---- Level breakdown ----
  //
  // Of the rows the count beside it counts: the query's own breakdown, or,
  // live, the entries on screen. It was the whole table's levels, refetched
  // on every change of filter and narrowed by none of them.
  const levelBreakdown = useMemo(() => {
    if (!isLive) return inLevelOrder(levelCounts);
    const onScreen = new Map<string, number>();
    for (const row of logRows) onScreen.set(row.level, (onScreen.get(row.level) ?? 0) + 1);
    return inLevelOrder([...onScreen].map(([level, count]) => ({ level, count })));
  }, [isLive, levelCounts, logRows]);

  // ==========================================================================
  // Render
  // ==========================================================================

  return (
    <Box sx={{ display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0, minWidth: 0 }}>
      {/* ================================================================== */}
      {/* Filter Bar — glass-morphism header                                 */}
      {/* ================================================================== */}
      <Box
        sx={{
          position: 'relative',
          flexShrink: 0,
          zIndex: 10,
          mb: 2,
          p: { xs: 1.5, sm: 2 },
          borderRadius: 2,
          bgcolor: 'background.paper',
          border: '1px solid',
          borderColor: 'divider',
        }}
      >
        {/* Row 1: Title + controls */}
        <Breadcrumbs
          links={[{ name: 'Logs' }]}
          sx={{ mb: 1.5 }}
          action={
            <Stack direction="row" spacing={0.5} sx={{
              alignItems: "center", flexWrap: 'wrap'
            }}>
              {canIngestion && <Tooltip title={`Current node: ${ingestionReading.detail}`}>
                <Chip size="small" color={ingestionReading.severity} variant="outlined" label={ingestionReading.title} />
              </Tooltip>}
              {isLive && (
                <Chip
                  label={paused ? 'PAUSED' : 'LIVE TAIL'}
                  size="small"
                  sx={{
                    height: 20,
                    fontSize: 10,
                    fontWeight: 700,
                    fontFamily: MONO,
                    letterSpacing: '0.08em',
                    bgcolor: paused ? alpha('#f59e0b', 0.15) : alpha('#22c55e', 0.15),
                    color: theme.palette[paused ? 'warning' : 'success'][theme.palette.mode === 'light' ? 'dark' : 'light'],
                    animation: !paused ? `${pulse} 2s ease-in-out infinite` : undefined,
                    border: '1px solid',
                    borderColor: paused ? alpha('#f59e0b', 0.3) : alpha('#22c55e', 0.3),
                  }}
                />
              )}
              {isLive && (
                <Tooltip title={paused ? 'Resume streaming' : 'Pause streaming'}>
                  <IconButton size="small" onClick={() => setPaused((v) => !v)} sx={{ color: theme.palette[paused ? 'warning' : 'success'][theme.palette.mode === 'light' ? 'dark' : 'light'] }}>
                    {paused ? <PlayIcon /> : <StopIcon />}
                  </IconButton>
                </Tooltip>
              )}
              <Tooltip title="Refresh (R)">
                <IconButton data-console-command="refresh" aria-label="Refresh logs" disabled={!ready || loadingMore}
                  size="small"
                  onClick={() => {
                    void refresh();
                    if (canStats) void stats.refresh();
                    if (canListDaemonApps) void daemonApps.refresh();
                  }}
                >
                  <RefreshIcon />
                </IconButton>
              </Tooltip>
              {hasActiveFilters && (
                <Tooltip title="Clear all filters">
                  <IconButton size="small" onClick={clearFilters} sx={{ color: 'error.main' }}>
                    <CloseIcon />
                  </IconButton>
                </Tooltip>
              )}
            </Stack>
          }
        />

        {activeProject && app && !matchesNamespace(app) && !legacyApp && <Alert severity="info">
          The selected application has no verified placement in this workspace.
        </Alert>}
        {legacy.observed && !legacyApp && <Alert severity="info" sx={{ mb: 1.5 }}>
          {legacy.available.size ? 'Select an application to read this node’s older deployed records.'
            : !canReadNodes ? 'Reading this stack’s older deployed records requires access to the node registry.'
            : registry.error ? 'Node registry unavailable. Older deployed records cannot be attributed to this stack.'
            : nodeFilter ? 'No legacy application handle is confirmed for this stack on the selected node.'
            : 'Some applications report the older deployed namespace. Select their node and application to read those records.'}
        </Alert>}
        {/* Row 2: App + Search + Labels */}
        <Stack
          direction="row"
          spacing={1.5}
          useFlexGap
          sx={{
            flexWrap: "wrap",
            mb: 1.5
          }}>
            <TextField
              select
              size="small"
              label="Application"
              value={app}
              onChange={(e) => setApp(e.target.value)}
              sx={{
                minWidth: 0, flex: '1 1 160px',
                '& .MuiInputBase-root': { fontFamily: MONO, fontSize: 12 },
                '& .MuiInputLabel-root': { fontSize: 12 },
              }}
            >
              <MenuItem value="">
                <em>All Apps</em>
              </MenuItem>
              {appOptions.map(({ value, label }) => (
                <MenuItem key={value} value={value} sx={{ fontFamily: MONO, fontSize: 12 }}>
                  {label}
                </MenuItem>
              ))}
            </TextField>

          {/* Node selector — only visible when cluster has multiple nodes */}
          {nodeNames && nodeNames.length > 0 && (
            <TextField
              select
              size="small"
              label="Node"
              value={nodeFilter}
              onChange={(e) => setNodeFilter(e.target.value)}
              sx={{
                minWidth: 0, flex: '1 1 150px',
                '& .MuiInputBase-root': { fontFamily: MONO, fontSize: 12 },
                '& .MuiInputLabel-root': { fontSize: 12 },
              }}
            >
              <MenuItem value="">
                <em>All Nodes</em>
              </MenuItem>
              {nodeNames.map((node) => (
                <MenuItem key={node.id} value={node.id} sx={{ fontFamily: MONO, fontSize: 12 }}>
                  {node.name}
                </MenuItem>
              ))}
            </TextField>
          )}

          <TextField data-console-command="search"
            size="small"
            placeholder="Search messages..."
            label="Search messages"
            value={searchInput}
            onChange={(e) => setSearchInput(e.target.value)}
            slotProps={{
              input: {
                startAdornment: (
                  <InputAdornment position="start">
                    <SearchIcon sx={{ fontSize: 16, color: 'text.secondary' }} />
                  </InputAdornment>
                ),
              },
            }}
            sx={{
              flex: '2 1 220px',
              minWidth: 0,
              '& .MuiInputBase-root': { fontFamily: MONO, fontSize: 12 },
            }}
          />

          <Button
            size="small"
            aria-expanded={filtersOpen}
            aria-controls="log-filter-options"
            variant={filtersOpen ? 'outlined' : 'text'}
            onClick={() => setFiltersOpen((open) => !open)}
          >
            Filters{(selectedLevels.length > 0 || labelInput || timeRangeKey !== 'live') ? ` · ${Number(selectedLevels.length > 0) + Number(!!labelInput) + Number(timeRangeKey !== 'live')}` : ''}
          </Button>
        </Stack>

        {nodeFilter && (
          <Typography variant="caption" sx={{ display: 'block', mb: 1, color: 'text.secondary' }}>
            Replicated logs from {nodeNameById[nodeFilter] ?? nodeFilter}. An empty result does not prove that an operation was not attempted.
          </Typography>
        )}
        <Collapse in={filtersOpen} id="log-filter-options">
          <Box sx={{ pt: 1, pb: 1.5 }}>
            <TextField
              size="small"
              placeholder="key=val, key2=val2"
              label="Labels"
              value={labelInput}
              onChange={(e) => setLabelInput(e.target.value)}
              sx={{
                width: '100%', maxWidth: 480, minWidth: 0,
                '& .MuiInputBase-root': { fontFamily: MONO, fontSize: 12 },
              }}
            />
          </Box>
        {app && (
          <Stack direction="row" spacing={1} sx={{ alignItems: 'center', flexWrap: 'wrap', mb: 1, minWidth: 0 }}>
            <Typography component="code" variant="caption" sx={{ fontFamily: MONO, overflowWrap: 'anywhere' }}>
              {logCommand(app, nodeFilter)}
            </Typography>
            <Button size="small" onClick={() => void clipboard.copy(logCommand(app, nodeFilter))}>
              {clipboard.state === 'success' ? 'Copied' : clipboard.state === 'error' ? 'Retry copy' : 'Copy app/node command'}
            </Button>
          </Stack>
        )}

        {/* Row 3: Levels + Time range */}
        <Stack
          direction="row"
          spacing={2}
          useFlexGap
          sx={{
            alignItems: "center",
            flexWrap: "wrap"
          }}>
          <LogLevelFilter selected={selectedLevels} counts={new Map(levelBreakdown.map(row => [row.level, row.count]))} onChange={setLevels} />

          {/* Divider */}
          <Box sx={{ width: '1px', height: 20, bgcolor: 'text.disabled', mx: 0.5 }} />

          {/* Time range */}
          <ButtonGroup size="small" variant="outlined" sx={{ flexWrap: 'wrap', maxWidth: '100%', rowGap: 0.5 }}>
            {TIME_RANGES.filter(range => range.key !== 'live' || canStream).map((range) => {
              const active = timeRangeKey === range.key;
              return (
                <Button
                  key={range.key}
                  aria-pressed={active}
                  onClick={() => setTimeRangeKey(range.key)}
                  variant={active ? 'contained' : 'outlined'}
                  sx={{
                    minWidth: range.key === 'live' ? 52 : 36,
                    px: 1,
                    fontSize: 11,
                    fontFamily: MONO,
                    fontWeight: active ? 700 : 400,
                    ...(range.key === 'live' && active
                      ? {
                          bgcolor: alpha('#22c55e', 0.2),
                          color: theme.palette.success[theme.palette.mode === 'light' ? 'dark' : 'light'],
                          borderColor: alpha('#22c55e', 0.4),
                          '&:hover': { bgcolor: alpha('#22c55e', 0.3) },
                        }
                      : {}),
                  }}
                >
                  {range.label}
                </Button>
              );
            })}
          </ButtonGroup>

          {/* Custom date pickers */}
          {timeRangeKey === 'custom' && (
            <Stack direction="row" spacing={1} sx={{
              alignItems: "center", flexWrap: 'wrap'
            }}>
              <TextField
                type="datetime-local"
                size="small"
                value={customFrom}
                onChange={(e) => setCustomFrom(e.target.value)}
                label="From"
                sx={{
                  width: 200, maxWidth: '100%', minWidth: 0,
                  '& .MuiInputBase-root': { fontSize: 11, fontFamily: MONO },
                  '& .MuiInputLabel-root': { fontSize: 11 },
                }}
                slotProps={{ inputLabel: { shrink: true } }}
              />
              <TextField
                type="datetime-local"
                size="small"
                value={customTo}
                onChange={(e) => setCustomTo(e.target.value)}
                label="To"
                sx={{
                  width: 200, maxWidth: '100%', minWidth: 0,
                  '& .MuiInputBase-root': { fontSize: 11, fontFamily: MONO },
                  '& .MuiInputLabel-root': { fontSize: 11 },
                }}
                slotProps={{ inputLabel: { shrink: true } }}
              />
            </Stack>
          )}
        </Stack>
        </Collapse>
      </Box>
      {/* ================================================================== */}
      {/* Stats Bar                                                          */}
      {/* ================================================================== */}
      <Stack
        direction="row"
        sx={{
          alignItems: "center",
          justifyContent: "space-between",
          flexWrap: 'wrap', gap: 1,
          mb: 1,
          px: 0.5
        }}>
        <Stack direction="row" spacing={2} sx={{
          alignItems: "center", flexWrap: 'wrap'
        }}>
          <Typography
            variant="caption"
            sx={{ fontFamily: MONO, fontSize: 11, color: 'text.secondary' }}
          >
            {loading
              ? 'Loading...'
              : isLive
                ? `${logRows.length.toLocaleString()} entries`
                : `Showing ${logRows.length.toLocaleString()} of ${total.toLocaleString()}`}
          </Typography>

          {!loading && levelBreakdown.length > 0 && (
            <Stack direction="row" spacing={1.5} sx={{
              alignItems: "center", flexWrap: 'wrap'
            }}>
              <Box sx={{ width: '1px', height: 12, bgcolor: 'divider' }} />
              {levelBreakdown.map((entry) => (
                <Stack key={entry.level} direction="row" spacing={0.5} sx={{
                  alignItems: "center"
                }}>
                  <Box
                    sx={{
                      width: 5,
                      height: 5,
                      borderRadius: '50%',
                      bgcolor: logLevelColor(entry.level, theme),
                    }}
                  />
                  <Typography
                    variant="caption"
                    sx={{
                      fontFamily: MONO,
                      fontSize: 10,
                      color: 'text.secondary',
                    }}
                  >
                    {entry.level}: {entry.count.toLocaleString()}
                  </Typography>
                </Stack>
              ))}
            </Stack>
          )}
        </Stack>

        {isLive && !paused && !error && (
          <Typography
            variant="caption"
            sx={{
              fontFamily: MONO,
              fontSize: 10,
              color: theme.palette[tailLimited ? 'warning' : 'success'][theme.palette.mode === 'light' ? 'dark' : 'light'],
              animation: `${pulse} 2s ease-in-out infinite`,
            }}
          >
            {tailLimited ? 'Tail window filled · use history for the full record' : 'Recent tail · every 2s · up to 50 events per poll'}
          </Typography>
        )}
      </Stack>
      {/* ================================================================== */}
      {/* Error banner                                                       */}
      {/* ================================================================== */}
      {error && (
        <Alert
          severity="error"
          variant="outlined"
          sx={{ mb: 1, fontFamily: MONO, fontSize: 12 }}
        >
          {error}{logRows.length > 0 && " Showing the last received entries."}
        </Alert>
      )}
      {/* ================================================================== */}
      {/* Log Viewer — Terminal-style container                               */}
      {/* ================================================================== */}
      <Box
        sx={{
          position: 'relative',
          flex: 1,
          minHeight: 320,
          flexShrink: 0,
          borderRadius: 2,
          overflow: 'hidden',
          border: '1px solid',
          borderColor: 'divider',
          bgcolor: 'background.paper',
        }}
      >
        {/* Terminal title bar */}
        <Box
          sx={{
            display: 'flex',
            alignItems: 'center',
            height: 32,
            px: 1.5,
            bgcolor: 'action.hover',
            borderBottom: '1px solid',
            borderColor: 'divider',
          }}
        >
          <TerminalIcon sx={{ fontSize: 16, color: 'text.secondary', mr: 1 }} />
          <Typography
            variant="caption"
            sx={{ fontFamily: MONO, fontSize: 10, color: 'text.secondary', letterSpacing: '0.04em', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
          >
            {daemonMode ? 'omnitron-daemon' : 'omnitron-logs'}
            {app ? ` — ${app}` : ''}
          </Typography>
        </Box>

        {/* Scrollable log area */}
        <Box
          ref={scrollContainerRef}
          onScroll={handleScroll}
          sx={{
            height: 'calc(100% - 32px)',
            overflowY: 'auto',
            overflowX: 'hidden',
            py: 0.5,
            // Custom scrollbar
            '&::-webkit-scrollbar': { width: 6 },
            '&::-webkit-scrollbar-track': { bgcolor: 'transparent' },
            '&::-webkit-scrollbar-thumb': {
              bgcolor: 'action.selected',
              borderRadius: 3,
              '&:hover': { bgcolor: 'text.disabled' },
            },
          }}
        >
          {loading ? (
            <Stack spacing={0.25} sx={{ p: 1.5 }}>
              {Array.from({ length: 20 }, (_, i) => (
                <Skeleton
                  key={i}
                  height={18}
                  sx={{
                    bgcolor: 'action.hover',
                    borderRadius: 0.5,
                    animationDuration: `${1.5 + (i % 5) * 0.2}s`,
                  }}
                />
              ))}
            </Stack>
          ) : error && !logRows.length ? null : logRows.length === 0 ? (
            <Stack
              sx={{
                alignItems: "center",
                justifyContent: "center",
                height: '100%',
                py: 8
              }}>
              <TerminalIcon sx={{ fontSize: 40, color: 'text.disabled', mb: 1.5 }} />
              <Typography
                sx={{
                  fontFamily: MONO,
                  fontSize: 12,
                  color: 'text.secondary',
                  textAlign: 'center',
                }}
              >
                No log entries match the current filters.
              </Typography>
              <Typography
                sx={{
                  fontFamily: MONO,
                  fontSize: 11,
                  color: 'text.secondary',
                  mt: 0.5,
                }}
              >
                {hasActiveFilters ? 'Try adjusting your filters.' : 'Waiting for log data...'}
              </Typography>
            </Stack>
          ) : (
            <>
              {/* Load more button at top (for paginated mode) */}
              {hasMore && !isLive && (
                <Stack
                  sx={{
                    alignItems: "center",
                    py: 1
                  }}>
                  <Button
                    size="small"
                    variant="text"
                    onClick={loadMore}
                    disabled={loadingMore}
                    sx={{
                      fontFamily: MONO,
                      fontSize: 10,
                      color: theme.palette.info[theme.palette.mode === 'light' ? 'dark' : 'light'],
                      textTransform: 'none',
                      '&:hover': { bgcolor: alpha('#58a6ff', 0.08) },
                    }}
                  >
                    {loadingMore ? 'Loading...' : `Load older entries (${(total - logRows.length).toLocaleString()} remaining)`}
                  </Button>
                </Stack>
              )}

              {/* Log rows — newest at bottom for live, newest at top for paginated */}
              {logRows.map((log) => (
                <LogEntryRowView key={log.id} log={log} selectedApp={app} isNew={live.data?.newIds.has(log.id) ?? false} nodeNames={nodeNameById} />
              ))}
            </>
          )}
        </Box>

        {isLive && !isAtBottom && (
          <Button
            size="small"
            variant="contained"
            onClick={scrollToTop}
            aria-label={newCount ? `Jump to latest logs, ${newCount} new entries` : 'Jump to latest logs'}
            data-console-command="latest"
            startIcon={<ArrowUpIcon />}
            sx={{
              position: 'absolute',
              bottom: { xs: 12, sm: 16 },
              right: { xs: 12, sm: 16 },
              minHeight: { xs: 44, sm: 36 },
              px: 1.5,
              gap: 0.75,
              bgcolor: 'background.paper',
              color: 'primary.main',
              border: 1,
              borderColor: 'divider',
              boxShadow: theme.shadows[3],
              '&:hover': { bgcolor: 'action.hover' },
              '& .MuiButton-startIcon': { mr: 0.25 },
            }}
          >
            Latest
            {newCount > 0 && (
              <Box
                component="span"
                aria-hidden="true"
                sx={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  minWidth: 22,
                  height: 22,
                  px: 0.75,
                  borderRadius: 0.75,
                  bgcolor: 'primary.main',
                  color: 'primary.contrastText',
                  fontSize: 11,
                  fontWeight: 600,
                  lineHeight: 1,
                  fontVariantNumeric: 'tabular-nums',
                }}
              >
                {newCount > 999 ? '999+' : newCount}
              </Box>
            )}
          </Button>
        )}
      </Box>
    </Box>
  );
}
