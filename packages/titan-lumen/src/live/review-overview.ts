import { Errors } from '@omnitron-dev/titan/errors';
import type { Kysely, Transaction } from '@omnitron-dev/titan-database';
import type { LiveReviewOverview, LiveReviewOverviewFilter, LiveReviewRound, LiveWorkflowOptions } from '../types.js';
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

/** Capture only the three allowed primitives before the first async lookup. */
export function overviewFilter(input: LiveReviewOverviewFilter): LiveReviewOverviewFilter {
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
    (Object.getPrototypeOf(input) !== Object.prototype && Object.getPrototypeOf(input) !== null) ||
    Object.keys(input).some(k => !['from', 'until', 'templateId'].includes(k)))
    throw Errors.badRequest('Invalid review overview filter');
  const { from, until, templateId } = input;
  if ((from !== undefined && !instant(from)) || (until !== undefined && !instant(until)) ||
    (from !== undefined && until !== undefined && from >= until) ||
    (templateId !== undefined && templateId !== null && !stageId(templateId)))
    throw Errors.badRequest('Invalid review overview period or route');
  return {
    ...(from !== undefined && { from }),
    ...(until !== undefined && { until }),
    ...(templateId !== undefined && { templateId }),
  };
}

function mean() {
  let count = 0, average = 0;
  return {
    add(ms: number) { average += (ms - average) / ++count; },
    read() { return count ? Math.round(average) : null; },
  };
}

function aggregate(filter: LiveReviewOverviewFilter) {
  const decision = mean(), publication = mean();
  let nextDeadline: number | undefined;
  const groups = new Map<string, { row: Stage; timing: ReturnType<typeof mean> }>();
  const choices = new Map<string, { label: string; at: number }>();
  const totals: LiveReviewOverview = {
    observedAt: Date.now(), documents: 0, reviewedDocuments: 0, rounds: 0, active: 0, awaitingPublication: 0,
    filter, templates: [], fixed: false, moreTemplates: false,
    published: 0, changesRequested: 0, withdrawn: 0, overdue: 0, pendingVotes: 0, delegations: 0, reassignments: 0,
    onTime: 0, deadlines: 0, clockSkew: 0, averageDecisionMs: null, averagePublicationDelayMs: null, stages: [],
  };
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
  function record(round: LiveReviewRound, templateId: string | undefined) {
    if (templateId) remember(templateId, round.templateLabel!, round.startedAt);
    else totals.fixed = true;
    if ((filter.from !== undefined && round.startedAt < filter.from) ||
      (filter.until !== undefined && round.startedAt >= filter.until) ||
      (filter.templateId !== undefined && filter.templateId !== (templateId ?? null))) return false;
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
    for (const stage of round.stages) {
      if (stage.outcome === 'withdrawn') continue;
      const { label } = stage;
      let group = groups.get(label);
      if (!group) {
        group = { row: { label, active: 0, overdue: 0, decisions: 0, averageDecisionMs: null }, timing: mean() };
        groups.set(label, group);
      }
      if (stage.outcome === 'active') {
        group.row.active++;
        totals.pendingVotes += stage.quorum - stage.approvals;
        if (!round.clockSkew && stage.dueAt !== undefined) {
          if (stage.dueAt < totals.observedAt) {
            group.row.overdue++;
            totals.overdue++;
          } else if (nextDeadline === undefined || stage.dueAt < nextDeadline) nextDeadline = stage.dueAt;
        }
      } else {
        group.row.decisions++;
        if (round.clockSkew) continue;
        group.timing.add(stage.closedAt! - stage.openedAt);
        if (stage.dueAt !== undefined) {
          totals.deadlines++;
          if (stage.closedAt! <= stage.dueAt) totals.onTime++;
        }
      }
    }
    return true;
  }
  return {
    totals, record,
    finish(onDeadline?: (dueAt: number) => void) {
      totals.templates = [...choices.keys()].sort().map(id => ({ id, label: choices.get(id)!.label }));
      totals.averageDecisionMs = decision.read();
      totals.averagePublicationDelayMs = publication.read();
      totals.stages = [...groups.values()].map(({ row, timing }) => ({ ...row, averageDecisionMs: timing.read() }))
        .sort((a, b) => b.active - a.active || b.overdue - a.overdue ||
          (b.averageDecisionMs ?? -1) - (a.averageDecisionMs ?? -1) || a.label.localeCompare(b.label))
        .slice(0, TOP_STAGES);
      if (nextDeadline !== undefined) onDeadline?.(nextDeadline);
      return totals;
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

async function readHeads(tx: Tx, corpus: string, paths: Snapshot[], allowed: Access) {
  const heads: Visible = new Map();
  for (const page of batches(paths)) {
    const rows = await tx.selectFrom('lumen_documents').selectAll().where('corpus', '=', corpus)
      .where('path', 'in', page.map(r => r.path)).execute();
    if (rows.length !== page.length) throw Error('Incomplete document inventory');
    for (const row of rows) {
      const { content, revision, hash } = asRevision(row);
      if (allowed(content)) heads.set(row.path, { revision, hash });
    }
  }
  return heads;
}

const key = (row: { path: string; revision: number }) => row.revision + '/' + row.path;
async function readHistory(tx: Tx, corpus: string, refs: WorkflowRow[], allowed: Access) {
  const hashes = new Map<string, string>();
  if (!refs.length) return hashes;
  const history = (items: Snapshot[] | WorkflowRow[]) => tx.selectFrom('lumen_document_revisions')
    .where('corpus', '=', corpus).where(eb => eb.or(items.map(item =>
      eb.and([eb('path', '=', item.path), eb('revision', '=', item.revision)]))));
  const sizes = await history(refs).select(['path', 'revision', 'bytes']).execute();
  if (sizes.length !== refs.length) throw Error('Missing reviewed revision');
  for (const page of batches(sizes)) {
    const sources = await history(page).selectAll().execute();
    if (sources.length !== page.length) throw Error('Missing review source');
    for (const row of sources) {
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
  const counted = new Set<string>();
  let last: WorkflowRow | undefined;
  let carry: WorkflowRow[] = [];
  const newest = new Map<string, number>();
  for (;;) {
    signal.throwIfAborted();
    const cursor: WorkflowRow | undefined = last;
    const page: WorkflowRow[] = await (cursor ? events.where(eb => eb.or([eb('path', '>', cursor.path),
      eb.and([eb('path', '=', cursor.path), eb('version', '<', cursor.version)])])) : events).execute();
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
    const history = await readHistory(tx, corpus, [...historical.values()], allowed);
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
      if (result.record(round, timeline.at(-1)!.templateId)) counted.add(row.path);
    }
    if (page.length < EVENT_BATCH) break;
  }
  if (carry.length || (last && last.version !== 1)) throw Error('Incomplete review history');
  result.totals.reviewedDocuments += counted.size;
  if (onVisible) for (const [path, head] of heads) onVisible(sha256(path), path, head.revision, newest.get(path) ?? 0);
}

export function reviewOverview(db: Kysely<LumenAuthoringDatabase>, corpus: string, policy: LiveWorkflowOptions,
  allowed: Access, signal: AbortSignal, filter: LiveReviewOverviewFilter,
  onVisible?: VisibleDocument, onDeadline?: (dueAt: number) => void): Promise<LiveReviewOverview> {
  return db.transaction().setIsolationLevel('serializable').execute(async tx => {
    const result = aggregate(filter);
    const docs = tx.selectFrom('lumen_documents').where('corpus', '=', corpus)
      .select(['path', 'revision', 'bytes']).orderBy('path').limit(DOCUMENT_BATCH);
    let after: string | undefined;
    for (;;) {
      signal.throwIfAborted();
      const rows: Snapshot[] = await (after ? docs.where('path', '>', after) : docs).execute();
      const heads = await readHeads(tx, corpus, rows, allowed);
      result.totals.documents += heads.size;
      await scan(tx, corpus, heads, policy, allowed, result, signal, onVisible);
      if (rows.length < DOCUMENT_BATCH) break;
      after = rows.at(-1)!.path;
    }
    return result.finish(onDeadline);
  });
}
