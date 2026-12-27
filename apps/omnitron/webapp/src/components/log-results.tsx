import { useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import { Box, Button, Stack, Typography } from '@omnitron-dev/prism/ui';
import { ArrowUpIcon } from '@omnitron-dev/prism/icons';
import { Alert } from '@omnitron-dev/prism/components/alert';
import { EmptyContent } from '@omnitron-dev/prism/components/empty-content';
import { Skeleton } from '@omnitron-dev/prism/components/skeleton';
import { LogEntryRowView } from './log-entry-row';
import type { LogEntryRow } from '@omnitron-dev/omnitron/dto/services';

interface Props {
  rows: readonly LogEntryRow[];
  selectedApp: string;
  nodeNames: Record<string, string>;
  fresh?: ReadonlySet<string>;
  busy: boolean;
  error: string | null;
  retry: () => void;
  filtered: boolean;
  paused: boolean;
  remaining: number;
  loadingMore: boolean;
  loadMore: () => Promise<void>;
  onTrace?: (traceId: string, timestamp: Date) => void;
}

function moveBetweenEvents(event: KeyboardEvent) {
  const target = event.target;
  if (!(target instanceof HTMLElement) || !target.hasAttribute('data-log-entry') ||
      event.altKey || event.metaKey || event.ctrlKey || event.shiftKey) return;
  if (!['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return;
  const entries = [...event.currentTarget.querySelectorAll<HTMLElement>('[data-log-entry]')];
  const index = entries.indexOf(target);
  event.preventDefault();
  event.stopPropagation();
  const next = event.key === 'Home' ? 0 : event.key === 'End' ? entries.length - 1
    : index + (event.key === 'ArrowUp' ? -1 : 1);
  entries[next]?.focus();
}

/** Both snapshots and tails show the newest row first. Scope changes remount the viewport. */
export function LogResults({
  rows, selectedApp, nodeNames, fresh, busy, error, retry, filtered, paused, remaining, loadingMore, loadMore, onTrace,
}: Props) {
  const viewport = useRef<HTMLDivElement>(null);
  const atNewest = useRef(true);
  const [following, setFollowing] = useState(true);
  const [unread, setUnread] = useState(0);
  const moreIndex = useRef<number | null>(null);

  useLayoutEffect(() => {
    const current = viewport.current;
    if (!current || !fresh?.size) return;
    // Let browser scroll anchoring preserve an event under inspection.
    if (atNewest.current && !current.contains(document.activeElement)) current.scrollTop = 0;
    else if (current.scrollTop > 0) setUnread(count => count + fresh.size);
  }, [fresh]);

  useLayoutEffect(() => {
    if (moreIndex.current === null) return;
    if (rows.length > moreIndex.current) {
      viewport.current?.querySelectorAll<HTMLElement>('[data-log-entry]')[moreIndex.current]?.focus();
      moreIndex.current = null;
    } else if (!loadingMore) moreIndex.current = null;
  }, [rows.length, loadingMore]);

  return <Box sx={{ display: 'flex', flexDirection: 'column', flex: '1 0 16rem', minHeight: 0,
    minWidth: 0, position: 'relative', border: 1, borderColor: 'divider', borderRadius: 1.5, bgcolor: 'background.paper' }}>
    {error && <Alert severity="error" variant="outlined" sx={{ overflowWrap: 'anywhere' }}
      action={<Button color="inherit" size="small" disabled={loadingMore} onClick={retry}>Retry</Button>}>
      {error}{rows.length > 0 && ' Showing the last received entries.'}
    </Alert>}
    <Box ref={viewport} role="region" aria-label="Log entries" aria-busy={busy || loadingMore}
      tabIndex={0} data-keyboard-region="Log entries" onKeyDown={moveBetweenEvents}
      onScroll={event => {
        const atTop = event.currentTarget.scrollTop < 1;
        atNewest.current = atTop;
        setFollowing(atTop);
        if (atTop) setUnread(0);
      }}
      sx={{ minHeight: 0, flex: 1, overflowY: 'auto', overflowX: 'hidden', py: 0.5,
        '&:focus-visible': { outline: '2px solid', outlineColor: 'primary.main', outlineOffset: -2 } }}>
      {busy ? <Stack spacing={0.75} sx={{ p: 1.5 }} aria-hidden>
        {Array.from({ length: 6 }, (_, i) => <Skeleton key={i} height={20} variant="rounded" />)}
      </Stack> : rows.length === 0 ? !error && <EmptyContent compact
        title={filtered ? 'No matching log entries' : fresh ? 'No recent entries' : 'No entries in this window'}
        description={fresh ? paused ? 'Updates are paused. Resume or refresh once.' : 'Checking for new entries every two seconds.'
          : 'Adjust the filters or choose a different time window.'} /> : <>
        {rows.map(log => <LogEntryRowView key={log.id} log={log} selectedApp={selectedApp}
          nodeNames={nodeNames} isNew={fresh?.has(log.id)} onTrace={onTrace} />)}
        {remaining > 0 && <Stack sx={{ alignItems: 'center', py: 1 }}>
          <Button size="small" disabled={loadingMore}
            onClick={event => {
              if (event.detail === 0) moreIndex.current = rows.length;
              void loadMore();
            }}>
            {loadingMore ? 'Loading older entries…' : `Load older entries (${remaining.toLocaleString()} remaining)`}
          </Button>
        </Stack>}
      </>}
    </Box>
    {fresh && !following && <Button size="small" variant="contained" startIcon={<ArrowUpIcon />}
      data-console-command="latest" aria-label={unread ? `Jump to latest logs, ${unread} new entries` : 'Jump to latest logs'}
      onClick={() => {
        const current = viewport.current;
        if (!current) return;
        current.scrollTop = 0;
        current.querySelector<HTMLElement>('[data-log-entry]')?.focus({ preventScroll: true });
        atNewest.current = true;
        setFollowing(true);
        setUnread(0);
      }}
      sx={{ position: 'absolute', right: 12, bottom: 12, minHeight: { xs: 44, sm: 36 } }}>
      Latest{unread > 0 && <Typography component="span" variant="caption" sx={{ ml: 1 }}>{unread.toLocaleString()}</Typography>}
    </Button>}
  </Box>;
}
