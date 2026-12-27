'use client';

import { useState } from 'react';
import { Box, Button, Stack, TextField, Typography, ToggleButton, ToggleButtonGroup } from '@mui/material';
import { validCondition, type ResearchReviewBranch, type ResearchReviewCondition } from './review-branch.js';
import type { DesignLabels } from './route-design.js';
import { countPaths } from './route-path.js';
import type { ResearchRouteStage } from './workflow.js';

export function BranchControl({
  branch,
  alternate,
  select,
  change,
  labels: l,
  level,
  compact,
  disabled,
  primary,
}: {
  branch: ResearchReviewBranch;
  alternate: boolean;
  select: (alternate: boolean) => void;
  change: (next?: ResearchReviewBranch) => void;
  level: number;
  compact: boolean;
  labels: DesignLabels;
  primary: readonly ResearchRouteStage[];
  disabled: boolean;
}) {
  const [confirm, ask] = useState(false);
  const [expanded, expand] = useState(false);
  const full = !compact || expanded;
  const prefix = l.conditionLevel(level);
  const update = (when: ResearchReviewCondition) => change({ ...branch, when });
  return (
    <Stack spacing={1} role="group" aria-label={prefix} sx={{ bgcolor: 'action.hover', borderRadius: 1, p: 1.25 }}>
      {compact && (
        <Button
          size="small"
          color="inherit"
          aria-expanded={expanded}
          disabled={disabled}
          onClick={() => {
            expand(!expanded);
            ask(false);
          }}
          sx={{ justifyContent: 'space-between', flexWrap: 'wrap', textTransform: 'none' }}
        >
          <span>
            {prefix} · {l[branch.when.metric]} ≥ {branch.when.atLeast || '—'}
          </span>
          <span>
            {l.editCondition} {expanded ? '−' : '+'}
          </span>
        </Button>
      )}
      {full && (
        <Box sx={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1.8fr) minmax(72px,1fr)', gap: 1 }}>
          <TextField
            size="small"
            label={l.metric}
            select
            disabled={disabled}
            value={branch.when.metric}
            slotProps={{ select: { native: true }, inputLabel: { shrink: true } }}
            onChange={(e) => update({ ...branch.when, metric: e.target.value as ResearchReviewCondition['metric'] })}
          >
            {(['formulaCount', 'tableCount', 'sourceLength'] as const).map((key) => (
              <option key={key} value={key}>
                {l[key]}
              </option>
            ))}
          </TextField>
          <TextField
            size="small"
            type="number"
            label={l.atLeast}
            disabled={disabled}
            value={Number.isFinite(branch.when.atLeast) ? branch.when.atLeast : ''}
            error={!validCondition(branch.when)}
            slotProps={{ htmlInput: { min: 1, step: 1, max: 2147483647 }, inputLabel: { shrink: true } }}
            onChange={(e) => update({ ...branch.when, atLeast: e.target.value === '' ? NaN : Number(e.target.value) })}
          />
        </Box>
      )}
      {level === 1 && !compact && (
        <Typography variant="caption" color="text.secondary">
          {l.branchHint}
        </Typography>
      )}
      <ToggleButtonGroup
        exclusive
        fullWidth
        size="small"
        disabled={disabled}
        aria-label={l.paths}
        value={alternate ? 'otherwise' : 'primary'}
        onChange={(_, next) => {
          if (next) select(next === 'otherwise');
        }}
        sx={{
          '& .MuiToggleButton-root': {
            minWidth: 0,
            textTransform: 'none',
            lineHeight: 1.3,
            flexDirection: 'column',
            gap: 0.5,
            minHeight: 48,
          },
          '& .Mui-selected': { color: 'primary.main', boxShadow: 'inset 0 -2px currentColor' },
        }}
      >
        {(['primary', 'otherwise'] as const).map((key) => {
          const stages = key === 'primary' ? primary : branch.otherwise;
          const child = key === 'primary' ? branch.matchedBranch : branch.otherwiseBranch;
          const path = child
            ? l[child.when.metric] + ' ≥ ' + (child.when.atLeast || '—')
            : stages.map((s) => s.label.trim() || l.newStage).join(' → ');
          const name = l[key] + ' (' + (child ? l.pathCount(countPaths(child)) : stages.length) + ')';
          return (
            <ToggleButton key={key} value={key} aria-label={name} title={path}>
              <b>{name}</b>
              <Typography component="span" noWrap variant="caption" dir="auto" sx={{ maxWidth: '100%' }}>
                {path}
              </Typography>
            </ToggleButton>
          );
        })}
      </ToggleButtonGroup>
      {full &&
        (confirm ? (
          <Stack direction="row" useFlexGap sx={{ flexWrap: 'wrap', alignItems: 'center', gap: 0.5 }}>
            <Typography variant="body2">
              {branch.matchedBranch || branch.otherwiseBranch ? l.nestedRemoval : l.confirmRemoval}
            </Typography>
            <Button size="small" disabled={disabled} onClick={() => ask(false)}>
              {l.keepBoth}
            </Button>
            <Button
              size="small"
              color="error"
              disabled={disabled}
              onClick={() => {
                change();
                ask(false);
              }}
            >
              {l.removeCondition}
            </Button>
          </Stack>
        ) : (
          <Button
            size="small"
            color="inherit"
            sx={{ alignSelf: 'start' }}
            disabled={disabled}
            onClick={() => ask(true)}
          >
            {l.removeCondition}
          </Button>
        ))}
    </Stack>
  );
}
