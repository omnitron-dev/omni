'use client';

import { useId, useState, useMemo, useSyncExternalStore, useEffect } from 'react';
import { Box, Button, Stack, ToggleButton, ToggleButtonGroup, Typography } from '@mui/material';
import { ReviewOverviewFeed } from './review-overview-feed.js';
import { ReviewFilters, reportLabels } from './review-filters.js';
import { allReviews, chartFilter } from './review-period.js';
import { ReviewTrends, trendLabels, type ExplorerControls, type ReviewDestination } from './review-trends.js';
import { downloadReport } from './review-export.js';
import { branchLabels, branchSummary } from './review-branch.js';
import { reviewMetrics, type ResearchReviewAnalytics } from './review-analytics.js';
import { useReviewPage } from './use-review-page.js';
import type { ResearchReviewOverview } from './review-overview.js';
import type { ResearchWorkflow } from './workflow.js';

export const analyticsLabels = {
  ...trendLabels,
  ...reportLabels,
  scope: 'Report scope',
  currentDocument: 'This document',
  collection: 'All documents',
  reviewCoverage: (reviewed: number, count: number) => reviewed + ' of ' + count + ' documents submitted',
  totalRounds: (n: number) => (n === 1 ? '1 review round' : n + ' review rounds'),
  activeQueue: 'In review',
  readyQueue: 'Awaiting publication',
  stageQueue: 'Work by stage',
  timingOmitted: (n: number) => 'Rounds excluded from timing due to clock differences · ' + n,
  groupHint: 'Up to ten stage names, ordered by open reviews, overdue reviews and average decision time.',
  stageAverage: (n: number, time: string) => n + ' decided · ' + time + ' avg.',
  collectionHint: 'Only accessible documents in this workspace.',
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

function DecisionMetrics({ m, l }: { m: Omit<ReturnType<typeof reviewMetrics>, 'overdue'>; l: Labels }) {
  const duration = (ms: number | null) => (ms === null ? '—' : l.elapsedTime(ms));
  const summary = [
    [l.averages, duration(m.averageDecisionMs)],
    [l.waitingForPublish, duration(m.averagePublicationDelayMs)],
    [l.decisionRatio, m.decisions ? m.approvals + ' / ' + m.decisions : '—'],
    [l.deadlinesMet, m.deadlines ? m.onTime + ' / ' + m.deadlines : '—'],
  ] as const;
  return (
    <>
      {' '}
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
    </>
  );
}

export function ResearchReviewDashboard({
  report: m,
  controls,
  labels,
}: {
  report: ResearchReviewOverview;
  controls?: ExplorerControls;
  labels?: Partial<Labels>;
}) {
  const l = { ...defaults, ...labels };
  const approvals = m.awaitingPublication + m.published;
  const scale = Math.max(1, ...m.stages.map((stage) => stage.active));
  return (
    <Stack spacing={1.25} sx={{ minWidth: 0, overflowWrap: 'anywhere' }}>
      <Typography variant="body2" sx={{ fontWeight: 600 }}>
        {l.reviewCoverage(m.reviewedDocuments, m.documents)} · {l.totalRounds(m.rounds)}
      </Typography>
      <Typography variant="caption" color="text.secondary">
        {l.asOf(new Date(m.observedAt).toLocaleString())} · {l.collectionHint}
      </Typography>
      <Stack direction="row" useFlexGap sx={{ gap: 1.5, flexWrap: 'wrap' }}>
        <Typography variant="body2">
          {l.activeQueue} <b>{m.active}</b>
        </Typography>
        <Typography variant="body2" color={m.overdue ? 'warning.main' : 'text.secondary'}>
          {l.stageLate} <b>{m.overdue}</b>
        </Typography>
        <Typography variant="body2">
          {l.readyQueue} <b>{m.awaitingPublication}</b>
        </Typography>
      </Stack>
      {!!m.pendingVotes && <Typography variant="caption">{l.activeVotes(m.pendingVotes)}</Typography>}
      {(m.trend || m.comparison || controls) && <ReviewTrends report={m} labels={l} controls={controls} />}
      <DecisionMetrics m={{ ...m, approvals, decisions: approvals + m.changesRequested }} l={l} />
      {!!m.clockSkew && (
        <Typography variant="caption" color="warning.main">
          {l.timingOmitted(m.clockSkew)}
        </Typography>
      )}
      {m.stages.length > 0 && (
        <>
          <Typography component="h4" variant="subtitle2">
            {l.stageQueue}
          </Typography>
          <Typography variant="caption" color="text.secondary">
            {l.groupHint}
          </Typography>
        </>
      )}
      {m.stages.map((stage) => (
        <Box key={stage.label}>
          <Stack direction="row" useFlexGap sx={{ justifyContent: 'space-between', gap: 0.5, flexWrap: 'wrap' }}>
            <Typography variant="body2" sx={{ fontWeight: 600 }} dir="auto">
              {stage.label}
            </Typography>
            <Typography variant="caption">
              {l.activeQueue} {stage.active}
            </Typography>
          </Stack>
          <Box aria-hidden sx={{ my: 0.5, height: 6, bgcolor: 'action.hover', borderRadius: 1, overflow: 'hidden' }}>
            <Box sx={{ width: (100 * stage.active) / scale + '%', height: 1, bgcolor: 'primary.main' }}>
              <Box
                sx={{ width: (100 * stage.overdue) / (stage.active || 1) + '%', height: 1, bgcolor: 'warning.main' }}
              />
            </Box>
          </Box>
          <Typography variant="caption" color="text.secondary">
            {l.stageAverage(
              stage.decisions,
              stage.averageDecisionMs === null ? '—' : l.elapsedTime(stage.averageDecisionMs)
            )}
          </Typography>
          {!!stage.overdue && (
            <Typography variant="caption" color="warning.main">
              {' '}
              · {l.stageLate} {stage.overdue}
            </Typography>
          )}
        </Box>
      ))}
    </Stack>
  );
}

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
      <DecisionMetrics m={m} l={l} />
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
          {r.outcome === 'active' && !r.stages.length && <Typography variant="caption">{l.activeVotes(1)}</Typography>}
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
  overview,
  onDocument,
  api,
  labels: l,
  snapshot,
}: {
  api: ResearchWorkflow;
  labels: Labels;
  snapshot: string;
  overview: boolean;
  onDocument?: (target: ReviewDestination) => void;
}) {
  const panel = useId();
  const [open, toggle] = useState(false);
  const [all, setAll] = useState(false);
  return (
    <Box component="section">
      <Button aria-controls={panel} aria-expanded={open} size="small" onClick={() => toggle(!open)}>
        {l.reviewInsights}
      </Button>
      <Box id={panel} hidden={!open}>
        {open && (
          <Stack spacing={1.5}>
            {overview && (
              <ToggleButtonGroup
                size="small"
                fullWidth
                exclusive
                value={all ? 'all' : 'one'}
                aria-label={l.scope}
                onChange={(_, next) => {
                  if (next) setAll(next === 'all');
                }}
                sx={{ '& button': { textTransform: 'none', minWidth: 0 } }}
              >
                <ToggleButton value="one">{l.currentDocument}</ToggleButton>
                <ToggleButton value="all">{l.collection}</ToggleButton>
              </ToggleButtonGroup>
            )}
            {overview && all ? (
              <Overview api={api} labels={l} onDocument={onDocument} />
            ) : (
              <Pages api={api} labels={l} snapshot={snapshot} key={snapshot} />
            )}
          </Stack>
        )}
      </Box>
    </Box>
  );
}

function Overview({
  api,
  labels: l,
  onDocument,
}: {
  api: ResearchWorkflow;
  labels: Labels;
  onDocument?: (target: ReviewDestination) => void;
}) {
  const feed = useMemo(() => new ReviewOverviewFeed(api, {}, chartFilter), [api]);
  const { status, page, live, scope } = useSyncExternalStore(feed.subscribe, feed.snapshot, feed.snapshot);
  const [metric, setMetric] = useState<ExplorerControls['metric']>('rounds');
  useEffect(() => feed.connect(), [feed]);
  const [draft, setDraft] = useState(allReviews);
  const [applied, setApplied] = useState(allReviews);
  const busy = status === 'loading' || status === 'connecting' || status === 'exporting';
  if (status === 'denied') return <Typography role="alert">{l.deniedReport}</Typography>;
  return (
    <Stack role="region" aria-label={l.collection} spacing={1.25} sx={{ minWidth: 0, overflowWrap: 'anywhere' }}>
      <ReviewFilters
        labels={l}
        page={page}
        draft={draft}
        setDraft={(value) => {
          feed.cancelExport();
          setDraft(value);
        }}
        applied={applied}
        apply={(value, query) => {
          setApplied(value);
          setDraft(value);
          feed.apply(query);
        }}
      />
      <Box role="status" aria-live="polite" sx={{ display: 'flex', alignItems: 'center', gap: 1, minHeight: 20 }}>
        {live && <Box aria-hidden sx={{ borderRadius: '50%', width: 7, height: 7, bgcolor: 'success.main' }} />}
        <Typography variant="caption" color="text.secondary">
          {status === 'exporting' ? l.exportPending : busy ? l.loadingReport : live ? l.liveReport : ''}
        </Typography>
      </Box>
      {(status === 'offline' || status === 'failed' || status === 'exportError') && (
        <Typography role="alert">
          {status === 'offline' ? l.reportOffline : status === 'exportError' ? l.exportFailed : l.unavailableReport}
        </Typography>
      )}
      {page && draft === applied && (
        <>
          {!page.rounds && <Typography variant="body2">{l.noRounds}</Typography>}
          <ResearchReviewDashboard
            report={page}
            labels={l}
            controls={{
              metric,
              scope,
              open: onDocument,
              inspect: (query) => feed.inspect(query),
              navigate: (forward) => feed.navigate(forward),
              select: (key) => {
                setMetric(key);
                if (scope) feed.inspect({ ...scope, metric: key === 'rounds' ? undefined : key });
              },
            }}
          />
        </>
      )}
      <Stack direction="row" useFlexGap sx={{ gap: 1, flexWrap: 'wrap' }}>
        {(['csv', 'json'] as const).map((format) => (
          <Button
            key={format}
            size="small"
            variant="outlined"
            disabled={!page || busy || draft !== applied}
            onClick={() => feed.export(format, downloadReport)}
          >
            {format === 'csv' ? l.exportCsv : l.exportJson}
          </Button>
        ))}
        <Button size="small" disabled={busy} onClick={feed.refresh}>
          {l.refreshReport}
        </Button>
      </Stack>
    </Stack>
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
