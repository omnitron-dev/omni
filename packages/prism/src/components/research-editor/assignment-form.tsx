'use client';

import { useLayoutEffect, useRef, useState } from 'react';
import { Box, Button, Stack, TextField, Typography } from '@mui/material';
import { branchSummary, type branchLabels } from './review-branch.js';
import { ReviewerPicker, StageTiming, stageLabels } from './review-stages.js';
import { slotsOf, templateOf, threshold } from './review-route.js';
import type {
  ResearchReviewStage,
  ResearchReviewerAssignment,
  ResearchWorkflow,
  ResearchWorkflowAction,
  ResearchWorkflowState,
} from './workflow.js';

export interface DecisionForm {
  readonly flow: ResearchWorkflowState;
  readonly action: ResearchWorkflowAction;
  readonly stage?: ResearchReviewStage;
  readonly replacing?: string;
  readonly templateId?: string;
}
type Choices = ReadonlyMap<string, string>;
export const assignmentLabels = {
  autoAssign: 'Auto-assign reviewers',
  replaceReviewers: 'Replace current selections',
  assigning: 'Finding available reviewers…',
  autoAssigned: 'Reviewers selected by workload. Check the names before confirming.',
  noTeam: 'No complete team is available. Choose reviewers manually or change the route.',
  autoFailed: 'Could not confirm availability. Try again or select reviewers manually.',
  autoConflict: 'The review changed. Open it again before choosing reviewers.',
};
const slotKey = (stage: ResearchReviewStage, index: number) => stage.id + '/' + index;
export function routeFor(selection: DecisionForm) {
  return templateOf(selection.flow, selection.templateId) ?? selection.flow;
}
export function assignments(form: DecisionForm | undefined, choices: Choices): ResearchReviewerAssignment | undefined {
  if (!form) return undefined;
  const { action, stage, templateId, replacing } = form;
  if (action === 'submit') {
    const stages = routeFor(form).stages;
    if (!stages) return undefined;
    const reviewerIds = stages.flatMap((s) => slotsOf(s).map((_, i) => choices.get(slotKey(s, i)) ?? ''));
    if (reviewerIds.every(Boolean) && new Set(reviewerIds).size === reviewerIds.length)
      return { reviewerIds, ...(templateId && { templateId }) };
  }
  if (action === 'delegate' && stage) {
    const reviewerId = choices.get(slotKey(stage, 0));
    return reviewerId ? { stageId: stage.id, reviewerId } : undefined;
  }
  if (action === 'reassign' && stage && replacing) {
    const reviewerId = choices.get(slotKey(stage, 0));
    if (reviewerId) return { stageId: stage.id, reviewerId, ...(stage.reviewers && { previousReviewerId: replacing }) };
  }
  return undefined;
}

export function AssignmentForm({
  form,
  api,
  labels: l,
  choices,
  changeTemplate,
  choose,
  disabled,
}: {
  form: DecisionForm;
  api: ResearchWorkflow;
  labels: typeof stageLabels & typeof assignmentLabels & typeof branchLabels & { retryDiscussion: string };
  choices: Choices;
  changeTemplate: (id: string) => void;
  choose: (value: Choices) => void;
  disabled: boolean;
}) {
  const { flow, stage, replacing, templateId } = form;
  const picking = stage ? [stage] : routeFor(form).stages;
  const assigned = stage ? flow.stages!.flatMap(slotsOf).map((s) => s.reviewerId!) : undefined;
  const templates = form.action === 'submit' ? flow.templates : undefined;
  const branch = routeFor(form).branch;
  const [progress, show] = useState<keyof typeof assignmentLabels>();
  const latest = useRef<symbol | null>(null);
  useLayoutEffect(() => {
    show(undefined);
    return () => {
      latest.current = null;
    };
  }, [form, api, disabled]);
  const loading = progress === 'assigning';
  async function assign() {
    if (!picking || loading || disabled) return;
    if (choices.size && progress !== 'replaceReviewers') {
      show('replaceReviewers');
      return;
    }
    const request = Symbol();
    latest.current = request;
    show('assigning');
    try {
      const result = await api.suggestReviewers(flow, templateId);
      if (request !== latest.current) return;
      if (!result.success) {
        show('conflict' in result ? 'autoConflict' : 'noTeam');
        return;
      }
      const keys = picking.flatMap((s) => slotsOf(s).map((_, i) => slotKey(s, i)));
      choose(new Map(keys.map((k, i) => [k, result.reviewerIds[i]!])));
      show('autoAssigned');
    } catch {
      if (request === latest.current) show('autoFailed');
    }
  }
  return (
    <>
      {templates && (
        <TextField
          select
          size="small"
          value={templateId}
          fullWidth
          disabled={disabled}
          slotProps={{ select: { native: true }, inputLabel: { shrink: true } }}
          label={l.templatePicker}
          onChange={(e) => changeTemplate(e.target.value)}
          helperText={templates.length > 1 ? l.switchTemplate : undefined}
        >
          {templates.map((t) => (
            <option value={t.id} key={t.id}>
              {t.label}
            </option>
          ))}
        </TextField>
      )}
      {branch && !stage && (
        <Typography variant="body2" role="status">
          {branchSummary(branch, l)}
        </Typography>
      )}
      {form.action === 'submit' && flow.reviewTools?.autoAssign && api.supportsAutoAssign && (
        <Stack spacing={0.5}>
          <Button variant="outlined" size="small" onClick={() => void assign()} disabled={disabled || loading}>
            {progress === 'replaceReviewers' ? l.replaceReviewers : l.autoAssign}
          </Button>
          {progress && progress !== 'replaceReviewers' && (
            <Typography variant="body2" role="status">
              {l[progress]}
            </Typography>
          )}
        </Stack>
      )}
      {form.action !== 'delegate' && (
        <Typography variant="body2" color="text.secondary">
          {replacing ? l.replacingReviewer(replacing) : l.reviewerPlan}
        </Typography>
      )}
      {stage && <StageTiming stage={stage} labels={l} />}
      {picking?.map((s, stageIndex) => {
        const group = !stage && s.reviewers;
        return (
          <Stack
            key={(templateId ?? '') + '/' + s.id}
            spacing={1.5}
            role="group"
            aria-label={s.label}
            sx={{ minWidth: 0, overflowWrap: 'anywhere' }}
          >
            {!stage && (group || s.dueInMs) && (
              <Box>
                <Typography variant="subtitle2" dir="auto">
                  {s.label}
                </Typography>
                {group && (
                  <Typography variant="body2" color="text.secondary">
                    {l.quorumRule(threshold(s), group.length)}
                  </Typography>
                )}
                <StageTiming stage={s} labels={l} />
              </Box>
            )}
            {(group || [s]).map((_, i) => {
              const key = slotKey(s, i);
              return (
                <ReviewerPicker
                  key={key}
                  stage={s}
                  api={api}
                  {...(form.action === 'delegate' && { purpose: 'delegate' as const })}
                  labels={l}
                  {...(templateId && { templateId })}
                  {...(group && { slotIndex: i })}
                  disabled={disabled}
                  autoFocus={!templates && stageIndex === 0 && i === 0}
                  value={choices.get(key) ?? null}
                  exclude={assigned ?? [...choices].flatMap(([k, user]) => (k === key ? [] : [user]))}
                  onPick={(user) => {
                    latest.current = null;
                    show(undefined);
                    const next = new Map(choices);
                    if (user) next.set(key, user);
                    else next.delete(key);
                    choose(next);
                  }}
                />
              );
            })}
          </Stack>
        );
      })}
    </>
  );
}
