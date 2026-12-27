import { useMemo, useState } from 'react';
import { Box, Button, Chip, Stack, Typography } from '@mui/material';
import { EmptyContent } from '@omnitron-dev/prism/components/empty-content';
import type { Trace, TraceFilter } from '@omnitron-dev/omnitron/dto/services';
import { spanDuration, spanMatches, traceTimeline } from 'src/utils/trace-timeline';
import { EventFields } from './event-fields';

const BATCH = 50;
type Row = ReturnType<typeof traceTimeline>[number];

function SpanRow({ row, matches }: { row: Row; matches: boolean }) {
  const { span, source, timing } = row;
  const [open, setOpen] = useState(false);
  const failed = span.status === 'error';
  return (
    <Box component="li" sx={{ py: 1, borderTop: 1, borderColor: 'divider', minWidth: 0 }}>
      <Box component="details" onToggle={event => setOpen(event.currentTarget.open)}>
        <Box component="summary" sx={{ cursor: 'pointer', py: 0.75, typography: 'body2', fontWeight: 600,
          '&:focus-visible': { outline: '2px solid', outlineColor: 'primary.main' } }}>
          {span.serviceName} · {span.operationName}
          <Box component="span" sx={{ display: 'flex', alignItems: 'center', gap: 1, flexWrap: 'wrap', mt: 0.75 }}>
            <Chip component="span" size="small" label={failed ? 'Error' : 'OK'} color={failed ? 'error' : 'default'} />
            {matches && <Chip component="span" size="small" label="Matches filters" variant="outlined" />}
            <Typography component="span" variant="caption" color="text.secondary">
              {timing ? '+' + spanDuration(timing.offset) : 'Timing unavailable'}
            </Typography>
            <Typography component="span" variant="caption" sx={{ marginInlineStart: 'auto', fontVariantNumeric: 'tabular-nums' }}>
              {spanDuration(span.duration)}
            </Typography>
          </Box>
          {timing && <Box component="span" aria-hidden sx={{ display: 'block', position: 'relative', mt: 1,
            borderRadius: 1, bgcolor: 'action.hover', height: 7, overflow: 'hidden' }}>
            <Box component="span" sx={{ position: 'absolute', height: '100%', borderRadius: 1, minWidth: 2,
              insetInlineStart: `min(${timing.left}%, 100% - 2px)`, width: `${timing.width}%`,
              bgcolor: failed ? 'error.main' : 'primary.main' }} />
          </Box>}
        </Box>
        {open && <EventFields values={[
          ['Span ID', span.spanId], ['Parent', source], ...(span.parentSpanId ? [['Parent ID', span.parentSpanId] as [string, string]] : []),
          ['Started', span.startTime], ['Ended', span.endTime],
          ['Tags', span.tags], ['Events', span.logs ?? []],
        ]} />}
      </Box>
    </Box>
  );
}

/** Both links from Logs and results from queryTraces show the complete event timeline. */
export function TraceTimeline({ trace, filter }: { trace: Trace; filter?: TraceFilter }) {
  const rows = useMemo(() => traceTimeline(trace.spans), [trace.spans]);
  const failures = rows.filter(row => row.span.status === 'error');
  const [errorsOnly, setErrorsOnly] = useState(false);
  const [limit, setLimit] = useState(BATCH);
  const visible = errorsOnly ? failures : rows;
  return (
    <Stack spacing={1.5} sx={{ overflowWrap: 'anywhere', minWidth: 0 }}>
      <Typography variant="subtitle2">{trace.serviceName} · {trace.operationName}</Typography>
      <Typography variant="caption" color="text.secondary" sx={{ fontFamily: 'monospace' }}>
        Trace ID · {trace.traceId}
      </Typography>
      {rows.length === 0 ? <EmptyContent compact title="No spans recorded" /> : <>
        <Stack direction="row" sx={{ alignItems: 'center', flexWrap: 'wrap', gap: 1 }}>
          <Button variant={errorsOnly ? 'contained' : 'outlined'} size="small" aria-pressed={errorsOnly}
            disabled={!errorsOnly && !failures.length} onClick={() => { setLimit(BATCH); setErrorsOnly(!errorsOnly); }}>
            Errors only ({failures.length})
          </Button>
          <Typography role="status" variant="caption">{Math.min(limit, visible.length)} of {rows.length} spans</Typography>
        </Stack>
        <Typography variant="caption" color="text.secondary">
          Times start at the first recorded span. Expand a span for its parent, tags and events.
        </Typography>
        <Box component="ol" aria-label="Span timeline" sx={{ p: 0, listStyle: 'none' }}>
          {visible.slice(0, limit).map(row => <SpanRow key={JSON.stringify([row.span.spanId, row.index])} row={row}
            matches={Boolean(filter && spanMatches(row.span, filter))} />)}
        </Box>
        {visible.length > limit && <Button onClick={() => setLimit(limit + BATCH)}>Show more spans</Button>}
      </>}
    </Stack>
  );
}
