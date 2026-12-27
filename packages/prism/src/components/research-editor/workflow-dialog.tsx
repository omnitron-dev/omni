'use client';

import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { Box, Button, Chip, Stack, TextField, Typography } from '@mui/material';
import { ReviewDialog } from '../confirm-dialog/review-dialog.js';
import { ReviewStages, ReviewerPicker, stageLabels } from './review-stages.js';
import {
  may,
  workflowActions,
  validNote,
  type ResearchWorkflowAction,
  type ResearchWorkflowCommand,
  type ResearchWorkflow,
  type ResearchWorkflowState,
  type ResearchReviewerAssignment,
  type ResearchReviewStage,
} from './workflow.js';
import { useReviewPage } from './use-review-page.js';
import { DeliveryError, type ReviewActionLabels } from './review-panel.js';
import type { ResearchCollaborationState } from './collaboration.js';

export const workflowLabels = {
  ...stageLabels,
  approval: 'Review & publication',
  approvalHistory: 'Approval history',
  approvalDraft: 'Draft',
  approvalSubmitted: 'In review',
  approvalApproved: 'Approved',
  approvalChanges: 'Changes requested',
  approvalPublished: 'Published',
  reviewHint: 'Read the saved revision before approving it or requesting changes.',
  independentHint: 'This revision is locked while it awaits an independent review.',
  publicationHint: 'This approved revision is locked until publication or withdrawal.',
  newDraftHint: 'The first change starts a draft. Readers keep the published copy.',
  contributorHint: 'Use Review to suggest changes or Comments to discuss a passage.',
  publicationOnlyHint: 'You can publish once an independent reviewer approves this revision.',
  submitReview: 'Submit for review',
  approveReview: 'Approve revision',
  askForChanges: 'Request changes',
  withdrawReview: 'Withdraw submission',
  publishReview: 'Publish revision',
  eventSubmitted: 'Submitted',
  eventApproved: 'Approved',
  eventChanges: 'Requested changes',
  eventWithdrawn: 'Withdrawn',
  eventPublished: 'Published',
  approvalNote: 'Note for collaborators',
  changesReason: 'Changes required',
  confirmDecision: 'Confirm',
  cancelDecision: 'Cancel',
  closeApproval: 'Close review & publication',
  closePanel: 'Close',
  cancelEditWarning: 'The reviewed revision changed. Close this action and check the current version.',
  blockedPublication:
    'Publication is blocked. Ask the corpus owner to check document identifiers and size limits. The previous publication is unchanged.',
  submissionNote: 'The submitted revision stays locked until a decision or withdrawal.',
  approveNote: 'Approval applies to this revision only. Publication is a separate step.',
  withdrawNote: 'This will cancel the review and unlock the draft.',
  changesNote: 'Explain what needs to change. The author will be able to revise and resubmit.',
  publishNote: 'Readers will see this exact saved revision. Future edits stay in a new draft.',
  pendingNote: 'There are unsaved edits. Decisions require the saved document.',
  protectedDraft: 'Local edits are preserved. Sending is paused until you have edit access.',
  policyUnavailable: 'Editing is paused. Could not verify the review state.',
  workflowOffline: 'Reconnect before reviewing this document.',
  workflowUnavailable: 'Could not load this review history.',
  noDecisions: 'No decisions yet.',
  showPublished: 'View published copy',
  hidePublished: 'Back to decisions',
  noPublication: 'No published version',
  publicationVersion: (n: number) => 'Published revision ' + n,
  previousDecisions: 'Older events',
  nextDecisions: 'Newer events',
  decisionOk: 'Decision recorded.',
  decisionPending: 'Saving decision…',
  workflowFailed: 'Could not verify the published copy.',
};
type Labels = typeof workflowLabels & ReviewActionLabels & { version: (n: number) => string };
function statusLabel(flow: ResearchWorkflowState, l: Labels) {
  return {
    draft: l.approvalDraft,
    submitted: l.approvalSubmitted,
    approved: l.approvalApproved,
    changesRequested: l.approvalChanges,
    published: l.approvalPublished,
  }[flow.status];
}
const history = (api: ResearchWorkflow, before?: number) => api.history(before);
const publication = (api: ResearchWorkflow) => api.published();
type Selected = { action: ResearchWorkflowAction; flow: ResearchWorkflowState; stage?: ResearchReviewStage };
function assignments(
  selection: Selected | undefined,
  choices: ReadonlyMap<string, string>
): ResearchReviewerAssignment | undefined {
  if (selection?.action === 'submit' && selection.flow.stages) {
    const reviewerIds = selection.flow.stages.map((stage) => choices.get(stage.id) ?? '');
    if (reviewerIds.every(Boolean) && new Set(reviewerIds).size === reviewerIds.length) return { reviewerIds };
  }
  if (selection?.action === 'reassign' && selection.stage) {
    const reviewerId = choices.get(selection.stage.id);
    if (reviewerId) return { stageId: selection.stage.id, reviewerId };
  }
  return undefined;
}
type Request = { version?: number };
export function WorkflowControl({
  suspended,
  api,
  flow,
  state,
  labels: l,
  preview,
  request,
  onUnsaved,
}: {
  suspended: boolean;
  api: ResearchWorkflow;
  flow: ResearchWorkflowState;
  state: ResearchCollaborationState;
  labels: Labels;
  preview: (content: string) => ReactNode;
  request?: Request;
  onUnsaved: (pending: boolean) => void;
}) {
  const title = useId();
  const [open, setOpen] = useState(false);
  const [selection, select] = useState<Selected>();
  const [choices, choose] = useState<ReadonlyMap<string, string>>(() => new Map());
  const [note, change] = useState('');
  const [unconfirmed, setUnconfirmed] = useState<ResearchWorkflowCommand>();
  const [sending, setSending] = useState(false);
  const [result, setResult] = useState<'conflict' | 'blocked' | 'ok'>();
  const [cursors, navigate] = useState<number[]>([]);
  const [copy, showCopy] = useState(false);
  const busy = useRef(false);
  const online =
    state.status === 'ready' &&
    !state.workflowError &&
    state.connection !== 'disconnected' &&
    state.connection !== 'connecting';
  const key = online && open ? state.revisionId + ':' + flow.version : undefined;
  const events = useReviewPage(api, cursors.at(-1), copy ? undefined : key, history);
  const published = useReviewPage(api, undefined, copy ? key : undefined, publication);
  const currentStage = flow.stages?.findIndex((stage) => stage.status === 'current') ?? -1;
  const step = flow.stages && currentStage >= 0 ? l.stageCount(currentStage + 1, flow.stages.length) : undefined;
  const anotherStage = flow.stages && currentStage >= 0 && currentStage + 1 < flow.stages.length;
  const actions = {
    submit: [l.submitReview, l.submissionNote, l.eventSubmitted],
    approve: [l.approveReview, anotherStage ? l.stageHandoff : l.approveNote, l.eventApproved],
    reassign: [l.assignmentChange, l.assignmentNote, l.eventReassigned],
    requestChanges: [l.askForChanges, l.changesNote, l.eventChanges],
    withdraw: [l.withdrawReview, l.withdrawNote, l.eventWithdrawn],
    publish: [l.publishReview, l.publishNote, l.eventPublished],
  } as const;
  const active = selection?.action;
  const picking =
    active === 'submit'
      ? selection?.flow.stages
      : active === 'reassign' && selection?.stage
        ? [selection.stage]
        : undefined;
  const assigned = assignments(selection, choices);
  const policyChanged = !!selection && selection.flow.reviewPolicy !== flow.reviewPolicy;
  const staleMessage = policyChanged ? l.reviewPolicyChanged : l.cancelEditWarning;
  const stale =
    !!selection &&
    (selection.flow.version !== flow.version ||
      policyChanged ||
      selection.flow.headHash !== flow.headHash ||
      selection.flow.headRevision !== flow.headRevision ||
      !may(state, selection.action));
  const blocked = !online || sending || state.syncing;
  const pending = !!note || !!unconfirmed || sending || choices.size > 0;
  useEffect(() => onUnsaved(pending), [pending, onUnsaved]);
  const followed = useRef<Request>(undefined);
  useEffect(() => {
    // Resolving the text must not discard a note, assignment, or an
    // unconfirmed operation. The next opening revalidates the decision.
    if (suspended) {
      setOpen(false);
      showCopy(false);
      return;
    }
    if (!request || followed.current === request) return;
    followed.current = request;
    showCopy(false);
    setOpen(true);
    navigate(request.version && request.version < flow.version ? [request.version + 1] : []);
  }, [suspended, request, flow.version]);
  const status = statusLabel(flow, l);
  const hint =
    flow.status === 'submitted'
      ? flow.capabilities.approve
        ? l.reviewHint
        : l.independentHint
      : flow.status === 'approved'
        ? l.publicationHint
        : flow.capabilities.edit
          ? flow.status === 'published'
            ? l.newDraftHint
            : undefined
          : flow.capabilities.suggest
            ? l.contributorHint
            : l.publicationOnlyHint;
  function reset() {
    select(undefined);
    choose(new Map());
    change('');
    setResult(undefined);
  }
  async function submit(command: ResearchWorkflowCommand) {
    if (busy.current || blocked) return;
    busy.current = true;
    setSending(true);
    setResult(undefined);
    try {
      const receipt = await api.write(command);
      setUnconfirmed(undefined);
      if (!receipt.success) {
        if (picking) choose(new Map());
        setResult(receipt.publicationBlocked ? 'blocked' : 'conflict');
        return;
      }
      reset();
      navigate([]);
      setResult('ok');
    } catch {
      setUnconfirmed(command);
    } finally {
      busy.current = false;
      setSending(false);
    }
  }
  const current = state.pending === 0;
  const requiresReason = active === 'requestChanges';
  const known = flow.publishedRevision;
  const readyToConfirm =
    !blocked &&
    !stale &&
    !!active &&
    (!picking || !!assigned) &&
    (current || active === 'withdraw') &&
    (note.trim() ? validNote(note) : !requiresReason);
  const close = () => {
    if (!busy.current) {
      setOpen(false);
      showCopy(false);
      if (!pending) reset();
    }
  };
  if (suspended) return null;
  return (
    <>
      <Button
        variant="outlined"
        size="small"
        aria-haspopup="dialog"
        aria-label={l.approval}
        aria-describedby={title + '-status'}
        onClick={() => {
          navigate([]);
          setOpen(true);
        }}
      >
        {step ?? status}
      </Button>
      <span hidden id={title + '-status'}>
        {step ?? status} · {l.version(flow.headRevision)}
      </span>
      <ReviewDialog
        open={open}
        maxWidth={copy ? 'lg' : 'sm'}
        title={l.approval}
        onClose={sending ? undefined : close}
        actions={
          <>
            <Button disabled={sending} aria-label={l.closeApproval} onClick={close}>
              {l.closePanel}
            </Button>
            {online && active && !unconfirmed && !copy && (
              <>
                <Button type="button" disabled={sending} onClick={reset}>
                  {l.cancelDecision}
                </Button>
                <Button type="submit" form={title + '-decision'} variant="contained" disabled={!readyToConfirm}>
                  {sending ? l.decisionPending : l.confirmDecision}
                </Button>
              </>
            )}
          </>
        }
      >
        <Stack spacing={2}>
          <Stack direction="row" useFlexGap sx={{ alignItems: 'center', flexWrap: 'wrap', gap: 1 }}>
            <Chip
              size="small"
              color={flow.status === 'approved' || flow.status === 'published' ? 'success' : 'default'}
              label={status}
            />
            <Typography variant="subtitle2">{l.version(flow.headRevision)}</Typography>
            <Typography variant="caption" color="text.secondary">
              {known === null ? l.noPublication : l.publicationVersion(known)}
            </Typography>
            {known !== null && !active && (
              <Button size="small" onClick={() => showCopy(!copy)}>
                {copy ? l.hidePublished : l.showPublished}
              </Button>
            )}
          </Stack>
          {!online ? (
            <Typography role="alert">{state.workflowError ? l.policyUnavailable : l.workflowOffline}</Typography>
          ) : copy ? (
            published.failed ? (
              <div role="alert">
                {l.workflowFailed}
                <Button onClick={() => api.invalidate()}>{l.retryDiscussion}</Button>
              </div>
            ) : published.page ? (
              preview(published.page.content)
            ) : (
              <Typography role="status">{l.showPublished}…</Typography>
            )
          ) : (
            <>
              {hint && !active && (
                <Typography variant="body2" color="text.secondary">
                  {hint}
                </Typography>
              )}
              {!current && (
                <Typography variant="body2" role="status">
                  {l.pendingNote}
                </Typography>
              )}
              {result && (
                <Typography role={result === 'ok' ? 'status' : 'alert'}>
                  {result === 'ok'
                    ? l.decisionOk
                    : result === 'blocked'
                      ? l.blockedPublication
                      : picking && !stale
                        ? l.assignmentConflict
                        : staleMessage}
                </Typography>
              )}
              {unconfirmed ? (
                <DeliveryError
                  labels={l}
                  disabled={blocked}
                  retry={() => void submit(unconfirmed)}
                  dismiss={() => {
                    setUnconfirmed(undefined);
                    api.invalidate();
                  }}
                />
              ) : active && selection ? (
                <Stack
                  spacing={1.5}
                  component="form"
                  id={title + '-decision'}
                  onSubmit={(event) => {
                    event.preventDefault();
                    if (!readyToConfirm) return;
                    try {
                      void submit(api.command(selection.flow, active, note, assigned));
                    } catch {
                      setResult('conflict');
                    }
                  }}
                >
                  <Typography variant="subtitle1">
                    {actions[active][0]} · {l.version(selection.flow.headRevision)}
                  </Typography>
                  <Typography variant="body2">{actions[active][1]}</Typography>
                  {stale && result !== 'conflict' && <Typography role="alert">{staleMessage}</Typography>}
                  {picking && !stale && (
                    <>
                      <Typography variant="body2" color="text.secondary">
                        {selection.stage ? l.replacingReviewer(selection.stage.reviewerId!) : l.reviewerPlan}
                      </Typography>
                      {picking.map((stage, index) => (
                        <ReviewerPicker
                          key={stage.id}
                          api={api}
                          labels={l}
                          stage={stage}
                          disabled={sending}
                          autoFocus={index === 0}
                          value={choices.get(stage.id) ?? null}
                          exclude={
                            selection.stage
                              ? selection.flow.stages!.map((s) => s.reviewerId!)
                              : [...choices].flatMap(([stageId, user]) => (stageId === stage.id ? [] : [user]))
                          }
                          onPick={(user) =>
                            choose((old) => {
                              const next = new Map(old);
                              if (user) next.set(stage.id, user);
                              else next.delete(stage.id);
                              return next;
                            })
                          }
                        />
                      ))}
                    </>
                  )}
                  <TextField
                    autoFocus={!picking}
                    required={requiresReason}
                    multiline
                    minRows={2}
                    maxRows={6}
                    label={requiresReason ? l.changesReason : l.approvalNote}
                    value={note}
                    disabled={sending}
                    slotProps={{ htmlInput: { maxLength: 2000 } }}
                    onChange={(event) => change(event.target.value)}
                  />
                </Stack>
              ) : (
                <Stack direction="row" useFlexGap sx={{ gap: 1, flexWrap: 'wrap' }}>
                  {workflowActions
                    .filter((action) => action !== 'reassign' && may(state, action))
                    .map((action) => (
                      <Button
                        key={action}
                        variant={action === 'withdraw' || action === 'requestChanges' ? 'outlined' : 'contained'}
                        disabled={blocked || (!current && action !== 'withdraw')}
                        onClick={() => {
                          setResult(undefined);
                          select({ flow, action });
                        }}
                      >
                        {actions[action][0]}
                      </Button>
                    ))}
                </Stack>
              )}
              {flow.stages && !picking && (
                <ReviewStages
                  stages={flow.stages}
                  labels={l}
                  change={
                    !selection && may(state, 'reassign')
                      ? (stage) => {
                          setResult(undefined);
                          select({ flow, action: 'reassign', stage });
                        }
                      : undefined
                  }
                  disabled={blocked || !current}
                />
              )}
              <Box component="section" aria-label={l.approvalHistory}>
                <Typography component="h3" variant="subtitle2">
                  {l.approvalHistory}
                </Typography>
                {events.failed ? (
                  <div role="alert">
                    {l.workflowUnavailable}
                    <Button onClick={() => api.invalidate()}>{l.retryDiscussion}</Button>
                  </div>
                ) : (
                  !events.page?.events.length && (
                    <Typography variant="body2" color="text.secondary">
                      {events.loading ? '…' : l.noDecisions}
                    </Typography>
                  )
                )}
                {events.page?.events.map((event) => (
                  <Box
                    component="article"
                    key={event.version}
                    sx={{
                      my: 1,
                      p: 1,
                      borderInlineStart: '3px solid',
                      borderColor: event.version === request?.version ? 'primary.main' : 'divider',
                      bgcolor: event.version === request?.version ? 'action.selected' : undefined,
                    }}
                  >
                    <Typography variant="body2">
                      <bdi>{event.author}</bdi> · {actions[event.action][2]} · {l.version(event.revision)}
                    </Typography>
                    <Typography
                      variant="caption"
                      color="text.secondary"
                      component="time"
                      dateTime={new Date(event.createdAt).toISOString()}
                    >
                      {new Date(event.createdAt).toLocaleString()}
                    </Typography>
                    {event.stages?.length && (
                      <Box
                        component="details"
                        sx={{
                          my: 0.5,
                          '& summary': { cursor: 'pointer', typography: 'body2', color: 'text.secondary' },
                        }}
                      >
                        <summary>{l.assignmentDetails}</summary>
                        <ReviewStages stages={event.stages} labels={l} />
                      </Box>
                    )}
                    {event.note && (
                      <Typography dir="auto" variant="body2" sx={{ whiteSpace: 'pre-wrap', mt: 0.5 }}>
                        {event.note}
                      </Typography>
                    )}
                  </Box>
                ))}
                {!!cursors.length && (
                  <Button size="small" onClick={() => navigate(cursors.slice(0, -1))}>
                    {l.nextDecisions}
                  </Button>
                )}
                {events.page?.more && (
                  <Button size="small" onClick={() => navigate([...cursors, events.page!.events.at(-1)!.version])}>
                    {l.previousDecisions}
                  </Button>
                )}
              </Box>
            </>
          )}
        </Stack>
      </ReviewDialog>
    </>
  );
}
