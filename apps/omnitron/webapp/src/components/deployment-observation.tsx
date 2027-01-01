import { useEffect, useRef } from 'react';
import { Box, Button, Stack, Typography } from '@omnitron-dev/prism/ui';
import { Alert } from '@omnitron-dev/prism/components/alert';
import type { IStackInfo, ReleaseAdmission } from '@omnitron-dev/omnitron/dto/services';
import { matchesReviewedLaunch } from '@omnitron-dev/omnitron/release-reading';
import { useAccess } from 'src/auth/access';
import { usePolledResource } from 'src/hooks/use-polled-resource';
import { useProjectStore } from 'src/stores/project.store';
import { launchPhase } from 'src/utils/deployment-activity';
import { OperationElapsed } from './operation-status';

export interface SubmittedDeployment {
  scope: string;
  destination: string;
  startedAt: number;
  releaseId: string;
  deployment?: ReleaseAdmission['deployment'];
  manifest?: string;
  previousLaunch?: string;
  unconfirmed?: boolean;
}

/** Bind the checkpoint to the exact review, not just the current stack or a
 * transfer of the same release. A checkpoint alone does not prove liveness. */
export function reviewedCheckpoint(attempt: SubmittedDeployment, current?: IStackInfo) {
  const review = attempt.deployment;
  const operation = current?.deploymentOperation;
  if (!review || !operation || !/^[a-f0-9]{64}$/.test(review.digest) || operation.review !== review.digest ||
      operation.nodeId !== review.nodeId || operation.release !== attempt.releaseId ||
      operation.rollbackRelease !== review.rollback.release ||
      operation.recoveryRunId !== review.postWriteRecovery?.runId ||
      (attempt.manifest && operation.manifestSha256 && attempt.manifest !== operation.manifestSha256)) return null;
  return operation;
}

export function confirmedDeployment(attempt: SubmittedDeployment, current: IStackInfo) {
  const checkpoint = reviewedCheckpoint(attempt, current);
  const launch = current.launchConfirmation;
  return checkpoint?.phase === 'confirmed' && !checkpoint.error && !checkpoint.startRefusal &&
    !!launch && Number.isFinite(Date.parse(launch.confirmedAt)) &&
    (!attempt.previousLaunch || Date.parse(launch.confirmedAt) > Date.parse(attempt.previousLaunch)) &&
    launch.id === attempt.releaseId && !!checkpoint.manifestSha256 &&
    launch.manifestSha256 === checkpoint.manifestSha256 && current.status === 'running' &&
    !current.notUp?.length && matchesReviewedLaunch(current, checkpoint.nodeId);
}

export function DeploymentObservation({ attempt, current, project, stack, transfers, available, onConfirmed }: {
  attempt: SubmittedDeployment;
  current?: IStackInfo;
  project: string;
  stack: string;
  transfers: boolean;
  available: boolean;
  onConfirmed: () => void;
}) {
  const { can, snapshot } = useAccess();
  const fetchStacks = useProjectStore(s => s.fetchStacks);
  const review = attempt.deployment;
  const follow = !!attempt.unconfirmed && !!review && can('OmnitronProject.listStacks');
  // The project store coalesces these reads with the workspace inventory.
  // Never run another lifecycle command to find out what the first one did.
  const reading = usePolledResource(async () => {
    const rows = await fetchStacks(project);
    const target = rows?.find(item => item.name === stack);
    if (!target) throw Error('The stack could not be read. Its launch outcome is still unknown.');
    return target;
  }, { enabled: follow, intervalMs: 5000, resourceKey: JSON.stringify([snapshot?.userId, project, stack, review?.digest]) });
  const notified = useRef(false);
  const confirmed = follow && current && reading.data === current && !reading.error && confirmedDeployment(attempt, current);
  useEffect(() => {
    if (!confirmed || notified.current) return;
    notified.current = true;
    onConfirmed();
  }, [confirmed, onConfirmed]);
  const checkpoint = reviewedCheckpoint(attempt, current);
  const phase = checkpoint?.phase === 'confirmed' ? 'Launch recorded. Checking the running applications…'
    : checkpoint ? launchPhase[checkpoint.phase] : null;
  return (
    <Stack spacing={0.75} sx={{ minWidth: 0, overflowWrap: 'anywhere' }}>
      <Stack direction="row" useFlexGap spacing={1} sx={{ flexWrap: 'wrap', alignItems: 'baseline' }}>
        <Typography role="status" variant="subtitle2" sx={{ flex: '1 1 auto' }}>
          {phase ?? (attempt.unconfirmed ? 'Launch not confirmed' : transfers ? 'Waiting for the stack reply…'
            : available ? 'Start submitted. Waiting for target observations…' : 'Transfer observations unavailable. Waiting for the stack reply…')}
        </Typography>
        <OperationElapsed label="Since submission" from={attempt.startedAt} />
      </Stack>
      {review && <Box sx={{ typography: 'caption', color: 'text.secondary' }}>
        Review <code>{review.digest}</code>
      </Box>}
      {checkpoint?.error && <Alert severity="error">{checkpoint.error}</Alert>}
      {attempt.unconfirmed && <Typography variant="body2">
        {follow ? 'Checking the same review against the stack inventory. No new start will be sent.'
          : 'Inspect the stack and launch history before taking further action.'}
      </Typography>}
      {follow && <>
        {reading.error && <Alert severity="warning">{reading.error}</Alert>}
        <Button size="small" disabled={reading.loading} sx={{ alignSelf: 'flex-start' }}
          onClick={() => void reading.refresh()}>Check launch status</Button>
      </>}
    </Stack>
  );
}
