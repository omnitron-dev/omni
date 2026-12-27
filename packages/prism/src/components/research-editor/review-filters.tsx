'use client';

import { useId, useRef, useState } from 'react';
import { Stack, Button, Box, TextField, Typography, Checkbox, FormControlLabel } from '@mui/material';
import { allReviews, periodFilter, recentDays, previousPeriod, type ReviewPeriod } from './review-period.js';
import type { ResearchReviewOverview, ResearchReviewOverviewFilter } from './review-overview.js';

const valid = { start: false, end: false, compareStart: false, compareEnd: false };
export const reportLabels = {
  comparePeriods: 'Compare periods',
  compareStart: 'Compare from',
  compareEnd: 'Compare through',
  usePrevious: 'Use previous period',
  quickRange: (days: number) => 'Last ' + days + ' days',
  filterReport: 'Filter report',
  allDates: 'All dates',
  dateLower: (date: string) => 'From ' + date,
  dateUpper: (date: string) => 'Through ' + date,
  submittedStart: 'Submitted from',
  submittedEnd: 'Through',
  rangeHelp: 'Use local dates of submission. Later decisions are included.',
  routeFilter: 'Approval route',
  anyRoute: 'All routes',
  unnamed: 'No template',
  specificRoute: 'Other template ID…',
  templateKey: 'Template ID',
  unknownRoute: 'Unavailable route',
  applyReport: 'Apply filters',
  clearReport: 'Clear filters',
  invalidPeriod: 'Check the dates and route.',
  liveReport: 'Live updates',
  exportCsv: 'Export CSV',
  exportJson: 'Export JSON',
  exportPending: 'Preparing download…',
  exportFailed: 'Could not save the file. Try exporting again.',
  reportOffline: 'Live updates disconnected.',
  deniedReport: 'Access to the report was withdrawn.',
  noRounds: 'No submissions match these filters.',
  loadingReport: 'Updating report…',
};

export function ReviewFilters({
  page,
  labels: l,
  apply,
  applied,
  setDraft,
  draft,
}: {
  page?: ResearchReviewOverview;
  labels: typeof reportLabels;
  apply: (value: ReviewPeriod, query: ResearchReviewOverviewFilter) => void;
  applied: ReviewPeriod;
  draft: ReviewPeriod;
  setDraft: (v: ReviewPeriod) => void;
}) {
  const group = useId();
  const [expanded, expand] = useState(false);
  const controls = useId();
  const toggle = useRef<HTMLButtonElement>(null);
  const [bad, mark] = useState(valid);
  const query = periodFilter(draft);
  const invalid = !query || Object.values(bad).some(Boolean);
  const datesFor = (comparison: boolean) => (
    <Box
      sx={{
        display: 'grid',
        gridTemplateColumns: 'repeat(auto-fit,minmax(min(150px,100%),1fr))',
        gap: 1.25,
        pt: 0.5,
      }}
    >
      {(comparison ? (['compareStart', 'compareEnd'] as const) : (['start', 'end'] as const)).map((k) => (
        <TextField
          key={k}
          type="date"
          sx={(theme) => ({ '& input': { colorScheme: theme.palette.mode } })}
          size="small"
          label={
            { start: l.submittedStart, end: l.submittedEnd, compareStart: l.compareStart, compareEnd: l.compareEnd }[k]
          }
          value={draft[k]}
          error={
            bad[k] || (comparison ? draft.compareStart > draft.compareEnd : !!draft.end && draft.start > draft.end)
          }
          slotProps={{
            inputLabel: { shrink: true },
            htmlInput: { 'aria-describedby': group, min: '1970-01-01', max: '9999-12-31' },
          }}
          onChange={(e) => {
            mark({ ...bad, [k]: !e.target.validity.valid });
            setDraft({ ...draft, [k]: e.target.value });
          }}
        />
      ))}
    </Box>
  );
  const routes = page?.templates ?? [];
  const other = draft.route === '?';
  const missing = draft.route && !other && draft.route !== '*' && !routes.some((r) => r.id === draft.route);
  const routeName = !applied.route
    ? l.anyRoute
    : applied.route === '*'
      ? l.unnamed
      : applied.route === '?'
        ? applied.id
        : (routes.find((r) => r.id === applied.route)?.label ?? l.unknownRoute);
  const dates = [applied.start && l.dateLower(applied.start), applied.end && l.dateUpper(applied.end)].filter(Boolean);
  return (
    <Box>
      <Stack direction="row" useFlexGap sx={{ alignItems: 'center', gap: 1, flexWrap: 'wrap' }}>
        <Button
          ref={toggle}
          size="small"
          variant={expanded ? 'outlined' : 'text'}
          aria-expanded={expanded}
          aria-controls={controls}
          onClick={() => {
            if (expanded) {
              mark(valid);
              setDraft(applied);
            }
            expand(!expanded);
          }}
        >
          {l.filterReport}
        </Button>
        {!expanded && (
          <Typography variant="caption" color="text.secondary" sx={{ minWidth: 0, overflowWrap: 'anywhere' }}>
            {routeName} · {applied.compare ? l.comparePeriods : dates.length ? dates.join(' · ') : l.allDates}
          </Typography>
        )}
        {!expanded && applied !== allReviews && (
          <Button size="small" onClick={() => apply(allReviews, {})}>
            {l.clearReport}
          </Button>
        )}
      </Stack>
      <Box id={controls} hidden={!expanded}>
        <Stack role="group" aria-label={l.filterReport} spacing={1} sx={{ minWidth: 0, pt: 1 }}>
          <TextField
            size="small"
            fullWidth
            select
            label={l.routeFilter}
            value={draft.route}
            slotProps={{ inputLabel: { shrink: true }, select: { native: true } }}
            sx={{ '& select': { textOverflow: 'ellipsis' } }}
            onChange={(e) => setDraft({ ...draft, route: e.target.value, id: '' })}
          >
            <option value="">{l.anyRoute}</option>
            {(page?.fixed || draft.route === '*') && <option value="*">{l.unnamed}</option>}
            {routes.map((t) => (
              <option key={t.id} value={t.id}>
                {routes.some((r) => r.id !== t.id && r.label === t.label) ? t.label + ' · ' + t.id : t.label}
              </option>
            ))}
            {missing && <option value={draft.route}>{l.unknownRoute}</option>}
            {(page?.moreTemplates || other) && <option value="?">{l.specificRoute}</option>}
          </TextField>
          {other && (
            <TextField
              size="small"
              fullWidth
              label={l.templateKey}
              value={draft.id}
              slotProps={{ htmlInput: { maxLength: 128 } }}
              onChange={(e) => setDraft({ ...draft, id: e.target.value })}
            />
          )}

          <Stack direction="row" useFlexGap sx={{ flexWrap: 'wrap', gap: 0.5 }}>
            {([7, 30, 90] as const).map((days) => (
              <Button
                key={days}
                size="small"
                onClick={() => {
                  mark(valid);
                  setDraft(recentDays(draft, days));
                }}
              >
                {l.quickRange(days)}
              </Button>
            ))}
          </Stack>
          {datesFor(false)}
          <FormControlLabel
            control={
              <Checkbox
                size="small"
                checked={draft.compare}
                onChange={(_, checked) => {
                  mark(valid);
                  setDraft(
                    checked ? previousPeriod(draft) : { ...draft, compare: false, compareStart: '', compareEnd: '' }
                  );
                }}
              />
            }
            label={l.comparePeriods}
          />
          {draft.compare && (
            <>
              {datesFor(true)}
              <Button
                size="small"
                sx={{ alignSelf: 'start' }}
                disabled={!draft.start || !draft.end || draft.start > draft.end}
                onClick={() => {
                  mark(valid);
                  setDraft(previousPeriod(draft));
                }}
              >
                {l.usePrevious}
              </Button>
            </>
          )}
          <Typography id={group} variant="caption" color={invalid ? 'error' : 'text.secondary'} aria-live="polite">
            {invalid ? l.invalidPeriod : l.rangeHelp}
          </Typography>
          <Stack direction="row" useFlexGap sx={{ flexWrap: 'wrap', gap: 1 }}>
            <Button
              size="small"
              variant="outlined"
              disabled={invalid || draft === applied}
              onClick={() => {
                if (query) {
                  apply(draft, query);
                  expand(false);
                  toggle.current?.focus();
                }
              }}
            >
              {l.applyReport}
            </Button>
            <Button
              size="small"
              disabled={draft === allReviews && applied === allReviews}
              onClick={() => {
                mark(valid);
                apply(allReviews, {});
              }}
            >
              {l.clearReport}
            </Button>
          </Stack>
        </Stack>
      </Box>
    </Box>
  );
}
