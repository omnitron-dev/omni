import { useId, useState } from 'react';
import Alert from '@mui/material/Alert';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import { OperationStatus } from 'src/components/operation-status';
import Dialog from '@mui/material/Dialog';
import DialogActions from '@mui/material/DialogActions';
import DialogContent from '@mui/material/DialogContent';
import DialogTitle from '@mui/material/DialogTitle';
import Stack from '@mui/material/Stack';
import TextField from '@mui/material/TextField';
import Typography from '@mui/material/Typography';

import type { ReleasePruneAnswer } from '@omnitron-dev/omnitron/dto/services';
import { DeleteIcon } from 'src/assets/icons';
import { bytes } from 'src/components/release-bits';
import { releaseApi } from 'src/netron/release-wire';

type PruneProps = { project: string | null; onPruned: () => void };

// The page keys this action by account and workspace. Closing discards the
// entire review, including any preview that has yet to return.
export default function PruneReleasesAction(props: PruneProps) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button size="small" startIcon={<DeleteIcon />} onClick={() => setOpen(true)}>Prune…</Button>
      {open && <PruneReleasesDialog {...props} onClose={() => setOpen(false)} />}
    </>
  );
}

function PruneReleasesDialog({ project, onClose, onPruned }: PruneProps & { onClose: () => void }) {
  const titleId = useId();
  const scopeId = useId();
  const [input, setInput] = useState('5');
  const keep = Number(input);
  const valid = /^\d+$/.test(input) && Number.isSafeInteger(keep);
  const [answer, setAnswer] = useState<ReleasePruneAnswer | null>(null);
  const [operation, setOperation] = useState<'measuring' | 'removing' | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const busy = operation !== null;
  const removing = operation === 'removing';
  const plan = answer?.applied ? null : answer;
  const removed = answer?.applied ? answer : null;
  const protectedIds = plan ? [...new Set([...plan.protectedByDeployment, ...plan.spared])] : [];

  async function request(reviewed?: ReleasePruneAnswer) {
    if (busy || !valid) return;
    setOperation(reviewed ? 'removing' : 'measuring');
    setFailure(null);
    setAnswer(null);
    try {
      const result = await releaseApi.prune(project, keep, reviewed);
      setAnswer(result);
      if (result.applied) onPruned();
    } catch (err) {
      setFailure(reviewed
        ? 'Removal was not confirmed. Check the current releases and preview again before continuing.'
        : err instanceof Error ? err.message : 'Could not preview releases.');
    } finally {
      setOperation(null);
    }
  }

  return (
    <Dialog open onClose={removing ? undefined : onClose} maxWidth="sm" fullWidth
      aria-labelledby={titleId} aria-describedby={scopeId}>
      <DialogTitle id={titleId} sx={{ pb: 0 }}>Prune releases</DialogTitle>
      <Typography id={scopeId} variant="subtitle2" sx={{ px: 3, pb: 1, overflowWrap: 'anywhere' }}>
        {project === null ? 'All projects on this controller' : `Project ${project} · all stacks on this controller`}
      </Typography>
      <DialogContent>
        <Stack spacing={2.5} sx={{ mt: 1, overflowWrap: 'anywhere' }}>
          {!removed && (
            <Stack direction="row" sx={{ alignItems: 'flex-start', flexWrap: 'wrap', gap: 1 }}>
              <TextField
                label="Keep the newest"
                type="number"
                size="small"
                value={input}
                onChange={event => {
                  setInput(event.target.value);
                  setAnswer(null);
                  setFailure(null);
                }}
                slotProps={{ htmlInput: { min: 0, step: 1 } }}
                error={!valid}
                helperText={valid ? undefined : 'Enter a whole number of 0 or more.'}
                disabled={busy}
                sx={{ width: 180, maxWidth: '100%' }}
              />
              <Button variant="outlined" disabled={busy || !valid} onClick={() => void request()}>Preview</Button>
            </Stack>
          )}

          {plan?.unknown && (
            <Alert severity="warning">
              Deployment protection is unknown. {plan.unknown}. Removal is unavailable.
            </Alert>
          )}

          {protectedIds.length > 0 && (
            <Typography variant="caption" sx={{ color: 'text.secondary' }}>
              Protected releases: {protectedIds.join(', ')}.
            </Typography>
          )}

          <OperationStatus active={busy} label={removing ? 'Removing reviewed releases' : 'Measuring release storage'} />

          {removed && (
            <Alert severity="success">
              Removed {removed.removed.length} release{removed.removed.length === 1 ? '' : 's'} ({bytes(removed.freedBytes)} of release files).
              {' '}Kept {removed.kept}.
            </Alert>
          )}

          {plan && (
            plan.doomed.length === 0 ? (
              <Alert severity="info">Nothing to remove — {plan.kept} release(s) and all of them are kept.</Alert>
            ) : (
              <Box>
                <Typography variant="body2" sx={{ mb: 1 }}>
                  {plan.doomed.length} release{plan.doomed.length === 1 ? '' : 's'} selected ({bytes(plan.freedBytes)} of release files). Removal cannot be undone.
                </Typography>
                <Box role="region" aria-label="Selected releases" tabIndex={0} sx={{ maxHeight: 220, overflowY: 'auto' }}>
                  {plan.doomed.map((d) => (
                    <Stack key={d.id} direction="row" spacing={1.5} sx={{ py: 0.25 }}>
                      <Typography variant="caption" sx={{ fontFamily: 'monospace', flex: 1 }}>
                        {d.id}{d.keptSource && ' (also removes build files excluded from this size)'}
                      </Typography>
                      <Typography variant="caption" sx={{ color: 'text.secondary', fontFamily: 'monospace' }}>
                        {bytes(d.bytes)}
                      </Typography>
                    </Stack>
                  ))}
                </Box>
              </Box>
            )
          )}

          {failure && (
            <Alert severity="error">
              <Typography variant="body2" sx={{ whiteSpace: 'pre-wrap' }}>
                {failure}
              </Typography>
            </Alert>
          )}
        </Stack>
      </DialogContent>
      <DialogActions sx={{ flexWrap: 'wrap' }}>
        <Button onClick={onClose} size="small" disabled={removing}>
          {removed ? 'Close' : 'Cancel'}
        </Button>
        {!removed && (
          <Button
            variant="contained"
            color="error"
            loading={removing}
            size="small"
            disabled={busy || !valid || !plan?.doomed.length || plan.unknown !== null}
            onClick={() => plan && void request(plan)}
          >
            {plan?.doomed.length ? `Remove ${plan.doomed.length}` : 'Remove'}
          </Button>
        )}
      </DialogActions>
    </Dialog>
  );
}
