'use client';

import { useEffect, useRef, useState } from 'react';
import { Autocomplete, Box, Button, Chip, Stack, TextField, Typography } from '@mui/material';
import type { ResearchReviewStage, ResearchWorkflow } from './workflow.js';

export const stageLabels = {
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
  reviewerPlan: 'Choose a different reviewer for each stage. Reviews run in this order.',
  assignmentDetails: 'Reviewers at this decision',
  assignmentChange: 'Change reviewer',
  eventReassigned: 'Changed reviewer',
  assignmentNote: 'Only the selected assignment will change. Completed reviews stay in place.',
  reviewPolicyChanged: 'Review rules changed. Close this action and check the stages before selecting reviewers again.',
  stageHandoff: 'Approval sends this revision to the next reviewer.',
  assignmentConflict:
    'These assignments could not be confirmed. Check the current stage and select eligible reviewers again.',
};

type Labels = typeof stageLabels & { retryDiscussion: string };

/** A snapshot of the route is part of the decision, independent of today's directory. */
export function ReviewStages({
  stages,
  labels: l,
  change,
  disabled,
}: {
  stages: readonly ResearchReviewStage[];
  labels: Labels;
  change?: (stage: ResearchReviewStage) => void;
  disabled?: boolean;
}) {
  return (
    <Box component="ol" aria-label={l.reviewStages} sx={{ m: 0, p: 0, listStyle: 'none' }}>
      {stages.map((stage, i) => {
        const current = stage.status === 'current';
        const done = stage.status === 'approved';
        const caption = {
          current: l.currentReview,
          approved: l.stageApproved,
          changesRequested: l.stageChanges,
          pending: l.reviewerPending,
        }[stage.status];
        return (
          <Box
            component="li"
            key={stage.id}
            aria-current={current ? 'step' : undefined}
            sx={{
              display: 'flex',
              alignItems: 'center',
              flexWrap: 'wrap',
              gap: 1,
              px: 1,
              py: 0.75,
              borderRadius: 1,
              bgcolor: current ? 'action.selected' : undefined,
            }}
          >
            <Box
              component="span"
              aria-hidden
              sx={{
                textAlign: 'center',
                minWidth: 24,
                lineHeight: '24px',
                borderRadius: '50%',
                typography: 'caption',
                color: current ? 'primary.contrastText' : 'text.secondary',
                bgcolor: current ? 'primary.main' : 'action.hover',
              }}
            >
              {i + 1}
            </Box>
            <Box sx={{ flex: '1 1 9rem', minWidth: 0, overflowWrap: 'anywhere' }}>
              <Typography variant="subtitle2" dir="auto">
                {stage.label}
              </Typography>
              <Typography variant="body2" color="text.secondary">
                <bdi>{stage.reviewerId ?? l.unassigned}</bdi>
              </Typography>
            </Box>
            <Chip
              size="small"
              label={caption}
              variant={current ? 'filled' : 'outlined'}
              color={
                done ? 'success' : current ? 'primary' : stage.status === 'changesRequested' ? 'warning' : 'default'
              }
              sx={{ maxWidth: '100%', height: 'auto', '& .MuiChip-label': { whiteSpace: 'normal', py: 0.25 } }}
            />
            {change && !done && (
              <Button
                size="small"
                aria-label={l.changeReviewer(stage.label)}
                disabled={disabled}
                onClick={() => change(stage)}
              >
                {l.reassign}
              </Button>
            )}
          </Box>
        );
      })}
    </Box>
  );
}

type Match = { query: string; options: string[]; error?: boolean };
export function ReviewerPicker({
  api,
  stage,
  labels: l,
  value,
  onPick,
  exclude,
  disabled,
  autoFocus,
}: {
  api: Pick<ResearchWorkflow, 'reviewers'>;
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
        void api.reviewers(stage.id, query).then(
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
  }, [api, stage.id, query, open, disabled, retry]);
  const result = match?.query === query ? match : undefined;
  const message = query.length > 256 ? l.searchTooLong : result?.error ? l.reviewerError : undefined;
  const options = (result?.options ?? []).filter((id) => !exclude.includes(id));
  return (
    <Stack spacing={0.5}>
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
            label={l.reviewerLabel(stage.label)}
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
