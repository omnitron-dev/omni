'use client';

import { useId, useState } from 'react';
import { Box, Button, Stack, Typography } from '@mui/material';
import { branchLabels, branchSummary } from './review-branch.js';
import { reviewMetrics, type ResearchReviewAnalytics } from './review-analytics.js';
import { useReviewPage } from './use-review-page.js';
import type { ResearchWorkflow } from './workflow.js';

export const analyticsLabels = {
  reviewInsights: 'Review analytics',
  roundsCaption: (count: number) => (count === 1 ? '1 round in this view' : count + ' rounds in this view'),
  averages: 'Average time to decision',
  waitingForPublish: 'Average wait to publication',
  decisionRatio: 'Approved / decided',
  deadlinesMet: 'Stages on time',
  roundBreakdown: 'Time by stage',
  totalPublished: 'Published',
  totalWithdrawn: 'Withdrawn',
  totalChanges: 'Sent back',
  totalDelegated: 'Delegations',
  totalReassigned: 'Reassignments',
  stageLate: 'Overdue',
  activeVotes: (n: number) => (n === 1 ? '1 vote outstanding' : n + ' votes outstanding'),
  roundTitle: (revision: number, first: number) => 'Revision ' + revision + ' · #' + first,
  outcomeLabel: (outcome: ResearchReviewAnalytics['rounds'][number]['outcome']) =>
    ({
      active: 'In review',
      approved: 'Approved',
      published: 'Published',
      changesRequested: 'Changes requested',
      withdrawn: 'Withdrawn',
    })[outcome],
  elapsedTime: (duration: number) => {
    const units = [
      [86400000, 'd'],
      [3600000, 'h'],
      [60000, 'm'],
      [1000, 's'],
      [1, 'ms'],
    ] as const;
    const [factor, unit] = units.find(([n]) => duration >= n) ?? units[4];
    return Number((duration / factor).toFixed(1)) + ' ' + unit;
  },
  asOf: (when: string) => 'As of ' + when,
  olderRounds: 'Older rounds',
  newerRounds: 'Newer rounds',
  unavailableReport: 'Review analytics unavailable.',
  refreshReport: 'Refresh analytics',
  clockSkew: 'Server times differ. This round is excluded from time and deadline calculations.',
  decisionHelp:
    'Decision time excludes open and withdrawn rounds. On-time results count only decided stages with deadlines.',
};
type Labels = typeof analyticsLabels & typeof branchLabels;
const defaults: Labels = { ...branchLabels, ...analyticsLabels };
const load = (api: ResearchWorkflow, before?: number) => api.analytics(before);

export function ResearchReviewInsights({
  report,
  labels,
}: {
  report: ResearchReviewAnalytics;
  labels?: Partial<Labels>;
}) {
  const l = { ...defaults, ...labels };
  const m = reviewMetrics(report);
  const duration = (ms: number | null) => (ms === null ? '—' : l.elapsedTime(ms));
  const summary = [
    [l.averages, duration(m.averageDecisionMs)],
    [l.waitingForPublish, duration(m.averagePublicationDelayMs)],
    [l.decisionRatio, m.decisions ? m.approvals + ' / ' + m.decisions : '—'],
    [l.deadlinesMet, m.deadlines ? m.onTime + ' / ' + m.deadlines : '—'],
  ] as const;
  const elapsed = (from: number, to = report.observedAt) => Math.max(0, to - from);
  const longest = Math.max(
    1,
    ...report.rounds.flatMap((r) => (r.clockSkew ? [] : r.stages.map((s) => elapsed(s.openedAt, s.closedAt))))
  );
  return (
    <Stack spacing={1.25} sx={{ minWidth: 0, overflowWrap: 'anywhere' }}>
      <Typography variant="caption" color="text.secondary">
        {l.roundsCaption(m.rounds)} · {l.asOf(new Date(report.observedAt).toLocaleString())}
      </Typography>
      <Box component="dl" sx={{ m: 0, display: 'grid', gridTemplateColumns: 'repeat(2,minmax(0,1fr))', gap: 1 }}>
        {summary.map(([name, value], i) => (
          <Box key={i} sx={{ p: 1.25, borderRadius: 1, bgcolor: 'action.hover' }}>
            <Typography component="dt" variant="caption" color="text.secondary">
              {name}
            </Typography>
            <Typography
              component="dd"
              variant="subtitle1"
              sx={{ m: 0, fontWeight: 650, fontVariantNumeric: 'tabular-nums' }}
            >
              {value}
            </Typography>
          </Box>
        ))}
      </Box>
      <Typography variant="body2">
        {l.totalPublished} {m.published} · {l.totalChanges} {m.changesRequested} · {l.totalWithdrawn} {m.withdrawn} ·{' '}
        {l.totalDelegated} {m.delegations} · {l.totalReassigned} {m.reassignments}
      </Typography>
      <Typography variant="caption" color="text.secondary">
        {l.decisionHelp}
      </Typography>
      <Typography component="h4" variant="subtitle2">
        {l.roundBreakdown}
      </Typography>
      {report.rounds.map((r) => (
        <Stack key={r.first} spacing={0.75} sx={{ borderTop: 1, borderColor: 'divider', pt: 1 }}>
          <Typography variant="body2" sx={{ fontWeight: 600 }}>
            {l.roundTitle(r.revision, r.first)} · {l.outcomeLabel(r.outcome)} ·{' '}
            {duration(r.clockSkew ? null : elapsed(r.startedAt, r.decisionAt))}
          </Typography>
          {r.clockSkew && (
            <Typography variant="caption" color="warning.main">
              {l.clockSkew}
            </Typography>
          )}
          {r.templateLabel && (
            <Typography variant="caption" color="text.secondary">
              <bdi>{r.templateLabel}</bdi>
              {r.branch && ' · ' + branchSummary(r.branch, l)}
            </Typography>
          )}
          {r.stages.map((s) => {
            const late = !r.clockSkew && s.dueAt !== undefined && (s.closedAt ?? report.observedAt) > s.dueAt;
            const ms = elapsed(s.openedAt, s.closedAt);
            return (
              <Box key={s.id}>
                <Stack direction="row" useFlexGap sx={{ justifyContent: 'space-between', gap: 0.5, flexWrap: 'wrap' }}>
                  <Typography variant="body2" dir="auto">
                    {s.label}
                  </Typography>
                  <Typography variant="caption" color={late ? 'warning.main' : 'text.secondary'}>
                    {late && l.stageLate + ' · '}
                    {s.outcome === 'active' ? l.activeVotes(s.quorum - s.approvals) : l.outcomeLabel(s.outcome)} ·{' '}
                    {duration(r.clockSkew ? null : ms)}
                  </Typography>
                </Stack>
                <Box
                  aria-hidden
                  hidden={r.clockSkew}
                  sx={{ my: 0.5, bgcolor: 'action.hover', height: 5, borderRadius: 1, overflow: 'hidden' }}
                >
                  <Box
                    sx={{
                      width: (100 * ms) / longest + '%',
                      height: 1,
                      bgcolor: late ? 'warning.main' : s.outcome === 'active' ? 'primary.main' : 'text.secondary',
                    }}
                  />
                </Box>
              </Box>
            );
          })}
        </Stack>
      ))}
    </Stack>
  );
}

export function AnalyticsPanel({
  api,
  labels: l,
  snapshot,
}: {
  api: ResearchWorkflow;
  labels: Labels;
  snapshot: string;
}) {
  const panel = useId();
  const [open, toggle] = useState(false);
  return (
    <Box component="section">
      <Button aria-controls={panel} aria-expanded={open} size="small" onClick={() => toggle(!open)}>
        {l.reviewInsights}
      </Button>
      <Box id={panel} hidden={!open}>
        {open && <Pages api={api} labels={l} snapshot={snapshot} key={snapshot} />}
      </Box>
    </Box>
  );
}

function Pages({ api, labels: l, snapshot }: { api: ResearchWorkflow; labels: Labels; snapshot: string }) {
  const [cursors, navigate] = useState<number[]>([]);
  const { page, failed, loading } = useReviewPage(api, cursors.at(-1), snapshot, load);
  return (
    <Stack spacing={1} aria-busy={loading}>
      {failed ? (
        <Typography role="alert">{l.unavailableReport}</Typography>
      ) : page ? (
        <ResearchReviewInsights report={page} labels={l} />
      ) : (
        <span role="status">…</span>
      )}
      <Stack direction="row" useFlexGap sx={{ gap: 1, flexWrap: 'wrap' }}>
        {!!cursors.length && (
          <Button size="small" onClick={() => navigate(cursors.slice(0, -1))}>
            {l.newerRounds}
          </Button>
        )}
        {page?.more && (
          <Button size="small" onClick={() => navigate([...cursors, page.rounds.at(-1)!.first])}>
            {l.olderRounds}
          </Button>
        )}
        <Button size="small" disabled={loading} onClick={() => api.invalidate()}>
          {l.refreshReport}
        </Button>
      </Stack>
    </Stack>
  );
}
