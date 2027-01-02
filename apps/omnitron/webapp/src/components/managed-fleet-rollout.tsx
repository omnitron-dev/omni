import { useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Alert, Autocomplete, Box, Button, Card, CardContent, Checkbox, Chip, Dialog, DialogActions, DialogContent,
  DialogTitle, FormControlLabel, LinearProgress, Stack, TextField, Typography } from '@mui/material';
import type { INodeWithStatus, KernelRollout, KernelRolloutTarget } from '@omnitron-dev/omnitron/dto/services';
import { multilineChipSx } from '@omnitron-dev/prism/ui';
import { usePolledResource } from 'src/hooks/use-polled-resource';
import { daemon, nodes as nodesRpc } from 'src/netron/client';
import { useAccess } from 'src/auth/access';
import { hasRepeatedParam } from 'src/routes/workspace';
import { markSubmitted, operationMarker, wasSubmitted } from 'src/utils/submitted-operation';
import { OperationElapsed, OperationStatus } from './operation-status';
import { when } from './release-bits';

type Tone = 'default' | 'info' | 'success' | 'warning' | 'error';
const tone: Record<KernelRollout['state'] | KernelRolloutTarget['state'], Tone> = {
  pending: 'default', planning: 'info', planned: 'default', ready: 'info', running: 'info', succeeded: 'success', current: 'success',
  blocked: 'warning', uncertain: 'warning', failed: 'error', 'rolled-back': 'warning',
};

function complete(state: KernelRollout['state']) {
  return state === 'succeeded' || state === 'failed' || state === 'blocked';
}

function samePlan(a: KernelRollout, b: KernelRollout) {
  return a.id === b.id && a.commit === b.commit && a.createdAt === b.createdAt && a.stage === b.stage &&
    a.targets.length === b.targets.length && a.targets.every((target, i) => target.nodeId === b.targets[i]?.nodeId);
}

function receiptLabel(receipt: KernelRollout) {
  const current = receipt.targets.find(node => node.state === 'running');
  const restored = receipt.targets.find(node => node.state === 'rolled-back');
  switch (receipt.state) {
    case 'planning': return 'Checking target nodes';
    case 'planned': return 'Plan ready for review';
    case 'running': return current ? `Updating ${current.name}` : 'Updating backend nodes';
    case 'succeeded': return 'Backend update complete';
    case 'failed': return restored ? `Update stopped. ${restored.name} returned to the previous runtime.` : 'Update stopped. Check the result for each node.';
    case 'blocked': return 'Preflight blocked the update';
    case 'uncertain': return 'The controller has not confirmed the outcome';
    default: return 'Checking the update status';
  }
}

function RolloutReceipt({ receipt, waiting }: { receipt: KernelRollout; waiting: boolean }) {
  // A preflight match is reverified in turn. An earlier failure can stop
  // the rollout before the controller reaches that node.
  const checking = receipt.state === 'planning';
  const reviewed = receipt.state === 'planned' || receipt.state === 'blocked';
  const completed = receipt.targets.filter(t => checking ? t.state !== 'pending'
    : reviewed ? t.state === 'ready' || t.state === 'current' : t.state === 'succeeded').length;
  return (
    <Stack spacing={1.25} sx={{ minWidth: 0, overflowWrap: 'anywhere' }}>
      <Stack direction="row" useFlexGap spacing={1} sx={{ alignItems: 'baseline', flexWrap: 'wrap' }}>
        <Typography variant="subtitle2" aria-live="polite" sx={{ flex: '1 1 auto' }}>
          {waiting ? 'Awaiting controller confirmation' : receiptLabel(receipt)}
        </Typography>
        <OperationElapsed label={complete(receipt.state) ? 'Plan to result' : 'Since plan creation'}
          from={Date.parse(receipt.createdAt)} until={complete(receipt.state) ? Date.parse(receipt.updatedAt) : undefined} />
      </Stack>
      <Stack direction="row" useFlexGap spacing={1} sx={{ flexWrap: 'wrap', alignItems: 'center' }}>
        <Chip size="small" color={tone[receipt.state]} sx={multilineChipSx} label={waiting ? `Last report · ${receipt.state}` : receipt.state} />
        <Typography variant="body2" aria-live="polite">
          {completed}/{receipt.targets.length} {checking ? 'nodes checked' : reviewed ? 'passed preflight' : 'on target'}
        </Typography>
        <Typography variant="caption" color="text.secondary">Updated {when(receipt.updatedAt)}</Typography>
      </Stack>
      <Typography variant="caption" color="text.secondary" component="div">
        Commit <code>{receipt.commit}</code><br />Plan <code>{receipt.id}</code>
      </Typography>
      {(checking || receipt.state === 'running') && <LinearProgress aria-label={checking ? 'Node preflight checks completed' : 'Nodes confirmed on the target build'}
        variant="determinate" value={completed / Math.max(1, receipt.targets.length) * 100} />}
      {receipt.reason && <Alert severity={receipt.state === 'failed' ? 'error' : 'warning'}>{receipt.reason}</Alert>}
      {receipt.state === 'uncertain' && <Typography variant="body2">Reconciliation reads the recorded node outcome without replaying activation. Inspect its owner and rollback target before planning another update.</Typography>}
      <Stack component="ol" spacing={1} sx={{ m: 0, pl: 0, listStyle: 'none' }}>
        {receipt.targets.map((target, index) => (
          <Box component="li" key={target.nodeId} sx={{ minWidth: 0, borderTop: 1, borderColor: 'divider', pt: 1 }}>
            <Stack direction="row" useFlexGap spacing={1} sx={{ alignItems: 'center', flexWrap: 'wrap' }}>
              <Typography variant="body2" sx={{ fontWeight: 600 }}>{index + 1}. {target.name}</Typography>
              <Chip size="small" variant="outlined" sx={multilineChipSx} color={target.state === 'current' ? 'default' : tone[target.state]}
                label={target.state === 'current' ? 'Current at preflight' : target.state} />
            </Stack>
            {target.reason && <Typography variant="body2">{target.reason}</Typography>}
            {target.previous !== target.candidate && !!target.backupOperations?.length && <Alert severity="info" sx={{ my: 1 }}>
              <Typography variant="body2">This plan authorizes cancellation of these backup attempts before the update. Completed backup archives are retained.</Typography>
              <Stack component="ul" spacing={0.5} sx={{ my: 0.5, pl: 2 }}>
                {target.backupOperations.map(backup => <Typography component="li" variant="caption" key={backup.id}>
                  {backup.resources.map(resource => [resource.project, resource.stack, resource.name].filter(Boolean).join('/')).join(', ')}
                  {' · '}{backup.id}{' · revision '}{backup.revision}
                </Typography>)}
              </Stack>
            </Alert>}
            <Box component="details" open={['blocked', 'failed', 'rolled-back', 'uncertain'].includes(target.state)}
              sx={{ typography: 'caption', color: 'text.secondary', '& summary': { cursor: 'pointer' } }}>
              <summary>Owner and rollback details</summary>
              Node <code>{target.nodeId}</code> · Owner <code>{target.ownerId ?? 'unconfirmed'}</code>
              {target.ownerPid !== null && <> · PID {target.ownerPid}</>}<br />
              {target.preflightSelectionRevision !== undefined && <div>Selection at preflight · {target.preflightSelectionRevision}</div>}
              Rollback target <code>{target.previous ?? 'unconfirmed'}</code><br />
              Candidate <code>{target.candidate ?? 'unconfirmed'}</code>
            </Box>
          </Box>
        ))}
      </Stack>
    </Stack>
  );
}

function PlanDialog({ nodes, close, review }: {
  nodes: INodeWithStatus[]; close: () => void; review: (id: string) => void;
}) {
  const [commit, setCommit] = useState('');
  const [targets, setTargets] = useState<INodeWithStatus[]>([]);
  const [stage, setStage] = useState(false);
  const [allTargets, setAllTargets] = useState(false);
  const { can } = useAccess();
  const canReadBuild = can('OmnitronDaemon.status');
  const canListBuilds = can('OmnitronNodes.listKernelBuilds');
  const catalog = usePolledResource(() => nodesRpc.listKernelBuilds(), {
    enabled: canListBuilds, paused: true, intervalMs: 30_000, resourceKey: String(canListBuilds),
  });
  const catalogByCommit = useMemo(() => {
    const entries = new Map<string, string[]>();
    for (const build of canListBuilds ? catalog.data ?? [] : []) {
      const variants = entries.get(build.commit) ?? [];
      variants.push(`${build.platform}/${build.arch} · Node ${build.nodeVersion}`);
      entries.set(build.commit, variants);
    }
    return entries;
  }, [canListBuilds, catalog.data]);
  const controller = usePolledResource(async () => {
    const { build } = await daemon.status();
    return build?.dirty === false && /^[a-f0-9]{40}$/.test(build.commit) ? build.commit : null;
  }, { enabled: canReadBuild, paused: true, intervalMs: 30_000, resourceKey: String(canReadBuild) });
  const [pending, setPending] = useState(false);
  const sending = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const mounted = useRef(false);
  const lastRequest = useRef<{ inputs: string; id: string } | null>(null);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const normalized = commit.trim().toLowerCase();
  const valid = /^[a-f0-9]{40}$/.test(normalized) && (allTargets || targets.length > 0);
  const plan = async () => {
    if (!valid || sending.current) return;
    sending.current = true;
    setPending(true); setError(null);
    try {
      const input = { commit: normalized, ...(targets.length ? { nodeIds: targets.map(node => node.id) } : {}), ...(stage && { stage: true }) };
      const inputs = JSON.stringify(input);
      if (!lastRequest.current || lastRequest.current.inputs !== inputs) lastRequest.current = { inputs, id: crypto.randomUUID() };
      const prepared = await nodesRpc.planKernelRollout({ ...input, requestId: lastRequest.current.id });
      if (prepared.id !== lastRequest.current.id) throw Error('Controller returned a different request ID.');
      if (mounted.current) review(prepared.id);
    } catch (cause) { if (mounted.current) setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { sending.current = false; if (mounted.current) setPending(false); }
  };
  return (
    <Dialog open fullWidth maxWidth="sm" onClose={() => { if (!pending) close(); }} aria-labelledby="kernel-plan-title">
      <DialogTitle id="kernel-plan-title">Plan backend update</DialogTitle>
      <Box component="form" onSubmit={event => { event.preventDefault(); void plan(); }}>
        <DialogContent>
          <Stack spacing={2}>
            <Autocomplete freeSolo disabled={pending} options={[...catalogByCommit.keys()]} loading={canListBuilds && catalog.loading}
              inputValue={commit} onInputChange={(_, next) => setCommit(next)}
              renderOption={({ key, ...props }, sha) => <Box key={key} component="li" {...props}>
                <Box sx={{ minWidth: 0, overflowWrap: 'anywhere' }}>
                  <code>{sha}</code><Typography component="div" variant="caption">{catalogByCommit.get(sha)?.join(', ')}</Typography>
                </Box></Box>}
              renderInput={params => <TextField {...params} label="Target commit" autoFocus required fullWidth
                helperText={catalog.error ? `Catalog unavailable. Enter the commit manually. ${catalog.error}`
                  : 'Choose a catalog build or enter the full 40-character Git commit.'} />} />
            {canReadBuild && controller.data && <Button size="small" sx={{ alignSelf: 'flex-start' }} disabled={pending}
              onClick={() => setCommit(controller.data!)}>Use controller commit {controller.data.slice(0, 12)}</Button>}
            <Autocomplete multiple disabled={pending || allTargets} options={nodes.filter(node => !node.isLocal)} value={targets}
              getOptionLabel={node => node.name + ' · ' + node.host} getOptionKey={node => node.id} isOptionEqualToValue={(a, b) => a.id === b.id}
              onChange={(_, next) => setTargets(next)} renderInput={params => <TextField {...params}
                label="Target nodes" helperText="Select nodes in update order, or explicitly choose all registered remote nodes." />} />
            <FormControlLabel control={<Checkbox checked={allTargets} disabled={pending} onChange={e => {
              setAllTargets(e.target.checked); if (e.target.checked) setTargets([]);
            }} />} label="All registered remote nodes" />
            <FormControlLabel control={<Checkbox checked={stage} disabled={pending} onChange={e => setStage(e.target.checked)} />}
              label="Stage from controller catalog" />
            {stage && <Typography variant="caption" color="text.secondary">
              Preparation transfers missing runtimes from the controller and installs them for native checks. Applying the reviewed plan activates them.
            </Typography>}
            <OperationStatus active={pending} label="Requesting a preflight plan"
              detail="You can follow this request by ID without submitting it again." />
            {pending && lastRequest.current && <Button size="small" onClick={() => review(lastRequest.current!.id)}>
              Follow request
            </Button>}
            {error && <Alert severity="warning" action={lastRequest.current && <Button size="small" color="inherit"
              onClick={() => review(lastRequest.current!.id)}>Check last request</Button>}>{error}</Alert>}
          </Stack>
        </DialogContent>
        <DialogActions>
          <Button onClick={close} disabled={pending}>Cancel</Button>
          <Button type="submit" variant="contained" loading={pending} disabled={!valid}>Prepare plan</Button>
        </DialogActions>
      </Box>
    </Dialog>
  );
}

type RolloutProps = {
  nodes: INodeWithStatus[]; canPlan: boolean; canApply: boolean; canReconcile: boolean;
  onSettled?: () => void;
};

export function ManagedFleetRollout(props: RolloutProps) {
  const [params, setParams] = useSearchParams();
  const { snapshot } = useAccess();
  const selectedId = params.get('rollout');
  if (hasRepeatedParam(params, 'rollout') || (selectedId !== null && !selectedId.trim())) {
    return <Alert severity="warning" action={<Button color="inherit" size="small" onClick={() => {
      const next = new URLSearchParams(params);
      next.delete('rollout');
      setParams(next);
    }}>Latest rollout</Button>}>Choose one rollout ID.</Alert>;
  }
  return <RolloutView key={JSON.stringify([snapshot?.userId, selectedId])} operator={snapshot?.userId} {...props} />;
}

function RolloutView({ nodes, canPlan, canApply, canReconcile, onSettled, operator }: RolloutProps & { operator?: string }) {
  const [params, setParams] = useSearchParams();
  const selectedId = params.get('rollout');
  const marker = operationMarker('rollout', operator, selectedId);
  const [planning, setPlanning] = useState(false);
  const [applying, setApplying] = useState<'apply' | 'reconcile' | null>(null);
  const inFlight = useRef(false);
  const heading = useRef<HTMLHeadingElement>(null);
  const [submitted, setSubmitted] = useState(() => !!selectedId && wasSubmitted(marker));
  const [actionError, setActionError] = useState<string | null>(null);
  const [acknowledged, setAcknowledged] = useState<KernelRollout | null>(null);
  const [running, setRunning] = useState(submitted);
  const { data: observed, error, loading, refresh } = usePolledResource<KernelRollout | null>(async previous => {
    const result = await nodesRpc.getKernelRollout(selectedId ? { id: selectedId } : {});
    if (selectedId && result && result.id !== selectedId) throw Error('Controller returned another rollout receipt.');
    // Activation is only submitted after a completed, ready preflight. An
    // earlier preflight report cannot release the dispatch guard on remount.
    if (selectedId && (submitted || wasSubmitted(marker)) && (result?.state === 'planning' || result?.state === 'blocked'))
      throw Error('Controller returned an earlier report. Keep checking the submitted request.');
    if (selectedId && previous) {
      if (!result) throw Error('Controller could not find this receipt. Keep its ID for inspection.');
      if (!samePlan(result, previous)) throw Error('Controller returned another rollout receipt.');
      // get() reports a lost planning worker as blocked. A fresh plan request
      // can resume that preflight under its original ID. A read never resumes it.
      if (previous.state === 'succeeded' || previous.state === 'failed') return previous;
      const elapsed = Date.parse(result.updatedAt) - Date.parse(previous.updatedAt);
      if (!Number.isFinite(elapsed) || elapsed < 0 ||
          (previous.state === 'blocked' && result.state !== 'blocked' && elapsed === 0) ||
          (previous.state === 'running' || previous.state === 'uncertain') && ['planning', 'planned', 'blocked'].includes(result.state))
        throw Error('Controller returned an earlier report. The last known state is shown.');
    }
    return result;
  }, { intervalMs: running ? 3_000 : 20_000, discardSuperseded: true, resourceKey: selectedId });

  // Terminal receipts are immutable. Keep the acknowledged result when a
  // follow-up read is delayed, fails, or still returns the pre-action state.
  const receipt = observed && acknowledged?.id === selectedId && (
    complete(acknowledged.state) ||
    observed.id === acknowledged.id && observed.state === 'planned' && acknowledged.state !== 'planned'
  ) ? acknowledged : observed;
  const pendingLatest = !selectedId && receipt && wasSubmitted(operationMarker('rollout', operator, receipt.id));
  const waiting = (submitted || !!pendingLatest) && (!receipt || ['planned', 'planning', 'blocked'].includes(receipt.state));
  const followed = useRef<string | null>(submitted ? selectedId : null);
  useEffect(() => {
    const active = receipt?.state === 'running' || receipt?.state === 'planning';
    setRunning(active || waiting || (!!applying && (!receipt || !complete(receipt.state))));
    if (active && receipt) followed.current = receipt.id;
    if (receipt && complete(receipt.state) && !waiting) {
      if (submitted) {
        markSubmitted(marker, false);
        setSubmitted(false);
      }
      setActionError(null);
      if (followed.current === receipt.id) {
        followed.current = null;
        onSettled?.();
      }
    }
  }, [receipt, applying, waiting, submitted, marker, onSettled]);

  const select = (id: string | null) => {
    setActionError(null); setAcknowledged(null);
    setParams(current => {
      const next = new URLSearchParams(current);
      if (id) next.set('rollout', id); else next.delete('rollout');
      return next;
    });
  };
  const submit = async (operation: 'apply' | 'reconcile', trigger: HTMLElement) => {
    if (inFlight.current || error || !receipt || receipt.id !== selectedId) return;
    if (operation === 'apply' ? !canApply || submitted || wasSubmitted(marker) || receipt.state !== 'planned'
      : !canReconcile || receipt.state !== 'uncertain') return;
    inFlight.current = true;
    // The active button disappears or becomes disabled. Park keyboard focus
    // before that happens so held Enter cannot activate a different command.
    if (trigger.ownerDocument.activeElement === trigger) heading.current?.focus();
    followed.current = receipt.id;
    if (operation === 'apply') {
      markSubmitted(marker, true);
      setSubmitted(true);
    }
    setApplying(operation); setActionError(null);
    try {
      const result = operation === 'apply' ? await nodesRpc.startKernelRollout({ id: receipt.id })
        : await nodesRpc.reconcileKernelRollout({ id: receipt.id });
      if (!samePlan(result, receipt)) throw Error('Controller returned another rollout receipt.');
      setAcknowledged(result);
    }
    catch (cause) {
      setActionError('Request unconfirmed. Check status. ' + (cause instanceof Error ? cause.message : String(cause)));
    } finally { inFlight.current = false; setApplying(null); void refresh(); }
  };
  return (
    <Card variant="outlined" component="section" aria-label="Managed backend updates"
      sx={{ minWidth: 0, overflowWrap: 'anywhere', '& button': { scrollMarginBlock: 8 } }}>
      <CardContent>
        <Stack spacing={1.5}>
          <Stack direction="row" useFlexGap spacing={1} sx={{ flexWrap: 'wrap', alignItems: 'center' }}>
            <Typography component="h3" variant="subtitle2" ref={heading} tabIndex={-1}
              sx={{ flex: '1 1 auto', minWidth: 0, overflowWrap: 'anywhere',
                '&:focus-visible': { outline: '2px solid currentColor', outlineOffset: 2 } }}>
              Managed backend updates
            </Typography>
            {selectedId && <Button size="small" disabled={loading} onClick={() => void refresh()}>Check status</Button>}
            {selectedId && <Button size="small" disabled={!!applying} onClick={() => select(null)}>Latest rollout</Button>}
            {canPlan && <Button size="small" variant="outlined" sx={{ minHeight: 44, maxWidth: '100%', whiteSpace: 'normal', overflowWrap: 'anywhere' }}
              disabled={!!applying || waiting || receipt?.state === 'running' || receipt?.state === 'planning'} onClick={() => setPlanning(true)}>Plan update for backend only…</Button>}
          </Stack>
          <Typography variant="body2" color="text.secondary">
            Advanced operation for backend builds. The owner and guardian stay on their current versions.
          </Typography>
          {loading && <LinearProgress aria-label="Reading rollout receipt" />}
          {error && <Alert severity="warning" action={<Button color="inherit" size="small" onClick={() => void refresh()}>Retry</Button>}>
            Could not read the rollout receipt. {error}
          </Alert>}
          {actionError && <Alert severity="warning">{actionError}</Alert>}
          <OperationStatus active={!!applying && (!receipt || !complete(receipt.state))}
            label={applying === 'apply' ? 'Submitting the reviewed update' : 'Reconciling node status'} />
          {waiting && !applying && <Alert severity="warning" action={pendingLatest && receipt &&
            <Button color="inherit" size="small" onClick={() => select(receipt.id)}>Follow request</Button>}>
            Start has not been confirmed. {selectedId ? 'This tab is checking the same request. Use Check status to read it again.'
              : 'Follow the submitted request to track its outcome by ID.'}</Alert>}
          {receipt ? <>
            <RolloutReceipt receipt={receipt} waiting={waiting} />
            {canApply && !submitted && !waiting && receipt.state === 'planned' && <Box>
              {receipt.id === selectedId
                ? <Button color="primary" variant="contained" disabled={Boolean(error) || loading} onClick={e => void submit('apply', e.currentTarget)}>Apply reviewed plan</Button>
                : <Button variant="outlined" disabled={Boolean(error)} onClick={() => select(receipt.id)}>Review plan</Button>}
            </Box>}
            {canReconcile && receipt.state === 'uncertain' && <Box>
              {receipt.id === selectedId
                ? <Button variant="outlined" loading={!!applying} disabled={Boolean(error) || loading} onClick={e => void submit('reconcile', e.currentTarget)}>Reconcile node status</Button>
                : <Button variant="outlined" disabled={Boolean(error)} onClick={() => select(receipt.id)}>Inspect uncertain rollout</Button>}
            </Box>}
          </> : !loading && !error && <Typography variant="body2" color="text.secondary">
            {selectedId ? 'The controller has no receipt for this rollout.' : 'No managed backend update has been planned.'}
          </Typography>}
        </Stack>
      </CardContent>
      {canPlan && planning && <PlanDialog nodes={nodes} close={() => setPlanning(false)} review={id => {
        select(id); setPlanning(false); if (id === selectedId) void refresh();
      }} />}
    </Card>
  );
}
