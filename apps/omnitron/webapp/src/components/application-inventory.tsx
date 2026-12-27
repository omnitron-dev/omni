import { useRef, useState, type ReactNode } from 'react';
import { Link as RouterLink, useNavigate } from 'react-router-dom';
import { Box, Button, Chip, Link, Select, Stack, Typography, useMediaQuery } from '@omnitron-dev/prism/ui';
import { SearchInput } from '@omnitron-dev/prism/components/search-input';
import { CursorPagination, Table, type TableColumn } from '@omnitron-dev/prism/components/table';
import { useAccess } from 'src/auth/access';
import { stackHref } from 'src/routes/workspace';
import { qualifiedAppHandle, type ShownApp } from 'src/utils/app-address';
import { statusColor } from 'src/utils/constants';
import { formatUptime } from 'src/utils/formatters';
import { formatBytes, formatCpu } from 'src/utils/metric-series';
import { ApplicationHealthStatus } from './stack-health-status';
import { ApplicationLink, applicationDestination } from './application-link';

const pageSize = 30;

function attention(app: ShownApp) {
  return statusColor(app.status) === 'error' || app.status === 'degraded' ||
    app.status === 'unknown' || app.health === 'unhealthy' || app.health === 'degraded';
}

// A stopped deployment can carry placeholder zeros even when no process exists.
const running = (app: ShownApp) => app.status === 'online' || (app.status === 'degraded' && !!app.instances);
const cpu = (app: ShownApp) => formatCpu(running(app) ? app.cpu : null);
const memory = (app: ShownApp) => formatBytes(running(app) ? app.memory : null);
const uptime = (app: ShownApp) => running(app) ? formatUptime(app.uptime) : '—';
const restarts = (app: ShownApp) =>
  Number.isFinite(app.restarts) && (app.restarts > 0 || (running(app) && app.restarts === 0)) ? app.restarts : '—';
const scope = (app: ShownApp) => app.workspace
  ? app.workspace.project + '/' + app.workspace.stack
  : app.stackType ? app.stack : app.key.split('/').slice(0, -1).join('/');

function matches(app: ShownApp, terms: string[]) {
  const text = [app.name, scope(app), app.key, running(app) ? app.pid : null, app.stackType].join(' ').toLowerCase();
  return terms.every(term => text.includes(term));
}

function Note({ children }: { children: ReactNode }) {
  return <Typography component="span" variant="caption" sx={{ color: 'text.secondary', display: 'block' }}>
    {children}
  </Typography>;
}

/** The same observations drive Overview and Applications. The latter adds
 * deployment commands but never infers a local runtime from a public name. */
export function ApplicationInventory({ apps, project, stack, deployments = false, actions }: {
  apps: ShownApp[];
  project: string | null;
  stack: string | null;
  deployments?: boolean;
  actions?: (app: ShownApp) => ReactNode;
}) {
  const { can } = useAccess();
  const navigate = useNavigate();
  const compact = useMediaQuery('(max-width: 799px)');
  const [query, setQuery] = useState('');
  const [status, setStatus] = useState('');
  const [onlyAttention, setOnlyAttention] = useState(false);
  const [offset, setOffset] = useState(0);
  const search = useRef<HTMLInputElement>(null);

  const filter = query.trim().toLowerCase();
  const terms = filter.split(/\s+/);
  const matching = apps.filter(app => (!status || app.status === status) && (!filter || matches(app, terms)));
  const issues = matching.filter(attention);
  const rows = onlyAttention ? issues : matching;
  // Keep command targets stationary during polling. Overview prioritizes incidents.
  if (!deployments) rows.sort((a, b) =>
    Number(attention(b)) - Number(attention(a)) || a.name.localeCompare(b.name) || a.key.localeCompare(b.key));
  const start = Math.min(offset, Math.max(0, Math.floor((rows.length - 1) / pageSize) * pageSize));
  if (start !== offset) setOffset(start);
  const changeSearch = (value: string) => { setQuery(value); setOffset(0); };
  const clear = () => { changeSearch(''); setStatus(''); setOnlyAttention(false); search.current?.focus(); };
  const destination = (app: ShownApp) => applicationDestination(app.name, app.key,
    project && app.stack ? { project, stack: app.stack } : app.workspace, app.remote, can);
  const scopeCell = (app: ShownApp) => {
    if (!project || !app.stack || stack) return null;
    if (app.remote) return `${app.stack} · ${app.stackType}`;
    return can('OmnitronProject.listStacks')
      ? <Link component={RouterLink} to={stackHref(project, app.stack)} underline="hover">{app.stack}</Link>
      : app.stack;
  };
  const columns: TableColumn<ShownApp>[] = [{
    id: 'name', label: 'Application', rowHeader: true,
    render: app => {
      const replicas = app.processes?.length
        ? `${app.processes.filter(proc => proc.status === 'online').length}/${app.processes.length} processes online`
        : app.instances && app.instances > 1 ? `${app.instances} instances` : '';
      const context = [!stack && scope(app), app.remote && 'Remote', replicas].filter(Boolean).join(' · ');
      const alias = deployments && !app.remote && qualifiedAppHandle(app.key) && app.key !== [project, app.stack, app.name].join('/');
      return <>
        <ApplicationLink name={app.name} destination={destination(app)} />
        {!deployments && context && <Note>{context}</Note>}
        {deployments && compact && !stack && <Note>{scopeCell(app)}</Note>}
        {alias && <Note>{app.key}</Note>}
        {compact && <>
          {deployments && <Note>{identity(app)}</Note>}
          {running(app) && <Note>CPU {cpu(app)} · {memory(app)}<br />Up {uptime(app)}</Note>}
          {restarts(app) !== '—' && <Note>Restarts {app.restarts}</Note>}
        </>}
      </>;
    },
  }];
  if (deployments && !compact && !stack) columns.push({ id: 'stack', label: 'Stack', render: scopeCell });
  columns.push({
    id: 'status', label: 'Process / health',
    render: app => <Stack spacing={0.5} sx={{ alignItems: 'flex-start' }}>
      <Chip size="small" variant="outlined" label={app.status} color={statusColor(app.status)} />
      <ApplicationHealthStatus status={app.health} />
      {compact && actions?.(app)}
    </Stack>,
  });
  if (!compact) {
    if (deployments) columns.push({
      id: 'pid', label: 'Instances', render: identity,
    });
    columns.push(
      { id: 'resources', label: 'CPU / memory', align: 'right', render: app => <>{cpu(app)}<Note>{memory(app)}</Note></> },
      { id: 'uptime', label: 'Uptime', align: 'right', render: app => <>{uptime(app)}<Note>Restarts {restarts(app)}</Note></> },
    );
    if (actions) columns.push({ id: 'actions', label: 'Actions', render: actions });
  }

  return <Stack component={deployments ? 'div' : 'section'} aria-labelledby={deployments ? undefined : 'overview-applications'}
    spacing={1} sx={{ minWidth: 0 }}>
    <Stack direction="row" useFlexGap sx={{ alignItems: 'center', gap: 1, flexWrap: 'wrap' }}>
      {!deployments && <Typography component="h2" id="overview-applications" variant="h6" sx={{ marginInlineEnd: 'auto' }}>Applications</Typography>}
      <Box sx={{ minWidth: 0, width: { xs: '100%', sm: 260 } }}>
        <SearchInput ref={search} value={query} aria-label={deployments ? 'Search applications' : 'Filter applications'}
          placeholder="Application, stack, handle or PID" clearTooltip="Clear application filter"
          onChange={changeSearch} onKeyDown={event => {
            if (event.key !== 'Escape' || !query || event.nativeEvent.isComposing) return;
            event.preventDefault();
            event.stopPropagation();
            changeSearch('');
            search.current?.focus();
          }}
          sx={{ '&.Mui-focused': { outline: '2px solid', outlineColor: 'primary.main' } }}
        />
      </Box>
      {deployments && <Select native size="small" value={status} inputProps={{ 'aria-label': 'Process status' }}
        onChange={event => { setStatus(event.target.value); setOffset(0); }}>
        <option value="">All statuses</option>
        {[...new Set([...apps.map(app => app.status), status])].filter(Boolean).sort().map(value =>
          <option key={value} value={value}>{value}</option>)}
      </Select>}
      {(onlyAttention || apps.some(attention)) && <Button size="small"
        variant={onlyAttention ? 'contained' : 'outlined'} aria-pressed={onlyAttention}
        onClick={() => { setOnlyAttention(value => !value); setOffset(0); }}>
        Needs attention ({issues.length})
      </Button>}
      {(deployments || filter || onlyAttention) && <Typography variant="caption" color="text.secondary" role="status">
        Showing {rows.length} of {apps.length} applications
      </Typography>}
    </Stack>
    <Table aria-label="Applications" scrollLabel={deployments ? 'Applications' : 'Application inventory'}
      rowKey={app => JSON.stringify([app.stack, app.name, app.key])}
      columns={columns} dense data={rows.slice(start, start + pageSize)}
      isRowClickable={app => !!destination(app)}
      onRowClick={app => { const target = destination(app); if (target) void navigate(target.href); }}
      emptyContent={<Stack spacing={1} sx={{ alignItems: 'center' }}>
        <Typography variant="body2">{matching.length ? 'No matching applications need attention.' : 'No applications match this filter.'}</Typography>
        <Button size="small" onClick={clear}>Clear filters</Button>
      </Stack>}
      sx={{
        '& td, & th': { fontVariantNumeric: 'tabular-nums', verticalAlign: 'top', overflowWrap: 'anywhere', ...(compact && { px: 1 }) },
        '& .MuiChip-root': { maxWidth: '100%' },
        ...(compact && { tableLayout: 'fixed',
          '& thead th:last-child': { width: 'min(45%, 9rem)' } }),
      }}
    />
    <CursorPagination labels={{ navigation: 'Application pages' }}
      first={start ? () => setOffset(0) : null}
      previous={start ? () => setOffset(start - pageSize) : null}
      next={start + pageSize < rows.length ? () => setOffset(start + pageSize) : null}
      status={rows.length > pageSize ? `${start + 1}–${Math.min(start + pageSize, rows.length)} / ${rows.length}` : undefined}
    />
  </Stack>;
}

function identity(app: ShownApp) {
  const count = app.instances;
  return <>
    {count == null ? '—' : `${count} ${count === 1 ? 'instance' : 'instances'}`}
    {running(app) && app.pid != null && <Note>PID {app.pid}</Note>}
  </>;
}
