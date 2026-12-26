import { useMemo, useRef, useState } from 'react';
import { useDebounce } from '@omnitron-dev/prism/core';
import { Alert } from '@omnitron-dev/prism/components/alert';
import { Box, Button, InputAdornment, Paper, Skeleton, Stack, TextField, Typography } from '@omnitron-dev/prism/ui';
import { readLogTail, type LogTail } from 'src/utils/log-tail';
import { PlayIcon, RefreshIcon, SearchIcon, StopIcon } from 'src/assets/icons';
import { LogEntryRowView } from 'src/components/log-entry-row';
import { LogLevelFilter } from 'src/components/log-level-filter';
import { usePolledResource } from 'src/hooks/use-polled-resource';

export function ApplicationLogs({ appName, active }: { appName: string; active: boolean }) {
  const [input, setInput] = useState('');
  const [levels, setLevels] = useState<string[]>([]);
  const [paused, setPaused] = useState(false);
  const viewport = useRef<HTMLDivElement>(null);
  const search = useDebounce(input.trim(), 300);
  const ready = active && search === input.trim();
  const { data, error, loading, refresh } = usePolledResource<LogTail>(
    previous => readLogTail({
      app: appName, tail: 200, ...(search && { search }), ...(levels.length && { level: levels }),
    }, previous, true),
    { resourceKey: ready ? JSON.stringify([appName, search, levels]) : null, intervalMs: 2000, enabled: ready, paused },
  );
  const counts = useMemo(() => {
    const byLevel = new Map<string, number>();
    for (const row of data?.rows ?? []) byLevel.set(row.level, (byLevel.get(row.level) ?? 0) + 1);
    return byLevel;
  }, [data]);
  if (!active) return null;
  const filtered = Boolean(input || levels.length);
  const reset = () => { setInput(''); setLevels([]); };

  return (
    <Stack spacing={1.5} sx={{ minWidth: 0 }}>
      <Stack direction="row" spacing={1} useFlexGap sx={{ flexWrap: 'wrap', alignItems: 'center' }}>
        <TextField data-console-command="search" size="small" label="Search application logs"
          type="search" value={input} onChange={event => setInput(event.target.value)}
          slotProps={{ input: { startAdornment: <InputAdornment position="start"><SearchIcon /></InputAdornment> } }}
          sx={{ flex: '1 1 16rem', maxWidth: 480 }} />
        <Button size="small" variant="outlined" onClick={() => setPaused(value => !value)}
          startIcon={paused ? <PlayIcon /> : <StopIcon />}>{paused ? 'Resume' : 'Pause'}</Button>
        <Button data-console-command="refresh" size="small" startIcon={<RefreshIcon />}
          disabled={!ready} onClick={() => void refresh()}>Refresh logs</Button>
        {filtered && <Button size="small" onClick={reset}>Clear filters</Button>}
      </Stack>
      <LogLevelFilter selected={levels} counts={counts} onChange={setLevels} showCounts={!!data} />
      {error && <Alert severity="warning" variant="outlined">
        {data ? 'Log refresh failed. Showing the last received entries.' : 'Application logs unavailable.'} {error}
      </Alert>}
      {data?.limited && <Alert severity="info" variant="outlined">
        The live tail reached its limit. Some entries may be missing.
      </Alert>}
      <Stack direction="row" sx={{ flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between' }}>
        <Typography variant="caption" color="text.secondary">
          {loading ? 'Reading logs…' : error ? 'Updates interrupted' : paused ? 'Paused' : 'Live'}
          {data && ` · ${data.rows.length} ${data.rows.length === 1 ? 'entry' : 'entries'} · newest first`}
        </Typography>
        {!!data?.rows.length && <Button data-console-command="latest" size="small"
          onClick={() => { viewport.current?.scrollTo({ top: 0 }); viewport.current?.focus(); }}>Latest</Button>}
      </Stack>
      {(loading || data) && (
        <Paper variant="outlined" ref={viewport} role="region" aria-label="Application log entries" tabIndex={0}
          aria-busy={loading} sx={{ minWidth: 0, maxHeight: '62dvh', overflow: 'auto', overscrollBehavior: 'contain',
            '&:focus-visible': { outline: '2px solid', outlineColor: 'primary.main', outlineOffset: 2 } }}>
          {loading ? <Box sx={{ p: 1.5 }}>
            {Array.from({ length: 6 }, (_, i) => <Skeleton key={i} height={24} />)}
          </Box> : data?.rows.length ? data.rows.map(log => (
            <LogEntryRowView key={log.id} log={log} selectedApp={appName} isNew={data.newIds.has(log.id)} />
          )) : !error && <Typography variant="body2" color="text.secondary" sx={{ p: 3, textAlign: 'center' }}>
            {filtered ? 'No entries match these filters.' : 'No log entries from this application on the current node.'}
          </Typography>}
        </Paper>
      )}
    </Stack>
  );
}
