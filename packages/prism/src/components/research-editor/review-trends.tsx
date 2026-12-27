'use client';

import { useState, type ReactNode } from 'react';
import { Box, Button, Stack, TextField, Typography } from '@mui/material';
import type { ResearchReviewOverview, ResearchReviewBucket, ResearchReviewTotals } from './review-overview.js';
import {
  measure,
  reviewMeasures,
  type ResearchReviewMetric,
  type ResearchReviewDetailQuery,
  type ReportPeriod,
} from './review-documents.js';
import type { analyticsLabels } from './analytics-panel.js';
import type { ResearchNotificationLink } from './research-inbox.js';

export const trendLabels = {
  trendTitle: 'Review trends',
  metricLabel: 'Measure',
  submissions: 'Submitted',
  approvalsCount: 'Approved',
  primaryPeriod: 'Selected',
  selectedMark: 'A',
  comparisonMark: 'B',
  otherPeriod: 'Comparison',
  difference: 'Change',
  compareTitle: 'Period comparison',
  documentsHeading: 'Matching documents',
  distinctDocuments: 'Documents',
  decisionTime: 'Time to decision',
  percentApproved: 'Approval rate',
  percentagePoints: (value: string) => value + ' pp',
  viewDocuments: 'View documents',
  closeDocuments: 'Hide documents',
  noDocuments: 'No matching documents.',
  priorPage: 'Previous documents',
  followingPage: 'More documents',
  documentCount: (start: number, end: number, total: number) => start + '–' + end + ' of ' + total,
  openArticle: (id: string) => 'Open review for ' + id,
  dateWindow: (start: string, end: string) => start + ' – ' + end,
  bucketHelp: 'Grouped by submission date. Choose a bar to see its documents.',
  windowHelp: 'The chart shows a limited date range. Totals use the full filter.',
  compareHelp: 'Change is selected minus comparison. Rates use percentage points.',
  emptyRate: '—',
};

export type ReviewDestination = Extract<ResearchNotificationLink, { kind: 'workflow' }>;
export interface ExplorerControls {
  metric: ResearchReviewMetric | 'rounds';
  select: (metric: ResearchReviewMetric | 'rounds') => void;
  inspect: (value?: ResearchReviewDetailQuery) => void;
  scope?: ResearchReviewDetailQuery;
  navigate: (forward: boolean) => void;
  open?: (destination: ReviewDestination) => void;
}
type Labels = typeof analyticsLabels;
type Props = { report: ResearchReviewOverview; labels: Labels; controls?: ExplorerControls };

function display(when: number, includeTime: boolean) {
  return new Date(when).toLocaleString(undefined, { dateStyle: 'short', ...(includeTime && { timeStyle: 'short' }) });
}
function range(l: Labels, from: number, until: number) {
  const time = [from, until].some((value) => {
    const d = new Date(value);
    return d.getHours() || d.getMinutes() || d.getSeconds() || d.getMilliseconds();
  });
  const start = display(from, time);
  const end = display(time ? until : until - 1, time);
  return start === end ? start : l.dateWindow(start, end);
}

const rate = (r: ResearchReviewTotals) => {
  const approved = measure(r, 'approved'),
    decisions = approved + r.changesRequested;
  return decisions ? (100 * approved) / decisions : null;
};
const decimal = (value: number) => value.toLocaleString(undefined, { maximumFractionDigits: 1 });

function Comparison({ report, labels: l }: Props) {
  const previous = report.comparison;
  if (!previous) return null;
  const rows: [string, (r: ResearchReviewTotals) => number | null, ('rate' | 'time')?][] = [
    [l.distinctDocuments, (r) => r.reviewedDocuments],
    [l.submissions, (r) => r.rounds],
    [l.approvalsCount, (r) => measure(r, 'approved')],
    [l.percentApproved, rate, 'rate'],
    [l.totalPublished, (r) => r.published],
    [l.totalChanges, (r) => r.changesRequested],
    [l.stageLate, (r) => r.overdue],
    [l.decisionTime, (r) => r.averageDecisionMs, 'time'],
  ];
  return (
    <Box sx={{ minWidth: 0, containerType: 'inline-size' }}>
      <Box
        component="table"
        sx={{
          tableLayout: 'fixed',
          width: '100%',
          borderCollapse: 'collapse',
          typography: 'caption',
          fontVariantNumeric: 'tabular-nums',
          '& caption': { textAlign: 'start', typography: 'subtitle2', pb: 0.5 },
          '& th,& td': {
            borderBottom: 1,
            borderColor: 'divider',
            py: 0.6,
            px: 0.25,
            textAlign: 'end',
            overflowWrap: 'anywhere',
          },
          '& th:first-of-type': { textAlign: 'start', width: '34%' },
          '& th small': { display: 'none', fontSize: 'inherit' },
          '@container (max-width: 360px)': { '& thead span': { display: 'none' }, '& th small': { display: 'inline' } },
        }}
      >
        <caption>{l.compareTitle}</caption>
        <thead>
          <tr>
            <th scope="col">{l.metricLabel}</th>
            <th scope="col" aria-label={l.primaryPeriod}>
              <small>{l.selectedMark}</small>
              <span>{l.primaryPeriod}</span>
            </th>
            <th scope="col" aria-label={l.otherPeriod}>
              <small>{l.comparisonMark}</small>
              <span>{l.otherPeriod}</span>
            </th>
            <th scope="col">{l.difference}</th>
          </tr>
        </thead>
        <tbody>
          {rows.map(([name, read, unit]) => {
            const a = read(report),
              b = read(previous);
            const diff = a === null || b === null ? null : a - b;
            const format = (n: number | null, delta = false) => {
              if (n === null) return l.emptyRate;
              const v = unit === 'time' ? l.elapsedTime(Math.abs(n)) : decimal(Math.abs(n));
              const signed = delta && Math.abs(n) >= 0.05 ? (n < 0 ? '−' : '+') + v : v;
              return unit !== 'rate' ? signed : delta ? l.percentagePoints(signed) : signed + '%';
            };
            return (
              <tr key={name}>
                <th scope="row">{name}</th>
                <td>{format(a)}</td>
                <td>{format(b)}</td>
                <td>{format(diff, true)}</td>
              </tr>
            );
          })}
        </tbody>
      </Box>
      <Typography variant="caption" color="text.secondary">
        {l.compareHelp}
      </Typography>
    </Box>
  );
}

export function ReviewTrends({ report, labels: l, controls }: Props) {
  const [local, setLocal] = useState<ResearchReviewMetric | 'rounds'>('rounds');
  const metric = controls?.metric ?? local;
  const names: Record<typeof metric, string> = {
    rounds: l.submissions,
    approved: l.approvalsCount,
    active: l.activeQueue,
    overdue: l.stageLate,
    published: l.totalPublished,
    changesRequested: l.totalChanges,
    withdrawn: l.totalWithdrawn,
    awaitingPublication: l.readyQueue,
  };
  const maximum = Math.max(
    1,
    ...[...(report.trend ?? []), ...(report.comparisonTrend ?? [])].map((row) => measure(row, metric))
  );
  const selection = controls?.scope;
  function series(
    period: ReportPeriod,
    values: readonly ResearchReviewBucket[] | undefined,
    summary: ResearchReviewTotals
  ) {
    const primary = period === 'primary';
    const label = primary ? l.primaryPeriod : l.otherPeriod;
    const color = primary ? 'primary.main' : 'secondary.main';
    const query = { period, ...(metric !== 'rounds' && { metric }), limit: 5 };
    const selected = selection?.period === period;
    const covered = values?.length ? range(l, values[0].from, values[values.length - 1].until) : '';

    const total = measure(summary, metric);
    return (
      <Box>
        <Stack
          direction="row"
          sx={{ justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap' }}
          useFlexGap
        >
          <Stack direction="row" sx={{ alignItems: 'center', gap: 1, minWidth: 0 }}>
            {report.comparison && (
              <Box
                component="span"
                sx={{
                  display: 'grid',
                  placeItems: 'center',
                  flexShrink: 0,
                  width: 24,
                  height: 24,
                  typography: 'caption',
                  fontWeight: 700,
                  borderRadius: 1,
                  bgcolor: color,
                  color: primary ? 'primary.contrastText' : 'secondary.contrastText',
                }}
              >
                {primary ? l.selectedMark : l.comparisonMark}
              </Box>
            )}
            <Box>
              <Typography component="div" variant="body2" sx={{ fontWeight: 600 }}>
                {label} · {names[metric]} {total}
              </Typography>
              {covered && (
                <Typography component="div" variant="caption" color="text.secondary">
                  {covered}
                </Typography>
              )}
            </Box>
          </Stack>
          {controls && (
            <Button
              size="small"
              aria-pressed={selected && selection?.bucket === undefined}
              aria-label={l.viewDocuments + ' · ' + label}
              onClick={() => controls.inspect(query)}
            >
              {l.viewDocuments}
            </Button>
          )}
        </Stack>
        {values && values.length > 0 && (
          <Box
            role="group"
            aria-label={label + ' · ' + names[metric]}
            sx={{ display: 'flex', gap: 0.5, overflowX: 'auto', pt: 0.5 }}
          >
            {values.map((b, i) => {
              const value = measure(b, metric);
              const caption = range(l, b.from, b.until);
              const active = selected && selection?.bucket === i;
              const tiny = b.until - b.from < 20 * 3600000;
              const tick = new Date(b.from).toLocaleString(
                undefined,
                tiny ? { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' } : { month: 'numeric', day: 'numeric' }
              );
              const text = label + ' · ' + caption + ' · ' + names[metric] + ' ' + value;
              const content = (
                <>
                  <Box
                    component="span"
                    sx={{
                      display: 'flex',
                      flexDirection: 'column',
                      alignItems: 'center',
                      justifyContent: 'end',
                      height: 72,
                      borderBottom: 1,
                      borderColor: 'divider',
                    }}
                  >
                    <Box component="span" sx={{ fontSize: 12, fontWeight: 650 }}>
                      {value}
                    </Box>
                    <Box
                      aria-hidden
                      component="span"
                      sx={{
                        borderRadius: '3px 3px 0 0',
                        width: '72%',
                        maxWidth: 38,
                        height: value ? Math.max(3, (50 * value) / maximum) : 0,
                        bgcolor: color,
                      }}
                    />
                  </Box>
                  <Box
                    component="span"
                    sx={{ display: 'block', mt: 0.5, fontSize: 11, lineHeight: 1.3, color: 'text.secondary' }}
                  >
                    {tick}
                  </Box>
                </>
              );
              const style = {
                p: 0.25,
                m: 0,
                flex: '1 0 0',
                minWidth: 32,
                textAlign: 'center',
                fontVariantNumeric: 'tabular-nums',
                overflowWrap: 'anywhere',
              } as const;
              return controls ? (
                <Box
                  component="button"
                  key={b.from}
                  type="button"
                  title={text}
                  aria-label={text}
                  aria-pressed={active}
                  sx={{
                    ...style,
                    color: 'text.primary',
                    font: 'inherit',
                    border: 0,
                    borderRadius: 1,
                    bgcolor: active ? 'action.selected' : 'transparent',
                    cursor: 'pointer',
                    '&:hover': { bgcolor: 'action.hover' },
                    '&:focus-visible': { outline: '2px solid', outlineColor: color, outlineOffset: -2 },
                  }}
                  onClick={() => controls.inspect({ ...query, bucket: i })}
                >
                  {content}
                </Box>
              ) : (
                <Box key={b.from} aria-label={text} title={text} sx={style}>
                  {content}
                </Box>
              );
            })}
          </Box>
        )}
      </Box>
    );
  }
  const focus = selection?.period === 'comparison' ? report.comparisonTrend : report.trend;
  const interval = selection?.bucket === undefined ? undefined : focus?.[selection.bucket];
  const page = report.details;
  const start = selection?.after ? Number(selection.after.split('.')[1]) : 0;
  return (
    <Stack spacing={1} sx={{ minWidth: 0, borderBlock: 1, borderColor: 'divider', py: 1.5 }}>
      <Stack
        direction="row"
        useFlexGap
        sx={{ justifyContent: 'space-between', gap: 1, flexWrap: 'wrap', alignItems: 'center' }}
      >
        <Typography component="h4" variant="subtitle2">
          {l.trendTitle}
        </Typography>
        <TextField
          size="small"
          select
          value={metric}
          label={l.metricLabel}
          slotProps={{ select: { native: true }, inputLabel: { shrink: true } }}
          sx={{ minWidth: 0, maxWidth: '100%' }}
          onChange={(e) => (controls?.select ?? setLocal)(e.target.value as typeof metric)}
        >
          {(['rounds', ...reviewMeasures] as const).map((key) => (
            <option key={key} value={key}>
              {names[key]}
            </option>
          ))}
        </TextField>
      </Stack>
      <Typography variant="caption" color="text.secondary">
        {controls && l.bucketHelp}{' '}
        {report.trend &&
          (report.trend[0]?.from !== report.filter.from || report.trend.at(-1)?.until !== report.filter.until) &&
          l.windowHelp}
      </Typography>
      {series('primary', report.trend, report)}
      {report.comparison && series('comparison', report.comparisonTrend, report.comparison)}
      {controls && selection && (
        <Box
          component="section"
          aria-label={l.documentsHeading}
          sx={{ borderRadius: 1, bgcolor: 'action.hover', p: 1 }}
        >
          <Typography component="h5" variant="subtitle2">
            {l.documentsHeading}
          </Typography>
          <Typography component="div" variant="caption" aria-live="polite">
            {selection.period === 'comparison' ? l.otherPeriod : l.primaryPeriod} · {names[metric]}{' '}
            {interval && ' · ' + range(l, interval.from, interval.until)} ·{' '}
            {page
              ? page.total
                ? l.documentCount(start + 1, start + page.items.length, page.total)
                : l.noDocuments
              : l.loadingReport}
          </Typography>
          {page?.items.map((item) => {
            const { latest, docId } = item;
            const destination: ReviewDestination = {
              kind: 'workflow',
              docId,
              version: latest.version,
              revision: latest.revision,
              action: latest.action,
            };
            const title: ReactNode = <bdi>{docId}</bdi>;
            return (
              <Stack
                key={docId}
                sx={{ py: 1, borderBottom: 1, borderColor: 'divider', alignItems: 'start', overflowWrap: 'anywhere' }}
              >
                {controls.open ? (
                  <Button
                    size="small"
                    sx={{ textTransform: 'none', maxWidth: '100%', textAlign: 'start', p: 0 }}
                    aria-label={l.openArticle(docId)}
                    onClick={() => controls.open?.(destination)}
                  >
                    {title}
                  </Button>
                ) : (
                  <Typography variant="body2" sx={{ fontWeight: 600 }}>
                    {title}
                  </Typography>
                )}
                <Typography variant="caption">
                  {l.roundTitle(latest.revision, latest.version)} · {l.outcomeLabel(latest.outcome)}
                </Typography>
                <Typography variant="caption" color="text.secondary">
                  {display(latest.startedAt, true)}
                  {latest.templateLabel && ' · ' + latest.templateLabel}
                </Typography>
                {item.rounds > 1 && (
                  <Box component="details" sx={{ typography: 'caption', '& summary': { cursor: 'pointer' } }}>
                    <summary>{l.totalRounds(item.rounds)}</summary>
                    {reviewMeasures
                      .filter((key) => key !== 'approved' && measure(item, key) > 0)
                      .map((key) => (
                        <Box key={key}>
                          {names[key]} {measure(item, key)}
                        </Box>
                      ))}
                  </Box>
                )}
              </Stack>
            );
          })}
          <Stack direction="row" useFlexGap sx={{ flexWrap: 'wrap', gap: 1 }}>
            {start > 0 && (
              <Button size="small" disabled={!page} onClick={() => controls.navigate(false)}>
                {l.priorPage}
              </Button>
            )}
            {page?.next && (
              <Button size="small" onClick={() => controls.navigate(true)}>
                {l.followingPage}
              </Button>
            )}
            <Button size="small" onClick={() => controls.inspect()}>
              {l.closeDocuments}
            </Button>
          </Stack>
        </Box>
      )}
      <Comparison report={report} labels={l} />
    </Stack>
  );
}
