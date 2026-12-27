import { describe, expect, it } from 'vitest';
import type { Trace, TraceSpan } from '@omnitron-dev/omnitron/dto/services';
import { spanDuration, spanMatches, traceHref, traceTimeline, verifyTrace } from './trace-timeline';

function span(spanId: string, parentSpanId: string | null = null, start = 0): TraceSpan {
  return {
    spanId, traceId: 't1', parentSpanId, serviceName: 'reader', operationName: 'find', tags: {},
    startTime: new Date(start).toISOString(), endTime: new Date(start + 2).toISOString(), duration: 2, status: 'ok',
  };
}

describe('trace observations', () => {
  it('keeps every observation across missing parents, duplicate IDs and cycles', () => {
    const rows = traceTimeline([span('orphan', 'unknown', 9), span('root'), span('a', 'b'), span('b', 'a'),
      span('child', 'root'), span('dup'), span('dup'), span('ambiguous', 'dup'), span('self', 'self')]);
    expect(rows.map(row => row.span.spanId)).toEqual(['root', 'a', 'b', 'child', 'dup', 'dup', 'ambiguous', 'self', 'orphan']);
    expect(rows[3]!.source).toBe('reader · find');
    expect(rows[6]!.source).toBe('Ambiguous parent');
    expect(rows[7]!.source).toBe('Self reference');
    expect(rows[8]!.source).toBe('Parent unavailable');
    expect(rows[8]!.timing?.offset).toBe(9);
  });

  it('places observed start and end times independently of reported duration and excludes invalid clocks', () => {
    const rows = traceTimeline([{ ...span('root'), duration: 2400 }, span('child', 'root', 6),
      { ...span('missing'), endTime: '' }, { ...span('invalid'), startTime: 'invalid' }]);
    expect(rows.map(row => row.timing)).toEqual([
      { offset: 0, left: 0, width: 25 }, null, { offset: 6, left: 75, width: 25 }, null,
    ]);
    const instant = span('instant');
    expect(traceTimeline([{ ...instant, endTime: instant.startTime }])[0]!.timing).toEqual({ offset: 0, left: 0, width: 0 });
    expect(spanDuration(0)).toBe('0 ms');
    expect(spanDuration(0.25)).toBe('0.25 ms');
    expect(spanDuration(-1)).toBe('Unknown');
  });

  it('supports a deeply nested request without recursion', () => {
    const rows = traceTimeline(Array.from({ length: 12000 }, (_, i) => span(String(i), i ? String(i - 1) : null, i)));
    expect(rows.at(-1)?.timing?.offset).toBe(11999);
  });

  it('matches all exact predicates on a single span', () => {
    const query = { service: 'reader', operation: 'find', minDuration: 1.5 };
    expect(spanMatches(span('1'), query)).toBe(true);
    expect(spanMatches({ ...span('1'), serviceName: 'Reader' }, query)).toBe(false);
    expect(spanMatches({ ...span('1'), duration: 1.4 }, query)).toBe(false);
  });

  it('refuses a different trace, including foreign spans, before disclosure', () => {
    const trace: Trace = { ...span('entry'), spans: [span('entry')] };
    expect(verifyTrace(trace, 't1')).toBe(trace);
    expect(() => verifyTrace(trace, 'missing')).toThrow(/mismatched/);
    expect(() => verifyTrace({ ...trace, spans: [{ ...span('other'), traceId: 't2' }] })).toThrow(/mismatched/);
    expect(traceHref('log/x?team=1&nested=2')).toBe('/traces?trace=log%2Fx%3Fteam%3D1%26nested%3D2');
  });
});
