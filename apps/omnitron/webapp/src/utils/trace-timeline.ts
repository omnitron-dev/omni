import type { Trace, TraceFilter, TraceSpan } from '@omnitron-dev/omnitron/dto/services';

export function traceHref(traceId: string): string {
  return '/traces?' + new URLSearchParams({ trace: traceId });
}

export function verifyTrace(trace: Trace, expectedId = trace?.traceId): Trace {
  if (!expectedId || trace?.traceId !== expectedId || !Array.isArray(trace.spans) ||
      trace.spans.some(span => span.traceId !== expectedId))
    throw new Error('The controller returned incomplete or mismatched trace data.');
  return trace;
}

export function spanMatches(span: TraceSpan, filter: TraceFilter): boolean {
  // queryTraces matches one span, then returns every span of the trace.
  return (!filter.service || span.serviceName === filter.service)
    && (!filter.operation || span.operationName === filter.operation)
    && (filter.minDuration == null || span.duration >= filter.minDuration);
}

export function spanDuration(ms: number) {
  if (!Number.isFinite(ms) || ms < 0) return 'Unknown';
  if (ms > 0 && ms < 0.01) return '<0.01 ms';
  if (ms < 1000) return Number(ms.toFixed(2)) + ' ms';
  return Number((ms / 1000).toFixed(2)) + ' s';
}

/**
 * Keep one row per observation, ordered by start. Parent IDs describe links,
 * not traversal instructions. Missing, repeated or cyclic IDs must never drop
 * a span or let a malformed trace consume the call stack.
 */
export function traceTimeline(spans: readonly TraceSpan[]) {
  const parents = new Map<string, TraceSpan | null>();
  let first = Infinity;
  let last = -Infinity;
  const rows = spans.map((span, index) => {
    parents.set(span.spanId, parents.has(span.spanId) ? null : span);
    const start = Date.parse(span.startTime);
    const end = Date.parse(span.endTime);
    const valid = Number.isFinite(start) && Number.isFinite(end) && end >= start;
    if (valid) {
      first = Math.min(first, start);
      last = Math.max(last, end);
    }
    return { span, index, start, end, valid };
  });
  const total = last - first;
  const order = (time: number) => Number.isFinite(time) ? time : Infinity;
  return rows.sort((a, b) => order(a.start) - order(b.start) || a.index - b.index).map(row => {
    const { span, start, end, valid } = row;
    const parent = span.parentSpanId ? parents.get(span.parentSpanId) : undefined;
    const source = !span.parentSpanId ? 'Root'
      : parent === null ? 'Ambiguous parent'
      : !parent ? 'Parent unavailable'
      : parent === span ? 'Self reference'
      : parent.serviceName + ' · ' + parent.operationName;
    const timing = valid ? {
      offset: start - first,
      left: total > 0 ? (start - first) * 100 / total : 0,
      width: total > 0 ? (end - start) * 100 / total : 0,
    } : null;
    return { span, index: row.index, source, timing };
  });
}
