import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { Link as RouterLink, useLocation } from 'react-router-dom';
import { Box, Button, Card, CardActionArea, IconButton, Link, Stack, Tooltip, Typography } from '@mui/material';
import { Label } from '@omnitron-dev/prism/components/label';
import { SearchInput } from '@omnitron-dev/prism/components/search-input';
import { EmptyContent } from '@omnitron-dev/prism/components/empty-content';
import type { IProjectInfo } from '@omnitron-dev/omnitron/dto/services';
import { useAccess } from 'src/auth/access';
import { ProjectIcon, DeleteIcon, SettingsIcon } from 'src/assets/icons';
import { type DirectoryFilter, useProjectStore, workspaceBookmark } from 'src/stores/project.store';
import { directoryFilters, describeProject, findProjects, reviewBlocker, type ProjectEntry } from 'src/utils/project-directory';
import { timeAgo } from 'src/utils/formatters';
import { RowActions, type RowAction } from './row-actions';

interface ProjectActions {
  onEdit: (project: IProjectInfo) => void;
  onRemove: (project: IProjectInfo) => void;
  onImport: (project: IProjectInfo) => void;
}

function ProjectCard({ entry, href, terms, onLeave, stale, onEdit, onRemove, onImport }: ProjectActions & {
  entry: ProjectEntry;
  href: string | null;
  terms: string[];
  onLeave: () => void;
  stale: boolean;
}) {
  const { project, title, imported, enabled, imports, names, hints } = entry;
  const { can } = useAccess();
  const [expanded, setExpanded] = useState(false);
  const id = useId();
  const identifier = title.toLowerCase() !== project.name.toLowerCase();
  const show = terms.filter(term => !names.includes(term));
  const hint = show.length ? hints.find(candidate => show.every(term => candidate.toLowerCase().includes(term))) : undefined;
  const running = project.runningStacks > 0;
  const blocker = reviewBlocker(project, project);
  const actions: RowAction[] = [];
  if (can('OmnitronProject.importConfiguration')) actions.push({
    id: 'import', label: 'Import stacks', disabled: !project.catalogRevision,
    onClick: () => onImport(project),
  });
  if (can('OmnitronProject.removeProject')) actions.push({
    id: 'remove', label: 'Remove project', color: 'error', icon: <DeleteIcon />, disabled: !!blocker,
    onClick: () => onRemove(project),
  });
  const heading = (
    <Box sx={{ minWidth: 0, width: '100%', p: 2, pb: 1 }}>
      <Stack direction="row" spacing={1} sx={{ alignItems: 'center', mb: 1 }}>
        <ProjectIcon sx={{ fontSize: 21, flexShrink: 0, color: running ? 'primary.main' : 'text.secondary' }} />
        <Box sx={{ minWidth: 0 }}>
          <Typography id={id} component="h2" variant="subtitle1" sx={{ overflowWrap: 'anywhere' }}>{title}</Typography>
          {identifier && <Typography id={id + '-name'} component="p" variant="caption" color="text.secondary"
            sx={{ overflowWrap: 'anywhere' }}>{project.name}</Typography>}
        </Box>
      </Stack>
      <Label color={running && !stale ? 'success' : 'default'}
        sx={{ whiteSpace: 'normal', textTransform: 'none', lineHeight: 1.5, height: 'auto', py: 0.25, mb: 0.5 }}>
        {project.runningStacks} of {project.totalStacks} registered {project.totalStacks === 1 ? 'stack' : 'stacks'} active
      </Label>
      {!!imported && imported <= project.totalStacks && <Typography component="p" variant="caption" color="text.secondary">
        {project.totalStacks - imported} in primary configuration · {imported} imported
      </Typography>}
      {enabled.length > 0 && <Typography component="p" variant="caption" color="text.secondary" sx={{ overflowWrap: 'anywhere' }}>
        Enabled · <span>{enabled.slice(0, 3).join(', ')}</span>{enabled.length > 3 && ' +' + (enabled.length - 3)}
      </Typography>}
      {hint && !expanded && <Typography component="p" variant="caption" sx={{ mt: 0.5, overflowWrap: 'anywhere' }}>{hint}</Typography>}
      {!href && <Typography component="p" variant="caption" color="text.secondary">
        {stale ? 'Last known registration' : 'No accessible workspace pages'}
      </Typography>}
    </Box>
  );

  return <Card component="article" variant="outlined" aria-labelledby={id}
    sx={{ width: '100%', minWidth: 0, minHeight: { sm: 188 }, display: 'flex', flexDirection: 'column' }}>
    {href ? <CardActionArea component={RouterLink} to={href} aria-labelledby={id}
      aria-describedby={identifier ? id + '-name' : undefined} data-project-link={project.name}
      onClick={event => {
        if (event.button === 0 && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey) onLeave();
      }}
      sx={{ textAlign: 'start', '&.Mui-focusVisible': { outline: '2px solid', outlineOffset: -2, outlineColor: 'primary.main' } }}>
      {heading}
    </CardActionArea> : heading}
    <Stack direction="row" useFlexGap sx={{ alignItems: 'center', flexWrap: 'wrap', mt: 'auto', px: 1, pb: 0.75 }}>
      <Button size="small" color="inherit" aria-expanded={expanded} aria-controls={expanded ? id + '-details' : undefined}
        aria-label={'Details for ' + project.name} onClick={() => setExpanded(!expanded)}
        sx={{ minHeight: 40, color: 'text.secondary', marginInlineEnd: 'auto' }}>
        {expanded ? 'Hide details' : 'Details'}
      </Button>
      {!stale && can('OmnitronProject.updateProject') && <Tooltip title="Project settings">
        <IconButton aria-label={'Settings for ' + project.name} onClick={() => onEdit(project)} size="small"
          sx={{ minHeight: 40, minWidth: 40 }}><SettingsIcon sx={{ fontSize: 18 }} /></IconButton>
      </Tooltip>}
      {!stale && actions.length > 0 && <Box sx={{ '& button': { minWidth: 40, minHeight: 40 } }}>
        <RowActions label={'Actions for ' + project.name} actions={actions} />
      </Box>}
    </Stack>
    {expanded && <Stack id={id + '-details'} spacing={0.75}
      sx={{ borderTop: 1, borderColor: 'divider', p: 2, overflowWrap: 'anywhere', bgcolor: 'action.hover' }}>
      <Typography variant="caption" component="p" sx={{ fontFamily: 'monospace' }}>{project.path}</Typography>
      {project.registeredAt && <Typography variant="caption">Registered {timeAgo(project.registeredAt)}</Typography>}
      {enabled.length > 3 && <Typography variant="caption">Enabled stacks · {enabled.join(', ')}</Typography>}
      {imports.map(source => <Box key={source.runtimeProject}>
        <Typography variant="subtitle2">{source.name}</Typography>
        <Typography component="p" variant="caption">{source.path}</Typography>
        {Object.entries(source.stacks).map(([from, to]) =>
          <Typography component="p" variant="caption" key={from}>{from} → {to}</Typography>)}
      </Box>)}
      {!stale && blocker && (can('OmnitronProject.removeProject') || can('OmnitronProject.updateProject')) &&
        <Typography variant="caption" color="text.secondary">{blocker}</Typography>}
    </Stack>}
  </Card>;
}

const pageSize = 12;

export function ProjectDirectory({ projects, stale, ...actions }: ProjectActions & {
  projects: IProjectInfo[];
  stale: boolean;
}) {
  const { can } = useAccess();
  const routes = useProjectStore(s => s.workspaceRoutes);
  const stacks = useProjectStore(s => s.stacksByProject);
  const previous = useProjectStore(s => s.directoryReturn);
  const leave = useProjectStore(s => s.rememberDirectory);
  const location = useLocation();
  const [saved] = useState(() => previous?.entry === location.key ? previous : null);
  const [query, setQuery] = useState(saved?.query ?? '');
  const [filter, setFilter] = useState<DirectoryFilter>(saved?.filter ?? 'all');
  const index = useMemo(() => projects.map(describeProject), [projects]);
  const { matches, terms, counts } = useMemo(() => findProjects(index, query, filter), [index, query, filter]);
  const [start, setStart] = useState(() => saved
    ? Math.max(0, Math.floor(matches.findIndex(entry => entry.project.name === saved.project) / pageSize) * pageSize)
    : 0);
  const offset = Math.min(start, pageSize * Math.max(0, Math.ceil(matches.length / pageSize) - 1));
  const rows = matches.slice(offset, offset + pageSize);
  const search = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const fromSwitcher = location.state?.focusProjectSearch === true;
  const focused = useRef<string | null>(null);
  const move = (project?: string) => {
    const links = list.current?.querySelectorAll<HTMLAnchorElement>('a[data-project-link]');
    const link = links && [...links].find(item => !project || item.dataset['projectLink'] === project);
    if (link) {
      link.focus({ preventScroll: true });
      link.scrollIntoView({ block: 'nearest' });
    } else search.current?.focus();
  };

  useEffect(() => {
    if (focused.current === location.key || (!saved && !fromSwitcher)) return undefined;
    // Wait until the workspace menu has returned focus and the layout has
    // reset its scrolling window, then restore the actual registered target.
    const frame = requestAnimationFrame(() => {
      focused.current = location.key;
      if (saved?.entry === location.key) move(saved.project);
      else search.current?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [location.key, saved, fromSwitcher]);

  const updateQuery = (next: string) => { setQuery(next); setStart(0); };
  const reset = () => { updateQuery(''); setFilter('all'); search.current?.focus(); };
  const changePage = (next: number) => {
    setStart(next);
    requestAnimationFrame(() => move());
  };
  return <Stack spacing={1.5} component="section" aria-label="Project directory" sx={{ minWidth: 0 }}>
    <Stack spacing={1} data-keyboard-region="Find a project">
      <Stack direction="row" useFlexGap sx={{ alignItems: 'center', flexWrap: 'wrap', gap: 1 }}>
        <Box sx={{ width: { xs: '100%', sm: 340 }, minWidth: 0 }}>
          <SearchInput ref={search} aria-label="Search projects" value={query} onChange={updateQuery}
            clearTooltip="Clear project search" placeholder="Name, stack, source or path"
            sx={{ '&.Mui-focused': { outline: '2px solid', outlineColor: 'primary.main' },
              '& input::placeholder': { color: 'text.secondary', opacity: 0.9 } }}
            onKeyDown={event => {
              if (event.nativeEvent.isComposing || event.metaKey || event.altKey || event.ctrlKey) return;
              if (event.key === 'Escape') {
                event.preventDefault();
                event.stopPropagation();
                if (query) updateQuery('');
                else reset();
              } else if (event.key === 'ArrowDown' || (event.key === 'Enter' && matches.length === 1)) {
                event.preventDefault();
                if (event.key === 'Enter') list.current?.querySelector<HTMLAnchorElement>('a[data-project-link]')?.click();
                else move();
              }
            }} />
        </Box>
        <Typography role="status" variant="body2" color="text.secondary">
          {matches.length > pageSize ? (offset + 1) + '–' + (offset + rows.length) + ' of ' + matches.length :
            matches.length === projects.length ? matches.length : matches.length + ' of ' + projects.length}
          {projects.length === 1 ? ' project' : ' projects'}
        </Typography>
        {can('OmnitronNodes.listNodes') && can('OmnitronNodes.getNodeDaemonStatus') &&
          <Link variant="body2" component={RouterLink} to="/nodes" sx={{ marginInlineStart: 'auto' }}>View applications by node</Link>}
      </Stack>
      <Box role="group" aria-label="Project filters" sx={{
        display: { xs: 'grid', sm: 'flex' }, gridTemplateColumns: 'repeat(2, minmax(0, 1fr))',
        flexWrap: 'wrap', gap: 0.75,
      }}>
        {(Object.keys(directoryFilters) as DirectoryFilter[]).map(value => <Button
          key={value} size="small" color={filter === value ? 'primary' : 'inherit'}
          variant={filter === value ? 'contained' : 'outlined'} sx={{ minHeight: 36, borderColor: 'divider' }}
          aria-pressed={filter === value}
          onClick={() => { setFilter(filter === value ? 'all' : value); setStart(0); }}>
          {directoryFilters[value]} ({counts[value]})
        </Button>)}
      </Box>
    </Stack>
    {rows.length ? <Box ref={list} data-keyboard-region="Projects" sx={{
      display: 'grid', alignItems: 'start', gap: 1.5,
      gridTemplateColumns: 'repeat(auto-fill, minmax(min(288px, 100%), 1fr))',
    }}>
      {rows.map(entry => {
        const { project } = entry;
        const observed = Object.hasOwn(stacks, project.name) ? stacks[project.name] : undefined;
        return <ProjectCard key={project.name} entry={entry} terms={terms} stale={stale} {...actions}
          href={stale ? null : workspaceBookmark(routes, project.name, can, observed)}
          onLeave={() => leave({ entry: location.key, query, filter, project: project.name })} />;
      })}
    </Box> : <EmptyContent compact title="No matching projects"
      description="Try another name, enabled stack, imported configuration or path."
      action={<Button onClick={reset}>Clear project filters</Button>} />}
    {matches.length > pageSize && <Stack direction="row" useFlexGap
      sx={{ flexWrap: 'wrap', gap: 1, justifyContent: 'space-between' }}>
      <Button disabled={!offset} onClick={() => changePage(offset - pageSize)}>Previous projects</Button>
      <Button disabled={offset + pageSize >= matches.length} onClick={() => changePage(offset + pageSize)}>Next projects</Button>
    </Stack>}
  </Stack>;
}
