import { useRef, useState, type Ref, type RefObject } from 'react';
import { Box, Button, Chip, Select, Stack, Typography, multilineChipSx, useMediaQuery } from '@omnitron-dev/prism/ui';
import { SearchInput } from '@omnitron-dev/prism/components/search-input';
import { AdminDataTable, type ColumnDef } from '@omnitron-dev/prism/components/admin-filters';
import type { PipelineRunSummary } from '@omnitron-dev/omnitron/dto/services';
import { formatDate, formatDuration } from 'src/utils/formatters';
import { activeRun, runColors } from './pipeline-run-detail';

export const runLimit = 100;

// Older controllers do not record a name. A definition can be renamed after
// admission, so the current catalogue is not a source of historical names.
export const runLabel = (run: PipelineRunSummary) => run.pipelineName?.trim() || run.pipelineId;

const statusLabels = {
  'awaiting-review': 'Awaiting review', pending: 'Pending', running: 'Running', cancelling: 'Cancelling',
  interrupted: 'Interrupted', failed: 'Failed', cancelled: 'Cancelled', success: 'Success',
} satisfies Record<PipelineRunSummary['status'], string>;

const needsAttention = (run: PipelineRunSummary) =>
  run.status === 'failed' || run.status === 'interrupted' || run.status === 'awaiting-review';

function matches(run: PipelineRunSummary, words: string[]) {
  if (!words.length) return true;
  const target = run.activity ?? run.deployment;
  const text = [run.id, run.pipelineId, run.pipelineName, run.triggeredBy, run.startedBy,
    target && target.project + '/' + target.stack, target?.nodeId].join(' ').toLowerCase();
  return words.every(word => text.includes(word));
}

function duration(run: PipelineRunSummary) {
  if (run.status === 'awaiting-review') return '—';
  const end = run.completedAt ? Date.parse(run.completedAt) : activeRun(run) ? Date.now() : NaN;
  const elapsed = end - Date.parse(run.startedAt);
  return Number.isFinite(elapsed) && elapsed >= 0 ? formatDuration(elapsed) : '—';
}

const tableStyle = {
  minWidth: 0,
  '& table': { tableLayout: 'fixed' },
  '& .MuiTableCell-root': { px: { xs: 1, sm: 1.5 }, overflowWrap: 'anywhere', whiteSpace: 'normal', verticalAlign: 'top' },
  '& .MuiTablePagination-toolbar': { px: 1, flexWrap: 'wrap', justifyContent: 'flex-end' },
  '& .MuiTablePagination-actions': { marginInlineStart: 1 },
  '& .MuiTablePagination-spacer': { display: 'none' },
};

export function PipelineRunHistory({ runs, loading, error, scoped, onOpen, viewportRef, searchRef }: {
  runs: PipelineRunSummary[];
  loading: boolean;
  error: string | null;
  scoped: boolean;
  onOpen?: (run: PipelineRunSummary) => void;
  viewportRef?: Ref<HTMLDivElement>;
  searchRef?: RefObject<HTMLInputElement | null>;
}) {
  const compact = useMediaQuery('(max-width: 749px)');
  const localSearch = useRef<HTMLInputElement>(null);
  const input = searchRef ?? localSearch;
  const [query, setQuery] = useState('');
  const [status, setStatus] = useState('');
  const [page, setPage] = useState(0);
  const [pageSize, setPageSize] = useState(25);
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const matching = runs.filter(run => matches(run, words));
  const attention = matching.filter(needsAttention);
  const active = matching.filter(activeRun);
  const rows = status === 'attention' ? attention : status === 'active' ? active
    : status ? matching.filter(run => run.status === status) : matching;
  const current = Math.min(page, Math.max(0, Math.ceil(rows.length / pageSize) - 1));
  if (page !== current) setPage(current);
  const filtered = Boolean(status || words.length);
  const changeSearch = (value: string) => { setQuery(value); setPage(0); };
  const onlyMatch = onOpen && words.length > 0 && rows.length === 1 ? rows[0] : null;
  const columns: ColumnDef<PipelineRunSummary>[] = [
    {
      key: 'run', header: 'Automation / run ID',
      render: run => {
        const target = run.activity ?? run.deployment;
        return <Stack sx={{ minWidth: 0, alignItems: 'flex-start' }}>
          {onOpen ? <Button size="small" aria-haspopup="dialog" aria-label={runLabel(run) + ' · ' + run.id}
            onClick={() => onOpen(run)}
            sx={{ minWidth: 0, minHeight: 32, maxWidth: '100%', px: 0, textAlign: 'start' }}>
            {runLabel(run)}
          </Button> : <Typography variant="subtitle2">{runLabel(run)}</Typography>}
          <Typography variant="caption" color="text.secondary" sx={{ fontFamily: 'monospace' }}>{run.id}</Typography>
          {target && <Typography variant="caption">
            {target.project}/{target.stack} · <Box component="span" sx={{ display: 'inline-block', maxWidth: '100%' }}>{target.nodeId}</Box>
          </Typography>}
          {compact && <Typography variant="caption" color="text.secondary">By {run.triggeredBy}</Typography>}
        </Stack>;
      },
    },
    {
      key: 'status', header: 'Status', width: compact ? '41%' : '21%',
      render: run => <Stack spacing={0.5} sx={{ alignItems: 'flex-start', pt: 0.5 }}>
        <Chip size="small" variant="outlined" label={statusLabels[run.status] ?? run.status}
          color={runColors[run.status] ?? 'default'} sx={[multilineChipSx, { textAlign: 'center' }]} />
        {['cancelled', 'cancelling', 'interrupted'].includes(run.status) &&
          <Typography variant="caption">Check any remote work on the node.</Typography>}
        {compact && <Typography variant="caption" color="text.secondary">
          {formatDate(run.startedAt)}<br />Duration {duration(run)}
        </Typography>}
      </Stack>,
    },
  ];
  if (!compact) columns.push(
    { key: 'startedAt', header: 'Recorded', width: '21%', render: run => formatDate(run.startedAt) },
    { key: 'duration', header: 'Duration', width: '13%', render: duration },
    { key: 'triggeredBy', header: 'Actor', width: '17%', render: run => run.triggeredBy },
  );

  return <Stack spacing={1} sx={{ minWidth: 0 }}>
    <Stack direction="row" useFlexGap sx={{ alignItems: 'center', gap: 1, flexWrap: 'wrap' }}>
      <Box data-console-command="search" sx={{ minWidth: 0, width: { xs: '100%', sm: 290 } }}>
        <SearchInput ref={input} aria-label="Search runs" value={query} clearTooltip="Clear run search"
          placeholder="Name, ID, actor or stack" onChange={changeSearch}
          onKeyDown={event => {
            if (event.nativeEvent.isComposing) return;
            if (event.key === 'Escape' && query) {
              event.preventDefault();
              event.stopPropagation();
              changeSearch('');
              input.current?.focus();
            } else if (event.key === 'Enter' && onlyMatch && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
              event.preventDefault();
              onOpen?.(onlyMatch);
            }
          }}
        />
      </Box>
      <Select native size="small" value={status} inputProps={{ 'aria-label': 'Run status' }}
        onChange={event => { setStatus(event.target.value); setPage(0); }} sx={{ minWidth: 0, maxWidth: '100%' }}>
        <option value="">All statuses</option>
        <option value="attention">Needs attention{!loading && !error && ' (' + attention.length + ')'}</option>
        <option value="active">In progress{!loading && !error && ' (' + active.length + ')'}</option>
        <optgroup label="Status">
          {Object.entries(statusLabels).map(([key, name]) => <option key={key} value={key}>{name}</option>)}
        </optgroup>
      </Select>
      {filtered && <Button size="small" onClick={() => { setStatus(''); changeSearch(''); input.current?.focus(); }}>
        Reset filters
      </Button>}
      {(!loading && (!error || runs.length > 0)) && <Typography role="status" variant="caption" color="text.secondary">
        {rows.length} of {runs.length === runLimit ? 'the latest ' : ''}{runs.length} runs
        {onlyMatch && ' · Enter opens run'}
      </Typography>}
    </Stack>
    <AdminDataTable<PipelineRunSummary> dense scrollLabel="Automation run history" minWidth={0} viewportRef={viewportRef}
      rowKey={run => run.id} columns={columns} sx={tableStyle} onRowClick={onOpen}
      data={rows.slice(current * pageSize, (current + 1) * pageSize)} total={rows.length}
      loading={loading} loadError={error} loadErrorLabels={{ partial: 'Showing the last available run history' }}
      emptyMessage={filtered ? 'No runs match these filters.' : scoped ? 'No recorded runs target this workspace.' : 'No automation runs yet.'}
      page={current} pageSize={pageSize} onPageChange={setPage} onPageSizeChange={size => { setPageSize(size); setPage(0); }}
    />
  </Stack>;
}
