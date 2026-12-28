import { Errors } from '@omnitron-dev/titan/errors';
import type { Kysely, Transaction } from '@omnitron-dev/titan-database';
import type {
  LiveReviewBucket, LiveReviewOverview, LiveReviewOverviewFilter, LiveReviewOverviewRequest,
  LiveReviewRound, LiveReviewTotals, LiveWorkflowAction, LiveWorkflowOptions,
} from '../types.js';
import { detailsRequest, reviewDetails } from './review-details.js';
import { sha256 } from './channels.js';
import { stageId } from './routes.js';
import { asRevision, MAX_DOCUMENT_BYTES } from './revisions.js';
import { summarize, workflowEvent } from './review-analytics.js';
import { MAX_DECISIONS } from './stages.js';
import { currentStatus, verifyDecision } from './workflow-policy.js';
import type { LumenAuthoringDatabase, WorkflowRow } from './schema.js';

type Tx = Transaction<LumenAuthoringDatabase>;
type Snapshot = { path: string; revision: number; bytes: number };
type Head = { revision: number; hash: string };
type Visible = Map<string, Head>;
type Access = (text: string) => boolean;
type VisibleDocument = (documentHash: string, path: string, revision: number, version: number) => void;
type Stage = LiveReviewOverview['stages'][number];
const DOCUMENT_BATCH = 64;
const EVENT_BATCH = 128;
const TOP_STAGES = 10;
const TOP_TEMPLATES = 50;
const instant = (time: number) => Number.isSafeInteger(time) && time >= 0 && time <= 8_640_000_000_000_000;

const MAX_BOUNDARIES = 367;
function hasFields(input: object, allowed: string[]) {
  return !!input && typeof input === 'object' && !Array.isArray(input) &&
    (Object.getPrototypeOf(input) === Object.prototype || Object.getPrototypeOf(input) === null) &&
    Object.keys(input).every(k => allowed.includes(k));
}

/** Boundaries may cover only the visible part of an open-ended report. */
function series(boundaries?: readonly number[], from?: number, until?: number) {
  if (boundaries === undefined) return {};
  if (!Array.isArray(boundaries) || boundaries.length < 2 || boundaries.length > MAX_BOUNDARIES)
    throw Errors.badRequest(`Expected 2 to ${MAX_BOUNDARIES} review series boundaries`);
  const times: number[] = [];
  for (let i = 0; i < boundaries.length; i++) {
    const value = boundaries[i]!;
    if (!instant(value) || (i > 0 && value <= times[i - 1]!) ||
      (from !== undefined && value < from) || (until !== undefined && value > until))
      throw Errors.badRequest('Expected increasing review boundaries within the submission period');
    times.push(value);
  }
  return { boundaries: times };
}

/** Copy the request, including nested date lists, before the first async lookup. */
export function overviewFilter(input: LiveReviewOverviewRequest): LiveReviewOverviewRequest {
  if (!hasFields(input, ['from', 'until', 'templateId', 'boundaries', 'compare', 'details']))
    throw Errors.badRequest('Invalid review overview filter');
  const { from, until, templateId, boundaries, compare, details } = input;
  if ((from !== undefined && !instant(from)) || (until !== undefined && !instant(until)) ||
    (from !== undefined && until !== undefined && from >= until) ||
    (templateId !== undefined && templateId !== null && !stageId(templateId)))
    throw Errors.badRequest('Invalid review overview period or route');
  const filter: LiveReviewOverviewRequest = {
    ...(from !== undefined && { from }),
    ...(until !== undefined && { until }),
    ...(templateId !== undefined && { templateId }),
    ...series(boundaries, from, until),
  };
  if (compare !== undefined) {
    if (!hasFields(compare, ['from', 'until', 'boundaries'])) throw Errors.badRequest('Invalid comparison filter');
    const { from: start, until: end } = compare;
    if (!instant(start) || !instant(end) || start >= end) throw Errors.badRequest('Invalid comparison period');
    filter.compare = { from: start, until: end, ...series(compare.boundaries, start, end) };
  }
  if (details !== undefined) filter.details = detailsRequest(details, filter);
  return filter;
}

function mean() {
  let count = 0, average = 0;
  return {
    add(ms: number) { average += (ms - average) / ++count; },
    read() { return count ? Math.round(average) : null; },
  };
}

/** Event pages are ordered by path and descending version. A document can
 * contribute many rounds but never reappears after the scan moves past it.
 * Each counter therefore needs only the last contributing path. */
function measures() {
  const decision = mean(), publication = mean();
  let lastPath: string | undefined;
  const totals: LiveReviewTotals = {
    reviewedDocuments: 0, rounds: 0, active: 0, awaitingPublication: 0,
    published: 0, changesRequested: 0, withdrawn: 0, overdue: 0, pendingVotes: 0,
    delegations: 0, reassignments: 0, onTime: 0, deadlines: 0, clockSkew: 0,
    averageDecisionMs: null, averagePublicationDelayMs: null,
  };
  return {
    record(path: string, round: LiveReviewRound) {
      if (path !== lastPath) {
        totals.reviewedDocuments++;
        lastPath = path;
      }
      totals.rounds++;
      totals[round.outcome === 'approved' ? 'awaitingPublication' : round.outcome]++;
      totals.reassignments += round.reassignments;
      totals.delegations += round.delegations;
      if (round.clockSkew) totals.clockSkew++;
      else if (round.decisionAt !== undefined && round.outcome !== 'withdrawn') {
        decision.add(round.decisionAt - round.startedAt);
        if (round.publishedAt !== undefined) publication.add(round.publishedAt - round.decisionAt);
      }
      if (round.outcome === 'active' && !round.stages.length) totals.pendingVotes++;
      return totals;
    },
    finish(): LiveReviewTotals {
      return { ...totals, averageDecisionMs: decision.read(), averagePublicationDelayMs: publication.read() };
    },
  };
}

function period({ from, until, boundaries }: Pick<LiveReviewOverviewFilter, 'from' | 'until' | 'boundaries'>) {
  const overall = measures();
  const buckets = boundaries?.slice(1).map((end, i) => ({ from: boundaries[i]!, until: end, stats: measures() }));
  return {
    record(path: string, round: LiveReviewRound, targets: LiveReviewTotals[]) {
      const at = round.startedAt;
      if ((from !== undefined && at < from) || (until !== undefined && at >= until)) return false;
      targets.push(overall.record(path, round));
      if (buckets) {
        // Local days can differ in length, especially at daylight-saving transitions.
        let low = 0, high = buckets.length;
        while (low < high) {
          const mid = Math.floor((low + high) / 2);
          if (at >= buckets[mid]!.until) low = mid + 1;
          else high = mid;
        }
        const bin = buckets[low];
        if (bin && at >= bin.from) targets.push(bin.stats.record(path, round));
      }
      return true;
    },
    finish: overall.finish,
    trend(): LiveReviewBucket[] | undefined {
      return buckets?.map(bin => ({ from: bin.from, until: bin.until, ...bin.stats.finish() }));
    },
  };
}

function aggregate({ details, ...filter }: LiveReviewOverviewRequest, corpus: string, userId: string) {
  const observedAt = Date.now();
  const main = period(filter);
  const comparison = filter.compare && period(filter.compare);
  const detail = details && reviewDetails(details, filter, observedAt, corpus, userId);
  let nextDeadline: number | undefined;
  const groups = new Map<string, { row: Stage; timing: ReturnType<typeof mean> }>();
  const choices = new Map<string, { label: string; at: number }>();
  const totals = { documents: 0, fixed: false, moreTemplates: false };
  // Include only labels actually recorded on accessible submissions. The
  // configured catalogue may contain unseen drafts or omit retired routes.
  function remember(id: string, label: string, at: number) {
    const latest = choices.get(id);
    if (latest && (latest.at > at || (latest.at === at && latest.label <= label))) return;
    if (!latest && choices.size === TOP_TEMPLATES) {
      totals.moreTemplates = true;
      let drop = '';
      for (const key of choices.keys()) if (key !== filter.templateId && key > drop) drop = key;
      if (id !== filter.templateId && id > drop) return;
      choices.delete(drop);
    }
    choices.set(id, { label, at });
  }
  function stageGroup(label: string) {
    let group = groups.get(label);
    if (!group) {
      group = { row: { label, active: 0, overdue: 0, decisions: 0, averageDecisionMs: null }, timing: mean() };
      groups.set(label, group);
    }
    return group;
  }
  function record(path: string, head: Head, round: LiveReviewRound, templateId: string | undefined, action: LiveWorkflowAction) {
    detail?.record(path, head, round, templateId, action);
    if (templateId) remember(templateId, round.templateLabel!, round.startedAt);
    else totals.fixed = true;
    if (filter.templateId !== undefined && filter.templateId !== (templateId ?? null)) return;

    // At most two periods and one bucket in each can include this submission.
    // Share stage measurements between all matches, including overlapping windows.
    const targets: LiveReviewTotals[] = [];
    const selected = main.record(path, round, targets);
    comparison?.record(path, round, targets);
    if (!targets.length) return;
    for (const stage of round.stages) {
      if (stage.outcome === 'withdrawn') continue;
      const group = selected ? stageGroup(stage.label) : undefined;
      if (stage.outcome === 'active') {
        if (group) group.row.active++;
        for (const target of targets) target.pendingVotes += stage.quorum - stage.approvals;
        if (!round.clockSkew && stage.dueAt !== undefined) {
          if (stage.dueAt < observedAt) {
            if (group) group.row.overdue++;
            for (const target of targets) target.overdue++;
          } else if (nextDeadline === undefined || stage.dueAt < nextDeadline) nextDeadline = stage.dueAt;
        }
      } else {
        if (group) group.row.decisions++;
        if (round.clockSkew) continue;
        group?.timing.add(stage.closedAt! - stage.openedAt);
        if (stage.dueAt !== undefined) {
          for (const target of targets) {
            target.deadlines++;
            if (stage.closedAt! <= stage.dueAt) target.onTime++;
          }
        }
      }
    }
  }
  return {
    totals, record,
    finish(onDeadline?: (dueAt: number) => void): LiveReviewOverview {
      const templates = [...choices.keys()].sort().map(id => ({ id, label: choices.get(id)!.label }));
      const stages = [...groups.values()].map(({ row, timing }) => ({ ...row, averageDecisionMs: timing.read() }))
        .sort((a, b) => b.active - a.active || b.overdue - a.overdue ||
          (b.averageDecisionMs ?? -1) - (a.averageDecisionMs ?? -1) || a.label.localeCompare(b.label))
        .slice(0, TOP_STAGES);
      const trend = main.trend(), comparisonTrend = comparison?.trend(), page = detail?.finish();
      if (nextDeadline !== undefined) onDeadline?.(nextDeadline);
      return {
        observedAt, filter, templates, stages, ...totals, ...main.finish(),
        ...(comparison && { comparison: comparison.finish() }),
        ...(trend && { trend }), ...(comparisonTrend && { comparisonTrend }),
        ...(page && { details: page }),
      };
    },
  };
}

/** Plan batches before loading Markdown. Large chapters cannot multiply
 * the memory budget by the number of documents or votes. */
function* batches(rows: Snapshot[]) {
  let start = 0, bytes = 0;
  for (const [i, row] of rows.entries()) {
    const size = Number(row.bytes);
    if (!Number.isSafeInteger(size) || size < 0 || size > MAX_DOCUMENT_BYTES) throw Error('Invalid review source size');
    if (bytes + size > 2 * MAX_DOCUMENT_BYTES) {
      yield rows.slice(start, i);
      start = i;
      bytes = 0;
    }
    bytes += size;
  }
  if (start < rows.length) yield rows.slice(start);
}

// Await each SQL statement before unwinding the transaction. A cancelled
// report must neither start a new batch nor parse the one still in flight.
async function readHeads(tx: Tx, corpus: string, paths: Snapshot[], allowed: Access, signal: AbortSignal) {
  const heads: Visible = new Map();
  for (const page of batches(paths)) {
    signal.throwIfAborted();
    const rows = await tx.selectFrom('lumen_documents').selectAll().where('corpus', '=', corpus)
      .where('path', 'in', page.map(r => r.path)).execute();
    if (rows.length !== page.length) throw Error('Incomplete document inventory');
    for (const row of rows) {
      signal.throwIfAborted();
      const { content, revision, hash } = asRevision(row);
      if (allowed(content)) heads.set(row.path, { revision, hash });
    }
  }
  return heads;
}

const key = (row: { path: string; revision: number }) => row.revision + '/' + row.path;
async function readHistory(tx: Tx, corpus: string, refs: WorkflowRow[], allowed: Access, signal: AbortSignal) {
  const hashes = new Map<string, string>();
  if (!refs.length) return hashes;
  const history = (items: Snapshot[] | WorkflowRow[]) => tx.selectFrom('lumen_document_revisions')
    .where('corpus', '=', corpus).where(eb => eb.or(items.map(item =>
      eb.and([eb('path', '=', item.path), eb('revision', '=', item.revision)]))));
  const sizes = await history(refs).select(['path', 'revision', 'bytes']).execute();
  if (sizes.length !== refs.length) throw Error('Missing reviewed revision');
  for (const page of batches(sizes)) {
    signal.throwIfAborted();
    const sources = await history(page).selectAll().execute();
    if (sources.length !== page.length) throw Error('Missing review source');
    for (const row of sources) {
      signal.throwIfAborted();
      const { content, hash } = asRevision(row);
      if (allowed(content)) hashes.set(key(row), hash);
    }
  }
  return hashes;
}

/** Walk entire rounds with one bounded carry across SQL pages. Check both
 * the current access grant and the original revision before counting. */
async function scan(tx: Tx, corpus: string, heads: Visible, policy: LiveWorkflowOptions,
  allowed: Access, result: ReturnType<typeof aggregate>, signal: AbortSignal, onVisible?: VisibleDocument) {
  if (!heads.size) return;
  const events = tx.selectFrom('lumen_workflow_events').selectAll().where('corpus', '=', corpus)
    .where('path', 'in', [...heads.keys()]).orderBy('path').orderBy('version', 'desc').limit(EVENT_BATCH);
  let last: WorkflowRow | undefined;
  let carry: WorkflowRow[] = [];
  const newest = new Map<string, number>();
  for (;;) {
    signal.throwIfAborted();
    const cursor: WorkflowRow | undefined = last;
    const page: WorkflowRow[] = await (cursor ? events.where(eb => eb.or([eb('path', '>', cursor.path),
      eb.and([eb('path', '=', cursor.path), eb('version', '<', cursor.version)])])) : events).execute();
    signal.throwIfAborted();
    const groups: WorkflowRow[][] = [];
    const historical = new Map<string, WorkflowRow>();
    for (const row of page) {
      if (!newest.has(row.path)) {
        const head = heads.get(row.path)!;
        currentStatus(row, head.revision, head.hash);
        newest.set(row.path, row.version);
      }
      if (last && (last.path === row.path ? row.version !== last.version - 1 : last.version !== 1 || carry.length))
        throw Error('Incomplete review history');
      if (carry.length >= MAX_DECISIONS) throw Error('Review round too long');
      carry.push(row);
      last = row;
      if (row.action !== 'submit') continue;
      const head = heads.get(row.path)!;
      if (Number(row.revision) > head.revision) throw Error('Unknown review revision');
      if (Number(row.revision) !== head.revision) historical.set(key(row), row);
      groups.push(carry);
      carry = [];
    }
    const history = await readHistory(tx, corpus, [...historical.values()], allowed, signal);
    signal.throwIfAborted();
    for (const group of groups) {
      const row = group.at(-1)!;
      const current = heads.get(row.path)!;
      const hash = Number(row.revision) === current.revision ? current.hash : history.get(key(row));
      if (!hash) continue;
      if (row.hash !== hash) throw Error('Workflow history snapshot mismatch');
      verifyDecision(group, 0);
      // Filtering individual events in SQL would split rounds and bypass
      // the receipt and path checks on decisions outside the selected dates.
      const timeline = group.map(event => workflowEvent(event, policy));
      if (!timeline.every(event => instant(event.createdAt))) throw Error('Invalid review timestamp');
      const round = summarize(timeline);
      if (round.last !== newest.get(row.path) && (round.outcome === 'active' || round.outcome === 'approved'))
        throw Error('Unclosed historical review');
      result.record(row.path, current, round, timeline.at(-1)!.templateId, timeline[0]!.action);
    }
    if (page.length < EVENT_BATCH) break;
  }
  if (carry.length || (last && last.version !== 1)) throw Error('Incomplete review history');
  if (onVisible) for (const [path, head] of heads) onVisible(sha256(path), path, head.revision, newest.get(path) ?? 0);
}

export function reviewOverview(db: Kysely<LumenAuthoringDatabase>, corpus: string, userId: string, policy: LiveWorkflowOptions,
  allowed: Access, signal: AbortSignal, filter: LiveReviewOverviewRequest,
  onVisible?: VisibleDocument, onDeadline?: (dueAt: number) => void): Promise<LiveReviewOverview> {
  signal.throwIfAborted();
  return db.transaction().setIsolationLevel('serializable').execute(async tx => {
    const result = aggregate(filter, corpus, userId);
    const docs = tx.selectFrom('lumen_documents').where('corpus', '=', corpus)
      .select(['path', 'revision', 'bytes']).orderBy('path').limit(DOCUMENT_BATCH);
    let after: string | undefined;
    for (;;) {
      signal.throwIfAborted();
      const rows: Snapshot[] = await (after ? docs.where('path', '>', after) : docs).execute();
      const heads = await readHeads(tx, corpus, rows, allowed, signal);
      result.totals.documents += heads.size;
      await scan(tx, corpus, heads, policy, allowed, result, signal, onVisible);
      if (rows.length < DOCUMENT_BATCH) break;
      after = rows.at(-1)!.path;
    }
    signal.throwIfAborted();
    return result.finish(onDeadline);
  });
}
