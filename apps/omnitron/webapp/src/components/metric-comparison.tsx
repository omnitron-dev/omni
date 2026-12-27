import { useMemo, useRef, useState } from 'react';
import { Grid, MenuItem, TextField } from '@mui/material';
import { Box, Button, Stack, Typography } from '@omnitron-dev/prism/ui';
import { CursorPagination } from '@omnitron-dev/prism/components/table';
import { SearchInput } from '@omnitron-dev/prism/components/search-input';
import { MetricChart } from './metric-chart';
import {
  formatBytes, formatCpu, METRIC_COLORS, type MetricSource,
} from 'src/utils/metric-series';

const pageSize = METRIC_COLORS.length;
type Sort = 'name' | 'cpu' | 'memory';

interface Props {
  sources: MetricSource[];
  description: string;
  from: number;
  to: number;
  loading: boolean;
  error: string | null;
}

/** One comparison group and one shared colour per source across both plots. */
export function MetricComparison({ sources, description, from, to, loading, error }: Props) {
  const [query, setQuery] = useState('');
  const [order, setOrder] = useState<Sort>('name');
  const [focused, setFocused] = useState<{ id: string; legend: string[] } | null>(null);
  const [offset, setOffset] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const search = (value: string) => { setQuery(value); setFocused(null); setOffset(0); };
  const matching = useMemo(() => {
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    const rows = sources.filter(item => words.every(word => item.search.includes(word)));
    if (order !== 'name') rows.sort((a, b) => (b[order]?.peak ?? -1) - (a[order]?.peak ?? -1));
    return rows;
  }, [query, order, sources]);
  const start = Math.min(offset, Math.floor(Math.max(0, matching.length - 1) / pageSize) * pageSize);
  const page = matching.slice(start, start + pageSize);
  // A selected source can move to another page or disappear on refresh. Never
  // switch a focused chart silently to the next process in the same position.
  const selected = focused ? matching.filter(source => source.id === focused.id) : page;
  const legend = focused?.legend ?? selected.map(source => source.id);
  const reset = () => { search(''); input.current?.focus(); };
  const plot = (key: 'cpu' | 'memory') => (
    <MetricChart title={key === 'cpu' ? 'CPU' : 'Resident memory'} description={description}
      legend={legend}
      lines={selected.flatMap(source => source[key] ? [source[key]] : [])}
      format={key === 'cpu' ? formatCpu : formatBytes} loading={loading} error={error} from={from} to={to} />
  );

  return <Stack spacing={1.5} sx={{ minWidth: 0 }}>
    <Stack direction="row" useFlexGap sx={{ gap: 1, alignItems: 'center', flexWrap: 'wrap' }}>
      <Box data-console-command="search" sx={{ minWidth: 0, flex: '1 1 16rem' }}>
        <SearchInput ref={input} value={query} onChange={search}
          aria-label="Search metric sources" placeholder="Application, node or label" clearTooltip="Clear metric search"
          onKeyDown={event => {
            if (event.key !== 'Escape' || event.nativeEvent.isComposing || (!query && !focused)) return;
            event.preventDefault();
            event.stopPropagation();
            reset();
          }} />
      </Box>
      <TextField size="small" select label="Order by" value={order}
        onChange={event => { setOrder(event.target.value as Sort); setOffset(0); }}
        sx={{ minWidth: 144 }}>
        <MenuItem value="name">Name</MenuItem>
        <MenuItem value="cpu">Peak CPU</MenuItem>
        <MenuItem value="memory">Peak memory</MenuItem>
      </TextField>
      {(query || focused) && <Button size="small" onClick={reset}>Clear filters</Button>}
    </Stack>
    {selected.length > 0 && <>
      <Stack direction="row" useFlexGap sx={{ flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 1 }}>
        <Typography role="status" variant="caption" color="text.secondary">
          {focused ? 'One source selected. Select it again to compare.' : `${matching.length} ${matching.length === 1 ? 'source' : 'sources'} · Select one to isolate it on both charts.`}
        </Typography>
        {!focused && matching.length > pageSize && <CursorPagination labels={{ navigation: 'Metric source pages' }}
          first={start ? () => setOffset(0) : null}
          previous={start ? () => setOffset(start - pageSize) : null}
          next={start + pageSize < matching.length ? () => setOffset(start + pageSize) : null}
          status={`${start + 1}–${start + page.length} / ${matching.length}`} />}
      </Stack>
      <Box role="group" aria-label="Sources on both charts" sx={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 15rem), 1fr))', gap: 1 }}>
        {selected.map((source) => (
          <Button key={source.id} variant="outlined" aria-pressed={source.id === focused?.id}
            sx={{ minWidth: 0, minHeight: 44, gap: 1, px: 1.25, py: 0.75, textAlign: 'start', justifyContent: 'flex-start',
              borderColor: focused ? 'primary.main' : 'divider', bgcolor: focused ? 'action.selected' : undefined }}
            onClick={() => {
              if (focused) setOffset(Math.floor(matching.indexOf(source) / pageSize) * pageSize);
              setFocused(focused ? null : { id: source.id, legend });
            }}>
            <Box component="span" sx={{ width: 10, height: 10, flexShrink: 0, borderRadius: '50%', bgcolor: METRIC_COLORS[legend.indexOf(source.id)] + '.main' }} />
            <Box component="span" sx={{ minWidth: 0, overflowWrap: 'anywhere', color: 'text.primary', textTransform: 'none', lineHeight: 1.4 }}>
              {source.label}
              <Typography variant="caption" component="span" color="text.secondary" sx={{ display: 'block', fontVariantNumeric: 'tabular-nums' }}>
                CPU {formatCpu(source.cpu?.latest)} · Memory {formatBytes(source.memory?.latest)}
              </Typography>
            </Box>
          </Button>
        ))}
      </Box>
    </>}
    {!loading && !error && !selected.length && (query || focused) ? (
      <Typography variant="body2" role="status">
        {focused ? 'The selected source has no samples in this window.' : 'No metric sources match this search.'} Clear filters to see other sources.
      </Typography>
    ) : <Grid container spacing={1.5}>
      <Grid size={{ xs: 12, lg: 6 }} sx={{ minWidth: 0 }}>{plot('cpu')}</Grid>
      <Grid size={{ xs: 12, lg: 6 }} sx={{ minWidth: 0 }}>{plot('memory')}</Grid>
    </Grid>}
  </Stack>;
}
