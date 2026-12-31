import { useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode } from 'react';
import { Link as RouterLink, useLocation, useNavigate } from 'react-router-dom';
import {
  Box, Button, ButtonBase, Chip, Link, Select, Stack, ToggleButton, ToggleButtonGroup, Typography, useMediaQuery,
} from '@omnitron-dev/prism/ui';
import { SearchInput } from '@omnitron-dev/prism/components/search-input';
import { CursorPagination, Table, type TableColumn } from '@omnitron-dev/prism/components/table';
import { ChevronRightIcon, FolderIcon, LogsIcon } from 'src/assets/icons';
import { useAccess } from 'src/auth/access';
import { stackHref, workspaceHref } from 'src/routes/workspace';
import { qualifiedAppHandle, type ShownApp } from 'src/utils/app-address';
import { statusColor } from 'src/utils/constants';
import { cpu, memory, restarts, running, uptime } from 'src/utils/process-readings';
import { ApplicationHealthStatus } from './stack-health-status';
import { ApplicationWatch, watchNeedsAttention } from './application-watch';
import { ApplicationLink, applicationDestination } from './application-link';
import { useApplicationTrail, type ApplicationOrder } from './application-trail';

const pageSize = 30;
const rowId = (app: ShownApp) => JSON.stringify([app.stack, app.name, app.key, app.remote,
  app.workspace?.project, app.workspace?.stack]);

function attention(app: ShownApp) {
  return statusColor(app.status) === 'error' || app.status === 'degraded' ||
    app.status === 'unknown' || app.health === 'unhealthy' || app.health === 'degraded' || watchNeedsAttention(app);
}

const scope = (app: ShownApp) => app.workspace
  ? app.workspace.project + '/' + app.workspace.stack
  : app.stackType ? app.stack : app.key.split('/').slice(0, -1).join('/');

// A handle is an execution address, not proof of workspace ownership.
const projectKey = (app: ShownApp) => app.workspace?.project ?? '';
const groupLabel = (app: ShownApp) => app.workspace ? 'Project ' + app.workspace.project : 'Unassigned processes';

interface ProjectSummary {
  members: ShownApp[];
  stacks: Set<string>;
  online: number;
  issues: number;
}

function ProjectHeading({ app, summary, collapsed, onToggle }: {
  app: ShownApp;
  summary: ProjectSummary;
  collapsed: boolean;
  onToggle: () => void;
}) {
  const { can } = useAccess();
  const project = projectKey(app);
  const stacks = [...summary.stacks].sort();
  const stackNames = stacks.slice(0, 2).join(' · ') + (stacks.length > 2 ? ' +' + (stacks.length - 2) : '');
  return (
    <Stack direction="row" sx={{ alignItems: 'center' }}>
      <ButtonBase onClick={onToggle} aria-expanded={!collapsed}
        sx={{
          flex: 1, minWidth: 0, minHeight: 44, px: { xs: 1, sm: 2 }, py: 0.75, gap: 1,
          justifyContent: 'flex-start', textAlign: 'start', color: 'text.primary',
          '&:hover': { bgcolor: 'action.hover' },
          '&:focus-visible': { outline: '2px solid', outlineColor: 'primary.main', outlineOffset: -2 },
        }}>
        <ChevronRightIcon aria-hidden sx={{ fontSize: 16, transform: collapsed ? 'none' : 'rotate(90deg)' }} />
        <FolderIcon aria-hidden sx={{ color: 'text.secondary', fontSize: 18, display: { xs: 'none', sm: 'block' } }} />
        <Stack component="span" direction={{ xs: 'column', sm: 'row' }}
          sx={{ minWidth: 0, alignItems: { sm: 'baseline' }, columnGap: 1 }}>
          <Typography component="span" variant="subtitle2" sx={{ overflowWrap: 'anywhere' }}>
            {project || 'Unassigned processes'}
          </Typography>
          {stackNames && <Typography component="span" variant="caption" color="text.secondary" noWrap
            title={stacks.join(', ')}>{stackNames}</Typography>}
        </Stack>
        <Stack component="span" direction={{ xs: 'column', sm: 'row' }} sx={{ ml: 'auto', columnGap: 1.5,
          alignItems: 'flex-end', whiteSpace: 'nowrap', fontVariantNumeric: 'tabular-nums' }}>
          {summary.issues > 0 && <Typography component="span" variant="caption" sx={{ fontWeight: 600,
            color: theme => theme.palette.mode === 'dark' ? theme.palette.warning.light : theme.palette.warning.dark }}>
            {summary.issues} {summary.issues === 1 ? 'issue' : 'issues'}
          </Typography>}
          <Typography component="span" variant="caption" color="text.secondary">
            {summary.online}/{summary.members.length} online
          </Typography>
        </Stack>
      </ButtonBase>
      {project && can('OmnitronDaemon.status') && can('OmnitronProject.listStacks') &&
        <Link component={RouterLink} to={workspaceHref({ project, stack: null })}
          aria-label={'Open project ' + project} variant="body2" underline="hover"
          sx={{ display: 'inline-flex', minHeight: 44, alignItems: 'center', px: { xs: 1, sm: 2 } }}>
          Open
        </Link>}
    </Stack>
  );
}

function rank(app: ShownApp, order: ApplicationOrder, issue: boolean) {
  if (order === 'attention') return Number(issue);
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
  const [byProject, setByProject] = useState(previous?.grouped ?? true);
  // Searching temporarily reveals matches without losing the reader's choices.
  const [folds, setFolds] = useState<ReadonlyMap<string, boolean>>(() => previous?.folds ?? new Map());
  const [filteredFolds, setFilteredFolds] = useState<ReadonlyMap<string, boolean>>(() => previous?.filteredFolds ?? new Map());
  const canGroup = !project && !deployments && apps.some(app => !!app.workspace);
  const grouped = canGroup && byProject;
  const anchor = useRef<HTMLAnchorElement>(null);
  const search = useRef<HTMLInputElement>(null);

  const filter = query.trim().toLowerCase();
  const filtering = !!filter || onlyAttention;
  const choices = filtering ? filteredFolds : folds;
  const setChoices = filtering ? setFilteredFolds : setFolds;
  const inventory = useMemo(() => {
    const terms = filter.split(/\s+/);
    const visible: { app: ShownApp; score: number; issue: boolean }[] = [];
    let issues = 0, matching = 0, anyIssues = false, showHealth = !!project || deployments;
    for (const app of apps) {
      const issue = attention(app);
      anyIssues ||= issue;
      showHealth ||= !!app.health;
      if ((status && app.status !== status) || (filter && !matches(app, terms))) continue;
      matching++;
      if (issue) issues++;
      if (issue || !onlyAttention) visible.push({ app, issue, score: deployments ? 0 : rank(app, order, issue) });
    }
    // Keep command targets stationary. Compute scores once per application,
    // preserving each project's position by its highest-ranked match.
    if (!deployments) visible.sort((a, b) => b.score - a.score ||
      a.app.name.localeCompare(b.app.name) || a.app.key.localeCompare(b.app.key));
    const groups = new Map<string, ProjectSummary>();
    if (grouped) for (const { app, issue } of visible) {
      const key = projectKey(app);
      let group = groups.get(key);
      if (!group) {
        group = { members: [], stacks: new Set(), online: 0, issues: 0 };
        groups.set(key, group);
      }
      group.members.push(app);
      if (app.workspace) group.stacks.add(app.workspace.stack);
      if (app.status === 'online') group.online++;
      if (issue) group.issues++;
    }
    return { visible, issues, matching, groups, anyIssues, showHealth };
  }, [apps, status, filter, onlyAttention, deployments, order, grouped, project]);

  // A collapsed project occupies a single page slot. Prism uses that member
  // for the row-group header and renders none of the hidden applications.
  const { rows, collapsed } = useMemo(() => {
    const { visible, groups } = inventory;
    const folded = new Set<string>();
    if (!grouped) return { rows: visible.map(item => item.app), collapsed: folded };
    // Show a project overview once the individual rows would fill the viewport.
    const autoFold = !filtering && visible.length >= 12 && groups.size > 1;
    const entries: ShownApp[] = [];
    for (const [key, group] of groups) {
      const healthy = group.online === group.members.length && group.issues === 0 &&
        !group.members.some(app => app.watch?.state === 'pending');
      if (choices.get(key) ?? (autoFold && !!key && healthy)) {
        folded.add(key);
        entries.push(group.members[0]!);
      } else {
        for (const app of group.members) entries.push(app);
      }
    }
    return { rows: entries, collapsed: folded };
  }, [inventory, grouped, filtering, choices]);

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
  const changeSearch = (value: string) => { setMissing(false); setQuery(value); setOffset(0); setFilteredFolds(new Map()); };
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
      handle: app.key, remote: app.remote, query, status, onlyAttention, order, offset: start, grouped: byProject,
      // An issue might clear while away. Keep the visited row visible on Back.
      folds: grouped && !filtering ? new Map(folds).set(projectKey(app), false) : folds, filteredFolds });
  };
  const open = (app: ShownApp) => {
    const target = destination(app);
    if (!target) return;
    bookmark(app, target.href);
    void navigate(target.href, { state: app.remote ? undefined : state });
  };
  const single = filter && inventory.visible.length === 1 ? inventory.visible[0]!.app : null;
  const onlyTarget = single && !collapsed.has(projectKey(single)) && destination(single) ? single : null;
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
      const shortScope = grouped && !stack && app.workspace;
      const context = [!stack && !shortScope && scope(app),
        app.remote && 'Remote', replicas].filter(Boolean).join(' · ');
      const owner = project && app.stack ? { project, stack: app.stack } : app.workspace;
      const alias = owner && !app.remote && qualifiedAppHandle(app.key) &&
        app.key !== [owner.project, owner.stack, app.name].join('/');
      return <>
        <ApplicationLink name={app.name} destination={target} state={state}
          anchor={previous?.row === rowId(app) ? anchor : undefined}
          onClick={target ? event => bookmark(app, target.href, event) : undefined} />
        {shortScope && <Typography component="span" variant="caption" color="text.secondary"
          sx={{ ml: 1, display: 'inline-block', maxWidth: '100%' }}>
          <Box component="span" sx={{
            position: 'absolute', width: '1px', height: '1px', overflow: 'hidden', clipPath: 'inset(50%)',
          }}>{scope(app)}</Box><span aria-hidden="true">{shortScope.stack}</span>
        </Typography>}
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
        {compact && running(app) && <Note>CPU {cpu(app)} · {memory(app)}</Note>}
        {compact && deployments && <RuntimeNote app={app} />}
      </>;
    },
  }];
  if (deployments && !compact && !stack) columns.push({ id: 'stack', label: 'Stack', render: scopeCell });
  columns.push({
    id: 'status', label: inventory.showHealth ? 'Process / health' : 'Process',
    render: app => <Stack direction={compact || deployments ? 'column' : 'row'} useFlexGap
      spacing={0.5} sx={{ alignItems: 'flex-start', flexWrap: 'wrap' }}>
      <Chip size="small" variant="outlined" label={app.status} color={statusColor(app.status)} />
      {inventory.showHealth && <ApplicationHealthStatus status={app.health} />}
      <ApplicationWatch app={app} />
      {compact && !deployments && <RuntimeNote app={app} />}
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
    {!deployments && <Stack direction="row" useFlexGap sx={{ alignItems: 'center', gap: 1, flexWrap: 'wrap' }}>
      <Typography component="h2" id="overview-applications" variant="h6">Applications</Typography>
      <Typography variant="body2" color="text.secondary">{apps.length}</Typography>
      {canGroup && <ToggleButtonGroup exclusive size="small" aria-label="Application view"
        value={grouped ? 'project' : 'list'} sx={{ ml: 'auto', '& button': { minHeight: 36, minWidth: 48, px: 1.5 } }}
        onChange={(_, next) => {
          if (next === null) return;
          setByProject(next === 'project'); setOffset(0); setMissing(false);
        }}>
        <ToggleButton value="project">By project</ToggleButton>
        <ToggleButton value="list">List</ToggleButton>
      </ToggleButtonGroup>}
    </Stack>}
    <Stack direction="row" useFlexGap sx={{ alignItems: 'center', gap: 1, flexWrap: 'wrap' }}>
      {!deployments && <Select native size="small" value={order} inputProps={{ 'aria-label': 'Sort applications' }}
        sx={{ maxWidth: '100%', minHeight: 40, fontSize: '0.875rem' }}
        onChange={event => { setMissing(false); setOrder(event.target.value as ApplicationOrder); setOffset(0); }}>
        <option value="attention">Issues first</option>
        <option value="name">Name A–Z</option>
        <option value="cpu">Highest CPU</option>
        <option value="memory">Most memory</option>
        <option value="restarts">Most restarts</option>
      </Select>}
      <Box sx={{ minWidth: 0, flex: { xs: '1 0 100%', sm: '1 1 220px' }, maxWidth: { sm: 440 }, order: -1 }}>
        <SearchInput ref={search} value={query} aria-label={deployments ? 'Search applications' : 'Filter applications'}
          placeholder={canGroup ? 'Search projects, stacks, apps or PID' : 'App, stack, handle or PID'} clearTooltip="Clear application filter"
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
      {(onlyAttention || inventory.anyIssues) && <Button size="small"
        variant={onlyAttention ? 'contained' : 'outlined'} aria-pressed={onlyAttention}
        color={inventory.issues ? 'warning' : 'primary'} sx={{ minHeight: 40 }}
        onClick={() => { setMissing(false); setOnlyAttention(value => !value); setOffset(0); setFilteredFolds(new Map()); }}>
        Needs attention ({inventory.issues})
      </Button>}
      {grouped && inventory.groups.size > 1 && <Button size="small" sx={{ ml: 'auto', minHeight: 40 }}
        onClick={() => {
          setChoices(new Map(Array.from(inventory.groups.keys(), key => [key, !collapsed.size] as const)));
          setOffset(0);
        }}>
        {collapsed.size ? 'Expand all' : 'Collapse all'}
      </Button>}
      {(deployments || filter || onlyAttention) && <Typography variant="caption" color="text.secondary" role="status">
        Showing {inventory.visible.length} of {apps.length} applications
        {onlyTarget && <span>{onlyTarget.remote ? ' · Enter opens stack' : ' · Enter opens application'}</span>}
      </Typography>}
    </Stack>
    {missing && <Typography role="status" variant="body2" color="text.secondary" sx={{ overflowWrap: 'anywhere' }}>
      The selected application is no longer in these results.
    </Typography>}
    <Table aria-label="Applications" scrollLabel={deployments ? 'Applications' : 'Application inventory'}
      rowKey={rowId}
      rowGroup={grouped ? {
        key: projectKey,
        label: groupLabel,
        collapsed: app => collapsed.has(projectKey(app)),
        header: app => {
          const key = projectKey(app);
          const closed = collapsed.has(key);
          return <ProjectHeading app={app} summary={inventory.groups.get(key)!} collapsed={closed}
            onToggle={() => {
              setChoices(new Map(choices).set(key, !closed));
              // A group may have begun on a previous page. Keep its header
              // in view when those pages disappear.
              if (!closed && start > 0) {
                setOffset(Math.floor(rows.findIndex(row => projectKey(row) === key) / pageSize) * pageSize);
              }
            }} />;
        },
      } : undefined}
      columns={columns} dense data={rows.slice(start, start + pageSize)}
      isRowClickable={app => !!destination(app)}
      onRowClick={open}
      emptyContent={<Stack spacing={1} sx={{ alignItems: 'center' }}>
        <Typography variant="body2">{inventory.matching ? 'No matching applications need attention.' : 'No applications match this filter.'}</Typography>
        <Button size="small" onClick={clear}>Clear filters</Button>
      </Stack>}
      sx={{
        '& td, & th': { fontVariantNumeric: 'tabular-nums', verticalAlign: 'top', overflowWrap: 'anywhere', ...(compact && { px: 1 }) },
        '& .MuiChip-root': { maxWidth: '100%' },
        '& [data-group-header] td': { p: 0 },
        ...(grouped && { '& tbody th[scope="row"]': { pl: { xs: 1.5, sm: 5 } } }),
        ...(compact && { tableLayout: 'fixed',
          '& thead th:last-child': { width: 'min(45%, 9rem)' } }),
      }}
    />
    <CursorPagination labels={{ navigation: 'Application pages' }}
      first={start ? () => setOffset(0) : null}
      previous={start ? () => setOffset(start - pageSize) : null}
      next={start + pageSize < rows.length ? () => setOffset(start + pageSize) : null}
      status={rows.length > pageSize && collapsed.size ? `Page ${1 + start / pageSize} / ${Math.ceil(rows.length / pageSize)}`
        : rows.length > pageSize ? `${start + 1}–${Math.min(start + pageSize, rows.length)} / ${rows.length}` : undefined}
    />
  </Stack>;
}

function RuntimeNote({ app }: { app: ShownApp }) {
  const count = restarts(app);
  const values = [running(app) && 'Up ' + uptime(app),
    count !== '—' && count > 0 && count + (count === 1 ? ' restart' : ' restarts')].filter(Boolean);
  return values.length ? <Note>{values.join(' · ')}</Note> : null;
}

function identity(app: ShownApp) {
  const count = app.instances;
  return <>
    {count == null ? '—' : `${count} ${count === 1 ? 'instance' : 'instances'}`}
    {running(app) && app.pid != null && <Note>PID {app.pid}</Note>}
  </>;
}
