import { useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode } from 'react';
import { Link as RouterLink, useLocation, useNavigate } from 'react-router-dom';
import { Box, Button, Chip, Link, Select, Stack, Typography, useMediaQuery } from '@omnitron-dev/prism/ui';
import { SearchInput } from '@omnitron-dev/prism/components/search-input';
import { CursorPagination, Table, type TableColumn } from '@omnitron-dev/prism/components/table';
import { LogsIcon } from 'src/assets/icons';
import { useAccess } from 'src/auth/access';
import { stackHref, workspaceHref } from 'src/routes/workspace';
import { qualifiedAppHandle, type ShownApp } from 'src/utils/app-address';
import { statusColor } from 'src/utils/constants';
import { cpu, memory, restarts, running, uptime } from 'src/utils/process-readings';
import { ApplicationHealthStatus } from './stack-health-status';
import { ApplicationLink, applicationDestination } from './application-link';
import { useApplicationTrail, type ApplicationOrder } from './application-trail';

const pageSize = 30;
const rowId = (app: ShownApp) => JSON.stringify([app.stack, app.name, app.key, app.remote,
  app.workspace?.project, app.workspace?.stack]);

function attention(app: ShownApp) {
  return statusColor(app.status) === 'error' || app.status === 'degraded' ||
    app.status === 'unknown' || app.health === 'unhealthy' || app.health === 'degraded';
}

const scope = (app: ShownApp) => app.workspace
  ? app.workspace.project + '/' + app.workspace.stack
  : app.stackType ? app.stack : app.key.split('/').slice(0, -1).join('/');

function rank(app: ShownApp, order: ApplicationOrder) {
  if (order === 'attention') return Number(attention(app));
  if (order === 'name') return 0;
  if (order === 'restarts') {
    const value = restarts(app);
    return value === '—' ? -1 : value;
  }
  // Missing measurements and stopped process placeholders belong below a measured zero.
  return running(app) && Number.isFinite(app[order]) && app[order] >= 0 ? app[order] : -1;
}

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
export function ApplicationInventory({ apps, project, stack, deployments = false, actions, onInterrupted }: {
  apps: ShownApp[];
  project: string | null;
  stack: string | null;
  deployments?: boolean;
  actions?: (app: ShownApp) => ReactNode;
  onInterrupted: () => void;
}) {
  const { can } = useAccess();
  const navigate = useNavigate();
  const compact = useMediaQuery('(max-width: 799px)');
  const { visit, remember } = useApplicationTrail();
  const location = useLocation();
  const origin = workspaceHref({ project, stack }, deployments ? '/apps' : '/');
  const [previous] = useState(() => visit && visit.origin === origin &&
    (location.key === visit.entry || location.state?.inventory === visit.entry) ? visit : null);
  const [query, setQuery] = useState(previous?.query ?? '');
  const [status, setStatus] = useState(previous?.status ?? '');
  const [onlyAttention, setOnlyAttention] = useState(previous?.onlyAttention ?? false);
  const [order, setOrder] = useState<ApplicationOrder>(previous?.order ?? 'attention');
  const anchor = useRef<HTMLAnchorElement>(null);
  const search = useRef<HTMLInputElement>(null);

  const filter = query.trim().toLowerCase();
  const { rows, issues, matching } = useMemo(() => {
    const terms = filter.split(/\s+/);
    const matchesFilter = apps.filter(app => (!status || app.status === status) && (!filter || matches(app, terms)));
    const incidents = matchesFilter.filter(attention);
    const visible = onlyAttention ? incidents : matchesFilter;
    // Keep command targets stationary during polling. Overview prioritizes incidents.
    if (!deployments) visible.sort((a, b) =>
      rank(b, order) - rank(a, order) || a.name.localeCompare(b.name) || a.key.localeCompare(b.key));
    return { rows: visible, issues: incidents, matching: matchesFilter };
  }, [apps, status, filter, onlyAttention, deployments, order]);
  // A fresh observation may have reordered or removed the row. Return to
  // the handle, never to a former index occupied by a different deployment.
  const [offset, setOffset] = useState(() => {
    if (!previous) return 0;
    const position = rows.findIndex(app => rowId(app) === previous.row);
    return position < 0 ? previous.offset : Math.floor(position / pageSize) * pageSize;
  });
  const [missing, setMissing] = useState(() => !!previous && !rows.some(app => rowId(app) === previous.row));
  useEffect(() => {
    if (!previous) return undefined;
    // The workspace resets its scroll position after every navigation.
    const frame = requestAnimationFrame(() => {
      const target = anchor.current?.closest('tr') ?? search.current;
      if (document.activeElement && document.activeElement !== document.body && document.activeElement.id !== 'main-content') return;
      target?.focus({ preventScroll: true });
      target?.scrollIntoView({ block: 'nearest' });
    });
    return () => cancelAnimationFrame(frame);
  }, [previous]);
  const start = Math.min(offset, Math.max(0, Math.floor((rows.length - 1) / pageSize) * pageSize));
  if (start !== offset) setOffset(start);
  const changeSearch = (value: string) => { setMissing(false); setQuery(value); setOffset(0); };
  const clear = () => { changeSearch(''); setStatus(''); setOnlyAttention(false); search.current?.focus(); };
  const destination = (app: ShownApp) => applicationDestination(app.name, app.key,
    project && app.stack ? { project, stack: app.stack } : app.workspace, app.remote, can);
  const state = { inventory: location.key };
  // Browser Back can cancel a pending lazy route before this table unmounts.
  // In that case no new reader mounts to refresh it. Watch only the interval
  // between activation and commit, never Back from an already opened page.
  const transition = useRef<AbortController | null>(null);
  useLayoutEffect(() => () => transition.current?.abort(), [location.key]);
  const bookmark = (app: ShownApp, target: string, event?: MouseEvent<HTMLAnchorElement>) => {
    if (event && (event.defaultPrevented || event.button !== 0 || event.shiftKey || event.altKey || event.ctrlKey || event.metaKey)) return;
    transition.current?.abort();
    transition.current = new AbortController();
    const source = window.location.href;
    window.addEventListener('popstate', () => {
      if (window.location.href === source) onInterrupted();
    }, { once: true, signal: transition.current.signal });
    remember({ entry: location.key, project, origin, deployments, target, row: rowId(app),
      handle: app.key, remote: app.remote, query, status, onlyAttention, order, offset: start });
  };
  const open = (app: ShownApp) => {
    const target = destination(app);
    if (!target) return;
    bookmark(app, target.href);
    void navigate(target.href, { state: app.remote ? undefined : state });
  };
  const onlyTarget = filter && rows.length === 1 && destination(rows[0]!) ? rows[0] : null;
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
      const target = destination(app);
      const replicas = app.processes?.length
        ? `${app.processes.filter(proc => proc.status === 'online').length}/${app.processes.length} processes online`
        : app.instances && app.instances > 1 ? `${app.instances} instances` : '';
      const context = [!stack && scope(app), app.remote && 'Remote', replicas].filter(Boolean).join(' · ');
      const owner = project && app.stack ? { project, stack: app.stack } : app.workspace;
      const alias = owner && !app.remote && qualifiedAppHandle(app.key) &&
        app.key !== [owner.project, owner.stack, app.name].join('/');
      return <>
        <ApplicationLink name={app.name} destination={target} state={state}
          anchor={previous?.row === rowId(app) ? anchor : undefined}
          onClick={target ? event => bookmark(app, target.href, event) : undefined} />
        {!deployments && context && <Note>{context}</Note>}
        {deployments && compact && !stack && <Note>{scopeCell(app)}</Note>}
        {alias && <Note>{app.key}</Note>}
        {target && !app.remote && attention(app) && can('OmnitronLogs.streamLogs') &&
          (!project || qualifiedAppHandle(app.key)) &&
          <Button size="small" component={RouterLink} to={target.href + '?tab=logs'} state={state}
            aria-description={app.key} title={'Open logs for ' + app.key} onClick={event => bookmark(app, target.href, event)}
            startIcon={<LogsIcon />} sx={{ display: 'flex', width: 'fit-content', minHeight: 36 }}>
            Open logs
          </Button>}
        {compact && <>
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
      {compact && deployments && <Note>{identity(app)}</Note>}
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
      {!deployments && <Select native size="small" value={order} inputProps={{ 'aria-label': 'Sort applications' }}
        sx={{ maxWidth: '100%', minHeight: 40, fontSize: '0.875rem' }}
        onChange={event => { setMissing(false); setOrder(event.target.value as ApplicationOrder); setOffset(0); }}>
        <option value="attention">Issues first</option>
        <option value="name">Name A–Z</option>
        <option value="cpu">Highest CPU</option>
        <option value="memory">Most memory</option>
        <option value="restarts">Most restarts</option>
      </Select>}
      <Box sx={{ minWidth: 0, width: { xs: '100%', sm: 260 } }}>
        <SearchInput ref={search} value={query} aria-label={deployments ? 'Search applications' : 'Filter applications'}
          placeholder="App, stack, handle or PID" clearTooltip="Clear application filter"
          onChange={changeSearch} onKeyDown={event => {
            if (event.nativeEvent.isComposing) return;
            if (event.key === 'Enter' && onlyTarget && !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey) {
              event.preventDefault();
              open(onlyTarget);
              return;
            }
            if (event.key !== 'Escape' || !query) return;
            event.preventDefault();
            event.stopPropagation();
            changeSearch('');
            search.current?.focus();
          }}
          sx={{ '&.Mui-focused': { outline: '2px solid', outlineColor: 'primary.main' } }}
        />
      </Box>
      {deployments && <Select native size="small" value={status} inputProps={{ 'aria-label': 'Process status' }}
        onChange={event => { setMissing(false); setStatus(event.target.value); setOffset(0); }}>
        <option value="">All statuses</option>
        {[...new Set([...apps.map(app => app.status), status])].filter(Boolean).sort().map(value =>
          <option key={value} value={value}>{value}</option>)}
      </Select>}
      {(onlyAttention || apps.some(attention)) && <Button size="small"
        variant={onlyAttention ? 'contained' : 'outlined'} aria-pressed={onlyAttention}
        color={issues.length ? 'warning' : 'primary'} sx={{ minHeight: 40 }}
        onClick={() => { setMissing(false); setOnlyAttention(value => !value); setOffset(0); }}>
        Needs attention ({issues.length})
      </Button>}
      {(deployments || filter || onlyAttention) && <Typography variant="caption" color="text.secondary" role="status">
        Showing {rows.length} of {apps.length} applications
        {onlyTarget && <span>{onlyTarget.remote ? ' · Enter opens stack' : ' · Enter opens application'}</span>}
      </Typography>}
    </Stack>
    {missing && <Typography role="status" variant="body2" color="text.secondary" sx={{ overflowWrap: 'anywhere' }}>
      The selected application is no longer in these results.
    </Typography>}
    <Table aria-label="Applications" scrollLabel={deployments ? 'Applications' : 'Application inventory'}
      rowKey={rowId}
      columns={columns} dense data={rows.slice(start, start + pageSize)}
      isRowClickable={app => !!destination(app)}
      onRowClick={open}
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
