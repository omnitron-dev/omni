'use client';

import { useState } from 'react';
import { Box, Checkbox, FormControlLabel, Stack, TextField, ToggleButton, ToggleButtonGroup } from '@mui/material';
import type { DesignLabels } from './route-design.js';
import type { ResearchRouteDesigner, ResearchRouteStage } from './workflow.js';

type Props = { label: string; value: number; labels: DesignLabels; change: (next: number) => void };

function Interval({ label, value, labels: l, change }: Props) {
  const units = [
    [86400000, l.days],
    [3600000, l.hours],
    [60000, l.minutes],
    [1000, l.seconds],
    [1, l.milliseconds],
  ] as const;
  const [factor, setFactor] = useState<number>(() =>
    value === 0 ? 3600000 : (units.find(([ms]) => value % ms === 0)?.[0] ?? 1)
  );
  const quantity = value / factor;
  return (
    <Box sx={{ display: 'grid', gridTemplateColumns: 'minmax(0,1fr) minmax(96px,0.82fr)', gap: 1 }}>
      <TextField
        size="small"
        type="number"
        label={label}
        value={Number.isFinite(quantity) ? quantity : ''}
        slotProps={{
          htmlInput: { min: 1 / factor, step: 'any', max: 31536000000 / factor },
          inputLabel: { shrink: true },
        }}
        error={!Number.isSafeInteger(value) || value < 1 || value > 31536000000}
        onChange={(event) => change(event.target.value === '' ? NaN : Number(event.target.value) * factor)}
      />
      <TextField
        size="small"
        select
        value={factor}
        slotProps={{ select: { native: true, inputProps: { 'aria-label': l.unitFor(label) } } }}
        onChange={(event) => {
          const next = Number(event.target.value);
          setFactor(next);
          change(quantity * next);
        }}
      >
        {units.map(([ms, name]) => (
          <option value={ms} key={ms}>
            {name}
          </option>
        ))}
      </TextField>
    </Box>
  );
}

export function RouteTiming({
  stage: s,
  designer,
  labels: l,
  update,
}: {
  stage: ResearchRouteStage;
  designer: ResearchRouteDesigner;
  labels: DesignLabels;
  update: (v: ResearchRouteStage) => void;
}) {
  function toggle(title: string, key: 'dueInMs' | 'remindBeforeMs' | 'escalateAfterMs', initial: number) {
    return (
      <FormControlLabel
        label={title}
        slotProps={{ typography: { variant: 'body2' } }}
        control={
          <Checkbox
            size="small"
            checked={s[key] !== undefined}
            onChange={(e) => {
              if (e.target.checked) update({ ...s, [key]: initial });
              else {
                const next = { ...s };
                delete next[key];
                if (key === 'dueInMs') {
                  delete next.remindBeforeMs;
                  delete next.escalateAfterMs;
                }
                update(next);
              }
            }}
          />
        }
      />
    );
  }
  return (
    <Stack spacing={0.75}>
      {toggle(l.addDeadline, 'dueInMs', 86400000)}
      {s.dueInMs !== undefined && (
        <>
          <Interval label={l.deadline} labels={l} value={s.dueInMs} change={(dueInMs) => update({ ...s, dueInMs })} />
          {designer.scheduling &&
            toggle(l.autoRemind, 'remindBeforeMs', Math.max(1, Math.min(3600000, Math.floor(s.dueInMs / 2))))}
          {s.remindBeforeMs !== undefined && (
            <Interval
              label={l.remindLead}
              labels={l}
              value={s.remindBeforeMs}
              change={(remindBeforeMs) => update({ ...s, remindBeforeMs })}
            />
          )}
          {designer.escalations && toggle(l.autoEscalate, 'escalateAfterMs', 0)}
          {s.escalateAfterMs !== undefined && (
            <>
              <ToggleButtonGroup
                exclusive
                size="small"
                value={s.escalateAfterMs === 0 ? 'now' : 'delay'}
                aria-label={l.escalationMode}
                onChange={(_, v) => {
                  if (v) update({ ...s, escalateAfterMs: v === 'now' ? 0 : 3600000 });
                }}
                sx={{ '& .MuiToggleButton-root': { flex: 1, textTransform: 'none', lineHeight: 1.25, minHeight: 36 } }}
              >
                <ToggleButton value="now">{l.immediate}</ToggleButton>
                <ToggleButton value="delay">{l.delayed}</ToggleButton>
              </ToggleButtonGroup>
              {s.escalateAfterMs !== 0 && (
                <Interval
                  label={l.escalationDelay}
                  labels={l}
                  value={s.escalateAfterMs}
                  change={(escalateAfterMs) => update({ ...s, escalateAfterMs: escalateAfterMs || NaN })}
                />
              )}
            </>
          )}
        </>
      )}
    </Stack>
  );
}
