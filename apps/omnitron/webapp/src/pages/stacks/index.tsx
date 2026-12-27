import { useId, useRef, useState } from 'react';
import { Link as RouterLink } from 'react-router-dom';
import { Box, Button, Card, CardActions, CardActionArea, CardContent, Chip, IconButton, Stack, Typography } from '@omnitron-dev/prism/ui';
import { SimpleAccordion } from '@omnitron-dev/prism/components';
import { Alert } from '@omnitron-dev/prism/components/alert';
import { EmptyContent } from '@omnitron-dev/prism/components/empty-content';
import { PageContent } from '@omnitron-dev/prism/components/page-content';
import { SearchInput } from '@omnitron-dev/prism/components/search-input';
import { Skeleton } from '@omnitron-dev/prism/components/skeleton';
import type { IStackInfo } from '@omnitron-dev/omnitron/dto/services';
import { RefreshIcon, PlusIcon, DeleteIcon } from 'src/assets/icons';
import { Can, useAccess } from 'src/auth/access';
import { DeployReleaseDialog } from 'src/components/deploy-release-dialog';
import { Breadcrumbs } from 'src/components/page-breadcrumbs';
import { RowActions, type RowAction } from 'src/components/row-actions';
import { StackDiagnosisDialog } from 'src/components/stack-diagnosis-dialog';
import { ApplicationHealthStatus } from 'src/components/stack-health-status';
import { StackLifecycleActions } from 'src/components/stack-lifecycle-actions';
import { StackStopDialog } from 'src/components/stack-stop-dialog';
import { usePollingEffect } from 'src/hooks/use-polled-resource';
import { stackHref, useWorkspace, workspaceHref } from 'src/routes/workspace';
import { useProjectStore, useScopedStacks, type PendingOp } from 'src/stores/project.store';
import { tally } from 'src/utils/app-address';
import { statusColor } from 'src/utils/constants';
import { formatUptime } from 'src/utils/formatters';
import CreateStackDialog from './create-stack-dialog';
import { canRemoveStack, DeleteStackDialog } from './delete-stack-dialog';
import { inventoryReading } from './readings';

const types = { local: 'Local', remote: 'Remote (SSH)', cluster: 'Cluster' };
const grid = { display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(min(100%, 21rem), 1fr))', gap: 2 };

type StackDialog = { kind: 'delete' | 'deploy' | 'diagnose' | 'stop'; target: IStackInfo };

function matches(stack: IStackInfo, filter: string) {
  const includes = (value: string) => value.toLowerCase().includes(filter);
  return !filter || includes(stack.name) || stack.apps.some(app => includes(app.name)) ||
    stack.nodes.some(node => includes(`${node.host}:${node.port}`) || (node.label && includes(node.label)));
}

export default function StacksPage() {
  const { project, stack } = useWorkspace();
  if (!project) return <Alert severity="info">No project selected. Register a project first.</Alert>;
  return <StackInventory key={JSON.stringify([project, stack])} project={project} activeStack={stack} />;
}

function StackInventory({ project, activeStack }: { project: string; activeStack: string | null }) {
  const { can } = useAccess();
  const stacks = useScopedStacks();
  const notices = useProjectStore(s => s.stackNotices);
  const clearNotice = useProjectStore(s => s.clearStackNotice);
  const readError = useProjectStore(s => s.stackReadErrors[project]);
  const known = useProjectStore(s => Boolean(s.stacksByProject[project]));
  const pendingOps = useProjectStore(s => s.pendingOps);
  const fetchStacks = useProjectStore(s => s.fetchStacks);
  const resumeInstalled = useProjectStore(s => s.resumeInstalledStack);
  const startStack = useProjectStore(s => s.startStack);
  const stopStack = useProjectStore(s => s.stopStack);
  const [createOpen, setCreateOpen] = useState(false);
  const [dialog, setDialog] = useState<StackDialog | null>(null);
  const [query, setQuery] = useState('');
  const [attentionOnly, setAttentionOnly] = useState(false);
  const search = useRef<HTMLInputElement>(null);
  const close = () => setDialog(null);
  const refresh = () => void fetchStacks(project);
  const inView = (key: string) => activeStack ? key === `${project}/${activeStack}` : key.startsWith(`${project}/`);
  usePollingEffect(refresh, { intervalMs: Object.keys(pendingOps).some(inView) ? 3_000 : 10_000 });

  const filter = query.trim().toLowerCase();
  const filtering = !!filter || attentionOnly;
  const matching = stacks.filter(stack => matches(stack, filter)).map(stack => ({ stack, reading: inventoryReading(stack) }));
  const issues = matching.filter(item => item.reading.attention);
  const visible = attentionOnly ? issues : matching;
  const imported = (stack: IStackInfo) => !activeStack && stack.runtimeScope && stack.runtimeScope.project !== project;
  const imports = visible.filter(item => imported(item.stack));
  const primary = visible.filter(item => !imported(item.stack));
  const cards = (items: typeof visible) => (
    <Box sx={grid}>
      {items.map(({ stack, reading }) => (
        <StackCard key={stack.name} stack={stack} reading={reading} project={project}
          stale={!!readError} pending={pendingOps[`${project}/${stack.name}`] ?? null}
          onStart={() => void startStack(project, stack.name)}
          onResume={() => void resumeInstalled(project, stack.name)}
          onOpen={kind => setDialog({ kind, target: stack })} />
      ))}
    </Box>
  );
  const clearSearch = () => {
    setQuery('');
    search.current?.focus();
  };
  const allStacks = <Button component={RouterLink} to={workspaceHref({ project, stack: null }, '/stacks')}>View all stacks</Button>;
  return <PageContent fill gap={2}>
    <Breadcrumbs links={[{ name: 'Stacks' }]} action={
      <Stack direction="row" useFlexGap sx={{ gap: 1, alignItems: 'center' }}>
        <IconButton data-console-command="refresh" size="small" onClick={refresh} aria-label="Refresh stacks" title="Refresh stacks">
          <RefreshIcon />
        </IconButton>
        <Can permission="OmnitronProject.createStack">
          <Button variant="contained" size="small" startIcon={<PlusIcon />} onClick={() => setCreateOpen(true)}>Create stack</Button>
        </Can>
      </Stack>
    } />

    {readError && <Alert severity="warning" sx={{ overflowWrap: 'anywhere' }}>
      {known ? 'Showing the last stack inventory' : 'Stack inventory unavailable'} · {readError}
      <Button size="small" onClick={refresh}>Retry</Button>
    </Alert>}
    {Object.entries(notices).filter(([key]) => inView(key)).map(([key, reason]) =>
      <Alert key={key} closable severity="warning" sx={{ overflowWrap: 'anywhere' }} onClose={() => clearNotice(key)}>{key} · {reason}</Alert>)}

    {known && !activeStack && (stacks.length > 1 || filtering || !!query) &&
      <Stack direction="row" useFlexGap sx={{ flexWrap: 'wrap', gap: 1, alignItems: 'center' }}>
        <Box sx={{ minWidth: 0, width: { xs: '100%', sm: 280 } }}>
          <SearchInput ref={search} value={query} aria-label="Search stacks" placeholder="Stack, application or node"
            clearTooltip="Clear stack search" onChange={setQuery}
            onKeyDown={event => {
              if (event.key !== 'Escape' || !query || event.nativeEvent.isComposing) return;
              event.preventDefault();
              event.stopPropagation();
              clearSearch();
            }} sx={{ '&.Mui-focused': { outline: '2px solid', outlineColor: 'primary.main' } }} />
        </Box>
        {(issues.length > 0 || attentionOnly) &&
          <Button size="small" variant={attentionOnly ? 'contained' : 'outlined'} aria-pressed={attentionOnly}
            onClick={() => setAttentionOnly(value => !value)}>Needs attention ({issues.length})</Button>}
        {filtering && <Typography role="status" variant="caption" color="text.secondary">
          Showing {visible.length} of {stacks.length} stacks
        </Typography>}
      </Stack>}

    {!known ? !readError && <Box sx={grid} aria-busy aria-label="Reading stacks">
      {[1, 2, 3].map(key => <Skeleton key={key} variant="rounded" height={180} />)}
    </Box> : stacks.length === 0 ? !readError && <EmptyContent
      title={activeStack ? 'Stack unavailable' : 'No stacks'}
      description={activeStack ? `${activeStack} is absent from the last observed inventory.` :
        can('OmnitronProject.createStack') ? 'Create your first stack to deploy applications.' : 'This project has no configured stacks.'}
      action={activeStack && allStacks} />
      : visible.length === 0 ? <EmptyContent compact
        title={matching.length ? 'No matching stacks need attention' : 'No stacks match this search'}
        action={<Button onClick={() => { clearSearch(); setAttentionOnly(false); }}>Clear filters</Button>} />
      : <>
        {activeStack && <Box>{allStacks}</Box>}
        {primary.length > 0 && cards(primary)}
        {imports.length > 0 && <SimpleAccordion key={filtering ? 'filtered' : 'all'} title={`Imported stacks (${imports.length})`}
          defaultExpanded={filtering || imports.some(({ stack, reading }) => stack.status !== 'stopped' || reading.attention)}
          disableGutters elevation={0} sx={{ minWidth: 0, '& .MuiAccordionDetails-root': { px: { xs: 0, sm: 2 } } }}>
          {cards(imports)}
        </SimpleAccordion>}
      </>}

    {createOpen && can('OmnitronProject.createStack') && <CreateStackDialog open
      onClose={() => setCreateOpen(false)} onCreated={() => { setCreateOpen(false); refresh(); }} />}
    {dialog?.kind === 'deploy' && can('OmnitronProject.startStack') &&
      <DeployReleaseDialog open project={project} stack={dialog.target.name} release={null} onClose={close} />}
    {dialog?.kind === 'stop' && can('OmnitronProject.reviewStackStop') &&
      <StackStopDialog project={project} stack={dialog.target.name} onClose={close} onConfirm={(digest, keepInfrastructure) => {
        close();
        void stopStack(project, dialog.target.name, digest, keepInfrastructure);
      }} />}
    {dialog?.kind === 'diagnose' && can('OmnitronProject.diagnoseStack') &&
      <StackDiagnosisDialog project={project} stack={dialog.target.name} onClose={close} />}
    {dialog?.kind === 'delete' && <DeleteStackDialog project={project} target={dialog.target} onClose={close} />}
  </PageContent>;
}

function StackCard({ stack, project, reading, pending, stale, onStart, onResume, onOpen }: {
  stack: IStackInfo;
  project: string;
  reading: ReturnType<typeof inventoryReading>;
  pending: PendingOp | null;
  stale: boolean;
  onStart: () => void;
  onResume: () => void;
  onOpen: (kind: StackDialog['kind']) => void;
}) {
  const title = useId();
  const summary = useId();
  const status = useId();
  const { can } = useAccess();
  const { appsOnline, appsTotal } = tally(stack.apps);
  const { health, missing, replication, issue } = reading;
  const actions: RowAction[] = [];
  if (can('OmnitronProject.diagnoseStack')) actions.push({
    id: 'diagnose', label: 'Check start prerequisites', onClick: () => onOpen('diagnose'),
  });
  if (!stale && !pending && canRemoveStack(stack) && can('OmnitronProject.deleteStack')) actions.push({
    id: 'delete', label: 'Delete stack…', color: 'error', icon: <DeleteIcon />, onClick: () => onOpen('delete'),
  });

  return <Card component="article" aria-labelledby={title} variant="outlined"
    sx={{ minWidth: 0, display: 'flex', flexDirection: 'column', overflowWrap: 'anywhere' }}>
    <CardActionArea component={RouterLink} to={stackHref(project, stack.name)} aria-labelledby={title} aria-describedby={`${status} ${summary}`}
      sx={{ flex: 1, display: 'flex', alignItems: 'flex-start', textAlign: 'start' }}>
      <CardContent sx={{ minWidth: 0, width: '100%', p: 2, '&:last-child': { pb: 2 } }}>
        <Stack direction="row" useFlexGap sx={{ alignItems: 'center', gap: 1, justifyContent: 'space-between', mb: 0.5 }}>
          <Typography id={title} component="h2" variant="subtitle1">{stack.name}</Typography>
          <Chip id={status} size="small" label={stack.status.charAt(0).toUpperCase() + stack.status.slice(1)} color={statusColor(stack.status)} />
        </Stack>
        <Typography component="div" variant="caption" color="text.secondary">
          {[types[stack.type], `${stack.nodes.length} ${stack.nodes.length === 1 ? 'node' : 'nodes'}`,
            stack.status === 'running' && stack.uptime > 0 && `Up ${formatUptime(stack.uptime)}`,
            stack.config?.release?.mode === 'required' && 'Releases only',
            stack.portRange && `Ports ${stack.portRange.start}–${stack.portRange.end}`].filter(Boolean).join(' · ')}
        </Typography>
        <Box id={summary} sx={{ mt: 1.5 }}>
          <Stack direction="row" useFlexGap sx={{ gap: 1, alignItems: 'center', flexWrap: 'wrap' }}>
            <Typography variant="body2" sx={{ fontWeight: 600 }}>
              {appsTotal ? `${appsOnline}/${appsTotal} apps online` : missing ? 'Apps unavailable' : 'No applications reported'}
            </Typography>
            {(stack.health || stack.status !== 'stopped') && <ApplicationHealthStatus status={health.status} />}
          </Stack>
          {health.findings.length > 0 && (stack.health?.apps.length ?? 0) > 1 &&
            <Typography component="div" variant="caption" color="text.secondary">{health.detail}</Typography>}
          {missing && <Typography component="div" variant="body2" color="warning.main">Inventory incomplete · {missing}</Typography>}
          {replication && <Typography variant="caption" color="text.secondary">
            {replication.synced}/{stack.nodes.length} in sync
            {replication.issuesText && issue !== replication.issuesText && ` · ${replication.issuesText}`}
          </Typography>}
          {issue && <Typography variant="body2" color="text.primary" sx={{ mt: 1, paddingInlineStart: 1, borderInlineStart: '3px solid',
            borderColor: 'warning.main', display: '-webkit-box', WebkitBoxOrient: 'vertical', WebkitLineClamp: 2, overflow: 'hidden' }}>
            {stack.notUp && stack.notUp.length > 1 && issue === stack.notUp[0] && `${stack.notUp.length} not up · `}{issue}
          </Typography>}
        </Box>
      </CardContent>
    </CardActionArea>
    <CardActions disableSpacing sx={{ px: 1.5, pb: 1, pt: 0, gap: 1, justifyContent: 'flex-end', flexWrap: 'wrap', '&:empty': { display: 'none' } }}>
      {(!stale || pending) && <StackLifecycleActions stack={stack} pending={pending} onStart={onStart} onResume={onResume}
        onDeploy={() => onOpen('deploy')} onReviewStop={() => onOpen('stop')} />}
      {actions.length > 0 && <RowActions label={`More actions for ${stack.name}`} actions={actions} />}
    </CardActions>
  </Card>;
}
