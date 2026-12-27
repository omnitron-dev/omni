import { describe, expect, it } from 'vitest';
import { createResearchQuoteMapper, matches } from '../research/changes.js';
import { fieldEdit, fieldValue } from './source-input.js';

describe('research textarea operations', () => {
  it('retains the selected replacement even when its text matches an adjacent quote', () => {
    const edit = fieldEdit('aaaa', 'aaa', 2, { from: 1, to: 3 });
    expect(edit).toEqual({ from: 1, to: 3, patch: 'a' });
    const map = createResearchQuoteMapper({ source: 'aaaa', revision: '1' }, { source: 'aaa', revision: '2' }, [
      { fromA: edit.from, toA: edit.to, fromB: edit.from, toB: edit.from + edit.patch.length },
    ]);
    expect(map!({ revision: '1', from: 1, to: 2 })).toBeUndefined();
    expect(map!({ revision: '1', from: 3, to: 4 })).toEqual({ revision: '2', from: 2, to: 3 });
  });

  it('maps both pre-input offsets through CRLF and keeps UTF-16 replacement identity', () => {
    expect(fieldEdit('x\r\n😀😀', 'x\n😀', 4, { from: 2, to: 6 })).toEqual({ from: 3, to: 7, patch: '😀' });
    expect(fieldEdit('aaaa', 'aaaa', 3, { from: 1, to: 3 })).toEqual({ from: 1, to: 3, patch: 'aa' });
  });

  it('discards stale selections and selections splitting a surrogate pair', () => {
    expect(fieldEdit('abcd', 'abxd', 3, { from: 0, to: 1 })).toEqual({ from: 2, to: 3, patch: 'x' });
    expect(fieldEdit('abcd', 'azXd', 3, { from: 2, to: 3 })).toEqual({ from: 1, to: 3, patch: 'zX' });
    expect(fieldEdit('abcd', 'abXY', 3, { from: 2, to: 3 })).toEqual({ from: 2, to: 4, patch: 'XY' });
    expect(fieldEdit('aaaa', 'aaa', 0, { from: 1, to: 3 })).toEqual({ from: 0, to: 1, patch: '' });
    expect(fieldEdit('😀', '😃', 2, { from: 1, to: 2 })).toEqual({ from: 0, to: 2, patch: '😃' });
  });

  it('keeps both lines when deleting the last character between a lone CR and LF', () => {
    const { from, to, patch } = fieldEdit('a\rb\nc', 'a\n\nc', 2);
    const source = 'a\rb\nc';
    expect(fieldValue(source.slice(0, from) + patch + source.slice(to))).toBe('a\n\nc');
  });

  it('round-trips mixed endings with legal boundaries on both sides of a change', () => {
    const endings = ['\r', '\n', '\r\n'];
    for (const style of endings)
      for (const left of endings)
        for (const right of endings) {
          const source = 'a' + style + 'b' + left + 'c' + right + 'd';
          for (const text of ['', '\n', '\n\n', '😀\n', '\nx']) {
            const value = 'a\nb\n' + text + '\nd';
            const { from, to, patch } = fieldEdit(source, value, 4 + text.length, { from: 4, to: 5 });
            const result = source.slice(0, from) + patch + source.slice(to);
            expect(fieldValue(result)).toBe(value);
            expect(matches(source, result, [{ fromA: from, toA: to, fromB: from, toB: from + patch.length }])).toBe(
              true
            );
          }
        }
  });
});
