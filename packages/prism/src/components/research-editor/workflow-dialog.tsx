'use client';

import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { Box, Button, Chip, Stack, TextField, Typography } from '@mui/material';
import { ReviewDialog } from '../confirm-dialog/review-dialog.js';
import { AssignmentForm, assignments, assignmentLabels, routeFor, type DecisionForm } from './assignment-form.js';
import { branchSummary } from './review-branch.js';
import { AnalyticsPanel, analyticsLabels } from './analytics-panel.js';
import type { ReviewDestination } from './review-trends.js';
import { sameDecision, approvals, threshold, templateOf } from './review-route.js';
import { ReviewStages, stageLabels } from './review-stages.js';
import { designLabels, newRoute } from './route-design.js';
import { RouteBuilderDialog, type RouteDraft } from './route-builder-dialog.js';
import {
  may,
  workflowActions,
  validNote,
  type ResearchWorkflowCommand,
  type ResearchWorkflow,
  type ResearchWorkflowState,
} from './workflow.js';
import { useReviewPage } from './use-review-page.js';
import { DeliveryError, type ReviewActionLabels } from './review-panel.js';
import type { ResearchCollaborationState } from './collaboration.js';

export const workflowLabels = {
  ...assignmentLabels,
  ...analyticsLabels,
  ...designLabels,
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
  publicationOnlyHint: 'You can publish once this revision has all required approvals.',
  submitReview: 'Submit for review',
  approveReview: 'Approve revision',
  askForChanges: 'Request changes',
  withdrawReview: 'Withdraw submission',
  publishReview: 'Publish revision',
  eventSubmitted: 'Submitted',
  eventApproved: 'Approved',
  delegateReview: 'Delegate my review',
  delegateReason: 'Reason for delegation',
  delegated: 'Delegated review',
  delegateNote:
    'Your right to vote on this stage passes to one eligible reviewer. The deadline stays the same. The reason will appear in the history.',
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
  submissionNote: 'Editing resumes after a request for changes, withdrawal or publication.',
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
type Request = { version?: number };
export function WorkflowControl({
  suspended,
  onDocument,
  api,
  flow,
  state,
  labels: l,
  preview,
  request,
  onUnsaved,
}: {
  suspended: boolean;
  onDocument?: (target: ReviewDestination) => void;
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
  const [design, setDesign] = useState<RouteDraft>();
  const [savedId, setSavedId] = useState<string>();
  const savedTemplate = flow.capabilities.submit ? templateOf(flow, savedId) : undefined;
  const previewStages = savedTemplate?.stages ?? flow.stages;
  const previewLabel = savedTemplate?.label ?? flow.templateLabel;
  const previewBranch = savedTemplate ? savedTemplate.branch : flow.branch;
  const [selection, select] = useState<DecisionForm>();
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
  const voting = flow.stages?.[currentStage];
  const missing = voting ? threshold(voting) - approvals(voting) : 0;
  const actions = {
    submit: [l.submitReview, l.submissionNote, l.eventSubmitted],
    approve: [
      l.approveReview,
      missing > 1 ? l.votesRemaining(missing) : anotherStage ? l.stageHandoff : l.approveNote,
      l.eventApproved,
    ],
    reassign: [l.assignmentChange, l.assignmentNote, l.eventReassigned],
    delegate: [l.delegateReview, l.delegateNote, l.delegated],
    requestChanges: [l.askForChanges, l.changesNote, l.eventChanges],
    withdraw: [l.withdrawReview, l.withdrawNote, l.eventWithdrawn],
    publish: [l.publishReview, l.publishNote, l.eventPublished],
  } as const;
  const active = selection?.action;
  const picking =
    !!selection && ((active === 'submit' && !!selection.flow.stages) || active === 'reassign' || active === 'delegate');
  const assigned = assignments(selection, choices);
  const policyChanged =
    !!selection &&
    (selection.flow.reviewPolicy !== flow.reviewPolicy ||
      (active === 'submit' &&
        selection.templateId &&
        routeFor(selection).reviewPolicy !== templateOf(flow, selection.templateId)?.reviewPolicy));
  const staleMessage = policyChanged ? l.reviewPolicyChanged : l.cancelEditWarning;
  const stale =
    !!selection &&
    (policyChanged || !sameDecision(selection.flow, flow, selection.action) || !may(state, selection.action));
  const blocked = !online || sending || state.syncing;
  const pending = !!design || !!note || !!unconfirmed || sending || choices.size > 0;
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
      if (command.action === 'submit') setSavedId(undefined);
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
  const requiresReason = active === 'requestChanges' || active === 'delegate';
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
      {design && (
        <RouteBuilderDialog
          flow={flow}
          draft={design}
          change={setDesign}
          api={api}
          labels={l}
          open={open}
          close={close}
          disabled={blocked || !current}
          saved={(id) => {
            setSavedId(id);
            setDesign(undefined);
          }}
        />
      )}
      <ReviewDialog
        open={open && !design}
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
              {savedTemplate && !active && (
                <Typography variant="body2" color="success.main" role="status">
                  {l.completed}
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
                  <Typography component="h3" variant="subtitle1" sx={{ fontWeight: 600 }}>
                    {actions[active][0]}
                  </Typography>
                  {(!picking || active !== 'submit') && <Typography variant="body2">{actions[active][1]}</Typography>}
                  {stale && result !== 'conflict' && <Typography role="alert">{staleMessage}</Typography>}
                  {picking && !stale && (
                    <AssignmentForm
                      api={api}
                      form={selection}
                      labels={l}
                      choices={choices}
                      disabled={sending}
                      choose={choose}
                      changeTemplate={(templateId) => {
                        choose(new Map());
                        setResult(undefined);
                        select({ ...selection, templateId });
                      }}
                    />
                  )}
                  <TextField
                    autoFocus={!picking}
                    required={requiresReason}
                    multiline
                    minRows={2}
                    maxRows={6}
                    label={active === 'delegate' ? l.delegateReason : requiresReason ? l.changesReason : l.approvalNote}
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
                          select({
                            flow,
                            action,
                            ...((action === 'submit' || action === 'delegate') &&
                              flow.templateId && {
                                templateId: action === 'submit' && savedTemplate ? savedTemplate.id : flow.templateId,
                              }),
                            ...(action === 'delegate' && voting && { stage: voting }),
                          });
                        }}
                      >
                        {actions[action][0]}
                      </Button>
                    ))}
                  {flow.designer && api.supportsDesigner && (
                    <Button
                      variant="outlined"
                      disabled={blocked || !current || flow.designer.full || (flow.templates?.length ?? 0) >= 16}
                      onClick={() => {
                        if (!flow.designer) return;
                        setResult(undefined);
                        setSavedId(undefined);
                        setDesign({ version: flow.designer.version, value: newRoute(flow.designer) });
                      }}
                    >
                      {flow.designer.full || (flow.templates?.length ?? 0) >= 16 ? l.catalogueFull : l.createRoute}
                    </Button>
                  )}
                </Stack>
              )}
              {previewLabel && !picking && (
                <Typography variant="subtitle2" sx={{ overflowWrap: 'anywhere' }} dir="auto">
                  {previewLabel}
                </Typography>
              )}
              {previewBranch && !picking && (
                <Typography variant="body2" color="text.secondary">
                  {branchSummary(previewBranch, l)}
                </Typography>
              )}
              {previewStages && !picking && (
                <ReviewStages
                  stages={previewStages}
                  labels={l}
                  change={
                    !selection && may(state, 'reassign')
                      ? (stage, replacing) => {
                          setResult(undefined);
                          select({
                            flow,
                            action: 'reassign',
                            stage,
                            replacing,
                            ...(flow.templateId && { templateId: flow.templateId }),
                          });
                        }
                      : undefined
                  }
                  disabled={blocked || !current}
                />
              )}
              {!active &&
                (flow.version > 0 || (flow.reviewTools?.overview && api.supportsOverview)) &&
                flow.reviewTools?.analytics &&
                api.supportsAnalytics &&
                current &&
                key && (
                  <AnalyticsPanel
                    api={api}
                    onDocument={!pending ? onDocument : undefined}
                    labels={l}
                    snapshot={key}
                    overview={!!flow.reviewTools.overview && api.supportsOverview}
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
                      <bdi>{event.author}</bdi> · {actions[event.action][2]}
                      {event.action === 'delegate' && (
                        <>
                          {' '}
                          → <bdi>{event.reviewerId}</bdi> ·{' '}
                          <bdi>{event.stages?.find((s) => s.id === event.stageId)?.label}</bdi>
                        </>
                      )}{' '}
                      · {l.version(event.revision)}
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
                        {event.templateLabel && (
                          <Typography variant="body2" dir="auto" sx={{ overflowWrap: 'anywhere' }}>
                            {event.templateLabel}
                          </Typography>
                        )}
                        {event.branch && <Typography variant="body2">{branchSummary(event.branch, l)}</Typography>}
                        <ReviewStages stages={event.stages} labels={l} history />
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
