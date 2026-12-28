import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Box, Button, Chip, IconButton, MenuItem, Stack, TextField, Tooltip, Typography } from '@omnitron-dev/prism/ui';
import { useTheme } from '@mui/material/styles';
import { Alert } from '@omnitron-dev/prism/components/alert';
import { SearchInput } from '@omnitron-dev/prism/components/search-input';
import { useCopyToClipboard, useDebounce } from '@omnitron-dev/prism/core';
import { readLogIngestion } from '../../../src/shared/log-ingestion-reading';
import { isQueryLogLevel } from '../../../src/shared/log-levels';
import { RefreshIcon, PlayIcon, StopIcon } from 'src/assets/icons';
import { Breadcrumbs } from 'src/components/page-breadcrumbs';
import { TelemetryResetAction } from 'src/components/telemetry-reset-action';
import { LogResults } from 'src/components/log-results';
import { logLevelColor } from 'src/components/log-entry-row';
import { readLogTail, type LogTail } from 'src/utils/log-tail';
import { TIME_RANGES, aroundEvent, historyBounds, rangeError, logLabels, type TimeRangeKey, type LogWindow } from 'src/utils/log-filters';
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

const PAGE_SIZE = 100;
const STREAM_INTERVAL = 2000;
const SEARCH_DEBOUNCE = 300;
type HistoryPage = LogQueryResult & { bounds: LogWindow };

const localTime = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
function windowText(bounds: LogWindow) {
  const end = localTime.format(new Date(bounds.to));
  return bounds.from ? localTime.format(new Date(bounds.from)) + ' – ' + end : 'Until ' + end;
}

function shortAppName(name: string): string {
  return name.slice(name.lastIndexOf('/') + 1);
}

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
  const debouncedLabels = useDebounce(labelInput.trim(), SEARCH_DEBOUNCE);
  const [trace, setTrace] = useState<{ id: string; bounds: LogWindow } | null>(null);
  const filterToggle = useRef<HTMLButtonElement>(null);
  const searchBox = useRef<HTMLInputElement>(null);
  const traceExit = useRef<HTMLButtonElement>(null);
  const [selectedTimeRange, setTimeRangeKey] = useState<TimeRangeKey>('live');
  const timeRangeKey = selectedTimeRange === 'live' && !canStream ? '1h' : selectedTimeRange;
  const [customFrom, setCustomFrom] = useState('');
  const [customTo, setCustomTo] = useState('');

  const isLive = !trace && timeRangeKey === 'live';
  const [paused, setPaused] = useState(false);
  // A reset invalidates the inclusive tail cursor as well as retained history pages.
  const [revision, setRevision] = useState(0);
  // Grouping the entire store is only needed at entry and on explicit refresh.
  const stats = usePolledResource(async () => (await logs.getLogStats()).byApp.map(item => item.app), {
    enabled: canStats, paused: true, intervalMs: 15_000, resourceKey: revision,
  });
  const loggedApps = stats.data;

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
  const { labels, error: labelError } = logLabels(labelInput);
  const timeError = timeRangeKey === 'custom' ? rangeError(customFrom, customTo) : null;
  const validation = labelError || timeError;
  const ready = !validation && searchInput.trim() === debouncedSearch && labelInput.trim() === debouncedLabels;
  // Trace inspection temporarily removes message predicates, never the workspace,
  // node or application boundary. queryLogs alone has a public traceId predicate.
  const filter = {
    ...(app && { app }),
    ...(activeProject && { appPrefixes: logNamespaces }),
    ...(nodeFilter && { nodeId: nodeFilter }),
    ...(!trace && selectedLevels.length && { level: selectedLevels }),
    ...(!trace && debouncedSearch && { search: debouncedSearch }),
    ...(!trace && labels && { labels }),
  };
  const key = ready ? JSON.stringify([filter, trace, timeRangeKey, customFrom, customTo, revision]) : null;
  const live = usePolledResource<LogTail>(previous => readLogTail({ ...filter, tail: 100 }, previous), {
    intervalMs: STREAM_INTERVAL, enabled: ready && isLive, paused, resourceKey: isLive ? key : null,
  });

  // Pagination is an explicit continuation of this exact page. A refresh or
  // a new scope starts at offset zero and cannot consume an old continuation.
  const append = useRef<HistoryPage | null>(null);
  const [continuation, setContinuation] = useState<HistoryPage | null>(null);
  const history = usePolledResource<HistoryPage>(async previous => {
    const page = previous && append.current === previous ? previous : null;
    append.current = null;
    // Keep both ends of the original window. An offset alone cannot detect a
    // delayed insert or retention inside that window, so reread one boundary row.
    const bounds = page?.bounds ?? trace?.bounds ?? historyBounds(timeRangeKey, customFrom, customTo);
    const boundary = page?.entries.at(-1);
    const result = await logs.queryLogs({
      ...filter, ...bounds, ...(trace && { traceId: trace.id }),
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
    const page = history.data;
    if (!page) return;
    append.current = page;
    setContinuation(page);
    try { await history.refresh(); } finally { setContinuation(value => value === page ? null : value); }
  };
  const loadingMore = !!continuation && history.data === continuation;
  const { loading, error, refresh } = isLive ? live : history;
  const logRows = useMemo(() => live.data?.rows ?? history.data?.entries ?? [], [live.data, history.data]);
  const { total = 0, hasMore = false, byLevel: levelCounts = [] } = history.data ?? {};
  const tailLimited = live.data?.limited;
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
    setTimeRangeKey(canStream ? 'live' : '1h');
    setCustomFrom('');
    setCustomTo('');
  };

  const hasActiveFilters =
    app !== '' ||
    nodeFilter !== '' ||
    selectedLevels.length > 0 ||
    searchInput !== '' ||
    timeRangeKey !== (canStream ? 'live' : '1h') ||
    labelInput !== '';

  // History counts the entire query window. The live tail counts only retained entries.
  const levelBreakdown = useMemo(() => {
    if (!isLive) return inLevelOrder(levelCounts);
    const onScreen = new Map<string, number>();
    for (const row of logRows) onScreen.set(row.level, (onScreen.get(row.level) ?? 0) + 1);
    return inLevelOrder([...onScreen].map(([level, count]) => ({ level, count })));
  }, [isLive, levelCounts, logRows]);

  const extraCount = Number(selectedLevels.length > 0) + Number(!!labelInput.trim()) + Number(timeRangeKey !== 'live');
  const dismissFilters = () => {
    setFiltersOpen(false);
    filterToggle.current?.focus();
  };
  const refreshAll = () => {
    void refresh();
    if (canStats) void stats.refresh();
    if (canListDaemonApps) void daemonApps.refresh();
    if (canReadNodes) void registry.refresh();
  };
  const traceOpen = useRef(false);
  useLayoutEffect(() => {
    if (trace) traceExit.current?.focus();
    else if (traceOpen.current) searchBox.current?.focus();
    traceOpen.current = !!trace;
  }, [trace]);
  const bounds = history.data?.bounds;
  const openTrace = useCallback((id: string, timestamp: Date) => {
    setTrace({ id, bounds: bounds ?? aroundEvent(timestamp) });
  }, [bounds]);
  const settled = live.data || history.data;
  const quickRange = isLive || (!canStream && timeRangeKey === '24h') ? '1h' : canStream ? 'live' : '24h';
  const hasNodePicker = !!nodeFilter || !!nodeNames?.length;
  const fieldStyle = { flex: '1 1 10rem', minWidth: 0, '& .MuiInputBase-root': { fontSize: 13 } };
  const command = app && logCommand(app, nodeFilter);

  return <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1, height: '100%', minHeight: 0, minWidth: 0 }}>
    <Breadcrumbs links={[{ name: 'Logs' }]} sx={{ mb: 0 }}
      action={<Stack direction="row" sx={{ alignItems: 'center', gap: 0.5 }}>
        {canIngestion && !ingestion.loading && <Tooltip title={`Current node: ${ingestionReading.detail}`}>
          <Chip size="small" tabIndex={0} color={ingestionReading.severity} variant="outlined"
            label={ingestionReading.title} sx={{ maxWidth: '100%' }} />
        </Tooltip>}
        {isLive && <Button size="small" aria-label={paused ? 'Resume streaming' : 'Pause streaming'}
          startIcon={paused ? <PlayIcon /> : <StopIcon />} onClick={() => setPaused(value => !value)}>
          {paused ? 'Resume' : 'Pause'}
        </Button>}
        <Tooltip title="Refresh logs (R)">
          <span><IconButton data-console-command="refresh" aria-label="Refresh logs" disabled={!ready || loadingMore}
            onClick={refreshAll}><RefreshIcon /></IconButton></span>
        </Tooltip>
        {!trace && hasActiveFilters && <Button size="small" aria-label="Clear all filters" onClick={clearFilters}>Clear filters</Button>}
        <TelemetryResetAction initialScope="logs" onReset={scope => {
          if (scope !== 'metrics') setRevision(value => value + 1);
        }} />
      </Stack>}
    />

    {activeProject && app && !matchesNamespace(app) && !legacyApp && <Alert severity="info">
      The selected application has no verified placement in this workspace.
    </Alert>}
    {legacy.observed && !legacyApp && <Alert severity="info">
      {legacy.available.size ? 'Select an application to read this node’s older deployed records.'
        : !canReadNodes ? 'Reading this stack’s older deployed records requires access to the node registry.'
        : registry.error ? 'Node registry unavailable. Older deployed records cannot be attributed to this stack.'
        : nodeFilter ? 'No legacy application handle is confirmed for this stack on the selected node.'
        : 'Some applications report the older deployed namespace. Select their node and application to read those records.'}
    </Alert>}

    {trace ? <Stack direction="row" sx={{ flexWrap: 'wrap', gap: 1, alignItems: 'center', borderRadius: 1.5,
      p: 1.5, bgcolor: 'action.hover', overflowWrap: 'anywhere' }}>
      <Box sx={{ flex: '1 1 16rem', minWidth: 0 }}>
        <Typography variant="subtitle2">Trace {history.data && <code>{trace.id}</code>}</Typography>
        <Typography variant="caption" color="text.secondary">
          {app || 'All applications'} · {windowText(trace.bounds)} · Message, level and label filters suspended
        </Typography>
      </Box>
      <Button size="small" variant="outlined" ref={traceExit} onClick={() => setTrace(null)}>Back to logs</Button>
    </Stack> : <Box sx={{ minWidth: 0, flexShrink: 0, pt: 0.5 }}>
      <Stack direction="row" sx={{ gap: 1, alignItems: 'center', flexWrap: 'wrap' }}>
        <TextField select size="small" label="Application" title={app || undefined} value={app} onChange={event => setApp(event.target.value)}
          slotProps={{ select: { displayEmpty: true }, inputLabel: { shrink: true } }} sx={fieldStyle}>
          <MenuItem value="">All Apps</MenuItem>
          {app && !appOptions.some(item => item.value === app) && <MenuItem disabled value={app}>{app}</MenuItem>}
          {appOptions.map(({ value, label }) => <MenuItem key={value} value={value}>{label}</MenuItem>)}
        </TextField>
        {hasNodePicker && <TextField select size="small" label="Node" value={nodeFilter}
          slotProps={{ select: { displayEmpty: true }, inputLabel: { shrink: true } }}
          onChange={event => setNodeFilter(event.target.value)} sx={fieldStyle}>
          <MenuItem value="">All Nodes</MenuItem>
          {nodeFilter && !nodeNames?.some(node => node.id === nodeFilter) &&
            <MenuItem disabled value={nodeFilter}>{nodeFilter}</MenuItem>}
          {nodeNames?.map(node => <MenuItem key={node.id} value={node.id}>{node.name}</MenuItem>)}
        </TextField>}
        <Stack direction="row" sx={{ flex: '2 1 19rem', alignItems: 'center', minWidth: 0, gap: 0.5 }}>
          <Box data-console-command="search" sx={{ flex: 1, minWidth: 0 }}>
            <SearchInput ref={searchBox} aria-label="Search messages" placeholder="Search messages"
              clearTooltip="Clear message search" value={searchInput} onChange={setSearchInput}
              onKeyDown={event => {
                if (event.key !== 'Escape' || event.nativeEvent.isComposing || !searchInput) return;
                event.preventDefault();
                event.stopPropagation();
                setSearchInput('');
              }} sx={{ '&.Mui-focused': { outline: '2px solid', outlineColor: 'primary.main' } }} />
          </Box>
          <Button ref={filterToggle} size="small" aria-expanded={filtersOpen} aria-controls={filtersOpen ? 'log-filter-options' : undefined}
            sx={{ flexShrink: 0, minHeight: 40 }} variant={filtersOpen ? 'outlined' : 'text'} onClick={() => setFiltersOpen(open => !open)}>
            Filters{extraCount > 0 ? ` · ${extraCount}` : ''}
          </Button>
        </Stack>
      </Stack>

      {filtersOpen ? <Stack id="log-filter-options" role="group" aria-label="Log filters" spacing={1.25}
        onKeyDown={event => {
          if (event.key !== 'Escape' || event.defaultPrevented || event.nativeEvent.isComposing) return;
          event.preventDefault();
          event.stopPropagation();
          dismissFilters();
        }}
        sx={{ mt: 1, p: 1.25, bgcolor: 'background.paper', border: 1, borderColor: 'divider', borderRadius: 1.5 }}>
        <Stack role="group" aria-label="Time window" direction="row" sx={{ flexWrap: 'wrap', alignItems: 'center', gap: 0.5 }}>
          {TIME_RANGES.filter(range => range.key !== 'live' || canStream).map(range => (
            <Button key={range.key} size="small" aria-pressed={timeRangeKey === range.key}
              onClick={() => setTimeRangeKey(range.key)} sx={{ minWidth: 44, minHeight: 36 }}
              variant={timeRangeKey === range.key ? 'contained' : 'text'}>{range.label}</Button>
          ))}
        </Stack>
        {timeRangeKey === 'custom' && <Stack direction="row" sx={{ gap: 1, flexWrap: 'wrap' }}>
          <TextField type="datetime-local" size="small" value={customFrom} label="From"
            onChange={event => setCustomFrom(event.target.value)} slotProps={{ inputLabel: { shrink: true } }} sx={fieldStyle} />
          <TextField type="datetime-local" size="small" value={customTo} label="To"
            onChange={event => setCustomTo(event.target.value)} slotProps={{ inputLabel: { shrink: true } }} sx={fieldStyle} />
        </Stack>}
        <LogLevelFilter selected={selectedLevels} counts={new Map(levelBreakdown.map(row => [row.level, row.count]))} onChange={setLevels} />
        <TextField size="small" placeholder="queue=mail, region=east" label="Labels" value={labelInput}
          error={!!labelError} onChange={event => setLabelInput(event.target.value)} sx={{ maxWidth: 480 }} />
        <Stack direction="row" sx={{ gap: 1, alignItems: 'center', flexWrap: 'wrap' }}>
          {app && <>
            <Typography component="code" variant="caption" sx={{ fontFamily: 'monospace', overflowWrap: 'anywhere' }}>{command}</Typography>
            <Button size="small" onClick={() => void clipboard.copy(command)}>
              {clipboard.state === 'success' ? 'Copied' : clipboard.state === 'error' ? 'Retry copy' : 'Copy app/node command'}
            </Button>
          </>}
          <Button size="small" onClick={dismissFilters} sx={{ ml: 'auto' }}>Done</Button>
        </Stack>
      </Stack> : (selectedLevels.length > 0 || labelInput.trim()) &&
        <Stack direction="row" sx={{ gap: 0.5, mt: 1, flexWrap: 'wrap' }}>
          {selectedLevels.map(level => <Chip key={level} size="small" label={level} aria-label={`Remove level ${level}`}
            onClick={() => setLevels(selectedLevels.filter(item => item !== level))}
            onDelete={() => setLevels(selectedLevels.filter(item => item !== level))} />)}
          {!!labelInput.trim() && <Chip size="small" label={labelInput} aria-label="Remove labels" onClick={() => setLabelInput('')} onDelete={() => setLabelInput('')} />}
        </Stack>}
    </Box>}

    {nodeFilter && <Typography variant="caption" sx={{ color: 'text.secondary', overflowWrap: 'anywhere' }}>
      Replicated logs from {nodeNameById[nodeFilter] ?? nodeFilter}. An empty result does not prove that an operation was not attempted.
    </Typography>}
    {validation ? <Alert severity="warning" action={!filtersOpen &&
      <Button size="small" onClick={() => setFiltersOpen(true)}>Edit filters</Button>}>{validation}</Alert> : <>
      <Stack direction="row" sx={{ gap: 1, minWidth: 0, flexWrap: 'wrap', alignItems: 'center', minHeight: 32 }}>
        <Typography variant="caption" color="text.secondary" sx={{ overflowWrap: 'anywhere' }}>
          {isLive ? error ? 'Live read failed' : paused ? 'Paused' : 'Live · 2s' : trace ? 'Trace history'
            : history.data ? windowText(history.data.bounds) : 'History'}
        </Typography>
        {settled && <Typography variant="caption" sx={{ fontWeight: 600, fontVariantNumeric: 'tabular-nums' }}>
          {isLive ? `${logRows.length.toLocaleString()} entries` : `Showing ${logRows.length.toLocaleString()} of ${total.toLocaleString()}`}
        </Typography>}
        {loading && <Typography variant="caption" role="status">{ready ? 'Reading logs…' : 'Updating filters…'}</Typography>}
        {!trace && <Button size="small" sx={{ ml: 'auto' }}
          onClick={() => setTimeRangeKey(quickRange)}>
          {quickRange === '1h' ? 'Last hour' : quickRange === '24h' ? 'Last 24 hours' : paused ? 'Paused tail' : 'Live tail'}
        </Button>}
      </Stack>
      {tailLimited && <Alert severity="warning">The live window filled. Check history for entries the tail may have missed.</Alert>}
      {levelBreakdown.length > 0 && <Stack direction="row" role="group" aria-label="Entries by level"
        sx={{ gap: 0.5, overflowX: 'auto', alignItems: 'center', flexShrink: 0 }}>
        {levelBreakdown.map(({ level, count }) => {
          const only = selectedLevels.length === 1 && selectedLevels[0] === level;
          const label = level + ': ' + count.toLocaleString();
          const sx = { color: logLevelColor(level, theme), fontSize: 12, whiteSpace: 'nowrap', textTransform: 'none', px: 1 };
          return trace || !isQueryLogLevel(level) ? <Typography key={level} sx={sx}>{label}</Typography>
            : <Button key={level} size="small" variant={only ? 'outlined' : 'text'} sx={{ ...sx, flexShrink: 0 }} aria-pressed={only}
                aria-label={'Only ' + level} title={only ? 'Show all levels' : 'Show only ' + level} aria-description={label}
                onClick={() => setLevels(only ? [] : [level])}>{label}</Button>;
        })}
      </Stack>}
      <LogResults key={key} rows={logRows} selectedApp={app} nodeNames={nodeNameById}
        fresh={live.data?.newIds} busy={loading} error={error} retry={() => void refresh()}
        filtered={hasActiveFilters || !!trace} paused={paused} remaining={hasMore ? total - logRows.length : 0}
        loadingMore={loadingMore} loadMore={loadMore} onTrace={trace ? undefined : openTrace} />
    </>}
  </Box>;
}
