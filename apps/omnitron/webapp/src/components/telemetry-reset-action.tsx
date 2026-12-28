import { useEffect, useRef, useState } from 'react';
import {
  isTelemetryResetPreview, isTelemetryResetResult, isTelemetryResetScope,
  type TelemetryResetKind, type TelemetryResetPreview, type TelemetryResetResult, type TelemetryResetScope,
} from '@omnitron-dev/omnitron/dto/services';
import { Alert } from '@omnitron-dev/prism/components/alert';
import { ReviewDialog } from '@omnitron-dev/prism/components/confirm-dialog';
import { Button, FormControlLabel, Radio, RadioGroup, Stack, TextField, Tooltip, Typography } from '@omnitron-dev/prism/ui';
import { useAccess } from 'src/auth/access';
import { telemetry } from 'src/netron/client';
import { formatBytes } from 'src/utils/metric-series';
import { OperationStatus } from './operation-status';

type Props = {
  initialScope: TelemetryResetKind;
  onReset: (scope: TelemetryResetScope) => void;
};
type Review =
  | { phase: 'loading' | 'expired' | 'unavailable' }
  | { phase: 'ready' | 'applying'; preview: TelemetryResetPreview }
  | { phase: 'unknown'; preview: TelemetryResetPreview; check?: 'pending' | 'missing' | 'failed' }
  | { phase: 'done'; result: TelemetryResetResult; reviewId: string };

const labels = { metrics: 'Metrics', logs: 'Logs', both: 'Both' };

function matchesPreview(value: unknown, plan: TelemetryResetPreview): value is TelemetryResetResult {
  return isTelemetryResetResult(value, plan.scope) && value.controller === plan.controller && value.database === plan.database;
}

export function TelemetryResetAction(props: Props) {
  const { snapshot, can, error } = useAccess();
  if (snapshot?.role !== 'admin') return null;
  if (error || !can('OmnitronTelemetry.previewReset') || !can('OmnitronTelemetry.resetHistory')) {
    return <Tooltip title="This controller has not granted access to both preview and reset.">
      <span tabIndex={0}><Button disabled size="small">Reset history</Button></span>
    </Tooltip>;
  }
  // Discard confirmation and pending previews when the account or its grants change.
  return <ResetAction key={snapshot.userId} {...props} />;
}

function ResetAction({ initialScope, onReset }: Props) {
  const { can } = useAccess();
  const canCheck = can('OmnitronTelemetry.resetReceipt');
  const [scope, setScope] = useState<TelemetryResetScope>(initialScope);
  const [review, setReview] = useState<Review | null>(null);
  const [confirmation, setConfirmation] = useState('');
  const request = useRef(0);
  const issued = useRef(false);
  const closeButton = useRef<HTMLButtonElement>(null);
  const applying = review?.phase === 'applying';
  const checking = review?.phase === 'unknown' && review.check === 'pending';
  const finished = review?.phase === 'done' || review?.phase === 'unknown';
  const phrase = 'RESET ' + scope.toUpperCase();
  const ready = review?.phase === 'ready' && confirmation === phrase;

  useEffect(() => {
    if (finished) closeButton.current?.focus();
    if (review?.phase !== 'ready') return undefined;
    const timer = window.setTimeout(() => {
      setReview(current => current === review ? { phase: 'expired' } : current);
    }, Date.parse(review.preview.expiresAt) - Date.now());
    return () => window.clearTimeout(timer);
  }, [review, finished]);

  const preview = async (next: TelemetryResetScope) => {
    if (issued.current) return;
    const id = ++request.current;
    setConfirmation('');
    setScope(next);
    setReview({ phase: 'loading' });
    try {
      const value = await telemetry.previewReset({ scope: next });
      if (id !== request.current) return;
      if (!isTelemetryResetPreview(value, next)) setReview({ phase: 'unavailable' });
      else if (Date.parse(value.expiresAt) <= Date.now()) setReview({ phase: 'expired' });
      else setReview({ phase: 'ready', preview: value });
    } catch {
      if (id === request.current) setReview({ phase: 'unavailable' });
    }
  };
  const close = () => {
    if (applying) return;
    ++request.current;
    issued.current = false;
    setReview(null);
    setConfirmation('');
  };
  const apply = async () => {
    if (!ready || issued.current) return;
    const plan = review.preview;
    if (Date.parse(plan.expiresAt) <= Date.now()) {
      setReview({ phase: 'expired' });
      return;
    }
    issued.current = true;
    setReview({ phase: 'applying', preview: plan });
    try {
      const result = await telemetry.resetHistory({ scope, review: plan.review });
      if (matchesPreview(result, plan)) {
        setReview({ phase: 'done', result, reviewId: plan.review });
      } else {
        setReview({ phase: 'unknown', preview: plan });
      }
    } catch {
      setReview({ phase: 'unknown', preview: plan });
    }
    // A lost reply may follow a commit. Invalidate old rows without replaying the write.
    onReset(scope);
  };
  // A consumed review can still identify a committed audit event after its preview expires.
  const checkReceipt = async () => {
    if (review?.phase !== 'unknown' || checking || !canCheck) return;
    const plan = review.preview;
    const id = ++request.current;
    setReview({ ...review, check: 'pending' });
    let result: TelemetryResetResult | null;
    try {
      result = await telemetry.resetReceipt({ scope: plan.scope, review: plan.review });
    } catch {
      if (id === request.current) setReview({ ...review, check: 'failed' });
      return;
    }
    if (id !== request.current) return;
    if (!matchesPreview(result, plan)) {
      setReview({ ...review, check: result === null ? 'missing' : 'failed' });
      return;
    }
    setReview({ phase: 'done', result, reviewId: plan.review });
    onReset(plan.scope);
  };
  const target = review && 'preview' in review ? review.preview : review?.phase === 'done' ? review.result : null;

  return <>
    <Button size="small" aria-haspopup="dialog" onClick={() => void preview(initialScope)}>Reset history</Button>
    {review && <ReviewDialog open title="Reset Omnitron history" onClose={applying ? undefined : close}
      contentBusy={applying || checking || review.phase === 'loading'} actions={<>
        <Button ref={closeButton} autoFocus disabled={applying} onClick={close}>{finished ? 'Close' : 'Cancel'}</Button>
        {review.phase === 'unknown' && <Button disabled={checking || !canCheck} onClick={checkReceipt}>Check audit record</Button>}
        {review.phase === 'expired' || review.phase === 'unavailable'
          ? <Button onClick={() => void preview(scope)}>Refresh preview</Button>
          : !finished && <Button variant="contained" color="error" disabled={!ready} onClick={apply}>
            Delete {scope === 'both' ? 'metrics and logs' : scope}
          </Button>}
      </>}>
      <Stack spacing={1.5}>
        {!finished && <>
          <Alert severity="warning">
            This permanently deletes the selected history across this controller’s entire PostgreSQL database,
            including synchronized copies from other nodes. All projects and time periods are included, regardless of filters.
          </Alert>
          <Typography variant="body2">Audit records, files and other databases stay intact. New metrics and logs will continue to arrive.</Typography>
          <RadioGroup row aria-label="History to delete" value={scope} onChange={(_, value) => {
            if (isTelemetryResetScope(value)) void preview(value);
          }}>
            {(['metrics', 'logs', 'both'] as const).map(kind => <FormControlLabel key={kind} disabled={applying}
              control={<Radio size="small" />} value={kind} label={labels[kind]} />)}
          </RadioGroup>
        </>}
        <OperationStatus active={review.phase === 'loading'} label="Reading stored history" />
        <OperationStatus active={applying} label="Waiting for the controller to confirm deletion" />
        {review.phase === 'unavailable' && <Alert severity="error">The controller could not provide a valid preview. Check access and controller support.</Alert>}
        {review.phase === 'expired' && <Alert severity="warning">The preview expired. Refresh it before confirming.</Alert>}
        {review.phase === 'unknown' && <>
          <Alert severity="warning">
            The controller did not confirm the reset. It may have completed. Do not repeat the reset.
            {!canCheck && ' Audit lookup is unavailable for this account or controller.'}
            {review.check === 'missing' && ' No matching record is visible yet. Check again later.'}
            {review.check === 'failed' && ' The audit record could not be verified.'}
          </Alert>
          <OperationStatus active={checking} label="Checking the audit record" />
        </>}
        {finished && <Typography variant="body2" sx={{ overflowWrap: 'anywhere' }}>
          Audit review ID <code>{review.phase === 'done' ? review.reviewId : review.preview.review}</code>
        </Typography>}
        {review.phase === 'done' && <Alert severity="success">
          History reset completed at {new Date(review.result.completedAt).toLocaleString()}. New records may already be visible.
        </Alert>}
        {target && <Stack spacing={0.5} role="status">
          <Typography variant="body2">Controller <strong>{target.controller}</strong></Typography>
          <Typography variant="body2">Database <strong>{target.database}</strong></Typography>
          {target.targets.map(item => <Typography variant="subtitle2" key={item.kind}>
            {labels[item.kind]} · {'bytes' in item ? formatBytes(item.bytes)
              : `${formatBytes(item.beforeBytes)} before · ${formatBytes(item.afterBytes)} after`}
          </Typography>)}
          {review.phase === 'ready' && <Typography variant="caption" color="text.secondary">
            Preview expires at {new Date(review.preview.expiresAt).toLocaleTimeString()}.
          </Typography>}
        </Stack>}
        {review.phase === 'ready' && <TextField label={`Type ${phrase} to confirm`} fullWidth size="small" autoComplete="off"
          value={confirmation} onChange={event => setConfirmation(event.target.value)} />}
      </Stack>
    </ReviewDialog>}
  </>;
}
