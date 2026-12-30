import { Fragment, useId, useRef, useState } from 'react';
import { Link as RouterLink } from 'react-router-dom';
import { Table, TableBody, TableCell, TableHead, TableRow } from '@mui/material';
import { Box, Button, Chip, Stack, Typography, useMediaQuery } from '@omnitron-dev/prism/ui';
import { AdminDataTable, type ColumnDef } from '@omnitron-dev/prism/components/admin-filters';
import { FormAlert } from '@omnitron-dev/prism/components/alert';
import { SearchInput } from '@omnitron-dev/prism/components/search-input';
import { TableViewport } from '@omnitron-dev/prism/components/table';
import { runtimeRoleVersions, type AggregatedHealthDto, type DaemonStatusDto,
  type INodeDaemonAnswer, type ProcessInfoDto } from '@omnitron-dev/omnitron/dto/services';
import { ChevronRightIcon } from 'src/assets/icons';
import { useAccess } from 'src/auth/access';
import { appsMemoryOf } from 'src/utils/daemon-memory';
import { logHref } from 'src/utils/log-location';
import { formatBytes, formatCpu } from 'src/utils/metric-series';
import { cpu, memory, restarts, running, uptime } from 'src/utils/process-readings';
import { statusColor } from 'src/utils/constants';
import { ReadinessChecks, isReportFresh, orderedChecks, readinessForLaunch, useReportExpiry } from './readiness';

function RuntimeRoles({ status, compact }: { status: DaemonStatusDto; compact: boolean }) {
  const roles = runtimeRoleVersions(status);
  return <TableViewport label="Omnitron roles">
    <Table size="small" aria-label="Omnitron roles"
      sx={{ tableLayout: 'fixed', '& th, & td': { px: 1, verticalAlign: 'top', overflowWrap: 'anywhere' } }}>
      <TableHead><TableRow>
        <TableCell>{compact ? 'Role / PID' : 'Role'}</TableCell>
        {!compact && <TableCell>Package version</TableCell>}
        {!compact && <TableCell>PID</TableCell>}
        <TableCell sx={{ width: compact ? '61%' : '46%' }}>{compact ? 'Version / commit' : 'Git commit'}</TableCell>
      </TableRow></TableHead>
      <TableBody>{Object.entries(roles).map(([name, role]) => role && (
        <TableRow key={name}>
          <TableCell component="th" scope="row">
            {name}
            {compact && <Typography sx={{ display: 'block' }} variant="caption" color="text.secondary">PID {role.pid}</Typography>}
          </TableCell>
          {!compact && <TableCell>{role.version ?? 'Not reported'}</TableCell>}
          {!compact && <TableCell>{role.pid}</TableCell>}
          <TableCell>
            {compact && <Typography variant="body2">{role.version ?? 'Not reported'}</Typography>}
            <Typography component="code" variant="caption" color="text.secondary" sx={{ fontFamily: 'monospace' }}>
              {role.commit ?? (role.unstamped ? 'Unstamped' : 'Not reported')}
            </Typography>
            {role.dirty && <Typography component="span" variant="caption" color="warning.main"> · uncommitted changes</Typography>}
          </TableCell>
        </TableRow>
      ))}</TableBody>
    </Table>
  </TableViewport>;
}

const perPage = 25;
interface Reading {
  app: ProcessInfoDto;
  key: string;
  readiness: AggregatedHealthDto['apps'][string] | null;
}

function needsAttention({ app, readiness }: Reading, expectHealth: boolean) {
  if (statusColor(app.status) === 'error') return true;
  if (!readiness) return expectHealth && running(app);
  return readiness.status !== 'healthy' || readiness.checks.some(check => check.status !== 'pass');
}

function matches({ app, readiness }: Reading, words: string[]) {
  if (!words.length) return true;
  const text = [app.name, app.status, running(app) ? app.pid : null, app.port, readiness?.status,
    ...(readiness?.checks.map(check => check.name) ?? [])].join(' ').toLowerCase();
  return words.every(word => text.includes(word));
}

function Processes({ nodeId, status, report, checking, compact }: {
  nodeId: string;
  status: DaemonStatusDto;
  report: AggregatedHealthDto | null;
  checking: boolean;
  compact: boolean;
}) {
  const { can } = useAccess();
  const logs = can('OmnitronLogs.queryLogs');
  const health = can('OmnitronNodes.getNodeDaemonHealth');
  const input = useRef<HTMLInputElement>(null);
  // AdminDataTable groups the expanded row with its details, remounting the toggle.
  const focusToggle = useRef<string | null>(null);
  const panelId = useId();
  const [query, setQuery] = useState('');
  const [attention, setAttention] = useState(false);
  const [page, setPage] = useState(0);
  const [expanded, setExpanded] = useState<string | null>(null);
  const now = Date.now();
  const fresh = isReportFresh(report?.timestamp, now);
  let oldest = fresh ? report?.timestamp : undefined;
  const readings: Reading[] = status.apps.map(app => {
    const sample = health && fresh && running(app) ? readinessForLaunch(report, app.name, app.generation) : null;
    const readiness = sample && isReportFresh(sample.timestamp, now) ? sample : null;
    if (readiness && oldest !== undefined) oldest = Math.min(oldest, readiness.timestamp);
    return { app, key: JSON.stringify([app.name, app.generation, app.pid, app.status]), readiness };
  });
  useReportExpiry(oldest);
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const matching = readings.filter(row => matches(row, words));
  const incidents = matching.filter(row => needsAttention(row, health && !checking));
  const rows = attention ? incidents : matching;
  const current = Math.min(page, Math.max(0, Math.ceil(rows.length / perPage) - 1));
  if (current !== page) setPage(current);
  const visible = rows.slice(current * perPage, (current + 1) * perPage);
  if (expanded && !visible.some(row => row.key === expanded && row.readiness?.checks.length)) setExpanded(null);
  const search = (value: string) => { setQuery(value); setPage(0); };
  const clear = () => { setAttention(false); search(''); input.current?.focus(); };
  const logLink = (app: ProcessInfoDto) => logs && <Button component={RouterLink} size="small"
    to={logHref(app.name, nodeId === 'local' ? undefined : nodeId)}
    sx={{ minHeight: 36 }} aria-label={'View logs for ' + app.name}>Logs</Button>;
  const columns: ColumnDef<Reading>[] = [
    { key: 'app', header: 'Application', render: ({ app }) => (
      <Stack sx={{ minWidth: 0, alignItems: 'flex-start', '& > *': { maxWidth: '100%' } }}>
        <Typography variant="body2" sx={{ fontWeight: 600 }}>
          {app.name.split(/(?<=\/)/).map((part, index) =>
            <Fragment key={index}>{index > 0 && <wbr />}{part}</Fragment>)}
        </Typography>
        <Typography variant="caption" color="text.secondary">
          {[running(app) && app.pid && 'PID ' + app.pid, app.port && 'Port ' + app.port].filter(Boolean).join(' · ')}
        </Typography>
        {compact && <Typography variant="caption" color="text.secondary">
          {running(app) && <>CPU {cpu(app)} · {memory(app)}<br />Up {uptime(app)}<br /></>}
          {restarts(app) !== '—' && <>Restarts {restarts(app)}</>}
        </Typography>}
        {compact && logLink(app)}
      </Stack>
    ) },
    { key: 'state', header: health ? 'Process / health' : 'Process', width: compact ? '44%' : '25%',
      render: ({ app, key, readiness }) => (
        <Stack sx={{ alignItems: 'flex-start', gap: 0.5 }}>
          <Stack direction={compact ? 'column' : 'row'} useFlexGap sx={{ alignItems: compact ? 'flex-start' : 'center', flexWrap: 'wrap', gap: compact ? 0.5 : 1 }}>
            <Chip variant="outlined" size="small" label={app.status} color={statusColor(app.status)} />
            {health && running(app) && <Typography variant="caption"
              color={readiness?.status === 'unhealthy' ? 'error.main' : readiness?.status === 'degraded' ? 'warning.main' : 'text.secondary'}>
              Health: {readiness?.status ?? (checking ? 'checking' : 'unverified')}
            </Typography>}
          </Stack>
          {!!readiness?.checks.length && <Button size="small" aria-expanded={expanded === key}
            aria-controls={expanded === key ? panelId : undefined} aria-label={'Checks for ' + app.name}
            sx={{ minWidth: 0, minHeight: 36, gap: 0.5, textAlign: 'start', px: 0, lineHeight: 1.35 }}
            ref={button => {
              if (button && focusToggle.current === key) {
                focusToggle.current = null;
                button.focus({ preventScroll: true });
              }
            }}
            onClick={() => { focusToggle.current = key; setExpanded(expanded === key ? null : key); }}>
            <ChevronRightIcon sx={{ fontSize: 16, transform: expanded === key ? 'rotate(90deg)' : undefined }} />
            {readiness.checks.filter(check => check.status === 'pass').length}/{readiness.checks.length} checks passed
          </Button>}
        </Stack>
      ) },
  ];
  if (!compact) {
    columns.push(
      { key: 'usage', header: 'CPU / memory', width: '18%', render: ({ app }) =>
        <>{cpu(app)}<Typography sx={{ display: 'block' }} variant="caption" color="text.secondary">{memory(app)}</Typography></> },
      { key: 'uptime', header: 'Uptime', width: '16%', render: ({ app }) =>
        <>{uptime(app)}<Typography sx={{ display: 'block' }} variant="caption" color="text.secondary">Restarts {restarts(app)}</Typography></> },
    );
    if (logs) columns.push({ key: 'logs', header: 'Logs', width: '11%', render: ({ app }) => logLink(app) });
  }

  return <Stack spacing={1} sx={{ minWidth: 0 }}>
    <Typography variant="body2">
      {status.apps.filter(app => app.status === 'online').length} of {status.apps.length} online · CPU {formatCpu(status.totalCpu)} · {formatBytes(appsMemoryOf(status))}
    </Typography>
    {health && report && !fresh && <FormAlert severity="warning">No current health report. Refresh to check readiness.</FormAlert>}
    {health && fresh && readings.some(row => running(row.app) && !row.readiness) &&
      <FormAlert severity="warning">A health report is missing, expired or belongs to a different launch. Those checks are hidden.</FormAlert>}
    <Stack direction="row" useFlexGap sx={{ alignItems: 'center', flexWrap: 'wrap', gap: 1 }}>
      <Box data-console-command="search" sx={{ width: { xs: '100%', sm: 280 }, minWidth: 0 }}>
        <SearchInput ref={input} value={query} onChange={search} aria-label="Search node applications"
          placeholder={health ? 'Name, PID, port or check' : 'Name, PID, port or status'} clearTooltip="Clear application search"
          onKeyDown={event => {
            if (event.key !== 'Escape' || !query || event.nativeEvent.isComposing) return;
            event.stopPropagation();
            event.preventDefault();
            search('');
            input.current?.focus();
          }} />
      </Box>
      <Button size="small" variant={attention ? 'contained' : 'outlined'} aria-pressed={attention}
        onClick={() => { setAttention(!attention); setPage(0); }}>
        Needs attention ({incidents.length})
      </Button>
      {(query || attention) && <Button size="small" onClick={clear}>Clear filters</Button>}
    </Stack>
    <AdminDataTable<Reading> dense scrollLabel="Applications on this node" columns={columns} minWidth={0} rowKey={row => row.key}
      data={visible} total={rows.length} page={current} pageSize={perPage} pageSizeOptions={[perPage]} onPageChange={setPage}
      emptyMessage={attention ? 'No matching applications need attention.' : 'No applications match this search.'}
      renderExpanded={({ key, app, readiness }) => key === expanded && readiness ?
        <Stack spacing={1} role="region" aria-label={'Readiness of ' + app.name} id={panelId} sx={{ minWidth: 0, p: 1.5, bgcolor: 'action.hover' }}>
          <ReadinessChecks appName={app.name} items={orderedChecks(readiness.checks)} />
        </Stack> : null}
      sx={{ minWidth: 0, '& table': { tableLayout: 'fixed' },
        '& .MuiTableCell-root': { verticalAlign: 'top', px: 1, overflowWrap: 'anywhere', whiteSpace: 'normal' },
        '& .MuiTablePagination-root': { display: rows.length > perPage ? 'block' : 'none' },
        '& .MuiTablePagination-toolbar': { px: 1, flexWrap: 'wrap' }, '& .MuiTablePagination-actions': { marginInlineStart: 1 } }}
    />
  </Stack>;
}

export function NodeApps({ data, health, checking = false }: {
  data: INodeDaemonAnswer<DaemonStatusDto> | null;
  health: INodeDaemonAnswer<AggregatedHealthDto> | null;
  checking?: boolean;
}) {
  const compact = useMediaQuery('(max-width: 749px)');
  const { can } = useAccess();
  if (!data) return <Typography variant="body2" color="text.secondary">Not read.</Typography>;
  if (!data.reachable || !data.answer) return <FormAlert severity="warning">
    Application inventory unavailable. {data.error ?? 'The node did not answer.'}
  </FormAlert>;

  const status = data.answer;
  const report = can('OmnitronNodes.getNodeDaemonHealth') && health?.nodeId === data.nodeId ? health : null;
  return <Stack spacing={1.5} sx={{ minWidth: 0, overflowWrap: 'anywhere' }}>
    {report && (!report.reachable || !report.answer || report.error) && <FormAlert severity="warning">
      Application health unavailable. {report.error ?? 'The node did not answer.'}
    </FormAlert>}
    {status.apps.length === 0
      ? <Typography variant="body2" color="text.secondary">The node answered and is running no applications.</Typography>
      : <Processes nodeId={data.nodeId} status={status} compact={compact} checking={checking}
        report={report?.reachable && !report.error ? report.answer : null} />}
    <Typography variant="subtitle2" component="h3">Omnitron roles</Typography>
    <RuntimeRoles status={status} compact={compact} />
  </Stack>;
}
