import { useId, useState } from 'react';
import { SearchInput } from '@omnitron-dev/prism/components/search-input';
import { Table, type TableColumn } from '@omnitron-dev/prism/components/table';
import { Accordion, AccordionSummary, AccordionDetails, Button, Chip, Stack, Typography, useMediaQuery } from '@omnitron-dev/prism/ui';
import { ChevronRightIcon } from 'src/assets/icons';
import type { AppDiagnosticsDto, ProcessInfoDto, SubProcessInfoDto } from '@omnitron-dev/omnitron/dto/services';
import { statusColor } from 'src/utils/constants';
import { formatUptime } from 'src/utils/formatters';
import { formatBytes } from 'src/utils/metric-series';
import { cpu, memory, restarts, running, uptime } from 'src/utils/process-readings';

type Pool = NonNullable<AppDiagnosticsDto['pools']>[number];
type Process = SubProcessInfoDto;

const tableStyle = {
  tableLayout: 'fixed',
  '& td, & th': { px: 1, verticalAlign: 'top', overflowWrap: 'anywhere', fontVariantNumeric: 'tabular-nums' },
  '& .MuiChip-root': { maxWidth: '100%' },
};

function Note({ children }: { children: React.ReactNode }) {
  return <Typography component="span" variant="caption" color="text.secondary" sx={{ display: 'block' }}>
    {children}
  </Typography>;
}

function difference(proc: Process) {
  if (!Number.isInteger(proc.declaredInstances) || !Number.isInteger(proc.instances)) return null;
  if (proc.instances < proc.declaredInstances) return 'Below target';
  if (proc.instances > proc.declaredInstances) return 'Above target';
  return null;
}

export function ProcessTopology({ app }: { app: ProcessInfoDto }) {
  const compact = useMediaQuery('(max-width: 799px)');
  const [onlyIssues, setOnlyIssues] = useState(false);
  const processes = app.processes ?? [];
  if (!processes.length) return null;
  const online = processes.filter(running).length;
  const issues = processes.filter(proc =>
    proc.status === 'crashed' || proc.status === 'errored' || (running(app) && (!running(proc) || difference(proc))));
  const columns: TableColumn<Process>[] = [
    { id: 'name', label: 'Process', rowHeader: true, render: proc => <>
      {proc.name}
      <Note>{proc.type}{proc.pid != null && ` · ${running(proc) ? 'PID' : 'Last PID'} ${proc.pid}`}</Note>
      {compact && <>
        {running(proc) && <Note>Up {uptime(proc)}</Note>}
        <Note>Restarts {restarts(proc)}</Note>
      </>}
    </> },
    { id: 'status', label: 'Status / instances', render: proc => <>
      <Chip label={proc.status} size="small" color={statusColor(proc.status)} variant="outlined" />
      <Note>{proc.instances ?? '—'}{proc.declaredInstances != null && ` / ${proc.declaredInstances}`} instances</Note>
      {running(app) && difference(proc) &&
        <Typography component="span" variant="caption" sx={{ display: 'block', fontWeight: 600 }}>{difference(proc)}</Typography>}
      {compact && running(proc) && <Note>CPU {cpu(proc)} · {memory(proc)}</Note>}
    </> },
  ];
  if (!compact) columns.push(
    { id: 'resources', label: 'CPU / memory', align: 'right', render: proc => <>{cpu(proc)}<Note>{memory(proc)}</Note></> },
    { id: 'uptime', label: 'Uptime', align: 'right', render: proc => <>{uptime(proc)}<Note>Restarts {restarts(proc)}</Note></> },
  );

  return <Stack component="section" spacing={1} aria-label="Processes">
    <Stack direction="row" useFlexGap spacing={1} sx={{ alignItems: 'center', flexWrap: 'wrap' }}>
      <Typography component="h2" variant="subtitle1">Processes</Typography>
      <Typography variant="body2" color="text.secondary">{online}/{processes.length} online</Typography>
      {(onlyIssues || issues.length > 0) && <Button size="small" aria-pressed={onlyIssues}
        variant={onlyIssues ? 'contained' : 'outlined'} sx={{ ml: 'auto' }}
        onClick={() => setOnlyIssues(value => !value)}>
        Needs attention ({issues.length})
      </Button>}
    </Stack>
    <Table columns={columns} data={onlyIssues ? issues : processes} rowKey="name" dense scrollLabel="Process topology"
      aria-label="Processes" sx={tableStyle} emptyContent={<Typography role="status">No processes need attention.</Typography>} />
    {processes.some(proc => proc.declaredInstances > 1 || proc.instances > 1) &&
      <Note>Instances show current and declared counts. A pool row shows one worker’s PID and uptime.</Note>}
  </Stack>;
}

function Workers({ pool }: { pool: Pool }) {
  const [search, setSearch] = useState('');
  const term = search.trim().toLowerCase();
  const rows = term ? pool.workers.filter(worker =>
    worker.processId.toLowerCase().includes(term) || worker.pid?.toString().includes(term)) : pool.workers;
  if (!pool.workers.length) return <Typography variant="body2">No workers reported.</Typography>;
  return <Stack spacing={1}>
    {pool.rss != null && <Typography variant="body2">Pool RSS · {formatBytes(pool.rss)}</Typography>}
    {(pool.workers.length > 10 || search) && <SearchInput value={search} onChange={setSearch}
      aria-label={`Filter workers in ${pool.name}`} placeholder="PID or process ID" />}
    <Table aria-label={`Workers in ${pool.name}`} scrollLabel={`Workers in ${pool.name}`} dense maxHeight="18rem"
      data={rows} rowKey="processId" sx={tableStyle} emptyContent="No workers match this filter."
      columns={[
        { id: 'processId', label: 'Process ID', rowHeader: true, render: worker => <>
          {worker.processId}<Note>PID {worker.pid ?? '—'}</Note>
        </> },
        { id: 'uptimeSeconds', label: 'Uptime', align: 'right', render: worker =>
          worker.uptimeSeconds == null ? '—' : formatUptime(worker.uptimeSeconds * 1_000) },
      ]} />
  </Stack>;
}

/** Pool membership is a separate inspection. It can change between getApp and
 * inspect, so never assign a worker's identity or uptime from a topology row. */
export function WorkerPools({ pools }: { pools: Pool[] }) {
  const prefix = useId();
  return <Stack component="section" aria-label="Worker pools" sx={{ overflowWrap: 'anywhere' }}>
    <Typography component="h2" variant="subtitle1" sx={{ mb: 1 }}>Worker pools</Typography>
    {pools.map(pool => {
      const id = prefix + encodeURIComponent(pool.name);
      return <Accordion key={id} disableGutters variant="outlined" slotProps={{ transition: { unmountOnExit: true } }}>
        <AccordionSummary id={id + '-header'} aria-controls={id + '-content'}
          expandIcon={<ChevronRightIcon sx={{ transform: 'rotate(90deg)' }} />}>
          {pool.name} · {pool.workers.length} reported / {pool.declaredInstances} declared
        </AccordionSummary>
        <AccordionDetails><Workers pool={pool} /></AccordionDetails>
      </Accordion>;
    })}
  </Stack>;
}
