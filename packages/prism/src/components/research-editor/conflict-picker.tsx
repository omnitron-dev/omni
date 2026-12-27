'use client';

import { useState } from 'react';
import { Box, Button, Stack, Typography } from '@mui/material';
import type { ResearchChoice, ResearchMergePlan } from './merge.js';
import { ResearchComparison, type ResearchComparisonProps } from '../research/comparison.js';
import { compareVersions } from './source-input.js';

export const conflictLabels = {
  original: (revision: number) => 'Original · Revision ' + revision,
  previousConflict: 'Previous conflict',
  nextConflict: 'Next conflict',
  conflictCount: (i: number, n: number) => 'Conflict ' + i + ' of ' + n,
  keepLocal: 'Keep mine',
  keepSaved: 'Keep saved',
  keepBoth: 'Keep both (saved first)',
  undecided: (n: number) => n + ' remaining. Choose a version for each overlap or edit the result below.',
  combined: 'Independent edits are included in the result.',
  result: 'Proposed result',
  restart: 'Discard manual merge and review conflicts again',
  showComparison: 'Compare result with saved text',
  manualMerge: 'Review the previous choices as a manual merge',
  invalidBreak: 'This choice would change a line break. Edit the result below.',
};

export function ConflictPicker({
  plan,
  labels,
  choices,
  disabled,
  onChoose,
  comparisonLabels,
}: {
  comparisonLabels?: ResearchComparisonProps['labels'];
  plan: ResearchMergePlan;
  labels: typeof conflictLabels & { saved: string; local: string };
  choices: readonly (ResearchChoice | null)[];
  disabled: boolean;
  onChoose(choices: (ResearchChoice | null)[], merged: string): boolean;
}) {
  const [at, setAt] = useState(() => Math.max(0, choices.indexOf(null)));
  const [invalid, setInvalid] = useState(false);
  const count = plan.conflicts.length;
  const conflict = plan.conflicts[at]!;
  const remaining = count - choices.filter(Boolean).length;
  function choose(choice: ResearchChoice) {
    const next = choices.slice();
    next[at] = choice;
    const text = plan.compose(next);
    setInvalid(text === undefined);
    if (text === undefined || !onChoose(next, text)) return;
    const index = plan.conflicts.findIndex((_, i) => i > at && !next[i]);
    if (index >= 0) setAt(index);
    else if (next.includes(null)) setAt(next.indexOf(null));
  }
  return (
    <Stack spacing={1}>
      <Stack direction="row" useFlexGap sx={{ flexWrap: 'wrap', gap: 1, alignItems: 'center' }}>
        {count > 1 && (
          <Button disabled={!at} onClick={() => setAt(at - 1)}>
            {labels.previousConflict}
          </Button>
        )}
        <Typography variant="subtitle2" role="status">
          {labels.conflictCount(at + 1, count)}
        </Typography>
        {count > 1 && (
          <Button disabled={at === count - 1} onClick={() => setAt(at + 1)}>
            {labels.nextConflict}
          </Button>
        )}
      </Stack>
      <details key={'origin' + at}>
        <summary>{labels.original(plan.revision)}</summary>
        <Box
          component="pre"
          dir="auto"
          sx={{ overflow: 'auto', maxHeight: '10rem', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}
        >
          {conflict.original}
        </Box>
      </details>
      <ResearchComparison
        key={at}
        before={conflict.saved}
        after={conflict.local}
        changes={compareVersions(conflict.saved, conflict.local)}
        labels={{ ...comparisonLabels, before: labels.saved, after: labels.local }}
      />
      <Stack direction="row" useFlexGap sx={{ flexWrap: 'wrap', gap: 1 }}>
        {(['local', 'saved', 'both'] as const).map((choice) => (
          <Button
            key={choice}
            disabled={
              disabled || (choice === 'both' && conflict.saved.endsWith('\r') && conflict.local.startsWith('\n'))
            }
            variant={choices[at] === choice ? 'contained' : 'outlined'}
            aria-pressed={choices[at] === choice}
            onClick={() => choose(choice)}
          >
            {choice === 'both' ? labels.keepBoth : choice === 'local' ? labels.keepLocal : labels.keepSaved}
          </Button>
        ))}
      </Stack>
      {invalid && <Typography role="alert">{labels.invalidBreak}</Typography>}
      <Typography variant="body2" color="text.secondary" aria-live="polite">
        {remaining && count > 1 ? labels.undecided(remaining) : labels.combined}
      </Typography>
    </Stack>
  );
}
