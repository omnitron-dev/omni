import { deploymentWorkspace } from 'src/utils/project-scope';
import { stackHref, releaseHref, workspaceHref } from 'src/routes/workspace';
import { useEffect, useState } from 'react';
import { Link as RouterLink, useSearchParams } from 'react-router-dom';
import Link from '@mui/material/Link';
import Typography from '@mui/material/Typography';
import Stack from '@mui/material/Stack';
import Chip from '@mui/material/Chip';
import Button from '@mui/material/Button';
import IconButton from '@mui/material/IconButton';
import Collapse from '@mui/material/Collapse';
import TextField from '@mui/material/TextField';
import MenuItem from '@mui/material/MenuItem';

import { RefreshIcon } from 'src/assets/icons';
import { AdminDataTable, type ColumnDef } from '@omnitron-dev/prism/components/admin-filters';
import { Alert } from '@omnitron-dev/prism/components/alert';
import { Tabs } from '@omnitron-dev/prism/components/tabs';
import { Breadcrumbs } from 'src/components/page-breadcrumbs';
import { deploy, files, pipelines, project } from 'src/netron/client';
import { releaseApi } from 'src/netron/release-wire';
import { DeployProgressList } from 'src/components/deploy-progress';
import { DeploymentActivity } from 'src/components/deployment-activity';
import { RegisteredDeploymentActivity, RegisteredDeploymentButton, useRegisteredDeployment } from 'src/components/registered-deployment';
import { DeployReleaseDialog, ReviewBuiltRelease, type BuiltRelease } from 'src/components/deploy-release-dialog';
import { PrepareIssuerReleaseDialog } from 'src/components/prepare-issuer-release-dialog';
import BuildReleaseDialog from './releases/build-release-dialog';
import { capturedBuild, type CapturedBuild, deploymentActivityChoices } from 'src/utils/deployment-activity';
import { fileTransferProgress } from 'src/components/files/transfer-progress';
import { formatDate, formatDuration } from 'src/utils/formatters';
import { usePolledResource } from 'src/hooks/use-polled-resource';
import { useStackContext } from 'src/hooks/use-stack-context';
import { useReleaseBuilds } from 'src/hooks/use-release-builds';
import { useAccess } from 'src/auth/access';
import { useProjectStore } from 'src/stores/project.store';
import { readDeploymentProgress } from '@omnitron-dev/omnitron/release-reading';
import type { DeploymentRecord, ReleaseDeploymentDto } from '@omnitron-dev/omnitron/dto/services';

const HISTORY_LIMIT = 200;

/** Observation and recorded operations are separate from artifact selection and runtime identity. */
export default function DeploymentsPage() {
  const { activeProject, activeStack } = useStackContext();
  return <DeploymentWorkspace key={JSON.stringify([activeProject, activeStack])} />;
}

function DeploymentWorkspace() {
  const { activeProject, activeStack, matchesNamespace, visibleStackName } = useStackContext();
  const projects = useProjectStore(s => s.projects);
  const info = projects.find(p => p.name === activeProject);
  const { can, snapshot } = useAccess();
  const canHistory = can('OmnitronRelease.deployments');
  const canLegacy = can('OmnitronDeploy.getHistory');
  const canProgress = can('OmnitronProject.getDeployProgress');
  const readStack = Boolean(activeProject && activeStack && can('OmnitronProject.listStacks'));
  // The Console status bar refreshes the shared inventory for the current project.
  const inventory = useProjectStore(s => readStack ? s.stacksByProject?.[activeProject!] : undefined);
  const stackError = useProjectStore(s => readStack ? s.stackReadErrors?.[activeProject!] : null);
  const fetchStacks = useProjectStore(s => s.fetchStacks);
  const selectedStack = inventory?.find(item => item.name === activeStack);
  const operation = selectedStack?.deploymentOperation;
  const fileNode = selectedStack?.type === 'remote' && selectedStack.config?.nodes?.length === 1 ? selectedStack.config.nodes[0] : undefined;
  const scope = { project: activeProject!, stack: activeStack! };
  const scoped = Boolean(activeProject && activeStack);
  const runtime = scoped && fileNode?.nodeId && selectedStack?.runtimeScope && !stackError
    ? { project: selectedStack.runtimeScope.project, stack: selectedStack.runtimeScope.stack, nodeId: fileNode.nodeId } : undefined;
  const [params, setParams] = useSearchParams();
  const activityId = params.get('activity');
  const pinned = /^(run|workflow)\/([a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12})$/.exec(activityId ?? '');
  const pinnedRun = pinned?.[1] === 'run' ? pinned[2] : undefined;
  const workflow = pinned?.[1] === 'workflow' ? pinned[2] : undefined;
  const registered = useRegisteredDeployment(workflow ? undefined : runtime);
  const followWorkflow = (id?: string) => {
    const next = new URLSearchParams(params);
    if (id) next.set('activity', 'workflow/' + id);
    else next.delete('activity');
    setParams(next, { replace: !id });
  };
  const [detailsOpen, setDetailsOpen] = useState(!scoped);
  const readBuilds = scoped && can('OmnitronRelease.builds');
  // The store keeps the last inventory on a failed poll. Keep the draft open
  // and let the dialog block submission until a fresh stack read succeeds.
  const editable = selectedStack && !selectedStack.config?.managedOrigin;
  const canBuild = editable && readBuilds && can('OmnitronRelease.build') && can('OmnitronRelease.preflight');
  const canDeploy = editable && !stackError && can('OmnitronRelease.get') && can('OmnitronProject.startStack');
  const [openBuild, setOpenBuild] = useState(false);
  const [review, setReview] = useState<BuiltRelease | null>(null);
  const [preparing, setPreparing] = useState<CapturedBuild | null>(null);
  const [preparedReview, setPreparedReview] = useState<(CapturedBuild & { prepared: string }) | null>(null);
  useEffect(() => { setReview(null); }, [activityId, selectedStack?.runtimeScope?.project, selectedStack?.runtimeScope?.stack, fileNode?.nodeId]);
  const preflight = usePolledResource(() => releaseApi.preflight(), {
    enabled: Boolean(canBuild && openBuild), intervalMs: 20_000, resourceKey: JSON.stringify([canBuild, openBuild]),
  });
  const readRuns = scoped && can('OmnitronPipelines.listWorkspace');
  const readPreparations = scoped && selectedStack?.type === 'remote' && can('OmnitronProject.listRemoteReleasePreparations');
  const builds = useReleaseBuilds(readBuilds, scope);
  const recordsForStack = builds.records
    .filter(job => job.request.forStack && visibleStackName(job.request.project, job.request.forStack));
  const pipelineRuns = usePolledResource(() => pipelines.listWorkspace({ ...scope, activityOnly: true, limit: 100, ...(pinnedRun && { activityRunId: pinnedRun }) }),
    { enabled: readRuns, intervalMs: 10_000, resourceKey: JSON.stringify([scope, readRuns, pinnedRun]) });
  const preparations = usePolledResource(() => project.listRemoteReleasePreparations(scope),
    { enabled: readPreparations, intervalMs: 5_000, resourceKey: JSON.stringify([scope, fileNode?.nodeId, readPreparations]) });
  const destination = fileNode?.nodeId ?? operation?.nodeId ?? preparations.data?.[0]?.nodeId;
  const choices = deploymentActivityChoices(recordsForStack,
    (pipelineRuns.data?.runs ?? []).filter(run => run.activity && visibleStackName(run.activity.project, run.activity.stack) &&
      (run.activity.kind !== 'rehearsal' || !destination || run.activity.nodeId === destination)),
    (preparations.data ?? []).filter(attempt => visibleStackName(attempt.project, attempt.stack) && (!destination || destination === attempt.nodeId)), operation, activityId,
    destination && selectedStack?.launchConfirmation?.nodeId === destination ? selectedStack.launchConfirmation : undefined);
  const choice = activityId ? choices.find(item => item.key === activityId || item.aliases.has(activityId)) : choices[0];
  const captured = editable && !stackError && readRuns && readPreparations && !pipelineRuns.error && !preparations.error &&
    !preparations.loading && !choice?.confirmation && !choice?.operation
    ? capturedBuild(choice?.producer, selectedStack.runtimeScope ?? scope, fileNode?.nodeId) : null;
  const attempt = choice?.preparation;
  const prepared = captured && attempt?.state === 'prepared' && attempt.nodeId === captured.nodeId &&
    attempt.project === captured.project && attempt.stack === captured.stack && attempt.manifestSha256 === captured.manifestSha256 &&
    attempt.release === captured.release && attempt.preparedDigest && /^[a-f0-9]{64}$/.test(attempt.preparedDigest)
    ? { ...captured, prepared: attempt.preparedDigest } : null;
  const canPrepare = snapshot?.role === 'admin' && can('OmnitronProject.prepareRemoteReleaseSource') &&
    can('OmnitronPipelines.getRunStatus') && (!attempt || attempt.state === 'refused' || attempt.state === 'interrupted');
  const canReview = can('OmnitronProject.checkRelease') && can('OmnitronProject.deployReviewedRelease');
  const pinIssuer = (runId: string) => {
    const next = new URLSearchParams(params);
    next.set('activity', 'run/' + runId);
    setParams(next, { replace: true });
  };
  const completedBuild = choice?.build?.state === 'done' && !choice.build.request.skipGates && !choice.confirmation &&
    choice.build.releaseId && choice.build.manifestSha256 && {
      id: choice.build.releaseId, digest: choice.build.manifestSha256, project: selectedStack?.runtimeScope?.project ?? scope.project,
    };
  const loadingActivity = !choice && ((readStack && !inventory && !stackError) ||
    (readBuilds && builds.loading) || (readRuns && pipelineRuns.loading) || (readPreparations && preparations.loading));
  const readFiles = Boolean(readStack && fileNode && (detailsOpen || choice?.preparation?.fileTransferId) && can('OmnitronFiles.stackNodeTransfers'));
  const readProgress = canProgress && (detailsOpen || Boolean(choice?.operation || choice?.manifestSha256));
  const nodeFiles = usePolledResource(() => files.stackNodeTransfers({ project: activeProject!, stack: activeStack! }), {
    enabled: readFiles, intervalMs: 5_000, resourceKey: JSON.stringify([activeProject, activeStack, fileNode?.nodeId, fileNode?.host, fileNode?.port, readFiles]),
  });
  const [preferredSection, setSection] = useState('stacks');
  const section = canHistory && (preferredSection === 'stacks' || !canLegacy) ? 'stacks' : canLegacy ? 'legacy' : null;
  const [showUnscoped, setShowUnscoped] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [page, setPage] = useState(0);
  const [pageSize, setPageSize] = useState(25);
  const history = usePolledResource(async () => {
    if (!can('OmnitronAudit.available')) throw new Error('Checking recorded stack starts requires access to audit availability.');
    const answer = await releaseApi.deployments();
    if (!answer.known) throw new Error(answer.why);
    return answer;
  }, { intervalMs: 15_000, enabled: detailsOpen && section === 'stacks' });
  const legacy = usePolledResource(() => deploy.getHistory({ limit: HISTORY_LIMIT }), { intervalMs: 15_000, enabled: detailsOpen && section === 'legacy' });
  const progress = usePolledResource(() => project.getDeployProgress(activeProject ? {
    project: activeProject, ...(activeStack && { stack: activeStack }),
  } : undefined), { intervalMs: 3_000, enabled: readProgress, resourceKey: JSON.stringify([activeProject, activeStack, canProgress]) });

  const starts = (history.data?.known ? history.data.deployments : [])
    .filter(row => visibleStackName(row.project, row.stack) !== null)
    .sort((a, b) => b.at.localeCompare(a.at));
  const appRows = (legacy.data ?? []).filter(row => matchesNamespace(row.app));
  const records = canProgress ? progress.data ?? [] : [];
  const { transfers, unscoped } = activeProject
    ? readDeploymentProgress(records, info ?? { name: activeProject }, activeStack)
    : { transfers: records, unscoped: [] };
  const visibleCount = section === 'stacks' ? starts.length : appRows.length;
  const currentPage = Math.min(page, Math.max(0, Math.ceil(visibleCount / pageSize) - 1));
  const historyError = history.error;
  const refresh = async () => {
    setRefreshing(true);
    try { await Promise.all([detailsOpen && section === 'stacks' && history.refresh(), detailsOpen && section === 'legacy' && legacy.refresh(),
      readProgress && progress.refresh(), readStack && fetchStacks(activeProject!), readFiles && nodeFiles.refresh(),
      readBuilds && builds.refresh(), readRuns && pipelineRuns.refresh(), readPreparations && preparations.refresh(), registered.refresh?.()]); }
    finally { setRefreshing(false); }
  };
  const changePageSize = (size: number) => { setPageSize(size); setPage(0); };

  const stackColumns: ColumnDef<ReleaseDeploymentDto>[] = [
    { key: 'stack', header: 'Stack', render: row => {
      const name = visibleStackName(row.project, row.stack);
      const owner = activeProject && name ? { project: activeProject, stack: name } : deploymentWorkspace(projects, row.project, row.stack);
      return owner && can('OmnitronProject.listStacks')
        ? <Stack><Link component={RouterLink} to={stackHref(owner.project, owner.stack)}>{activeProject ? owner.stack : owner.project + '/' + owner.stack}</Link>
          {(row.project !== owner.project || row.stack !== owner.stack) && <Typography variant="caption" color="text.secondary">{row.project}/{row.stack}</Typography>}</Stack>
        : <Typography variant="body2">{row.project}/{row.stack}</Typography>;
    } },
    { key: 'release', header: 'Recorded source', render: row => row.release
      ? can('OmnitronRelease.get') ? <Link component={RouterLink} to={releaseHref(activeProject, row.release, activeStack)} sx={{ overflowWrap: 'anywhere' }}>{row.release}</Link> : row.release
      : <Typography variant="body2">{row.releaseUnnamed ? 'Release identity missing from record' : 'Working tree / source not recorded'}</Typography> },
    { key: 'at', header: 'Recorded at', render: row => formatDate(row.at) },
    { key: 'source', header: 'Trigger', render: row => row.source ?? 'Not recorded' },
    { key: 'actorId', header: 'Actor', render: row => <Typography variant="caption" sx={{ overflowWrap: 'anywhere' }}>{row.actorId ?? 'Not recorded'}</Typography> },
  ];
  const appColumns: ColumnDef<DeploymentRecord>[] = [
    { key: 'app', header: 'Application', render: row => <Typography variant="body2" sx={{ overflowWrap: 'anywhere' }}>{row.app}</Typography> },
    { key: 'version', header: 'Requested label', render: row => <Typography variant="caption" sx={{ fontFamily: 'monospace', overflowWrap: 'anywhere' }}>{row.version}</Typography> },
    { key: 'strategy', header: 'Requested strategy', render: row => row.strategy },
    { key: 'status', header: 'Recorded outcome', render: row => <Chip size="small" variant="outlined" label={row.status} /> },
    { key: 'startedAt', header: 'Started', render: row => formatDate(row.startedAt) },
    { key: 'duration', header: 'Duration', render: row => {
      const duration = row.completedAt ? Date.parse(row.completedAt) - Date.parse(row.startedAt) : NaN;
      return Number.isFinite(duration) && duration >= 0 ? formatDuration(duration) : 'Not recorded';
    } },
    { key: 'deployedBy', header: 'Recorded actor', render: row => row.deployedBy ?? 'Not recorded' },
  ];

  return <Stack spacing={2} sx={{ minWidth: 0 }}>
    <Breadcrumbs links={[{ name: 'Deployments' }]} action={<Stack direction="row" spacing={1} useFlexGap sx={{ flexWrap: 'wrap', alignItems: 'center' }}>
      <IconButton data-console-command="refresh" aria-label="Refresh deployments" size="small" onClick={refresh} disabled={refreshing} aria-busy={refreshing}><RefreshIcon /></IconButton>
      {activeProject && can('OmnitronProject.listStacks') && <Button component={RouterLink}
        to={activeStack ? stackHref(activeProject, activeStack) : workspaceHref({ project: activeProject, stack: null }, '/stacks')} size="small">{activeStack ? 'Runtime' : 'Stacks'}</Button>}
      {can('OmnitronRelease.list') && <Button component={RouterLink} to={workspaceHref({ project: activeProject, stack: activeStack }, '/releases')} size="small" variant="outlined">{can('OmnitronProject.startStack') ? 'Deploy a release' : 'Releases'}</Button>}
      {canBuild && <Button size="small" variant="contained" disabled={Boolean(stackError)} onClick={() => setOpenBuild(true)}>Build release</Button>}
    </Stack>} />
    {registered.selection && <Stack direction="row" spacing={1.5} useFlexGap sx={{ flexWrap: 'wrap', alignItems: 'center' }}>
      <Typography variant="body2" sx={{ overflowWrap: 'anywhere' }}>
        Registered deployment · {registered.selection.deployment.revision.slice(0, 12)} · {fileNode?.label ?? fileNode?.nodeId}
      </Typography>
      <RegisteredDeploymentButton selection={registered.selection} disabled={refreshing} nodeLabel={fileNode?.label} onStarted={followWorkflow} />
    </Stack>}
    {registered.ambiguous && <Alert severity="warning" variant="outlined">
      Multiple workflows target this stack. Select the exact revision in <Link component={RouterLink} to="/pipelines">Pipelines</Link>.
    </Alert>}
    {registered.error && <Alert severity="warning" variant="outlined">
      Registered deployment unavailable. {registered.error}
    </Alert>}
    {openBuild && canBuild && (preflight.loading && !preflight.data
      ? <Typography role="status" variant="body2">Checking build availability…</Typography>
      : !preflight.data
        ? <Alert severity="warning" closable onClose={() => setOpenBuild(false)}>
            Build preflight unavailable · {preflight.error}
            <Button size="small" color="inherit" onClick={preflight.refresh}>Retry checks</Button>
          </Alert>
        : <BuildReleaseDialog open pinned defaultProject={activeProject} defaultStack={activeStack} preflight={preflight.data} availability={preflight}
          activeBuilds={recordsForStack} onClose={() => setOpenBuild(false)} onStarted={record => {
            builds.started(record);
            const next = new URLSearchParams(params);
            next.set('activity', 'build/' + record.buildId);
            setParams(next, { replace: true });
          }} />)}
    {review && canDeploy && <ReviewBuiltRelease target={review} project={scope.project} stack={scope.stack}
      onClose={() => setReview(null)} onConfirmed={() => { setReview(null); void refresh(); }} />}
    {preparing && <PrepareIssuerReleaseDialog source={preparing} current={canPrepare ? captured : null}
      onClose={() => setPreparing(null)} onSettled={() => void preparations.refresh()} />}
    {canReview && preparedReview && <DeployReleaseDialog open project={scope.project} stack={scope.stack}
      release={null} prepared={preparedReview} preparedCurrent={JSON.stringify(preparedReview) === JSON.stringify(prepared)}
      onClose={() => setPreparedReview(null)}
      onConfirmed={() => { setPreparedReview(null); void refresh(); }} />}
    {activeProject && !activeStack && can('OmnitronProject.listStacks') &&
      <Typography variant="body2" color="text.secondary">Select a stack to view its reviewed deployment.</Typography>}
    {scoped && workflow && <RegisteredDeploymentActivity runId={workflow} destination={runtime}
      nodeLabel={fileNode?.label} onClose={() => followWorkflow()} />}
    {scoped && !workflow && <>
      {(choices.length > 1 || activityId) && <TextField select size="small" label="Release or build" value={choice?.key ?? ''} onChange={event => {
        const next = new URLSearchParams(params);
        next.set('activity', event.target.value);
        setParams(next, { replace: true });
      }}>
        {choices.map(item => <MenuItem key={item.key} value={item.key} sx={{ whiteSpace: 'normal', overflowWrap: 'anywhere' }}>{item.releaseId ?? item.build?.buildId ??
          (item.producer?.activity?.kind === 'build-workflow' ? item.producer.activity.issuer + ' · ' + item.producer.activity.projectCommit.slice(0, 12) : item.producer?.id ?? item.key)}
          {item.manifestSha256 && ' · ' + item.manifestSha256.slice(0, 12)}</MenuItem>)}
      </TextField>}
      {loadingActivity ? <Typography role="status" variant="body2">Reading deployment activity…</Typography>
        : <DeploymentActivity key={choice?.key ?? 'unrecorded'} project={scope.project} stack={scope.stack}
        nodeLabel={fileNode?.label ?? fileNode?.nodeId} releaseId={choice?.releaseId} producer={choice?.producer}
        build={choice?.build} rehearsal={choice?.rehearsal} preparation={choice?.preparation} operation={choice?.operation}
        issuerAction={captured && canPrepare
          ? <Button size="small" variant="outlined" onClick={() => { pinIssuer(captured.runId); setPreparing(captured); }}>Prepare…</Button>
          : canReview && prepared && <Button size="small" variant="outlined" onClick={() => { pinIssuer(prepared.runId); setPreparedReview(prepared); }}>Review deployment…</Button>}
        onDeploy={canDeploy && completedBuild && !review && !captured ? () => setReview(completedBuild) : undefined}
        confirmation={choice?.confirmation} runtime={selectedStack} runtimeUnavailable={Boolean(stackError)}
        progress={choice && transfers.filter(row => row.operationId && row.releaseId === choice.releaseId &&
          (choice.operation && row.deploymentReview === choice.operation.review || choice.manifestSha256 && row.manifestSha256 === choice.manifestSha256 &&
            row.node === (choice.confirmation?.node ?? (fileNode && fileNode.host + ':' + (fileNode.port ?? 9700)))))}
        transfer={choice?.preparation?.fileTransferId && nodeFiles.data?.nodeId === choice.preparation.nodeId
          ? nodeFiles.data.transfers.find(job => job.id === choice.preparation!.fileTransferId) : undefined}
        observationError={[stackError, readProgress && progress.error, readBuilds && builds.error, readRuns && pipelineRuns.error,
          readPreparations && preparations.error, !readPreparations && selectedStack?.type === 'remote' && can('OmnitronProject.prepareRemoteReleaseSource') &&
            'This controller does not provide readable preparation attempts for this account.',
          activityId && !choice && 'Selected activity has no retained record in this workspace.']
          .filter(Boolean).join(' · ') || undefined} />}
    </>}
    <details open={detailsOpen} onToggle={event => setDetailsOpen(event.currentTarget.open)}><summary>Transfers and deployment history</summary>
    <Stack spacing={2} sx={{ mt: 2 }}>
    {readFiles && <Stack component="section" aria-label="Node file activity" spacing={0.75}>
      <Typography component="h2" variant="subtitle1">Node file activity</Typography>
      {nodeFiles.error || (fileNode?.nodeId && nodeFiles.data && fileNode.nodeId !== nodeFiles.data.nodeId)
        ? <Alert severity="warning">File transfer observations are unavailable for this stack’s registered node.</Alert>
        : !nodeFiles.data ? <Typography variant="body2">Reading file transfers…</Typography> : <>
          <Typography variant="body2" color="text.secondary">Incoming transfers to {nodeFiles.data.nodeId} across all projects and accounts.</Typography>
          {nodeFiles.data.transfers.length === 0 && <Typography variant="body2">No retained incoming transfers.</Typography>}
          {nodeFiles.data.transfers.map(job => {
            const reading = fileTransferProgress(job);
            return <Stack key={job.id} spacing={0.25} sx={{ overflowWrap: 'anywhere' }}>
              <Typography variant="body2"><strong>{job.state}</strong> · {job.id}</Typography>
              <Typography variant="caption">{job.phase && `${reading.label} · `}{reading.detail} · {formatDate(job.updatedAt)}</Typography>
            </Stack>;
          })}
        </>}
    </Stack>}
    {canProgress && progress.error && <Alert severity="warning" variant="outlined">Transfer observations unavailable: {progress.error}. Retained observations may be stale.</Alert>}
    {canProgress && progress.loading && <Typography role="status" variant="caption">Reading transfer observations…</Typography>}
    {canProgress && !progress.loading && !progress.error && transfers.length === 0 && <Typography role="status" variant="caption" color="text.secondary">No attributed transfer observations for this workspace.</Typography>}
    <DeployProgressList records={transfers} confirmation={selectedStack?.launchConfirmation} unavailable={Boolean(progress.error)} />
    {unscoped.length > 0 && <>
      <Button size="small" onClick={() => setShowUnscoped(value => !value)} aria-expanded={showUnscoped} aria-controls="unscoped-transfers" sx={{ alignSelf: 'flex-start' }}>
        {showUnscoped ? 'Hide' : 'Show'} unscoped observations · {unscoped.length}
      </Button>
      <Collapse id="unscoped-transfers" in={showUnscoped} unmountOnExit>
        <Typography variant="caption" color="text.secondary">These controller reports have no recorded project or stack.</Typography>
        <DeployProgressList records={unscoped} unavailable={Boolean(progress.error)} />
      </Collapse>
    </>}
    {canHistory && canLegacy && <Tabs value={section ?? 'stacks'} onChange={value => { setSection(value); setPage(0); }} aria-label="Deployment records" tabs={[
      { value: 'stacks', label: history.data && !history.error ? `Stack starts · ${starts.length}` : 'Stack starts' },
      { value: 'legacy', label: legacy.data && !legacy.error ? `App history · ${appRows.length}` : 'App history' },
    ]} />}
    {section === 'stacks' ? <>
      <Typography variant="caption" color="text.secondary">Latest recorded start per stack namespace. {can('OmnitronAudit.list') && <>Full event history is in <Link component={RouterLink} to="/audit">Audit</Link>.</>}</Typography>
      <AdminDataTable<ReleaseDeploymentDto> minWidth={600} scrollLabel="Recorded stack starts" columns={stackColumns}
        data={starts.slice(currentPage * pageSize, (currentPage + 1) * pageSize)} total={starts.length} loading={history.loading}
        loadError={historyError} emptyMessage="No stack start recorded for this workspace" rowKey={row => `${row.project}/${row.stack}`}
        page={currentPage} pageSize={pageSize} onPageChange={setPage} onPageSizeChange={changePageSize} dense />
    </> : section === 'legacy' && <>
      <Typography variant="caption" color="text.secondary">Retained records from the retired per-app path. Its version labels and success statuses do not prove an artifact was installed. The latest {HISTORY_LIMIT} controller records are filtered to this workspace.</Typography>
      <AdminDataTable<DeploymentRecord> minWidth={680} scrollLabel="Legacy application operation records" columns={appColumns}
        data={appRows.slice(currentPage * pageSize, (currentPage + 1) * pageSize)} total={appRows.length} loading={legacy.loading}
        loadError={legacy.error} emptyMessage="No legacy app operation in this history window" rowKey={row => row.id}
        page={currentPage} pageSize={pageSize} onPageChange={setPage} onPageSizeChange={changePageSize} dense />
    </>}
    </Stack></details>
  </Stack>;
}
