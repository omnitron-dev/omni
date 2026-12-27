import { createHash } from 'node:crypto';
import { Errors } from '@omnitron-dev/titan/errors';
import type {
  LiveReviewDetail, LiveReviewDetails, LiveReviewDetailsRequest, LiveReviewOverviewFilter,
  LiveReviewRound, LiveWorkflowAction,
} from '../types.js';
import { sha256 } from './channels.js';

const CURSOR = /^1\.([1-9]\d{0,15})\.[0-9a-f]{64}$/;
const FIELDS = new Set(['period', 'bucket', 'metric', 'limit', 'after']);
const METRICS = new Set(['active', 'overdue', 'awaitingPublication', 'approved', 'published', 'changesRequested', 'withdrawn']);

/** Copy only validated primitives before the first asynchronous read. */
export function detailsRequest(input: unknown, filter: LiveReviewOverviewFilter): LiveReviewDetailsRequest {
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
    (Object.getPrototypeOf(input) !== Object.prototype && Object.getPrototypeOf(input) !== null) ||
    Object.keys(input).some(k => !FIELDS.has(k))) throw Errors.badRequest('Invalid review details request');
  const { period, bucket, metric, after, limit } = input as LiveReviewDetailsRequest;
  const window = period === 'comparison' ? filter.compare : filter;
  if (!window || (period !== undefined && period !== 'primary' && period !== 'comparison') ||
    (bucket !== undefined && (!Number.isSafeInteger(bucket) || bucket < 0 || !window.boundaries ||
      bucket >= window.boundaries.length - 1)) ||
    (metric !== undefined && !METRICS.has(metric)) ||
    (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1 || limit > 50)) ||
    (after !== undefined && (typeof after !== 'string' || !Number.isSafeInteger(Number(CURSOR.exec(after)?.[1])))))
    throw Errors.badRequest('Invalid review details scope, page size or cursor');
  return { period, bucket, metric, after, limit };
}

type Summary = Omit<LiveReviewDetail, 'latest'>;

/** The authorized scanner emits one document at a time, newest decision
 * first, even across SQL pages. Retain one accumulator plus the requested
 * page. A cursor is a consistency check and never a grant of access. */
export function reviewDetails(input: LiveReviewDetailsRequest, filter: LiveReviewOverviewFilter,
  observedAt: number, corpus: string, userId: string) {
  const { period = 'primary', bucket, metric, after, limit = 20 } = input;
  const window = period === 'comparison' ? filter.compare! : filter;
  const from = bucket === undefined ? window.from : window.boundaries![bucket];
  const until = bucket === undefined ? window.until : window.boundaries![bucket + 1];
  const offset = after ? Number(CURSOR.exec(after)![1]) : 0;
  const digest = createHash('sha256').update(JSON.stringify([
    'lumen.review-details.v1', corpus, userId, filter, period, bucket, metric,
  ]));
  const items: LiveReviewDetail[] = [];
  let total = 0;
  let current: Summary | undefined;
  let latest: LiveReviewDetail['latest'] | undefined;

  function flush() {
    if (!current || !latest) return;
    // A text-only autosave leaves the review list unchanged. Each new read
    // still checks both ACLs and returns the current head for each row.
    const { headRevision: _revision, ...counts } = current;
    digest.update(JSON.stringify([counts, latest]));
    if (++total > offset && items.length < limit) items.push({ ...current, latest });
  }

  function record(docId: string, head: { revision: number }, round: LiveReviewRound,
    templateId: string | undefined, action: LiveWorkflowAction) {
    if ((from !== undefined && round.startedAt < from) || (until !== undefined && round.startedAt >= until) ||
      (filter.templateId !== undefined && filter.templateId !== (templateId ?? null))) return;
    if (current?.docId !== docId) {
      flush();
      latest = undefined;
      current = {
        docId, headRevision: head.revision, rounds: 0, active: 0, overdue: 0, awaitingPublication: 0,
        published: 0, changesRequested: 0, withdrawn: 0, pendingVotes: 0,
      };
    }
    const status = round.outcome === 'approved' ? 'awaitingPublication' : round.outcome;
    current.rounds++;
    current[status]++;
    const active = round.stages.find(stage => stage.outcome === 'active');
    const overdue = !round.clockSkew && active?.dueAt !== undefined && active.dueAt < observedAt;
    if (overdue) current.overdue++;
    if (status === 'active') current.pendingVotes += active ? active.quorum - active.approvals : 1;
    if (latest || !(metric === undefined || metric === status || (metric === 'overdue' && overdue) ||
      (metric === 'approved' && (status === 'published' || status === 'awaitingPublication')))) return;
    latest = {
      version: round.last, action, revision: round.revision, outcome: round.outcome, startedAt: round.startedAt,
      ...(round.templateLabel !== undefined && { templateLabel: round.templateLabel }),
    };
  }

  function finish(): LiveReviewDetails {
    flush();
    const fingerprint = digest.digest('hex');
    const cursor = (position: number) => '1.' + position + '.' + sha256(fingerprint + '/' + position);
    if (after && (after !== cursor(offset) || offset >= total))
      throw Errors.conflict('Review details changed. Restart at the first page');
    const end = offset + items.length;
    return { total, items, ...(end < total && { next: cursor(end) }) };
  }
  return { record, finish };
}
