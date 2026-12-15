import { useEffect, useRef, useState } from 'react';
import { Link as RouterLink, useNavigate } from 'react-router-dom';
import { Box, Button, Dialog, DialogActions, DialogContent, DialogTitle, Link, Stack, Typography } from '@mui/material';
import { Alert } from '@omnitron-dev/prism/components/alert';
import type { Pipeline, PipelineRun, RegisteredDeploymentTarget as Target, PipelineWorkspace } from '@omnitron-dev/omnitron/dto/services';
import { checkedDeploymentCatalog, matchesDeploymentRequest, matchesDeploymentScope, registeredDeploymentTarget, sameDeploymentTarget, validDeploymentScope } from '@omnitron-dev/omnitron/deployment-target';
import { useAccess } from 'src/auth/access';
import { usePolledResource } from 'src/hooks/use-polled-resource';
import { pipelines } from 'src/netron/client';
import { pipelineRunHref } from 'src/routes/workspace';
import { pipelineCodeSx, PipelineRunDetail } from './pipeline-run-detail';

type Destination = PipelineWorkspace & { stack: string; nodeId: string };
type Selection = { id: string; revision: string; deployment: Target };
type Request = { selection: Selection; runId: string; definition?: Pipeline; digest?: string; error?: string; submitted?: boolean };
const message = (error: unknown) => error instanceof Error ? error.message : String(error);
const matchesDestination = (target?: Target, destination?: Destination) => Boolean(destination && matchesDeploymentScope(target, destination));

/** Read the one registered destination when the stack opens or refreshes.
 * Older controllers may ignore the filter. Never infer a match from a name. */
export function useRegisteredDeployment(destination?: Destination) {
  const { snapshot, can } = useAccess();
  const enabled = Boolean(snapshot?.role === 'admin' && can('OmnitronPipelines.listPipelines') &&
    destination?.nodeId && validDeploymentScope(destination));
  const catalog = usePolledResource(async () => {
    if (!destination) return null;
    return checkedDeploymentCatalog(await pipelines.listPipelines({ deployment: destination, limit: 2 }), destination);
  }, {
    enabled, intervalMs: 0, paused: true, resourceKey: JSON.stringify([snapshot?.userId, enabled, destination]),
  });
  const data = enabled && !catalog.error ? catalog.data : null;
  const item = data?.items[0];
  const target = item?.deployment;
  const matches = matchesDestination(target, destination);
  const selection = target && matches && data?.total === 1 && data.items.length === 1
    ? { id: item.id, revision: item.revision, deployment: target } : null;
  return { selection, ambiguous: matches && data && data.total > 1, error: enabled && catalog.error,
    refresh: enabled ? catalog.refresh : undefined };
}

/** A deep link can outlive a definition change. Only show the admitted run
 * for this stack's current runtime namespace and registered recipient. */
export function RegisteredDeploymentActivity({ destination, runId, nodeLabel, onClose }: {
  destination?: Destination;
  runId: string;
  nodeLabel?: string;
  onClose: () => void;
}) {
  const { snapshot, can } = useAccess();
  const enabled = Boolean(snapshot?.role === 'admin' && can('OmnitronPipelines.getRunStatus') &&
    destination?.nodeId && validDeploymentScope(destination));
  const resourceKey = JSON.stringify([snapshot?.userId, enabled, destination, runId]);
  const [settled, setSettled] = useState<string>();
  const detail = usePolledResource(async () => {
    const run = await pipelines.getRunStatus({ runId });
    return run?.id === runId && matchesDestination(run.deployment, destination) ? run : null;
  }, { intervalMs: 3_000, enabled, resourceKey, paused: settled === resourceKey });
  useEffect(() => {
    if (detail.data?.status === 'success' || detail.data?.status === 'cancelled') setSettled(resourceKey);
  }, [detail.data?.status, resourceKey]);
  const run = enabled && detail.data;
  return <Stack component="section" aria-label="Registered deployment" spacing={1.5}>
    <Stack direction="row" useFlexGap sx={{ flexWrap: 'wrap', alignItems: 'center', gap: 1 }}>
      <Typography variant="subtitle1" component="h2">Registered deployment</Typography>
      {run && <Link component={RouterLink} to={pipelineRunHref(run.id)}>Open in Pipelines</Link>}
      <Button size="small" sx={{ ml: 'auto' }} onClick={onClose}>Back to stack activity</Button>
    </Stack>
    {detail.error && <Alert severity="warning">Run updates unavailable. The last reading may be stale.</Alert>}
    {run ? <PipelineRunDetail run={run} targetLabel={id => id === destination?.nodeId && nodeLabel ? nodeLabel : id ?? 'Unknown node'}>
      {run.status === 'awaiting-review' && <Typography variant="body2">Review this request in Pipelines.</Typography>}
    </PipelineRunDetail> : <Typography role="status" variant="body2">
      {enabled && detail.loading ? 'Reading deployment…' : 'No matching run available for this stack and node.'}
    </Typography>}
  </Stack>;
}

/** Avoid queuing an accidental second click from a different tab. The daemon
 * owns the actual recipient lock and the persistent run identity. */
function startDeploymentOnce(target: Target, runId: string, expectedDigest: string) {
  const send = () => pipelines.startRun({ runId, expectedDigest });
  if (!navigator.locks?.request) return send();
  const key = ['omnitron.deployment', target.nodeId, target.project, target.stack].join('/');
  return navigator.locks.request(key, { ifAvailable: true }, lock => {
    if (!lock) throw Error('Another tab is starting a deployment to this stack.');
    return send();
  });
}

/** Prepare only on a deliberate gesture. The saved request is the recovery
 * point for both a lost preparation reply and an ambiguous start response. */
export function RegisteredDeploymentButton({ selection, existing, disabled, workspace, nodeLabel, onStarted }: {
  selection: Selection;
  existing?: PipelineRun;
  disabled?: boolean;
  workspace?: PipelineWorkspace | null;
  nodeLabel?: string;
  onStarted?: (runId: string) => void;
}) {
  const { can, snapshot } = useAccess();
  const navigate = useNavigate();
  const [request, setRequest] = useState<Request | null>(null);
  const [pending, setPending] = useState(false);
  const busy = useRef(false);
  if (snapshot?.role !== 'admin' || !can('OmnitronPipelines.getPipeline') || !can('OmnitronPipelines.getRunStatus') ||
      !can('OmnitronPipelines.startRun') || (!existing && !can('OmnitronPipelines.prepareRun'))) return null;

  const review = async () => {
    if (busy.current || disabled) return;
    busy.current = true;
    setPending(true);
    const runId = existing?.id ?? crypto.randomUUID();
    let submitted = false;
    setRequest({ selection, runId });
    try {
      const definition = await pipelines.getPipeline({ id: selection.id, ...(workspace && { workspace }) });
      if (!definition || definition.id !== selection.id || definition.revision !== selection.revision ||
          !sameDeploymentTarget(registeredDeploymentTarget(definition), selection.deployment))
        throw Error('The deployment changed. Refresh the list and review the current version.');
      submitted = true;
      const expected = { id: selection.id, runId, expectedRevision: selection.revision };
      const admitted = existing ?? await pipelines.prepareRun(expected)
        .catch(async cause => {
          const recorded = await pipelines.getRunStatus({ runId }).catch(() => null);
          if (!recorded) throw cause;
          return recorded;
        });
      if (!matchesDeploymentRequest(admitted, expected, selection.deployment) || admitted.status !== 'awaiting-review')
        throw Error('The request does not match this deployment. Inspect the recorded run before continuing.');
      setRequest({ selection, runId, submitted, definition, digest: admitted.review.digest });
    } catch (cause) {
      setRequest({ selection, runId, submitted, error: message(cause) });
    } finally {
      busy.current = false;
      setPending(false);
    }
  };
  const changed = request && (selection.id !== request.selection.id || selection.revision !== request.selection.revision ||
    !sameDeploymentTarget(selection.deployment, request.selection.deployment));
  const follow = (id: string) => {
    setRequest(null);
    if (onStarted) onStarted(id);
    else navigate(pipelineRunHref(id));
  };
  const start = async () => {
    if (busy.current || disabled || changed || !request?.digest) return;
    busy.current = true;
    setPending(true);
    const { runId, digest } = request;
    const expected = { id: selection.id, runId, expectedRevision: selection.revision };
    try {
      const result = await startDeploymentOnce(selection.deployment, runId, digest);
      if (!matchesDeploymentRequest(result, expected, selection.deployment, digest))
        throw Error('Unexpected start response.');
      follow(runId);
    } catch (cause) {
      // A disconnect does not mean the deployment failed. Only read the
      // original request. Never offer a second start from this dialog.
      const recorded = await pipelines.getRunStatus({ runId }).catch(() => null);
      if (matchesDeploymentRequest(recorded, expected, selection.deployment, digest) && recorded.status !== 'awaiting-review') {
        follow(runId);
      } else {
        setRequest({ ...request, digest: undefined, error: 'Start could not be confirmed. Check this run before retrying. ' + message(cause) });
      }
    } finally {
      busy.current = false;
      setPending(false);
    }
  };
  const target = request?.selection.deployment;
  return <>
    <Button size="small" variant="outlined" disabled={disabled || pending} onClick={review}>Review deployment</Button>
    {request && target && <Dialog open fullWidth maxWidth="sm" onClose={() => { if (!pending) setRequest(null); }}>
      <DialogTitle sx={{ overflowWrap: 'anywhere' }}>Deploy {target.project} / {target.stack}</DialogTitle>
      <DialogContent dividers>
        <Stack spacing={1.5} sx={{ minWidth: 0, overflowWrap: 'anywhere' }}>
          <Typography variant="body2">Revision <strong>{target.revision}</strong></Typography>
          <Typography variant="body2">Node {!changed && nodeLabel && nodeLabel !== target.nodeId && <strong>{nodeLabel} · </strong>}{target.nodeId}</Typography>
          <Typography variant="body2">Artifact SHA-256 {target.artifact}</Typography>
          {request.definition && <Box component="details">
            <Box component="summary" sx={{ cursor: 'pointer', typography: 'body2' }}>{request.definition.name} · Xec</Box>
            <Typography variant="caption">Operator {target.operator}</Typography>
            <Box component="pre" sx={pipelineCodeSx}>{request.definition.steps[0]?.run}</Box>
            <Typography variant="caption">Review SHA-256 {request.digest}</Typography>
          </Box>}
          {request.submitted && !pending && <Box>
            <Link component={RouterLink} to={pipelineRunHref(request.runId)} onClick={() => setRequest(null)}>
              Inspect run {request.runId}
            </Link>
            {request.digest && <Typography variant="caption" sx={{ display: 'block' }} color="text.secondary">
              Closing keeps this request in Runs. You can review or cancel it there.
            </Typography>}
          </Box>}
          {pending && <Typography role="status" variant="body2">{request.digest ? 'Starting deployment…' : 'Checking deployment…'}</Typography>}
          {request.error && <Alert severity="error">{request.error}</Alert>}
          {changed && <Alert severity="warning">The selection changed. Close and review it again.</Alert>}
        </Stack>
      </DialogContent>
      <DialogActions>
        <Button disabled={pending} onClick={() => setRequest(null)}>Close</Button>
        <Button variant="contained" disabled={disabled || pending || Boolean(changed) || !request.digest} onClick={start}>Deploy</Button>
      </DialogActions>
    </Dialog>}
  </>;
}
