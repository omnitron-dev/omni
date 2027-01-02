import { Link as RouterLink, useSearchParams } from 'react-router-dom';
import { flowHref, useWorkspace } from 'src/routes/workspace';
import { useEffect, useMemo, useRef, useState } from 'react';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Dialog from '@mui/material/Dialog';
import { PipelineRunDetail, activeRun as active, pipelineCodeSx as codeSx, runColors } from 'src/components/pipeline-run-detail';
import DialogActions from '@mui/material/DialogActions';
import DialogContent from '@mui/material/DialogContent';
import DialogTitle from '@mui/material/DialogTitle';
import Drawer from '@mui/material/Drawer';
import useMediaQuery from '@mui/material/useMediaQuery';
import IconButton from '@mui/material/IconButton';
import Stack from '@mui/material/Stack';
import TextField from '@mui/material/TextField';
import Tooltip from '@mui/material/Tooltip';
import { useCopyToClipboard, useOverlayFocusReturn } from '@omnitron-dev/prism/core';
import { CheckIcon, CopyIcon } from '@omnitron-dev/prism/icons';
import Typography from '@mui/material/Typography';
import { Tabs } from '@omnitron-dev/prism/components/tabs';
import { AdminDataTable, type ColumnDef } from '@omnitron-dev/prism/components/admin-filters';
import { Alert } from '@omnitron-dev/prism/components/alert';
import { ConfirmDialog } from '@omnitron-dev/prism/components/confirm-dialog';
import type { Pipeline, PipelineRun, PipelineSummary, PipelineWorkspace } from '@omnitron-dev/omnitron/dto/services';
import { Can, useAccess } from 'src/auth/access';
import { PlayIcon, RefreshIcon, PlusIcon, CloseIcon } from 'src/assets/icons';
import { Breadcrumbs } from 'src/components/page-breadcrumbs';
import { PipelineEditor } from 'src/components/pipeline-editor';
import { RegisteredDeploymentButton } from 'src/components/registered-deployment';
import { defaultStepDirectory } from 'src/components/pipeline-graph';
import { pipelines, nodes } from 'src/netron/client';
import { PipelineRunHistory, runLabel, runLimit } from 'src/components/pipeline-run-history';
import { usePolledResource } from 'src/hooks/use-polled-resource';

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

export default function PipelinesPage() {
  const { project, stack } = useWorkspace();
  const { can, snapshot } = useAccess();
  const reads = { definitions: can('OmnitronPipelines.listPipelines'), runs: can('OmnitronPipelines.listRuns'), detail: can('OmnitronPipelines.getRunStatus') };
  const [workspaceSection, setWorkspaceSection] = useState('definitions');
  const workspace = project ? { project, ...(stack && { stack }) } : null;
  if (workspace && !can('OmnitronPipelines.listWorkspace')) return <Stack spacing={2}>
    <Breadcrumbs links={[{ name: 'Pipelines' }]} />
    <Alert severity="warning">Workspace pipeline history is unavailable on this controller for this account.</Alert>
  </Stack>;
  return <PipelineInventory key={JSON.stringify([workspace, snapshot?.userId, reads])}
    workspace={workspace} reads={reads} workspaceSection={workspaceSection} setWorkspaceSection={setWorkspaceSection} />;
}

function PipelineInventory({ workspace, reads, workspaceSection, setWorkspaceSection }: {
  workspace: PipelineWorkspace | null;
  reads: { definitions: boolean; runs: boolean; detail: boolean };
  workspaceSection: string;
  setWorkspaceSection: (value: string) => void;
}) {
  const { can } = useAccess();
  const [search, setSearch] = useSearchParams();
  const [localRun, changeRun] = useState<string | null>(null);
  const requested = search.getAll('run');
  const invalidRun = !workspace && (requested.length > 1 || (requested.length === 1 && !requested[0]?.trim()));
  const selectedRun = workspace ? localRun : reads.detail && !invalidRun ? search.get('run') : null;
  // A poll may finish a run and remove its row from the active filter.
  const runViewport = useRef<HTMLDivElement>(null);
  const runSearch = useRef<HTMLInputElement>(null);
  const reducedMotion = useMediaQuery('(prefers-reduced-motion: reduce)');
  const restoreRunFocus = useOverlayFocusReturn(Boolean(selectedRun), {
    fallbackFocusRef: [runViewport, runSearch], waitForExit: true,
  });
  const requestedView = search.get('view');
  const defaultView = !reads.definitions && reads.runs ? 'runs' : 'definitions';
  const globalView = requestedView === 'definitions' || requestedView === 'runs' ? requestedView : defaultView;
  const section = workspace ? workspaceSection : selectedRun ? 'runs' : globalView;
  const setSection = (next: string) => {
    if (workspace) setWorkspaceSection(next);
    else setSearch(current => {
      const params = new URLSearchParams(current);
      params.set('view', next);
      if (next !== 'runs') params.delete('run');
      return params;
    });
  };
  const setSelectedRun = (id: string | null) => {
    if (workspace) changeRun(id);
    else setSearch(current => {
      const params = new URLSearchParams(current);
      params.set('view', 'runs');
      if (id) params.set('run', id);
      else params.delete('run');
      return params;
    });
  };
  const [editor, setEditor] = useState<Pipeline | 'new' | null>(null);
  const [runDefinition, setRunDefinition] = useState<Pipeline | null>(null);
  const [params, setParams] = useState('{}');
  const [requestId, setRequestId] = useState('');
  const [preparedRun, setPreparedRun] = useState<PipelineRun | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [remove, setRemove] = useState<PipelineSummary | null>(null);
  const [page, setPage] = useState(0);
  const [pageSize, setPageSize] = useState(25);
  const { definitions: readDefinitions, runs: readRuns, detail: readDetail } = reads;
  const readNodes = can('OmnitronNodes.listNodes');
  const definitionsPage = { offset: page * pageSize, limit: pageSize };
  const pageKey = JSON.stringify(definitionsPage);
  const scoped = usePolledResource(() => pipelines.listWorkspace({ ...workspace!, limit: runLimit, definitionsPage }), {
    intervalMs: 3000, enabled: !!workspace, resourceKey: pageKey,
  });
  const automations = usePolledResource(() => pipelines.listPipelines(definitionsPage), {
    intervalMs: 30_000, enabled: !workspace && readDefinitions, paused: section !== 'definitions', resourceKey: pageKey,
  });
  const history = usePolledResource(() => pipelines.listRuns({ limit: runLimit }), {
    intervalMs: 3000, enabled: !workspace && readRuns, paused: section !== 'runs',
  });
  const automationData = workspace ? scoped.data?.definitions : automations.data?.items;
  const definitionTotal = workspace ? scoped.data?.definitionTotal : automations.data?.total;
  const historyData = workspace ? scoped.data?.runs : history.data;
  const definitions = automationData ?? [];
  const targets = usePolledResource(() => nodes.listNodes(), {
    intervalMs: 30_000, resourceKey: Number(readNodes),
    enabled: readNodes && Boolean(runDefinition || selectedRun || (section === 'definitions' && definitions.some(item => item.deployment))),
  });
  const targetLabel = (id?: string) =>
    !id || id === 'local' ? 'Local daemon host' : (targets.error ? id : targets.data?.find((node) => node.id === id)?.name ?? id);
  const runs = historyData ?? [];
  useEffect(() => {
    if (definitionTotal !== undefined && page > 0 && page * pageSize >= definitionTotal)
      setPage(Math.max(0, Math.ceil(definitionTotal / pageSize) - 1));
  }, [definitionTotal, page, pageSize]);
  const automationError = workspace ? scoped.error : readDefinitions ? automations.error : 'Your account cannot read automation definitions.';
  const historyError = workspace ? scoped.error : readRuns ? history.error : 'Your account cannot read automation run history.';
  const refresh = () => workspace ? scoped.refresh() : Promise.all([readDefinitions && automations.refresh(), readRuns && history.refresh()]);
  const mayReadSelection = readDetail && Boolean(selectedRun) && (!workspace || !!scoped.data);
  const detail = usePolledResource(() => pipelines.getRunStatus({ runId: selectedRun! }), {
    intervalMs: 3000,
    enabled: mayReadSelection,
    resourceKey: selectedRun,
  });
  // Scope the notice to this reader. Changing selection or losing read access
  // retires the poller, even when the same ID is subsequently opened again.
  const reader = useMemo(() => ({ selectedRun, mayReadSelection }), [selectedRun, mayReadSelection]);
  const [cancelCheck, setCancelCheck] = useState<{ reader: typeof reader; pipelineId: string } | null>(null);
  const lostReply = cancelCheck?.reader === reader;
  const selected = runs.find(item => item.id === selectedRun);
  // Project history already resolves imported runtime aliases on the controller.
  // Check the returned identities, never infer membership from display names.
  const mismatch = detail.data && (detail.data.id !== selectedRun ||
    (lostReply && detail.data.pipelineId !== cancelCheck.pipelineId) ||
    (selected && detail.data.pipelineId !== selected.pipelineId));
  const run = mayReadSelection && !mismatch ? detail.data : null;
  const stale = detail.error !== null || (!!workspace && scoped.error !== null);
  const blocked = pending || stale;
  const act = async (operation: () => Promise<unknown>) => {
    setPending(true);
    setActionError(null);
    setCancelCheck(null);
    try {
      await operation();
      await refresh();
    } catch (cause) {
      setActionError(message(cause));
    } finally {
      setPending(false);
    }
  };
  const cancelRun = async (current: PipelineRun) => {
    setPending(true);
    setActionError(null);
    setCancelCheck(null);
    try {
      try {
        await pipelines.cancelRun({ runId: current.id });
      } catch {
        setCancelCheck({ reader, pipelineId: current.pipelineId });
        await detail.refresh();
        return;
      }
      await detail.refresh();
      await refresh();
    } finally {
      setPending(false);
    }
  };
  const openDefinition = async (item: PipelineSummary, intent: 'run' | 'edit') => {
    setPending(true);
    setActionError(null);
    try {
      const current = await pipelines.getPipeline({ id: item.id, ...(workspace && { workspace }) });
      if (!current || current.id !== item.id || current.revision !== item.revision) {
        setActionError('This automation changed. Review the refreshed list and open it again.');
        await refresh();
        return;
      }
      if (intent === 'edit') setEditor(current);
      else {
        setRunDefinition(current);
        setParams('{}');
        setRequestId(crypto.randomUUID());
        setPreparedRun(null);
      }
    } catch (cause) {
      setActionError(message(cause));
    } finally {
      setPending(false);
    }
  };
  const definitionColumns: ColumnDef<PipelineSummary>[] = [
    {
      key: 'name',
      header: 'Automation',
      render: (item) => (
        <Button size="small" disabled={pending || !can('OmnitronPipelines.getPipeline')} onClick={() => openDefinition(item, 'edit')} sx={{ textAlign: 'left' }}>
          {item.name}
        </Button>
      ),
    },
    { key: 'description', header: 'Description', render: (item) => item.deployment
      ? <Stack sx={{ overflowWrap: 'anywhere' }}>
          <Typography variant="body2">Deploy {item.deployment.project} / {item.deployment.stack}</Typography>
          <Typography variant="caption" color="text.secondary" title={item.deployment.revision}>
            {item.deployment.revision.slice(0, 12)} · {targetLabel(item.deployment.nodeId)}
          </Typography>
        </Stack> : item.description || '—' },
    { key: 'stepCount', header: 'Steps', render: (item) => item.stepCount },
    {
      key: 'actions',
      header: '',
      align: 'right',
      render: (item) => (
        <Stack direction="row" sx={{ justifyContent: 'flex-end', gap: 1 }}>
          {item.deployment
            ? <RegisteredDeploymentButton selection={{ id: item.id, revision: item.revision, deployment: item.deployment }}
                workspace={workspace} nodeLabel={targetLabel(item.deployment.nodeId)} disabled={pending || Boolean(automationError)} />
            : <Can permission="OmnitronPipelines.executePipeline">
            <Button
              size="small"
              startIcon={<PlayIcon />}
              disabled={pending || !can('OmnitronPipelines.getPipeline')}
              onClick={() => openDefinition(item, 'run')}
            >
              Run
            </Button>
          </Can>}
          <Can permission="OmnitronPipelines.deletePipeline">
            <IconButton size="small" title={`Delete ${item.name}`} disabled={pending} onClick={() => setRemove(item)}>
              <CloseIcon />
            </IconButton>
          </Can>
        </Stack>
      ),
    },
  ];
  return (
    <Stack spacing={2} sx={{ minWidth: 0 }}>
      <Breadcrumbs
        links={[{ name: 'Pipelines' }]}
        action={
          <Stack direction="row" spacing={1}>
            <IconButton data-console-command="refresh" size="small" title="Refresh pipelines" onClick={refresh}>
              <RefreshIcon />
            </IconButton>
            {(can('OmnitronFlows.list') || can('OmnitronFlows.catalog')) && (
              <Button component={RouterLink} to={flowHref({ project: workspace?.project ?? null, stack: workspace?.stack })} size="small">
                Flows
              </Button>
            )}
            <Can permission="OmnitronPipelines.createPipeline">
              <Button size="small" variant="contained" startIcon={<PlusIcon />} onClick={() => setEditor('new')}>
                New automation
              </Button>
            </Can>
          </Stack>
        }
      />
      {actionError && (
        <Alert severity="warning" variant="outlined">
          {actionError}
        </Alert>
      )}
      {invalidRun && <Alert severity="warning" action={
        <Button onClick={() => setSelectedRun(null)}>Clear selection</Button>
      }>Choose one run ID.</Alert>}
      <Tabs
        value={section}
        onChange={setSection}
        aria-label="Pipeline views"
        tabs={[
          { value: 'definitions', label: `Automations · ${automationError ? '—' : definitionTotal ?? '—'}` },
          { value: 'runs', label: `Runs · ${historyError ? '—' : historyData?.length ?? '—'}` },
        ]}
      />
      {section === 'definitions' ? (
        <AdminDataTable<PipelineSummary>
          data={definitions}
          columns={definitionColumns}
          rowKey={(item) => item.id}
          total={definitionTotal ?? 0}
          page={page}
          pageSize={pageSize}
          onPageChange={setPage}
          onPageSizeChange={(size) => {
            setPageSize(size);
            setPage(0);
          }}
          loading={workspace ? scoped.loading : readDefinitions && automations.loading}
          loadError={automationError}
          loadErrorLabels={{ partial: 'Showing the last available automation definitions' }}
          emptyMessage={workspace ? 'No automations target this workspace.' : 'No automations defined.'}
          minWidth={560}
          scrollLabel="Automation definitions"
          dense
        />
      ) : (
        <PipelineRunHistory runs={runs} scoped={!!workspace}
          viewportRef={runViewport} searchRef={runSearch}
          onOpen={readDetail ? item => { setActionError(null); setSelectedRun(item.id); } : undefined}
          loading={workspace ? scoped.loading : readRuns && history.loading} error={historyError} />
      )}
      {editor && (
        <PipelineEditor
          {...(editor === 'new' ? {} : { definition: editor })}
          workspace={workspace}
          onClose={() => setEditor(null)}
          onSaved={() => {
            void refresh();
          }}
        />
      )}
      <Dialog
        open={Boolean(runDefinition)}
        onClose={() => {
          if (!pending) setRunDefinition(null);
        }}
        maxWidth="md"
        fullWidth
      >
        <DialogTitle>Run {runDefinition?.name}</DialogTitle>
        <DialogContent dividers>
          <Stack spacing={2}>
            {actionError && (
              <Alert severity="error" variant="outlined">
                {actionError}
              </Alert>
            )}
            {targets.error && (
              <Alert severity="warning" variant="outlined">
                Node names unavailable; verify target IDs below.
              </Alert>
            )}
            {runDefinition?.steps.map((step) => (
              <Box key={step.name} component="details">
                <Box component="summary" sx={{ cursor: 'pointer', fontSize: 13 }}>
                  {step.name} · {step.kind ?? 'shell'} · {step.target ? `${step.target.project}/${step.target.stack}` : targetLabel(step.nodeId)}
                  {step.kind === 'build-issuer' ? ' · 5s' : step.kind !== 'deploy' && ` · ${(step.timeout ?? 300000) / 1000}s`}
                </Box>
                <Box component="pre" sx={{ ...codeSx, mt: 1 }}>
                  {step.target ? JSON.stringify({ target: step.target, ...(step.kind === 'release' && { args: step.args ?? [] }) }, null, 2) : step.run}
                </Box>
                <Box component="pre" aria-label={`${step.name} execution settings`} sx={{ ...codeSx, mt: 1 }}>
                  {JSON.stringify(
                    {
                      ...(step.kind !== 'deploy' && {
                        targetId: step.nodeId ?? 'local',
                        cwd: step.cwd ?? defaultStepDirectory(step.kind),
                        retries: step.retries ?? 0,
                        env: step.env ?? {},
                      }),
                      dependsOn: step.dependsOn ?? [],
                      condition: step.condition ?? null,
                    },
                    null,
                    2
                  )}
                </Box>
              </Box>
            ))}
            <TextField
              label="Parameters (JSON)"
              value={params}
              disabled={pending || (Boolean(preparedRun) && preparedRun?.review?.parameterNames.length === 0)}
              onChange={(e) => setParams(e.target.value)}
              multiline
              minRows={3}
              fullWidth
              helperText="Values are passed as data and are not stored in run history."
              slotProps={{ input: { sx: { fontFamily: 'monospace', fontSize: 13 } } }}
            />
            {preparedRun?.review && (
              <Alert severity="info" variant="outlined" sx={{ overflowWrap: 'anywhere' }}>
                Request {preparedRun.id} is saved. Review {preparedRun.review.digest}.
                {preparedRun.review.projects.length > 0 && ` Projects: ${preparedRun.review.projects.join(', ')}.`}
                {' '}After a lost response, inspect this request in run history. Retrying uses the same identity.
              </Alert>
            )}
          </Stack>
        </DialogContent>
        <DialogActions>
          <Button disabled={pending} onClick={() => setRunDefinition(null)}>
            Cancel
          </Button>
          <Button
            disabled={pending}
            variant="contained"
            onClick={() =>
              act(async () => {
                if (!preparedRun) {
                  const admitted = await pipelines.prepareRun({
                    runId: requestId, id: runDefinition!.id,
                    expectedRevision: runDefinition!.revision, params: JSON.parse(params),
                  });
                  setPreparedRun(admitted);
                  return;
                }
                if (readDetail) setSelectedRun(preparedRun.id);
                if (workspace || !readDetail) setSection('runs');
                setPage(0);
                const result = await pipelines.startRun({
                  runId: preparedRun.id, expectedDigest: preparedRun.review!.digest, params: JSON.parse(params),
                });
                if (readDetail) setSelectedRun(result.id);
                setRunDefinition(null);
              })
            }
          >
            {pending ? 'Saving…' : preparedRun ? 'Run automation' : 'Prepare request'}
          </Button>
        </DialogActions>
      </Dialog>
      <Drawer
        anchor="right"
        open={Boolean(selectedRun)}
        onClose={() => setSelectedRun(null)}
        transitionDuration={reducedMotion ? 0 : undefined}
        ModalProps={{ disableRestoreFocus: true }}
        slotProps={{
          transition: { onExited: restoreRunFocus },
          paper: { role: 'dialog', 'aria-labelledby': 'pipeline-run-title',
            sx: { width: { xs: '100%', sm: 640 }, maxWidth: '100vw', overflow: 'hidden', boxSizing: 'border-box' } },
        }}
      >
        <Stack direction="row" sx={{ alignItems: 'center', flexShrink: 0, p: 1, pl: 2,
          borderBottom: 1, borderColor: 'divider' }}>
          <Box sx={{ minWidth: 0, flex: 1 }}>
            <Typography id="pipeline-run-title" component="h2" variant="subtitle1" noWrap
              title={selected ? runLabel(selected) : run?.pipelineId}>
              {selected ? runLabel(selected) : run?.pipelineId ?? 'Run details'}
            </Typography>
            {workspace && <Typography variant="caption" component="p" noWrap color="text.secondary">
              {[workspace.project, workspace.stack].filter(Boolean).join(' / ')}
            </Typography>}
          </Box>
          {run && <CopyRunId key={run.id} id={run.id} />}
          <IconButton title="Refresh run details" disabled={pending} onClick={() => {
            if (workspace && scoped.error !== null) void scoped.refresh();
            if (mayReadSelection) void detail.refresh();
          }}><RefreshIcon /></IconButton>
          <IconButton title="Close run details" onClick={() => setSelectedRun(null)}>
            <CloseIcon />
          </IconButton>
        </Stack>
        {run && stale && <Alert severity="warning" variant="outlined" sx={{ m: 1, flexShrink: 0 }}>
          Updates unavailable. Refresh run details before issuing commands.
        </Alert>}
        <Box key={selectedRun} role="region" aria-label="Run details" tabIndex={0}
          sx={{ minWidth: 0, minHeight: 0, overflow: 'auto', p: { xs: 1.5, sm: 2 }, overflowWrap: 'anywhere' }}>
          {lostReply && (
            <Alert severity="warning" variant="outlined" sx={{ mb: 2 }}>
              Cancellation was not confirmed. {pending ? 'Checking run status…' :
                run && !stale && Object.hasOwn(runColors, run.status) ? `Observed run status: ${run.status}.` : 'Current run status unavailable.'}
              {' '}Check any remote work on the node before retrying.
            </Alert>
          )}
          {actionError && (
            <Alert severity="error" variant="outlined" sx={{ mb: 2 }}>
              {actionError}
            </Alert>
          )}
          {run ? (
            <PipelineRunDetail run={run} targetLabel={targetLabel}>
              {run.recovery && <RecoveryActions key={run.id} run={run} disabled={blocked}
                execute={operation => act(async () => { await operation(); await detail.refresh(); })} />}
              {run.status === 'awaiting-review' && run.deployment && run.review && (
                <RegisteredDeploymentButton existing={run} selection={{ id: run.pipelineId, revision: run.review.definitionRevision,
                  deployment: run.deployment }} workspace={workspace} nodeLabel={targetLabel(run.deployment.nodeId)} disabled={blocked} />
              )}
              {run.status === 'awaiting-review' && !run.deployment && (
                <Can permission="OmnitronPipelines.startRun">
                  <Button sx={{ mt: 2 }} variant="contained" disabled={blocked || !can('OmnitronPipelines.getPipeline')} onClick={() => act(async () => {
                    const definition = await pipelines.getPipeline({ id: run.pipelineId, ...(workspace && { workspace }) });
                    if (!definition || definition.id !== run.pipelineId || definition.revision !== run.review?.definitionRevision)
                      throw new Error('Definition changed after review. Cancel this request and prepare the current definition.');
                    setPreparedRun(run); setRequestId(run.id); setParams('{}');
                    setRunDefinition(definition); setSelectedRun(null);
                  })}>Review request</Button>
                </Can>
              )}
              <Can permission="OmnitronPipelines.cancelRun">
                {(run.status === 'pending' || run.status === 'running') && (
                  <Typography id="pipeline-cancel-advice" variant="body2">
                    A remote process can continue after cancellation. Check its result on the node before retrying.
                  </Typography>
                )}
                {(active(run) || run.status === 'awaiting-review') && (
                  <Button
                    sx={{ mt: 2 }}
                    color="warning"
                    variant="outlined"
                    aria-describedby={run.status === 'pending' || run.status === 'running' ? 'pipeline-cancel-advice' : undefined}
                    disabled={blocked || run.status === 'cancelling'}
                    onClick={() => cancelRun(run)}
                  >
                    Cancel run
                  </Button>
                )}
              </Can>
            </PipelineRunDetail>
          ) : (
            <Alert severity={mismatch || stale ? 'warning' : 'info'} variant="outlined">
              {mismatch ? 'The response does not match the selected run.' :
                mayReadSelection && detail.loading ? 'Loading run state…' : 'Run state is unavailable.'}
            </Alert>
          )}
        </Box>
      </Drawer>
      <ConfirmDialog
        open={Boolean(remove)}
        onClose={() => {
          if (!pending) setRemove(null);
        }}
        onConfirm={() =>
          act(async () => {
            await pipelines.deletePipeline({ id: remove!.id });
            setRemove(null);
          })
        }
        title="Delete automation?"
        content={`${remove?.name ?? ''} and its run history will be removed. Active runs must be stopped first.`}
        confirmLabel="Delete"
        confirmColor="error"
      />
    </Stack>
  );
}

function CopyRunId({ id }: { id: string }) {
  const { copy, state } = useCopyToClipboard();
  const label = state === 'error' ? 'Copy failed. Select the run ID in the details.' :
    state === 'success' ? 'Run ID copied' : 'Copy run ID';
  return <Tooltip title={label}>
    <IconButton aria-label={label} color={state === 'error' ? 'error' : 'default'} onClick={() => void copy(id)}>
      {state === 'success' ? <CheckIcon fontSize="small" /> : <CopyIcon fontSize="small" />}
    </IconButton>
  </Tooltip>;
}

/** A recovery draft belongs to one run, independently of new-run parameters.
 * Unmount on selection changes and access loss, including browser navigation. */
function RecoveryActions({ run, disabled, execute }: {
  run: PipelineRun;
  disabled: boolean;
  execute: (operation: () => Promise<unknown>) => Promise<void>;
}) {
  const [params, setParams] = useState('{}');
  const recovery = run.recovery!;
  return <Stack spacing={1}>
    {run.steps.some(step => step.deployment && recovery.blocked.includes(step.name)) &&
      <Can permission="OmnitronPipelines.reconcileRun">
        <Button variant="outlined" disabled={disabled} onClick={() => execute(() => pipelines.reconcileRun({ runId: run.id }))}>
          Inspect remote receipts
        </Button>
      </Can>}
    <Can permission="OmnitronPipelines.resumeRun">
      {Boolean(run.review?.parameterNames.length) && <TextField label="Original parameters (JSON)" multiline value={params}
        helperText={run.review!.parameterNames.join(', ')} disabled={disabled} onChange={event => setParams(event.target.value)} />}
      <Button variant="contained" disabled={disabled || recovery.blocked.length > 0}
        onClick={() => execute(() => pipelines.resumeRun({ runId: run.id, expectedDigest: recovery.digest, params: JSON.parse(params) }))}>
        Continue remaining steps
      </Button>
    </Can>
  </Stack>;
}
