'use client';

import { useId, useRef, useState } from 'react';
import { BranchControl } from './branch-control.js';
import { routePath } from './route-path.js';
import { maxDepth } from './review-branch.js';
import { Autocomplete, Box, Button, ButtonBase, Stack, TextField, Typography } from '@mui/material';
import { designError, designLabels, newStage, seatCount, unfinishedPath, type DesignLabels } from './route-design.js';
import { RouteTiming } from './route-timing.js';
import type { ResearchRouteDefinition, ResearchRouteDesigner, ResearchRouteStage } from './workflow.js';

export interface ResearchRouteBuilderProps {
  value: ResearchRouteDefinition;
  designer: ResearchRouteDesigner;
  onChange: (route: ResearchRouteDefinition) => void;
  existing?: readonly string[];
  labels?: Partial<DesignLabels>;
  disabled?: boolean;
  branching?: boolean;
  nestedBranching?: boolean;
}

/** Ordered stages, parallel review inside each stage. Stage IDs survive edits and moves. */
export function ResearchRouteBuilder({
  value,
  designer,
  onChange: commit,
  existing = [],
  labels,
  disabled = false,
  branching = true,
  nestedBranching = branching,
}: ResearchRouteBuilderProps) {
  const l = { ...designLabels, ...labels };
  const [selected, select] = useState(value.stages[0]?.id);
  const [choices, choose] = useState<boolean[]>([]);
  const { levels, stages, edit, update } = routePath(value, choices);
  const path = levels.map((level) => level.alternate);
  // A late input event must not alter a save whose acknowledgement is pending.
  const onChange = (next: ResearchRouteDefinition) => {
    if (!disabled) commit(next);
  };
  const parent = useId();
  const drag = useRef<string | null>(null);
  const buttons = useRef(new Map<string, HTMLButtonElement>());
  const name = useRef<HTMLInputElement>(null);
  const updateStages = (next: readonly ResearchRouteStage[]) => onChange(edit(next));
  const index = Math.max(
    0,
    stages.findIndex((s) => s.id === selected)
  );
  const stage = stages[index];
  const size = stage?.reviewers ?? 1;
  const count = seatCount({ ...value, stages });
  const problem = designError(value, designer, existing, l);
  const otherProblem =
    value.branch &&
    problem &&
    problem !== l.invalidCondition &&
    !designError({ id: value.id, label: value.label, stages }, designer, existing, l);
  const unfinished = otherProblem ? unfinishedPath(value, designer) : undefined;
  const patch = (next: ResearchRouteStage) => updateStages(stages.map((s) => (s.id === next.id ? next : s)));
  const focus = (id: string) => {
    select(id);
    requestAnimationFrame(() => buttons.current.get(id)?.focus());
  };
  function move(id: string, to: number) {
    const from = stages.findIndex((s) => s.id === id);
    if (disabled || to < 0 || to >= stages.length || from < 0 || from === to) return;
    const order = [...stages];
    order.splice(to, 0, ...order.splice(from, 1));
    updateStages(order);
    focus(id);
  }
  function add() {
    const next = newStage(designer);
    updateStages([...stages, next]);
    select(next.id);
    requestAnimationFrame(() => name.current?.focus());
  }
  function remove() {
    const remaining = stages.filter((s) => s !== stage);
    if (!remaining.length) return;
    updateStages(remaining);
    focus(remaining[Math.min(remaining.length - 1, index)]!.id);
  }
  const duplicate = (label: string, pool: readonly string[]) =>
    !!label.trim() && pool.some((n) => n.trim().toLowerCase() === label.trim().toLowerCase());
  const nameError = duplicate(value.label, existing);
  const sameStage =
    !!stage &&
    duplicate(
      stage.label,
      stages.filter((s) => s !== stage).map((s) => s.label)
    );
  const numberOptions = (n: number) =>
    Array.from({ length: n }, (_, i) => (
      <option key={i} value={i + 1}>
        {i + 1}
      </option>
    ));
  return (
    <Stack
      component="fieldset"
      disabled={disabled}
      spacing={2}
      sx={{ border: 0, p: 0, m: 0, minWidth: 0, overflowWrap: 'anywhere' }}
    >
      <TextField
        autoFocus
        size="small"
        label={l.nameRoute}
        disabled={disabled}
        value={value.label}
        fullWidth
        onChange={(event) => onChange({ ...value, label: event.target.value })}
        slotProps={{ htmlInput: { maxLength: 128 } }}
        error={nameError}
        helperText={nameError ? l.invalidName : undefined}
      />
      {(branching || value.branch) && (
        <Stack spacing={1}>
          {levels.map(({ branch, primary, alternate }, i) => (
            <BranchControl
              key={path.slice(0, i).join('/') + ':' + i}
              level={i + 1}
              compact={i < levels.length - 1}
              branch={branch}
              primary={primary}
              alternate={alternate}
              labels={l}
              disabled={disabled}
              select={(other) => choose([...path.slice(0, i), other])}
              change={(next) => {
                if (!next) choose(path.slice(0, i));
                onChange(update(i, next));
              }}
            />
          ))}
          {(!levels.length || (nestedBranching && levels.length < maxDepth)) && (
            <Button
              size="small"
              disabled={disabled}
              sx={{ alignSelf: 'start' }}
              onClick={() => {
                const metric = (['formulaCount', 'tableCount', 'sourceLength'] as const).find((key) =>
                  levels.every((item) => item.branch.when.metric !== key)
                )!;
                choose(path);
                onChange(update(levels.length, { when: { metric, atLeast: 1 }, otherwise: [newStage(designer)] }));
              }}
            >
              + {levels.length ? l.splitPath : l.addBranch}
            </Button>
          )}
        </Stack>
      )}
      <Box
        sx={{
          display: 'grid',
          gridTemplateColumns: { xs: 'minmax(0,1fr)', sm: 'minmax(160px,0.86fr) minmax(0,1.25fr)' },
          gap: 2,
        }}
      >
        <Stack spacing={1} sx={{ minWidth: 0 }}>
          <Stack
            component="ol"
            spacing={1}
            sx={{ listStyle: 'none', m: 0, p: 0.25, maxHeight: { xs: 220, sm: 440 }, overflowY: 'auto' }}
          >
            {stages.map((s, i) => {
              const active = s === stage;
              const seats = s.reviewers ?? 1;
              return (
                <Box
                  component="li"
                  key={s.id}
                  sx={{
                    position: 'relative',
                    '&:not(:last-child)::after': {
                      content: '""',
                      position: 'absolute',
                      insetInlineStart: 22,
                      top: '100%',
                      height: 8,
                      borderInlineStart: 1,
                      borderColor: 'divider',
                    },
                  }}
                >
                  <ButtonBase
                    component="button"
                    type="button"
                    disabled={disabled}
                    aria-pressed={active}
                    aria-controls={parent}
                    aria-keyshortcuts="Alt+ArrowUp Alt+ArrowDown"
                    ref={(node: HTMLButtonElement | null) => {
                      if (node) buttons.current.set(s.id, node);
                      else buttons.current.delete(s.id);
                    }}
                    onClick={() => select(s.id)}
                    draggable={!disabled}
                    onDragStart={(event) => {
                      drag.current = s.id;
                      event.dataTransfer.effectAllowed = 'move';
                      event.dataTransfer.setData('text/plain', s.id);
                    }}
                    onDragEnd={() => {
                      drag.current = null;
                    }}
                    onDragOver={(event) => {
                      if (drag.current) event.preventDefault();
                    }}
                    onDrop={(event) => {
                      event.preventDefault();
                      if (drag.current) move(drag.current, i);
                      drag.current = null;
                    }}
                    onKeyDown={(event) => {
                      if (event.altKey && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
                        event.preventDefault();
                        move(s.id, i + (event.key === 'ArrowUp' ? -1 : 1));
                      }
                    }}
                    sx={{
                      border: 1,
                      borderColor: active ? 'primary.main' : 'divider',
                      borderRadius: 1.5,
                      p: 1.25,
                      bgcolor: active ? 'action.selected' : 'action.hover',
                      textAlign: 'start',
                      width: '100%',
                      gap: 1.25,
                      justifyContent: 'start',
                      '&:hover': { bgcolor: 'action.hover' },
                      '&:focus-visible': { outline: '2px solid', outlineColor: 'primary.main', outlineOffset: 1 },
                    }}
                  >
                    <Box
                      component="span"
                      sx={{
                        width: 24,
                        height: 24,
                        flexShrink: 0,
                        display: 'grid',
                        placeItems: 'center',
                        borderRadius: '50%',
                        typography: 'caption',
                        bgcolor: active ? 'primary.main' : 'action.selected',
                        color: active ? 'primary.contrastText' : 'text.primary',
                      }}
                    >
                      {i + 1}
                    </Box>
                    <Box component="span" sx={{ minWidth: 0 }}>
                      <Typography
                        component="span"
                        variant="body2"
                        sx={{ display: 'block', fontWeight: 600 }}
                        dir="auto"
                      >
                        {s.label || l.newStage}
                      </Typography>
                      <Typography component="span" variant="caption" color="text.secondary">
                        {seats === 1 ? l.reviewByOne : l.rule(s.quorum ?? seats, seats)}
                      </Typography>
                      <Typography component="span" variant="caption" sx={{ display: 'block', color: 'text.secondary' }}>
                        {s.roles.join(' · ')}
                        {s.dueInMs && s.dueInMs > 0 && Number.isSafeInteger(s.dueInMs)
                          ? ' · ' + l.duration(s.dueInMs)
                          : null}
                      </Typography>
                    </Box>
                  </ButtonBase>
                </Box>
              );
            })}
          </Stack>
          <Button
            variant="outlined"
            size="small"
            onClick={add}
            disabled={disabled || stages.length >= 8 || count >= 16}
          >
            {l.addStage}
          </Button>
          <Typography variant="caption" color="text.secondary" aria-live="polite">
            {l.totalSeats(count)}
          </Typography>
        </Stack>
        {stage && (
          <Stack id={parent} key={stage.id} spacing={1.75} sx={{ minWidth: 0 }}>
            <Stack direction="row" sx={{ alignItems: 'center', gap: 0.5, flexWrap: 'wrap' }}>
              <Typography variant="subtitle2" role="status" sx={{ flex: 1 }}>
                {l.stageNumber(index + 1)}
              </Typography>
              <Button
                size="small"
                variant="outlined"
                sx={{ minWidth: 36 }}
                aria-label={l.earlier}
                disabled={disabled || index === 0}
                onClick={() => move(stage.id, index - 1)}
              >
                ↑
              </Button>
              <Button
                size="small"
                variant="outlined"
                sx={{ minWidth: 36 }}
                aria-label={l.later}
                disabled={disabled || index + 1 === stages.length}
                onClick={() => move(stage.id, index + 1)}
              >
                ↓
              </Button>
            </Stack>
            <TextField
              size="small"
              label={l.nameStage}
              disabled={disabled}
              slotProps={{ htmlInput: { maxLength: 128 } }}
              value={stage.label}
              inputRef={name}
              error={sameStage}
              helperText={sameStage ? l.invalidName : undefined}
              onChange={(event) => patch({ ...stage, label: event.target.value })}
            />
            <Autocomplete
              multiple
              disablePortal
              disabled={disabled}
              size="small"
              options={designer.reviewerRoles}
              value={[...stage.roles]}
              onChange={(_, roles) => patch({ ...stage, roles })}
              renderInput={(params) => (
                <TextField {...params} label={l.stageRoles} helperText={l.stageRolesHint} error={!stage.roles.length} />
              )}
            />
            <Box sx={{ display: 'grid', gridTemplateColumns: 'repeat(2,minmax(0,1fr))', gap: 1 }}>
              <TextField
                size="small"
                select
                label={l.groupSize}
                disabled={disabled}
                value={size}
                slotProps={{ select: { native: true }, inputLabel: { shrink: true } }}
                onChange={(event) => {
                  const reviewers = Number(event.target.value);
                  patch({
                    ...stage,
                    reviewers,
                    quorum: (stage.quorum ?? size) === size ? reviewers : Math.min(reviewers, stage.quorum ?? size),
                  });
                }}
              >
                {numberOptions(Math.min(8, 16 - count + size))}
              </TextField>
              <TextField
                size="small"
                select
                label={l.requiredVotes}
                value={stage.quorum ?? size}
                disabled={disabled || size === 1}
                slotProps={{ select: { native: true }, inputLabel: { shrink: true } }}
                onChange={(event) => patch({ ...stage, quorum: Number(event.target.value) })}
              >
                {numberOptions(size)}
              </TextField>
            </Box>
            <RouteTiming stage={stage} designer={designer} labels={l} update={patch} />
            {stages.length > 1 && (
              <Button color="error" sx={{ alignSelf: 'start' }} size="small" onClick={remove}>
                {l.removeStage}
              </Button>
            )}
          </Stack>
        )}
      </Box>
      {problem && (problem !== l.invalidName || (!!value.label.trim() && stages.every((s) => s.label.trim()))) && (
        <Typography role="alert" variant="body2" color="error">
          {otherProblem ? l.invalidAlternate : problem}
        </Typography>
      )}
      {unfinished && (
        <Button
          size="small"
          disabled={disabled}
          sx={{ alignSelf: 'start' }}
          onClick={() => {
            const target = routePath(value, unfinished).stages;
            choose(unfinished);
            select((target.find((s) => !s.label.trim()) ?? target[0])?.id);
            requestAnimationFrame(() => name.current?.focus());
          }}
        >
          {l.showUnfinished}
        </Button>
      )}
      <Typography variant="caption" color="text.secondary">
        {l.designNote}
      </Typography>
    </Stack>
  );
}
