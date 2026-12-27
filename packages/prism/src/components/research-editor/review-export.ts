import type { ResearchReviewTotals, ResearchReviewBucket } from './review-overview.js';
import { overviewFilter, validateOverview, type ResearchReviewOverview } from './review-overview.js';

export type ResearchReportFormat = 'csv' | 'json';

const metrics = [
  'reviewedDocuments',
  'rounds',
  'active',
  'awaitingPublication',
  'published',
  'changesRequested',
  'withdrawn',
  'overdue',
  'pendingVotes',
  'delegations',
  'reassignments',
  'onTime',
  'deadlines',
  'clockSkew',
  'averageDecisionMs',
  'averagePublicationDelayMs',
] as const;

function csvCell(value: string | number | null) {
  if (value === null) return '';
  if (typeof value === 'number') return String(value);
  // Quoting alone doesn't prevent spreadsheet applications from executing formulas.
  const text = /^[\s\uFEFF]*[=+@\-＝＋＠－]/u.test(value.normalize('NFKC')) ? "'" + value : value;
  return '"' + text.replaceAll('"', '""') + '"';
}

/** Serialize the same bounded stage breakdown as the dashboard. Project
 * explicitly: never embed route choices, transport metadata or raw history. */
export function exportReviewOverview(view: ResearchReviewOverview, format: ResearchReportFormat) {
  validateOverview(view);
  const filter = overviewFilter(view.filter);
  const routeLabel = view.templates.find((t) => t.id === filter.templateId)?.label ?? null;
  const project = (row: ResearchReviewTotals) => Object.fromEntries(metrics.map((key) => [key, row[key]]));
  const series = (items?: readonly ResearchReviewBucket[]) =>
    items?.map((row) => ({ from: row.from, until: row.until, ...project(row) }));
  const totals = { documents: view.documents, ...project(view) };
  const stages = view.stages.map(({ label, active, overdue, decisions, averageDecisionMs }) => ({
    label,
    active,
    overdue,
    decisions,
    averageDecisionMs,
  }));
  const name = 'review-overview-' + new Date(view.observedAt).toISOString().replaceAll(':', '-') + '.' + format;
  if (format === 'json')
    return {
      name,
      mime: 'application/json;charset=utf-8',
      body: JSON.stringify(
        {
          observedAt: view.observedAt,
          filter,
          routeLabel,
          totals,
          stages,
          comparison: view.comparison && project(view.comparison),
          trend: series(view.trend),
          comparisonTrend: series(view.comparisonTrend),
        },
        null,
        2
      ),
    };
  if (format !== 'csv') throw Error('Unknown report format');
  const when = (ms?: number) => (ms === undefined ? null : new Date(ms).toISOString());
  const rows: (string | number | null)[][] = [
    ['scope', 'stage', 'metric', 'value'],
    ['report', null, 'observedAt', when(view.observedAt)],
    ['report', null, 'submittedFrom', when(filter.from)],
    ['report', null, 'submittedUntilExclusive', when(filter.until)],
    [
      'report',
      null,
      'route',
      filter.templateId === null ? 'unnamed' : filter.templateId === undefined ? 'all' : 'template',
    ],
    ['report', null, 'templateId', filter.templateId ?? null],
    ['report', null, 'routeLabel', routeLabel],
  ];
  rows.push(['total', null, 'documents', view.documents]);
  for (const key of metrics) rows.push(['total', null, key, view[key]]);
  if (view.comparison && filter.compare) {
    rows.push(
      ['comparison', null, 'submittedFrom', when(filter.compare.from)],
      ['comparison', null, 'submittedUntilExclusive', when(filter.compare.until)]
    );
    for (const key of metrics) rows.push(['comparison', null, key, view.comparison[key]]);
  }
  for (const scope of ['trend', 'comparisonTrend'] as const) {
    for (const [index, row] of (view[scope] ?? []).entries()) {
      const group = scope + '[' + index + ']';
      rows.push(
        [group, null, 'submittedFrom', when(row.from)],
        [group, null, 'submittedUntilExclusive', when(row.until)]
      );
      for (const key of metrics) rows.push([group, null, key, row[key]]);
    }
  }
  for (const stage of stages)
    for (const key of ['active', 'overdue', 'decisions', 'averageDecisionMs'] as const)
      rows.push(['stage', stage.label, key, stage[key]]);
  return {
    name,
    mime: 'text/csv;charset=utf-8',
    body: '\uFEFF' + rows.map((row) => row.map(csvCell).join(',') + '\r\n').join(''),
  };
}

export function downloadReport({ name, mime, body }: ReturnType<typeof exportReviewOverview>) {
  const link = document.createElement('a');
  const url = URL.createObjectURL(new Blob([body], { type: mime }));
  try {
    link.href = url;
    link.download = name;
    document.body.append(link);
    link.click();
  } finally {
    link.remove();
    // Allow the browser to consume the URL before releasing it.
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}
