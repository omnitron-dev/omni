'use client';

import { Box, Stack, TextField, Typography } from '@mui/material';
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
  labels: typeof stageLabels & { retryDiscussion: string };
  choices: Choices;
  changeTemplate: (id: string) => void;
  choose: (value: Choices) => void;
  disabled: boolean;
}) {
  const { flow, stage, replacing, templateId } = form;
  const picking = stage ? [stage] : routeFor(form).stages;
  const assigned = stage ? flow.stages!.flatMap(slotsOf).map((s) => s.reviewerId!) : undefined;
  const templates = form.action === 'submit' ? flow.templates : undefined;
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
