import { stackHref } from 'src/routes/workspace';
/**
 * Putting a release on a stack.
 *
 * The decision is not made here. Before anything moves, the dialog asks the
 * daemon `checkRelease`, which runs the deployment's own `admitRelease` and
 * changes nothing: same gates, same «this directory must be the release's
 * commit», same static bundle rule. What appears in the box is that answer,
 * whole — those refusals are three lines long because each one names what to
 * do next, and a console that trimmed them to «Refused» would be throwing
 * away the only part an operator can act on.
 *
 * A remote deployment then takes minutes, longer than any RPC deadline, so a
 * timeout on the start call leaves the outcome unknown. Follow the same
 * reviewed launch, without issuing a second start.
 */

import { useEffect, useRef, useState } from 'react';
import { Link as RouterLink, useNavigate } from 'react-router-dom';
import Alert from '@mui/material/Alert';
import Box from '@mui/material/Box';
import Autocomplete from '@mui/material/Autocomplete';
import Button from '@mui/material/Button';
import Chip from '@mui/material/Chip';
import CircularProgress from '@mui/material/CircularProgress';
import Dialog from '@mui/material/Dialog';
import DialogActions from '@mui/material/DialogActions';
import DialogContent from '@mui/material/DialogContent';
import DialogTitle from '@mui/material/DialogTitle';
import MenuItem from '@mui/material/MenuItem';
import Stack from '@mui/material/Stack';
import TextField from '@mui/material/TextField';
import Typography from '@mui/material/Typography';

import type { DeploymentRecoveryInput, DeployProgressRecord, IStackInfo, ReleaseAdmission, ReleaseSummary } from '@omnitron-dev/omnitron/dto/services';
import { migrationHistoryAdvice, observeStackStart, readPreservationReview, reviewedDeploymentRecovery } from '@omnitron-dev/omnitron/release-reading';
import { useAccess } from 'src/auth/access';
import { usePolledResource } from 'src/hooks/use-polled-resource';
import { invokeStackLifecycle, project as projectRpc } from 'src/netron/client';
import { releaseApi } from 'src/netron/release-wire';
import type { CapturedBuild } from 'src/utils/deployment-activity';
import { useProjectStore } from 'src/stores/project.store';
import { stackCommandCurrent, stackTargetKey } from 'src/utils/stack-inventory';
import { markSubmitted, operationMarker, wasSubmitted } from 'src/utils/submitted-operation';
import { DeployIcon } from 'src/assets/icons';

import { CommitPair, GateStrip, gateSentence } from './release-bits';
import { ReleaseTestPlan } from './release-test-plan';
import { IssuerIdentity } from './prepare-issuer-release-dialog';
import { DeployProgressList } from './deploy-progress';
import { FirstWriteInspector } from './first-write-inspection';
import { TopologyMetadataDialog } from './topology/topology-metadata-dialog';
import { OperationStatus } from './operation-status';
import { DeploymentObservation, type SubmittedDeployment } from './deployment-observation';

export interface DeployReleaseDialogProps {
  open: boolean;
  onClose: () => void;
  project: string;
  /**
   * The release to deploy, when the operator came from one. `null` opens the
   * dialog from the other end — at a stack, with the releases to choose from
   * — which is the same decision reached from the other side.
   */
  release: ReleaseSummary | null;
  /** Remote issuer stores may live outside the controller's default release catalog. */
  prepared?: CapturedBuild & { prepared: string };
  preparedCurrent?: boolean;
  /** Pre-selected stack, when the dialog is opened from one. */
  stack?: string;
  /** A deployment workspace keeps the stack fixed and follows the same activity after launch. */
  onConfirmed?: () => void;
}

export type BuiltRelease = { id: string; digest: string; project: string };

/** The fast build journal can finish before the catalog refreshes. Read the exact
 * manifest for this job independently of the list and keep the public stack name. */
export function ReviewBuiltRelease({ target, ...dialog }: Pick<DeployReleaseDialogProps,
  'project' | 'stack' | 'onClose' | 'onConfirmed'> & { target: BuiltRelease }) {
  const candidate = usePolledResource(async () => {
    const release = await releaseApi.get(target.id);
    if (!release.complete || release.id !== target.id || release.manifestSha256 !== target.digest ||
        release.project !== target.project)
      throw Error('The release no longer matches this build. Check its manifest in Releases.');
    return release;
  }, { intervalMs: 0, paused: true, resourceKey: JSON.stringify(target) });
  if (candidate.loading) return <Typography role="status" variant="body2">Checking the build manifest…</Typography>;
  if (candidate.error || !candidate.data)
    return <Alert severity="error" onClose={dialog.onClose}>{candidate.error ?? 'Build manifest unavailable.'}</Alert>;
  return <DeployReleaseDialog open {...dialog} release={candidate.data} />;
}

type ReleaseDecision = ReleaseAdmission & {
  key: string;
  preservation?: Pick<ReturnType<typeof readPreservationReview>, 'status' | 'summary' | 'reasons'>;
};

/** Ordinary deployments follow the saved stack policy. This read neither
 * grants reconciliation nor substitutes for a replacement plan. */
async function reviewDecision(decision: ReleaseDecision, scope: { project: string; stack: string; release: string }, inspect: boolean): Promise<ReleaseDecision> {
  if (decision.ok && decision.state === 'replacement-unavailable') return { ...decision, ok: false };
  if (!inspect || decision.deployment || decision.declarations || decision.state) return decision;
  try {
    const review = await invokeStackLifecycle('reviewStackStart', { ...scope, infrastructure: 'preserve' });
    return { ...decision, preservation: readPreservationReview(review, scope, decision) };
  } catch {
    return { ...decision, preservation: { status: 'blocked', summary: 'Infrastructure preservation could not be checked.', reasons: [] } };
  }
}

export function DeployReleaseDialog({ open, onClose, project, release: given, prepared, preparedCurrent = true, stack, onConfirmed }: DeployReleaseDialogProps) {
  const { can, snapshot } = useAccess();
  const canRefreshDeclarations = can('OmnitronProject.refreshTopologyMetadata');
  const navigate = useNavigate();
  const openStack = (target: string) => {
    onClose();
    navigate(stackHref(project, target));
  };
  const stacksByProject = useProjectStore((s) => s.stacksByProject);
  const fetchStacks = useProjectStore((s) => s.fetchStacks);
  const startStack = useProjectStore((s) => s.startStack);

  const stacks: IStackInfo[] = stacksByProject[project] ?? [];
  const stackError = useProjectStore(s => s.stackReadErrors[project]);
  const [loadingReleases, setLoadingReleases] = useState(false);
  const [available, setAvailable] = useState<ReleaseSummary[]>([]);
  const [picked, setPicked] = useState('');
  const [selectedRecovery, setSelectedRecovery] = useState<(DeploymentRecoveryInput & { scope: string }) | null>(null);
  const [target, setTarget] = useState(stack ?? '');
  const [answer, setVerdict] = useState<ReleaseDecision | null>(null);
  const [checking, setChecking] = useState(false);
  const [preparing, setPreparing] = useState(false);
  const [metadataTarget, setMetadataTarget] = useState<string | null>(null);
  const selection = useRef(0);
  const [submission, setSubmission] = useState<SubmittedDeployment | null>(null);
  const dispatching = useRef(false);
  const [activity, setActivity] = useState<{ records: DeployProgressRecord[]; available: boolean }>({ records: [], available: true });
  const [inspectTarget, setInspectTarget] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);

  useEffect(() => {
    if (open && stacks.length === 0) void fetchStacks(project);
  }, [open, project, stacks.length, fetchStacks]);

  // Opened at a stack: the releases to choose from, newest first. Unfinished
  // builds are left out — there is nothing in them to deploy — and so are
  // other projects', which could not be admitted anyway.
  useEffect(() => {
    if (!open || given || prepared) return undefined;
    let current = true;
    setLoadingReleases(true);
    setAvailable([]); setPicked('');
    releaseApi
      .list()
      .then(({ releases }) => {
        if (!current) return;
        const mine = releases.filter((r) => r.project === project && r.complete);
        setAvailable(mine);
      })
      .catch((err: Error) => {
        if (current) setFailure(`The release store could not be read: ${err.message}`);
      }).finally(() => { if (current) setLoadingReleases(false); });
    return () => {
      current = false;
    };
  }, [open, given, prepared, project]);

  const release = given ?? available.find((r) => r.id === picked) ?? null;
  // The effect below needs the identity of the release, not the object: a
  // new array from every poll would otherwise re-ask the daemon for a
  // verdict it has already given.
  const releaseId = prepared?.release ?? given?.id ?? picked.trim();
  const scope = JSON.stringify([snapshot?.userId, project, target, releaseId, prepared]);
  const recovery = selectedRecovery?.scope === scope ? selectedRecovery : null;
  const recoveryId = recovery?.release;
  const runId = recovery?.runId;
  const probeCommit = recovery?.probeCommit;
  const chosen = stacks.find((s) => s.name === target);
  const pending = useProjectStore(s => s.pendingOps[`${project}/${target}`]);
  const mode = chosen?.infrastructureMode;
  // An unhealthy inventory invalidates an unsubmitted review. Once submitted,
  // keep observing that request even if the next poll cannot see its stack.
  const attempt = submission?.scope === scope ? submission : null;
  const deploying = !!attempt && !attempt.unconfirmed;
  const transitioning = !!pending || chosen?.status === 'starting' || chosen?.status === 'stopping';
  const destination = attempt ? attempt.destination
    : chosen && !stackError && !transitioning ? chosen.status + ':' + stackTargetKey(chosen) : null;
  const currentTarget = () => !!chosen && stackCommandCurrent(useProjectStore.getState(), project, chosen);
  const key = JSON.stringify([scope, recoveryId, runId, probeCommit, destination]);
  const admission = answer?.key === key ? answer : null;
  const inspectPreservation = !prepared && !recovery && can('OmnitronProject.reviewStackStart');
  const preservation = admission?.preservation;
  const preservationBlocked = preservation && preservation.status !== 'verified';
  const review = admission?.deployment;
  const mismatch = prepared && admission?.ok && (!review || review.project !== prepared.project || review.stack !== prepared.stack ||
    review.release !== prepared.release || review.nodeId !== prepared.nodeId || review.prepared !== prepared.prepared || !/^[a-f0-9]{64}$/.test(review.digest));
  const verdict: ReleaseAdmission | null = mismatch
    ? { ok: false, because: 'The deployment review does not match the prepared source and recipient. Check Registration.' }
    : admission;
  const deployment = verdict?.ok ? verdict.deployment : undefined;
  const marker = operationMarker('deployment', snapshot?.userId, deployment?.digest);
  const outstanding = !attempt && wasSubmitted(marker);
  const preservationRequired = verdict?.ok && mode === 'preserve' && preservationBlocked;
  const canDeploy = !attempt && !!destination && !pending && preparedCurrent && !preservationRequired && (!deployment || can('OmnitronProject.deployReviewedRelease'));
  const policyAction = mode === 'reconcile' ? 'Deploy and reconcile' : mode === 'preserve' ? 'Deploy with saved review' : 'Deploy with stack policy';

  useEffect(() => {
    if (open) {
      setSelectedRecovery(null);
      setTarget(stack ?? '');
      setVerdict(null);
      setFailure(null);
    }
  }, [open, project, stack, given?.id]);

  useEffect(() => { setSelectedRecovery(null); }, [scope]);

  // Keep the result of a submitted command across inventory outages.
  useEffect(() => {
    setActivity({ records: [], available: true });
    setInspectTarget(false);
    setFailure(null);
  }, [open, scope, recoveryId, runId, probeCommit]);

  // The verdict belongs to one (release, stack) pair; changing either drops
  // it rather than leaving the previous answer under the new question.
  useEffect(() => {
    const generation = ++selection.current;
    setVerdict(null);
    setMetadataTarget(null);
    setPreparing(false);
    setSubmission(null);
    setChecking(false);
    if (!open || !releaseId || !target || !destination) return undefined;
    let current = true;
    setChecking(true);
    const timeout = window.setTimeout(() => {
      const requested = recoveryId && runId && probeCommit ? { release: recoveryId, runId, probeCommit } : undefined;
      void invokeStackLifecycle('checkRelease', { project, stack: target, release: releaseId, ...(requested && { recovery: requested }) })
      .then(async (response) => {
        if (current) {
          reviewedDeploymentRecovery(response, requested);
          const decision = await reviewDecision({ ...response, key }, { project, stack: target, release: releaseId }, inspectPreservation);
          if (current) setVerdict(decision);
        }
      })
      .catch((err: Error) => {
        if (current) setVerdict({ key, ok: false, because: `The daemon could not answer: ${err.message}` });
      })
      .finally(() => {
        if (current) setChecking(false);
      });
    }, 250);
    return () => { current = false; selection.current = generation + 1; window.clearTimeout(timeout); };
  }, [open, project, target, releaseId, recoveryId, runId, probeCommit, destination, key, inspectPreservation]);

  const checkAfterAction = async (prepare: boolean) => {
    if (prepare && !currentTarget()) return;
    const request = selection.current;
    const setPending = prepare ? setPreparing : setChecking;
    setPending(true);
    setVerdict(null);
    setFailure(null);
    try {
      const requested = recoveryId && runId && probeCommit ? { release: recoveryId, runId, probeCommit } : undefined;
      if (prepare && requested) throw Error('Prepare the release separately before reviewing recovery.');
      const response = await invokeStackLifecycle('checkRelease', { project, stack: target, release: releaseId,
        ...(prepare && { prepare }), ...(requested && { recovery: requested }) });
      reviewedDeploymentRecovery(response, requested);
      if (request !== selection.current) return;
      const decision = await reviewDecision({ ...response, key }, { project, stack: target, release: releaseId }, inspectPreservation);
      if (request === selection.current) setVerdict(decision);
    } catch (err) {
      if (request === selection.current) setFailure((err as Error).message);
    } finally {
      if (request === selection.current) setPending(false);
    }
  };

  const handleDeploy = async () => {
    if (!releaseId || !target || !verdict?.ok || verdict.declarations === 'refresh-required' || !canDeploy) return;
    if (dispatching.current || wasSubmitted(marker) || !destination || !currentTarget()) return;
    dispatching.current = true;
    const submitted: SubmittedDeployment = {
      scope, destination, startedAt: Date.now(), releaseId, deployment,
      manifest: prepared?.manifestSha256 ?? release?.manifestSha256 ?? undefined,
      previousLaunch: chosen?.launchConfirmation?.confirmedAt,
    };
    setSubmission(submitted);
    setActivity({ records: [], available: true });
    setFailure(null);
    const generation = selection.current;
    try {
      const confirmed = reviewedDeploymentRecovery(verdict);
      markSubmitted(marker, true);
      const outcome = await observeStackStart({ project, stack: target, release: releaseId },
        () => startStack(project, target, { release: releaseId, ...(deployment && { deploymentReview: deployment.digest }), ...(confirmed && { recovery: confirmed }) }),
        () => projectRpc.getDeployProgress({ project, stack: target }),
        (records, _changed, observable) => {
          if (selection.current === generation) setActivity({ records, available: observable });
        });
      if (outcome.state !== 'unconfirmed' && outcome.state !== 'busy') markSubmitted(marker, false);
      if (selection.current !== generation) return;
      if (outcome.state !== 'confirmed') {
        setFailure(outcome.message);
        setInspectTarget(true);
        setSubmission(outcome.state === 'unconfirmed' ? { ...submitted, unconfirmed: true } : null);
        return;
      }
      setSubmission(null);
      if (onConfirmed) onConfirmed();
      else openStack(target);
    } catch (err) {
      if (selection.current === generation) {
        setFailure((err as Error).message);
        setInspectTarget(true);
        setSubmission(null);
      }
    } finally {
      dispatching.current = false;
    }
  };

  const needsPreparation = !prepared && !recovery && (verdict?.state === 'unprepared' || verdict?.state === 'missing');
  const needsDeclarations = verdict?.declarations === 'refresh-required';
  const needsInspection = outstanding || inspectTarget || verdict?.state === 'requires-stop' || preservationRequired;
  const requiresRelease = chosen?.config?.release?.mode === 'required';

  return (
    <Dialog open={open} onClose={deploying ? undefined : onClose} maxWidth="sm" fullWidth>
      <DialogTitle>Deploy a release</DialogTitle>
      <DialogContent>
        <Stack spacing={2.5} sx={{ mt: 1 }}>
          {prepared && <IssuerIdentity source={prepared} digest={prepared.prepared} />}
          {!preparedCurrent && !deploying && <Alert severity="warning">The reviewed registration is no longer current. Recheck the deployment before continuing.</Alert>}
          {!given && !prepared && (
            <Autocomplete
              freeSolo
              size="small"
              disabled={deploying || preparing}
              loading={loadingReleases}
              options={available.map(item => item.id)}
              value={picked || null}
              inputValue={picked}
              onChange={(_, value) => setPicked(value ?? '')}
              onInputChange={(_, value) => setPicked(value)}
              renderInput={params => <TextField {...params} label="Release ID" placeholder="Select or enter a release ID" />}
            />
          )}

          {release && (
            <Box>
              <Typography variant="body2" sx={{ fontFamily: 'monospace', fontWeight: 600 }}>
                {release.id}
              </Typography>
              <Stack direction="row" spacing={1.5} sx={{ alignItems: 'center', mt: 0.75 }}>
                <CommitPair
                  projectCommit={release.projectCommit}
                  omniCommit={release.omniCommit}
                  onRemote={release.onRemote}
                  project={release.project}
                />
                <Chip
                  size="small"
                  variant="outlined"
                  label={`${release.artifacts.count} app${release.artifacts.count === 1 ? '' : 's'}`}
                  sx={{ height: 20, fontSize: 11 }}
                />
                {release.statics && (
                  <Chip size="small" variant="outlined" label={`statics: ${release.statics.stack}`} sx={{ height: 20, fontSize: 11 }} />
                )}
              </Stack>
            </Box>
          )}

          <TextField
            select
            label="Stack"
            value={chosen ? target : ''}
            onChange={(e) => setTarget(e.target.value)}
            size="small"
            fullWidth
            disabled={deploying || preparing || Boolean(onConfirmed) || Boolean(prepared)}
            helperText={chosen?.type === 'local' ? 'Local stacks keep the selected release across restarts. Stop their applications before changing it.' : undefined}
          >
            {stacks.length === 0 && (
              <MenuItem disabled value="">
                {stackError ? 'Stack inventory unavailable' : !stacksByProject[project] ? 'Reading stack inventory…' : 'This project has no stacks'}
              </MenuItem>
            )}
            {stacks.map((s) => (
              <MenuItem key={s.name} value={s.name} disabled={Boolean(s.config?.managedOrigin)}>
                <Stack direction="row" spacing={1} sx={{ alignItems: 'center', width: '100%' }}>
                  <Typography variant="body2">{s.name}</Typography>
                  <Chip label={s.type} size="small" variant="outlined" sx={{ height: 18, fontSize: 10 }} />
                  {s.config?.release?.mode === 'required' && (
                    <Chip label="releases only" size="small" color="info" variant="outlined" sx={{ height: 18, fontSize: 10 }} />
                  )}
                  <Box sx={{ flex: 1 }} />
                  <Typography variant="caption" sx={{ color: 'text.secondary' }}>
                    {s.status}
                  </Typography>
                </Stack>
              </MenuItem>
            ))}
          </TextField>

          <ReleaseTestPlan plan={release?.testPlan} />
          {release && release.gates.total > 0 && (
            <Box>
              <Typography variant="caption" sx={{ color: 'text.secondary' }}>
                {gateSentence(release.gateList)}
              </Typography>
              <Box sx={{ mt: 0.5 }}>
                <GateStrip gates={release.gateList} />
              </Box>
            </Box>
          )}

          <OperationStatus active={checking || preparing}
            label={preparing ? 'Preparing and verifying release files…' : 'Checking this release against the stack…'} />

          {verdict && !preparing && (
            <Alert severity={needsDeclarations || deployment || (verdict.ok && preservationBlocked) ? 'warning' : verdict.ok ? 'success' : verdict.state && verdict.state !== 'replacement-unavailable' ? 'info' : 'error'}
              action={needsDeclarations && canRefreshDeclarations
                ? <Button color="inherit" size="small" onClick={() => setMetadataTarget(key)}>Update declarations…</Button> : undefined}>
              {deployment ? <Stack spacing={0.5} sx={{ overflowWrap: 'anywhere' }}>
                <Typography variant="body2">{verdict.deploymentPhase ? 'Continue deployment on' : 'Replace the release on'} <strong>{deployment.nodeId}</strong></Typography>
                <Box component="details" sx={{ typography: 'body2', '& summary': { cursor: 'pointer' } }}>
                  <summary>{verdict.deploymentPhase ? 'Reviewed stop' : 'Full stop'} · {deployment.stop.applications.length} {deployment.stop.applications.length === 1 ? 'application' : 'applications'} · {deployment.stop.containers.length} {deployment.stop.containers.length === 1 ? 'container' : 'containers'}</summary>
                  <Typography variant="body2">Applications to stop · {deployment.stop.applications.join(', ') || 'None'}</Typography>
                  <Typography variant="body2">Containers to remove · {deployment.stop.containers.join(', ') || 'None'}</Typography>
                </Box>
                <Typography variant="body2">Verified return release · {deployment.rollback.release}</Typography>
                {deployment.postWriteRecovery && <>
                  <Typography variant="body2">Currently selected release · {deployment.postWriteRecovery.incumbent.release}</Typography>
                  <Typography variant="body2">New writes verified by qualification run · {deployment.postWriteRecovery.runId}</Typography>
                  <Typography variant="caption">Application probe commit · {deployment.postWriteRecovery.probeCommit}</Typography>
                  <Typography variant="caption">Proof SHA-256 · {deployment.postWriteRecovery.proofDigest}</Typography>
                </>}
                {deployment.recoveryOf && <Typography variant="body2">Recover the previous release after an incomplete start.</Typography>}
                {preparedCurrent && !can('OmnitronProject.deployReviewedRelease') && <Typography variant="body2">An administrator must confirm this replacement.</Typography>}
              </Stack> : <Typography variant="body2" sx={{ whiteSpace: 'pre-wrap' }}>{verdict.because}</Typography>}
              {preservation && <Stack spacing={0.5} sx={{ mt: 1, overflowWrap: 'anywhere' }}>
                <Typography variant="body2" sx={{ fontWeight: 'bold' }}>{preservation.summary}</Typography>
                {preservation.reasons.filter(reason => reason !== verdict.because).map(reason => <Typography variant="body2" key={reason}>{reason}</Typography>)}
                {verdict.ok && <Typography variant="body2">
                  {mode === 'preserve' ? 'This stack requires preservation. The controller rechecks the saved review before starting.'
                    : mode === 'reconcile' ? 'Deploy reconciles the declared infrastructure and may replace resources.'
                    : 'The stack policy was not reported. Deployment follows the saved policy and may replace resources.'}
                </Typography>}
              </Stack>}
              {verdict.migrationHistory && <Typography variant="body2">{migrationHistoryAdvice(verdict.migrationHistory)}</Typography>}
              {needsDeclarations && verdict.declarationReason && verdict.declarationReason !== verdict.because &&
                <Typography variant="body2">{verdict.declarationReason}</Typography>}
              {needsDeclarations && !canRefreshDeclarations &&
                <Typography variant="body2">An administrator must update this release’s application declarations.</Typography>}
            </Alert>
          )}
          {chosen?.type === 'remote' && !deployment && (recovery || verdict?.migrationHistory?.kind === 'added-migrations') &&
            <RecoverySelection key={scope} disabled={checking || preparing || deploying}
              onReview={selected => {
                if (recoveryId === selected.release && runId === selected.runId && probeCommit === selected.probeCommit) void checkAfterAction(false);
                else setSelectedRecovery({ scope, ...selected });
              }} />}
          {!recovery && verdict?.migrationHistory?.kind === 'added-migrations' && open && can('OmnitronProject.inspectFirstWrite') &&
            <FirstWriteInspector key={key} project={project} stack={target} release={releaseId} />}

          {stackError && <Alert severity="warning">Stack inventory unavailable · {stackError}</Alert>}
          {outstanding && <Alert severity="warning">
            This review was already submitted in this tab. Inspect the stack for its recorded outcome.
          </Alert>}
          {!stackError && transitioning && !deploying &&
            <Typography variant="body2" role="status">Waiting for the current stack operation to finish before reviewing this release.</Typography>}
          {!stackError && target && !chosen && stacksByProject[project] && !deploying &&
            <Alert severity="warning">The selected stack is no longer in this inventory. Refresh before deploying.</Alert>}
          {open && attempt && <DeploymentObservation key={attempt.scope} attempt={attempt} project={project} stack={target}
            current={stackError ? undefined : chosen} transfers={activity.records.length > 0} available={activity.available}
            onConfirmed={() => {
              markSubmitted(marker, false);
              if (onConfirmed) onConfirmed();
              else openStack(target);
            }} />}
          <DeployProgressList records={activity.records} unavailable={!activity.available || !deploying} />
          {requiresRelease && (
            <Typography variant="caption" sx={{ color: 'text.secondary' }}>
              {target} requires an immutable release.
            </Typography>
          )}

          {failure && (
            <Alert severity={inspectTarget ? 'warning' : 'error'}>
              <Typography variant="body2" sx={{ whiteSpace: 'pre-wrap' }}>
                {failure}
              </Typography>
            </Alert>
          )}
        </Stack>
      </DialogContent>
      <DialogActions>
        <Button {...(deploying && { component: RouterLink, to: stackHref(project, target) })} onClick={onClose} size="small">
          {deploying ? 'Open stack' : preparing ? 'Close' : 'Cancel'}
        </Button>
        <Button
          variant="contained"
          size="small"
          startIcon={deploying ? <CircularProgress size={14} color="inherit" /> : <DeployIcon />}
          disabled={!releaseId || !target || deploying || preparing || checking || (!needsInspection && !canDeploy) || (!needsInspection && !needsPreparation && (needsDeclarations || verdict?.ok !== true))}
           {...(needsInspection && { component: RouterLink, to: stackHref(project, target) })}
          onClick={needsInspection ? onClose : needsPreparation ? () => void checkAfterAction(true) : handleDeploy}
        >
          {deploying ? 'Deploying…' : preparing ? 'Preparing…' : needsInspection ? 'Inspect stack' : verdict?.state === 'missing' ? 'Fetch and verify' : needsPreparation ? 'Prepare release' : deployment && verdict?.deploymentPhase ? 'Continue deployment' : deployment ? 'Stop and deploy' : verdict?.ok && preservation ? policyAction : 'Deploy'}
        </Button>
      </DialogActions>
      {open && canRefreshDeclarations && metadataTarget === key && <TopologyMetadataDialog
        key={key} project={project} stack={target} release={releaseId} onClose={() => setMetadataTarget(null)}
        onUpdated={() => checkAfterAction(false)} />}
    </Dialog>
  );
}

function RecoverySelection({ disabled, onReview }: { disabled: boolean; onReview: (recovery: DeploymentRecoveryInput) => void }) {
  const [release, setRelease] = useState('');
  const [runId, setRunId] = useState('');
  const [commit, setCommit] = useState('');
  return <Stack spacing="0.75rem">
    <Typography variant="body2">Review a return release qualified to preserve new writes on the migrated schema.</Typography>
    <TextField size="small" label="Recovery release ID" value={release} disabled={disabled} onChange={event => setRelease(event.target.value)} />
    <TextField size="small" label="Recovery qualification run ID" value={runId} disabled={disabled} onChange={event => setRunId(event.target.value)} />
    <TextField size="small" label="Recovery probe commit" value={commit} disabled={disabled}
      helperText="Full Git SHA used to qualify the application’s new writes" onChange={event => setCommit(event.target.value)} />
    <Button size="small" sx={{ alignSelf: 'flex-start' }} disabled={disabled || !release.trim() || !runId.trim() || !/^[a-f0-9]{40}$/.test(commit.trim())}
      onClick={() => onReview({ release: release.trim(), runId: runId.trim(), probeCommit: commit.trim() })}>Review recovery release</Button>
  </Stack>;
}
