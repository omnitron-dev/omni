import { describe, expect, it } from 'vitest';
import { createResearchQuoteMapper } from './index.js';

describe('createResearchQuoteMapper', () => {
  const before = { revision: 'a', source: 'go go' };
  const after = { revision: 'b', source: 'go [go] go' };
  const second = { revision: 'a', from: 3, to: 5 };
  const edits = [
    { fromA: 3, toA: 3, fromB: 3, toB: 4 },
    { fromA: 5, toA: 5, fromB: 6, toB: 10 },
  ];

  it('preserves the quoted occurrence through adjacent insertions and a later deletion', () => {
    const map = createResearchQuoteMapper(before, after, edits)!;
    const selected = map(second)!;
    expect(selected).toEqual({ revision: 'b', from: 4, to: 6 });
    expect(map({ revision: 'a', from: 0, to: 2 })).toEqual({ revision: 'b', from: 0, to: 2 });
    const remove = createResearchQuoteMapper(after, { revision: 'c', source: 'go] go' }, [
      { fromA: 0, toA: 4, fromB: 0, toB: 0 },
    ])!;
    expect(remove(selected)).toEqual({ revision: 'c', from: 0, to: 2 });
    expect(remove(second)).toBeUndefined();
    expect(map(selected)).toBeUndefined();
  });

  it('never reattaches a removed, rewritten or interrupted passage by searching for its text', () => {
    for (const [source, change] of [
      ['go ', { fromA: 3, toA: 5, fromB: 3, toB: 3 }],
      ['go go', { fromA: 3, toA: 5, fromB: 3, toB: 5 }],
      ['go g!o', { fromA: 4, toA: 4, fromB: 4, toB: 5 }],
    ] as const) {
      const map = createResearchQuoteMapper(before, { ...after, source }, [change]);
      expect(map).toBeDefined();
      expect(map!(second)).toBeUndefined();
    }
  });

  it('requires a complete batch for a distinct pair and snapshots its ranges', () => {
    expect(createResearchQuoteMapper(before, after, [])).toBeUndefined();
    expect(createResearchQuoteMapper(before, before, [])).toBeUndefined();
    expect(createResearchQuoteMapper(before, { ...after, revision: ' ' }, edits)).toBeUndefined();
    expect(createResearchQuoteMapper(before, after, [...edits].reverse())).toBeUndefined();
    const mutable = structuredClone(edits);
    const map = createResearchQuoteMapper(before, after, mutable)!;
    mutable[0]!.toB = 100;
    expect(map(second)).toEqual({ revision: 'b', from: 4, to: 6 });
  });

  it('declines a caret, torn UTF-16, split CRLF and out-of-bounds quotes', () => {
    const source = '🦢\r\n';
    const map = createResearchQuoteMapper({ ...before, source }, { ...after, source }, [])!;
    for (const to of [-1, 0, 1, 3, 5, 1.5, NaN]) expect(map({ revision: 'a', from: 0, to })).toBeUndefined();
    expect(map({ revision: 'a', from: 0, to: 2 })).toEqual({ revision: 'b', from: 0, to: 2 });
  });
});
