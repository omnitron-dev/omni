import { useEffect, useState } from 'react';
import { Box, Button, Checkbox, FormControlLabel, Stack, Typography } from '@mui/material';
import { ReviewDialog } from '@omnitron-dev/prism/components/confirm-dialog';
import { Alert } from '@omnitron-dev/prism/components/alert';
import type { IStackInfo, StackStopReview } from '@omnitron-dev/omnitron/dto/services';
import { Can } from 'src/auth/access';
import { daemonClient } from 'src/netron/client';
import { useProjectStore } from 'src/stores/project.store';
import { stackCommandCurrent } from 'src/utils/stack-inventory';
import { OperationStatus } from './operation-status';

export function StackStopDialog({ project, target, onClose }: {
  project: string; target: IStackInfo; onClose: () => void;
}) {
  const stack = target.name;
  const currentTarget = useProjectStore(state => stackCommandCurrent(state, project, target));
  const [keepInfrastructure, setKeepInfrastructure] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [report, setReport] = useState<StackStopReview | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let current = true;
    setReport(null); setError(null);
    if (!currentTarget) return undefined;
    void daemonClient.invoke<StackStopReview>('daemon', 'OmnitronProject', 'reviewStackStop', [{ project, stack, ...(keepInfrastructure && { keepInfrastructure: true }) }], { timeout: 120_000 })
      .then(result => {
        if (!current) return;
        if (keepInfrastructure && result.keepInfrastructure !== true) {
          setError('This controller cannot confirm infrastructure preservation. Update it before stopping applications separately.');
          return;
        }
        setReport(result);
      })
      .catch((reason: unknown) => { if (current) setError(reason instanceof Error ? reason.message : 'Stop review unavailable'); });
    return () => { current = false; };
  }, [project, stack, currentTarget, attempt, keepInfrastructure]);
  const busy = currentTarget && !report && !error;
  const reviewed = currentTarget && !!report?.digest && (report.keepInfrastructure === true) === keepInfrastructure;
  const confirm = () => {
    const state = useProjectStore.getState();
    if (!reviewed || !report?.digest || !stackCommandCurrent(state, project, target)) return;
    onClose();
    void state.stopStack(project, stack, report.digest, keepInfrastructure);
  };
  return (
    <ReviewDialog open title="Review stop" onClose={onClose} contentBusy={busy} actions={<>
      <Button disabled={busy || !currentTarget} onClick={() => { setReport(null); setError(null); setAttempt(value => value + 1); }}>Check again</Button>
      <Button autoFocus onClick={onClose}>Close</Button>
      <Can permission="OmnitronProject.stopStack"><Button disabled={!reviewed} color="error" variant="contained"
        onClick={confirm}>{keepInfrastructure ? 'Stop applications' : 'Stop stack'}</Button></Can>
    </>}>
      <Typography component="p" variant="subtitle2" sx={{ mb: 0.5, overflowWrap: 'anywhere' }}>{project} / {stack}</Typography>
      {!currentTarget && <Alert severity="warning">Stack information changed or is unavailable. Close this review and refresh the inventory.</Alert>}
      <FormControlLabel control={<Checkbox disabled={!currentTarget} checked={keepInfrastructure} onChange={event => {
        setReport(null); setError(null); setKeepInfrastructure(event.target.checked);
      }} />} label="Keep infrastructure" sx={{ mb: 1 }} />
      <OperationStatus active={busy} label="Checking current owners and resources" />
      {error && <Alert severity="error">{error}</Alert>}
      {report && <Stack spacing={1.5}>
        <Typography variant="body2" role="status">{report.digest ? 'Stopping will disable automatic resume for this stack.' : 'Some targets could not be verified. Review their status before stopping.'}</Typography>
        <Box component="ul" aria-label="Stop targets" sx={{ listStyle: 'none', m: 0, p: 0 }}>
          {report.targets.map(target => <Box component="li" key={target.node} sx={{ py: 1, overflowWrap: 'anywhere', '& + li': { borderTop: 1, borderColor: 'divider' } }}>
            <Typography variant="subtitle2">{target.node}{target.runtime && ` · ${target.runtime.project}/${target.runtime.stack}`}</Typography>
            {target.reason ? <Typography color="warning.main" variant="body2">{target.reason}</Typography> : <>
              <Typography variant="body2">Applications to stop · {target.applications?.join(', ') || 'None'}</Typography>
              <Typography variant="body2">Containers {keepInfrastructure ? 'kept' : 'to remove'} · {target.containers?.join(', ') || 'None'}</Typography>
            </>}
          </Box>)}
        </Box>
      </Stack>}
    </ReviewDialog>
  );
}
