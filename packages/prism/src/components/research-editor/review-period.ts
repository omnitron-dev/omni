import { operationId } from './review-channel.js';
import type { ResearchReviewOverviewFilter } from './review-overview.js';

export const allReviews = { start: '', end: '', route: '', id: '' };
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
export function periodFilter({ start, end, route, id }: ReviewPeriod): ResearchReviewOverviewFilter | undefined {
  // The first selectable local day can start before the server's Unix epoch.
  const from = start ? Math.max(0, day(start)) : undefined;
  const until = end ? day(end, true) : undefined;
  if ((from !== undefined && !(from >= 0)) || (until !== undefined && !(until > 0)) || (start && end && start > end))
    return undefined;
  const templateId = route === '*' ? null : route === '?' ? id : route || undefined;
  if (templateId != null && !operationId(templateId)) return undefined;
  return {
    ...(from !== undefined && { from }),
    ...(until !== undefined && { until }),
    ...(templateId !== undefined && { templateId }),
  };
}
