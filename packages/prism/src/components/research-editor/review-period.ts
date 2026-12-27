import { operationId } from './review-channel.js';
import type { ResearchReviewOverviewFilter } from './review-overview.js';

export const allReviews = { start: '', end: '', route: '', id: '', compare: false, compareStart: '', compareEnd: '' };
export type ReviewPeriod = typeof allReviews;

function day(input: string, after = false) {
  if (!/^\d{4}-\d\d-\d\d$/.test(input)) return NaN;
  const [year, month, date] = input.split('-').map(Number);
  const local = new Date(year, month - 1, date);
  if (year < 1970 || local.getFullYear() !== year || local.getMonth() !== month - 1 || local.getDate() !== date)
    return NaN;
  // Calendar arithmetic handles 23/25-hour days and midnight offsets.
  return new Date(year, month - 1, date + Number(after)).getTime();
}
export function periodFilter({
  start,
  end,
  route,
  id,
  compare,
  compareStart,
  compareEnd,
}: ReviewPeriod): ResearchReviewOverviewFilter | undefined {
  // The first selectable local day can start before the server's Unix epoch.
  const from = start ? Math.max(0, day(start)) : undefined;
  const until = end ? day(end, true) : undefined;
  if ((from !== undefined && !(from >= 0)) || (until !== undefined && !(until > 0)) || (start && end && start > end))
    return undefined;
  const otherFrom = compare ? Math.max(0, day(compareStart)) : 0;
  const otherUntil = compare ? day(compareEnd, true) : 0;
  if (compare && (from === undefined || until === undefined || !(otherFrom < otherUntil))) return undefined;
  const templateId = route === '*' ? null : route === '?' ? id : route || undefined;
  if (templateId != null && !operationId(templateId)) return undefined;
  return {
    ...(compare && { compare: { from: otherFrom, until: otherUntil } }),
    ...(from !== undefined && { from }),
    ...(until !== undefined && { until }),
    ...(templateId !== undefined && { templateId }),
  };
}

const offset = (date: Date, days: number) => new Date(date.getFullYear(), date.getMonth(), date.getDate() + days);
const ordinal = (date: Date) => Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / 86400000;
const field = (date: Date) =>
  [date.getFullYear(), String(date.getMonth() + 1).padStart(2, '0'), String(date.getDate()).padStart(2, '0')].join('-');

export function recentDays(value: ReviewPeriod, days: number, now = new Date()): ReviewPeriod {
  const current = { ...value, start: field(offset(now, 1 - days)), end: field(now) };
  return value.compare ? previousPeriod(current) : current;
}
export function previousPeriod(value: ReviewPeriod, now = new Date()): ReviewPeriod {
  const start = value.start ? new Date(day(value.start)) : undefined;
  const end = value.end ? new Date(day(value.end)) : undefined;
  if (!start || !end || !(start <= end)) return previousPeriod(recentDays({ ...value, compare: false }, 7, now));
  return {
    ...value,
    compare: true,
    compareStart: field(offset(start, ordinal(start) - ordinal(end) - 1)),
    compareEnd: field(offset(start, -1)),
  };
}

function windowOf(from: number | undefined, until: number | undefined, now: Date) {
  const tomorrow = offset(now, 1).getTime();
  const end = until ?? (from !== undefined && from >= tomorrow ? offset(new Date(from), 14).getTime() : tomorrow);
  const start = from ?? Math.max(0, offset(new Date(end), -14).getTime());
  const days = Math.max(1, ordinal(new Date(end)) - ordinal(new Date(start)));
  return { start, end, days };
}
function boundaries({ start, end, days }: ReturnType<typeof windowOf>, size: number) {
  const values = [start];
  for (let i = 1; i < size; i++) {
    const next =
      days === 1
        ? Math.round(start + ((end - start) * i) / size)
        : offset(new Date(start), Math.round((days * i) / size)).getTime();
    if (next > values[values.length - 1] && next < end) values.push(next);
  }
  values.push(end);
  return values;
}
/** Limit the number of selectable bars on a phone. Closed ranges cover the
 * complete period; open ranges have an explicitly labelled calendar window. */
export function chartFilter(filter: ResearchReviewOverviewFilter, now = new Date()): ResearchReviewOverviewFilter {
  const main = windowOf(filter.from, filter.until, now);
  const compare = filter.compare;
  const other = compare && windowOf(compare.from, compare.until, now);
  const n = Math.min(7, main.days === 1 ? 6 : main.days, other ? (other.days === 1 ? 6 : other.days) : 7);
  return {
    ...filter,
    boundaries: boundaries(main, n),
    ...(compare && other && { compare: { ...compare, boundaries: boundaries(other, n) } }),
  };
}
