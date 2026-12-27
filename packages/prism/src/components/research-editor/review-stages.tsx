'use client';

import { useEffect, useRef, useState } from 'react';
import { Autocomplete, Box, Button, Chip, LinearProgress, Stack, TextField, Typography } from '@mui/material';
import type { ResearchReviewStage, ResearchWorkflow } from './workflow.js';

import { approvals, threshold, slotsOf } from './review-route.js';

export const stageLabels = {
  templatePicker: 'Review template',
  switchTemplate: 'Switching templates clears selections.',
  reviewGroup: (stage: string, index: number, total: number) => stage + ' · ' + index + ' of ' + total,
  quorumRule: (count: number, size: number) =>
    count === size ? 'All ' + size + ' approvals required' : count + ' of ' + size + ' approvals required',
  votes: (count: number, needed: number) => count + ' of ' + needed + ' approvals',
  votesRemaining: (n: number) =>
    n === 1 ? 'One more approval completes this stage.' : n + ' more approvals needed to complete this stage.',
  noVoteNeeded: 'No vote required',
  closedVote: 'No decision',
  changeSeat: (label: string, name: string) => 'Reassign ' + name + ' in ' + label,
  dueAfter: (duration: string) => 'Due ' + duration + ' after the stage opens',
  reminderLead: (duration: string) => 'Reminder ' + duration + ' before the deadline',
  dueAt: (date: string) => 'Due ' + date,
  overdue: (date: string) => 'Overdue · ' + date,
  reminderAt: (date: string) => 'Reminder scheduled for ' + date,
  escalateAfter: (delay: string) => (delay ? 'Escalate ' + delay + ' after the deadline' : 'Escalate at the deadline'),
  escalationAt: (date: string) => 'Escalation scheduled for ' + date,
  escalationDue: 'Escalation due',
  duration: (ms: number) => {
    const units: [number, string][] = [
      [86400000, 'day'],
      [3600000, 'hour'],
      [60000, 'minute'],
      [1000, 'second'],
      [1, 'millisecond'],
    ];
    const parts: string[] = [];
    for (const [step, unit] of units) {
      const n = Math.floor(ms / step);
      if (n) parts.push(n + ' ' + unit + (n === 1 ? '' : 's'));
      ms %= step;
    }
    return parts.join(' ');
  },
  reviewStages: 'Review stages',
  stageCount: (step: number, total: number) => 'Stage ' + step + ' of ' + total,
  reviewerLabel: (label: string) => 'Reviewer for ' + label,
  currentReview: 'In review',
  reviewerPending: 'Waiting',
  stageApproved: 'Approved',
  stageChanges: 'Changes requested',
  unassigned: 'Unassigned',
  reassign: 'Reassign',
  changeReviewer: (label: string) => 'Reassign ' + label,
  replacingReviewer: (user: string) => 'Replacing ' + user,
  reviewerPlaceholder: 'Find a reviewer',
  reviewerLoading: 'Finding reviewers…',
  reviewerEmpty: 'No eligible reviewers found',
  reviewerError: 'Could not load reviewers.',
  searchTooLong: 'Enter up to 256 characters.',
  reviewerPlan: 'Choose each person once. Submission locks the text.',
  assignmentDetails: 'Reviewers at this decision',
  assignmentChange: 'Change reviewer',
  eventReassigned: 'Changed reviewer',
  assignmentNote: 'Only the selected assignment will change. Completed reviews stay in place.',
  reviewPolicyChanged: 'Review rules changed. Close this action and check the stages before selecting reviewers again.',
  stageHandoff: 'Approval sends this revision to the next review stage.',
  assignmentConflict:
    'These assignments could not be confirmed. Check the current stage and select eligible reviewers again.',
};

type Labels = typeof stageLabels & { retryDiscussion: string };

export function StageTiming({
  stage,
  labels: l,
  history = false,
}: {
  stage: ResearchReviewStage;
  labels: typeof stageLabels;
  history?: boolean;
}) {
  const { dueAt, remindAt, dueInMs, remindBeforeMs, escalateAt, escalateAfterMs } = stage;
  const active = stage.status === 'current' && !history;
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!active || !dueAt) return undefined;
    let timer: ReturnType<typeof setTimeout>;
    const next = () => {
      const instant = Date.now();
      setNow(instant);
      const target = [remindAt, dueAt, escalateAt].find((t) => t !== undefined && t > instant);
      if (target !== undefined) timer = setTimeout(next, Math.min(2147483647, target - instant));
    };
    next();
    return () => clearTimeout(timer);
  }, [active, dueAt, remindAt, escalateAt]);
  if (!dueInMs) return null;
  const overdue = active && dueAt !== undefined && now >= dueAt;
  const date = dueAt === undefined ? undefined : new Date(dueAt);
  return (
    <Box sx={{ typography: 'caption', color: 'text.secondary', overflowWrap: 'anywhere' }}>
      {date ? (
        <Typography
          component="time"
          variant="caption"
          color={overdue ? 'error.main' : 'inherit'}
          dateTime={date.toISOString()}
        >
          {(overdue ? l.overdue : l.dueAt)(date.toLocaleString())}
        </Typography>
      ) : (
        l.dueAfter(l.duration(dueInMs))
      )}
      {active && remindAt && remindAt > now ? (
        <div>{l.reminderAt(new Date(remindAt).toLocaleString())}</div>
      ) : !date && remindBeforeMs ? (
        <div>{l.reminderLead(l.duration(remindBeforeMs))}</div>
      ) : null}
      {active && escalateAt !== undefined ? (
        <div>{now >= escalateAt ? l.escalationDue : l.escalationAt(new Date(escalateAt).toLocaleString())}</div>
      ) : !date && escalateAfterMs !== undefined ? (
        <div>{l.escalateAfter(l.duration(escalateAfterMs))}</div>
      ) : null}
    </Box>
  );
}

/** The history keeps its own snapshot, even when a template has changed. */
export function ReviewStages({
  stages,
  labels: l,
  change,
  disabled,
  history = false,
}: {
  stages: readonly ResearchReviewStage[];
  labels: Labels;
  change?: (stage: ResearchReviewStage, reviewer: string) => void;
  disabled?: boolean;
  history?: boolean;
}) {
  const status = {
    current: l.currentReview,
    approved: l.stageApproved,
    changesRequested: l.stageChanges,
    pending: l.reviewerPending,
  };
  return (
    <Box component="ol" aria-label={l.reviewStages} sx={{ m: 0, p: 0, listStyle: 'none' }}>
      {stages.map((stage, i) => {
        const current = stage.status === 'current',
          done = stage.status === 'approved',
          needed = threshold(stage),
          votes = approvals(stage);
        const members = slotsOf(stage);
        return (
          <Box
            component="li"
            key={stage.id}
            aria-current={current && !history ? 'step' : undefined}
            sx={{
              p: 1.25,
              mb: 0.75,
              borderRadius: 1.5,
              border: '1px solid',
              borderColor: current && !history ? 'primary.main' : 'divider',
              bgcolor: current && !history ? 'action.hover' : undefined,
              overflowWrap: 'anywhere',
            }}
          >
            <Stack direction="row" sx={{ alignItems: 'center', gap: 1, flexWrap: 'wrap' }}>
              <Box
                component="span"
                aria-hidden
                sx={{
                  textAlign: 'center',
                  width: 24,
                  typography: 'caption',
                  lineHeight: '24px',
                  borderRadius: '50%',
                  color: current ? 'primary.contrastText' : 'text.secondary',
                  bgcolor: current ? 'primary.main' : 'action.hover',
                }}
              >
                {i + 1}
              </Box>
              <Typography variant="subtitle2" dir="auto" sx={{ flex: '1 1 7rem', minWidth: 0 }}>
                {stage.label}
              </Typography>
              <Chip
                size="small"
                label={status[stage.status]}
                variant={current ? 'filled' : 'outlined'}
                color={
                  done ? 'success' : current ? 'primary' : stage.status === 'changesRequested' ? 'warning' : 'default'
                }
                sx={{ maxWidth: '100%', height: 'auto', '& .MuiChip-label': { whiteSpace: 'normal', py: 0.25 } }}
              />
            </Stack>
            {stage.reviewers && (
              <Stack spacing={0.5} sx={{ my: 0.75 }}>
                <Typography variant="body2">{l.votes(votes, needed)}</Typography>
                <LinearProgress
                  variant="determinate"
                  aria-label={stage.label}
                  aria-valuetext={l.votes(votes, needed)}
                  value={(100 * votes) / needed}
                  color={done ? 'success' : 'primary'}
                  sx={{ height: 5, borderRadius: 1, bgcolor: 'action.disabledBackground' }}
                />
              </Stack>
            )}
            <StageTiming stage={stage} labels={l} history={history} />
            {members.map((slot, index) => {
              const name = slot.reviewerId;
              const editable = change && name && !done && stage.status !== 'changesRequested' && slot.version === null;
              const absent = slot.status === 'pending' && (done || stage.status === 'changesRequested');
              return (
                <Stack direction="row" key={index} sx={{ mt: 0.5, gap: 0.75, alignItems: 'center', flexWrap: 'wrap' }}>
                  <Typography variant="body2" sx={{ flex: '1 1 7rem', minWidth: 0 }}>
                    <bdi>{name ?? l.unassigned}</bdi>
                  </Typography>
                  {stage.reviewers && name && (
                    <Typography variant="caption" color="text.secondary">
                      {absent ? (done ? l.noVoteNeeded : l.closedVote) : status[slot.status]}
                    </Typography>
                  )}
                  {editable && (
                    <Button
                      size="small"
                      color="inherit"
                      variant="outlined"
                      sx={{ minHeight: 34, borderColor: 'divider' }}
                      aria-label={stage.reviewers ? l.changeSeat(stage.label, name) : l.changeReviewer(stage.label)}
                      disabled={disabled}
                      onClick={() => change(stage, name)}
                    >
                      {l.reassign}
                    </Button>
                  )}
                </Stack>
              );
            })}
          </Box>
        );
      })}
    </Box>
  );
}

type Match = { query: string; options: string[]; error?: boolean };
export function ReviewerPicker({
  purpose,
  api,
  stage,
  templateId,
  slotIndex,
  labels: l,
  value,
  onPick,
  exclude,
  disabled,
  autoFocus,
}: {
  api: Pick<ResearchWorkflow, 'reviewers'>;
  purpose?: 'delegate';
  templateId?: string;
  slotIndex?: number;
  stage: ResearchReviewStage;
  labels: Labels;
  value: string | null;
  onPick: (value: string | null) => void;
  exclude: readonly string[];
  disabled: boolean;
  autoFocus: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [match, setMatch] = useState<Match>();
  const [retry, setRetry] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  // Query only while the list is open. Results from an earlier filter,
  // a closed form or a superseded revision cannot replace this result.
  useEffect(() => {
    if (!open || disabled || query.length > 256) return undefined;
    let current = true;
    const timer = setTimeout(
      () => {
        void (
          purpose
            ? api.reviewers(stage.id, query, 20, templateId, purpose)
            : templateId
              ? api.reviewers(stage.id, query, 20, templateId)
              : api.reviewers(stage.id, query)
        ).then(
          (options) => {
            if (current) setMatch({ query, options });
          },
          () => {
            if (current) setMatch({ query, options: [], error: true });
          }
        );
      },
      query ? 180 : 0
    );
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [api, stage.id, query, open, disabled, retry, templateId, purpose]);
  const result = match?.query === query ? match : undefined;
  const message = query.length > 256 ? l.searchTooLong : result?.error ? l.reviewerError : undefined;
  const options = (result?.options ?? []).filter((id) => !exclude.includes(id));
  return (
    <Stack
      spacing={0.5}
      sx={{ scrollMarginBlock: 12, minWidth: 0 }}
      onFocusCapture={(event) => event.currentTarget.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })}
    >
      <Autocomplete<string, false, false, false>
        size="small"
        autoHighlight
        fullWidth
        disabled={disabled}
        open={open && !disabled}
        onOpen={() => {
          setMatch(undefined);
          setOpen(true);
        }}
        onClose={(_, reason) => {
          setOpen(false);
          if (reason !== 'blur' || !result?.error) setQuery('');
        }}
        options={options}
        filterOptions={(rows) => rows}
        value={value}
        inputValue={value ?? query}
        onChange={(_, id) => onPick(id)}
        onInputChange={(_, next, reason) => {
          if (reason === 'input') {
            setMatch(undefined);
            setQuery(next);
            if (value && next !== value) onPick(null);
          } else if (reason === 'clear') {
            setMatch(undefined);
            setQuery('');
          }
        }}
        loading={!message && !result}
        loadingText={l.reviewerLoading}
        noOptionsText={message ?? l.reviewerEmpty}
        slotProps={{ listbox: { sx: { maxHeight: 'min(16rem,35dvh)', overflowWrap: 'anywhere' } } }}
        renderInput={(params) => (
          <TextField
            {...params}
            inputRef={input}
            autoFocus={autoFocus}
            label={l.reviewerLabel(
              slotIndex === undefined ? stage.label : l.reviewGroup(stage.label, slotIndex + 1, slotsOf(stage).length)
            )}
            placeholder={l.reviewerPlaceholder}
            error={!!message}
            helperText={message}
          />
        )}
      />
      {result?.error && (
        <Button
          sx={{ alignSelf: 'flex-start' }}
          size="small"
          disabled={disabled}
          onClick={() => {
            input.current?.focus();
            setMatch(undefined);
            setRetry((n) => n + 1);
            setOpen(true);
          }}
        >
          {l.retryDiscussion}
        </Button>
      )}
    </Stack>
  );
}
