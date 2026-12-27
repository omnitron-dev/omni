import { useEffect, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import {
  Box, Button, CircularProgress, Dialog, DialogActions, DialogContent, DialogTitle,
  IconButton, Stack, TextField, Typography,
} from '@mui/material';
import { AdminDataTable, type ColumnDef } from '@omnitron-dev/prism/components/admin-filters';
import { Alert } from '@omnitron-dev/prism/components/alert';
import { EmptyContent } from '@omnitron-dev/prism/components/empty-content';
import type { Trace, TraceFilter, ServiceMapEntry } from '@omnitron-dev/omnitron/dto/services';
import { RefreshIcon } from 'src/assets/icons';
import { useAccess } from 'src/auth/access';
import { Breadcrumbs } from 'src/components/page-breadcrumbs';
import { TraceTimeline } from 'src/components/trace-timeline';
import { usePolledResource } from 'src/hooks/use-polled-resource';
import { traces } from 'src/netron/client';
import { formatDate } from 'src/utils/formatters';
import { spanDuration, traceHref, verifyTrace } from 'src/utils/trace-timeline';

const intervalMs = 15_000;
const LIMIT = 50;
const PAGE = 10;
const tableStyle = {
  minWidth: 0,
  '& table': { tableLayout: 'fixed' },
  '& .MuiTableCell-root': { px: { xs: 1, sm: 2 }, overflowWrap: 'anywhere', whiteSpace: 'normal' },
  '& .MuiTablePagination-toolbar': { px: 1, flexWrap: 'wrap' },
  '& .MuiTablePagination-actions': { marginInlineStart: 1 },
};
const flow = { flexWrap: 'wrap', gap: 1, alignItems: 'center', minWidth: 0 };

function Refresh({ onClick }: { onClick: () => void }) {
  return <IconButton data-console-command="refresh" size="small" onClick={onClick} aria-label="Refresh" title="Refresh">
    <RefreshIcon />
  </IconButton>;
}

function ServiceMap({ onService }: { onService: (service: string) => void }) {
  const [page, setPage] = useState(0);
  const resource = usePolledResource(async () => {
    const rows = await traces.getServiceMap();
    if (!Array.isArray(rows)) throw new Error('Missing service map readings.');
    return rows;
  }, { intervalMs });
  const rows = resource.data ?? [];
  const current = Math.min(page, Math.max(0, Math.ceil(rows.length / PAGE) - 1));
  const columns: ColumnDef<ServiceMapEntry>[] = [
    { key: 'source', header: 'Caller → target', render: row => <Stack sx={{ alignItems: 'flex-start' }}>
      <Typography variant="caption">{row.source}</Typography>
      <Button size="small" sx={{ px: 0, textAlign: 'start' }} aria-label={'Search traces for ' + row.target}
        onClick={() => onService(row.target)}>→ {row.target}</Button>
    </Stack> },
    { key: 'count', header: 'Calls', align: 'right', width: '22%', render: row => row.callCount },
    { key: 'timings', header: 'Avg / errors', align: 'right', width: '33%', render: row => <>
      {spanDuration(row.avgDuration)}
      <Typography variant="caption" sx={{ display: 'block' }} color={row.errorRate > 0 ? 'error.main' : 'text.secondary'}>
        {(row.errorRate * 100).toFixed(1)}%
      </Typography>
    </> },
  ];
  return <Box component="section" aria-label="Service map">
    <Stack direction="row" sx={{ ...flow, mb: 1 }}>
      <Typography variant="body2" color="text.secondary" sx={{ flex: '1 1 12rem' }}>
        Controller-wide calls, independent of trace filters. Select a target to find traces containing that service.
      </Typography>
      <Button size="small" onClick={() => void resource.refresh()}>Refresh map</Button>
    </Stack>
    <AdminDataTable<ServiceMapEntry> sx={tableStyle} dense columns={columns} scrollLabel="Service map"
      data={rows.slice(current * PAGE, (current + 1) * PAGE)} total={rows.length}
      loading={resource.loading} loadError={resource.error} emptyMessage="No service calls recorded"
      rowKey={row => JSON.stringify([row.source, row.target])} page={current}
      pageSize={PAGE} pageSizeOptions={[PAGE]} onPageChange={setPage} />
  </Box>;
}

/** A trace linked from Logs may have aged out of the recent list. Read just that ID. */
function TraceDetail({ id }: { id: string }) {
  const { can } = useAccess();
  const resource = usePolledResource(async () => {
    const trace = await traces.getTrace({ traceId: id });
    return { trace: trace === null ? null : verifyTrace(trace, id) };
  }, { intervalMs, paused: true, resourceKey: id });
  const trace = resource.data?.trace;
  return <Stack spacing={2} sx={{ minWidth: 0 }}>
    <Breadcrumbs links={[{ name: 'Traces', ...(can('OmnitronTraces.queryTraces') && { href: '/traces' }) },
      { name: 'Trace details' }]} action={<Refresh onClick={resource.refresh} />} />
    {resource.loading && <CircularProgress size={22} aria-label="Reading trace" />}
    {resource.error && <Alert severity="warning" action={<Button color="inherit" onClick={resource.refresh}>Retry</Button>}>
      {trace && 'Showing the last available trace. '}{resource.error}
    </Alert>}
    {trace ? <TraceTimeline trace={trace} /> : !resource.loading && !resource.error &&
      <EmptyContent compact title="Trace not found" description={id} />}
  </Stack>;
}

function TraceExplorer() {
  const { can } = useAccess();
  const [service, setService] = useState('');
  const [operation, setOperation] = useState('');
  const [duration, setDuration] = useState('');
  const [filter, setFilter] = useState<TraceFilter>({});
  const [selected, setSelected] = useState<string | null>(null);
  const [mapOpen, setMapOpen] = useState(false);
  const [errorsOnly, setErrorsOnly] = useState(false);
  const [page, setPage] = useState(0);
  const search = useRef<HTMLInputElement>(null);
  const min = duration.trim() ? Number(duration) : undefined;
  const invalid = min != null && (!Number.isFinite(min) || min < 0);
  const draft: TraceFilter = {
    ...(service.trim() && { service: service.trim() }),
    ...(operation.trim() && { operation: operation.trim() }),
    ...(min != null && { minDuration: min }),
  };
  const identity = JSON.stringify(filter);
  const filtered = Object.keys(filter).length > 0;
  const pending = JSON.stringify(draft) !== identity;

  const resource = usePolledResource(async () => {
    const rows = await traces.queryTraces({ limit: LIMIT, ...filter });
    if (!Array.isArray(rows)) throw new Error('Missing trace results.');
    return rows.map(trace => verifyTrace(trace));
  }, { intervalMs, resourceKey: identity, paused: Boolean(selected) });

  const results = resource.data ?? [];
  const errors = results.filter(row => row.spans.some(span => span.status === 'error'));
  const rows = errorsOnly ? errors : results;
  const current = Math.min(page, Math.max(0, Math.ceil(rows.length / PAGE) - 1));
  const detail = results.find(row => row.traceId === selected);
  // A refresh already in flight when the dialog opened can retire its row.
  // Drop the selection as well so a later grant cannot reopen the old dialog.
  useEffect(() => {
    if (selected && !detail) setSelected(null);
  }, [selected, detail]);

  const apply = (next: TraceFilter) => {
    setPage(0);
    setSelected(null);
    setErrorsOnly(false);
    setService(next.service ?? '');
    setOperation(next.operation ?? '');
    setDuration(next.minDuration?.toString() ?? '');
    if (JSON.stringify(next) === identity) void resource.refresh();
    else setFilter(next);
  };

  const columns: ColumnDef<Trace>[] = [
    { key: 'operation', header: 'Entry operation', render: trace => <Stack sx={{ alignItems: 'flex-start' }}>
      <Button size="small" sx={{ px: 0, textAlign: 'start', minWidth: 0, maxWidth: '100%' }}
        aria-haspopup="dialog" aria-label={`Inspect ${trace.serviceName} · ${trace.operationName} · ${trace.traceId}`}
        onClick={() => setSelected(trace.traceId)}>{trace.serviceName}</Button>
      <Typography variant="body2">{trace.operationName}</Typography>
      <Typography variant="caption" color="text.secondary">{formatDate(trace.startTime)}</Typography>
    </Stack> },
    { key: 'count', header: 'Spans', width: '26%', align: 'right', render: trace => {
      const failed = trace.spans.filter(span => span.status === 'error').length;
      return <>{trace.spans.length}{failed > 0 &&
        <Typography variant="caption" sx={{ display: 'block' }} color="error.main">{failed} {failed === 1 ? 'error' : 'errors'}</Typography>}</>;
    } },
    { key: 'duration', header: 'Longest span', width: '28%', align: 'right', render: trace => spanDuration(trace.duration) },
  ];

  return <Stack spacing={2} sx={{ minWidth: 0 }}>
    <Breadcrumbs links={[{ name: 'Traces' }]} action={<Refresh onClick={resource.refresh} />} />
    <Stack component="form" aria-label="Trace filters" direction="row" sx={flow} noValidate
      onSubmit={event => { event.preventDefault(); if (!invalid) apply(draft); }}>
      <TextField label="Service" inputRef={search} data-console-command="search"
        value={service} size="small" sx={{ flex: '1 1 11rem', minWidth: 0 }}
        onChange={event => setService(event.target.value)} />
      <TextField label="Operation" value={operation} size="small" sx={{ flex: '1 1 11rem', minWidth: 0 }}
        onChange={event => setOperation(event.target.value)} />
      <TextField label="Min duration (ms)" value={duration} size="small" sx={{ flex: '1 1 11rem', minWidth: 0 }}
        slotProps={{ htmlInput: { inputMode: 'decimal' } }} onChange={event => setDuration(event.target.value)}
        error={invalid} helperText={invalid ? 'Use zero or a positive number.' : undefined} />
      <Button variant="contained" type="submit" disabled={invalid}>Apply</Button>
      {(pending || filtered || errorsOnly) && <Button onClick={() => { apply({}); search.current?.focus(); }}>Reset filters</Button>}
    </Stack>
    <Typography variant="caption" color="text.secondary" role="status">
      {pending ? 'Filters have changed. Apply to update the results. ' : ''}
      {filtered ? 'Showing complete traces when any span matches all filters.' : 'Up to 50 recent traces across the controller.'}
    </Typography>
    <Stack direction="row" sx={flow}>
      <Button size="small" variant={errorsOnly ? 'contained' : 'outlined'} aria-pressed={errorsOnly}
        onClick={() => { setPage(0); setErrorsOnly(!errorsOnly); }}>
        With errors{resource.data && !resource.error ? ' (' + errors.length + ')' : ''}
      </Button>
      {can('OmnitronTraces.getServiceMap') && <Button size="small" aria-expanded={mapOpen}
        onClick={() => setMapOpen(!mapOpen)}>Service map</Button>}
    </Stack>
    {mapOpen && can('OmnitronTraces.getServiceMap') && <ServiceMap onService={target => {
      apply({ service: target });
      setMapOpen(false);
      search.current?.focus();
    }} />}
    <AdminDataTable<Trace> sx={tableStyle} dense columns={columns} scrollLabel="Recent traces"
      data={rows.slice(current * PAGE, (current + 1) * PAGE)} total={rows.length}
      loading={resource.loading} loadError={resource.error}
      emptyMessage={errorsOnly ? 'No errors in these traces' : filtered ? 'No matching traces' : 'No traces collected yet'}
      rowKey={row => row.traceId} page={current} pageSize={PAGE} pageSizeOptions={[PAGE]} onPageChange={setPage} />
    <Dialog open={Boolean(detail)} onClose={() => setSelected(null)} maxWidth="md" fullWidth
      slotProps={{ paper: { sx: { m: { xs: 1, sm: 4 }, width: { xs: 'calc(100% - 16px)', sm: '100%' } } } }}>
      <DialogTitle>Trace details</DialogTitle>
      <DialogContent dividers>{detail && <TraceTimeline key={detail.traceId} trace={detail} filter={filtered ? filter : undefined} />}</DialogContent>
      <DialogActions>
        {detail && can('OmnitronTraces.getTrace') && <Button component={Link} to={traceHref(detail.traceId)}>Open trace link</Button>}
        <Button onClick={() => setSelected(null)}>Close</Button>
      </DialogActions>
    </Dialog>
  </Stack>;
}

export default function TracesPage() {
  const [params] = useSearchParams();
  const { snapshot } = useAccess();
  const ids = params.getAll('trace');
  if (!ids.length) return <TraceExplorer key={snapshot?.userId} />;
  if (ids.length !== 1 || !ids[0]?.trim()) return <Alert severity="warning">Choose one trace ID.</Alert>;
  return <TraceDetail key={JSON.stringify([snapshot?.userId, ids[0]])} id={ids[0]} />;
}
