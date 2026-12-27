import type { LumenTextNode } from './types.js';

/** Zero-based, half-open UTF-16 interval. Equal endpoints denote a caret. */
export interface LumenTextRange {
  readonly from: number;
  readonly to: number;
}

export type LumenTextProjection =
  | { readonly kind: 'exact'; readonly source: LumenTextRange; readonly text: LumenTextRange }
  | { readonly kind: 'unavailable'; readonly reason: 'position' | 'transformed' | 'bounds' | 'split' };

function splits(value: string, at: number): boolean {
  if (at === 0 || at === value.length) return false;
  const left = value.charCodeAt(at - 1),
    right = value.charCodeAt(at);
  return (left === 13 && right === 10) || (left >= 0xd800 && left <= 0xdbff && right >= 0xdc00 && right <= 0xdfff);
}

/**
 * Project one text leaf in either direction. Source offsets are absolute in
 * the original input (including BOM/frontmatter). Text offsets are local to
 * the rendered leaf. The supplied range belongs to the specified space.
 * Use the same immutable revision for the input, AST and rendered leaf.
 * Pass actual Text.data, never innerText, textContent of a whole block or HTML.
 * A renderer may merge leaves or transform glyphs. No substring search, clamping
 * or proportional interpolation is sound in those cases. Missing positions
 * and transformed or mismatched leaves explicitly decline the projection.
 * The only admitted normalization is CRLF/CR to LF. Neither a leaf nor a
 * range may split a CRLF or a UTF-16 surrogate pair.
 */
export function projectTextRange(
  input: string,
  leaf: Pick<LumenTextNode, 'type' | 'position' | 'value'>,
  rendered: string,
  space: 'source' | 'text',
  range: LumenTextRange
): LumenTextProjection {
  const start = leaf?.position?.start?.offset,
    end = leaf?.position?.end?.offset;
  if (
    typeof input !== 'string' ||
    start === undefined ||
    end === undefined ||
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    start < 0 ||
    end < start ||
    end > input.length ||
    splits(input, start) ||
    splits(input, end)
  ) {
    return { kind: 'unavailable', reason: 'position' };
  }
  if (leaf.type !== 'text' || typeof leaf.value !== 'string' || typeof rendered !== 'string') {
    return { kind: 'unavailable', reason: 'transformed' };
  }
  if (!range || (space !== 'source' && space !== 'text')) return { kind: 'unavailable', reason: 'bounds' };
  const { from, to } = range;
  const source = space === 'source';
  if (
    !Number.isSafeInteger(from) ||
    !Number.isSafeInteger(to) ||
    from > to ||
    from < (source ? start : 0) ||
    to > (source ? end : rendered.length)
  ) {
    return { kind: 'unavailable', reason: 'bounds' };
  }
  const value = source ? input : rendered;
  if (splits(value, from) || splits(value, to)) return { kind: 'unavailable', reason: 'split' };

  // The AST may already have normalized line endings. Require it to match
  // either the original slice or the rendered text, then verify the whole leaf.
  const literal = leaf.value.length === end - start && input.startsWith(leaf.value, start);
  if (!literal && leaf.value !== rendered) return { kind: 'unavailable', reason: 'transformed' };

  const delta = source ? -1 : 1;
  let mappedFrom = from + delta * start,
    mappedTo = to + delta * start;
  if (!literal || leaf.value !== rendered) {
    // Validate normalization and map both boundaries in one pass without
    // allocating a normalized copy or an index of all line endings.
    let text = 0;
    for (let i = start; i < end; i++, text++) {
      const cr = input[i] === '\r';
      if (rendered[text] !== (cr ? '\n' : input[i])) return { kind: 'unavailable', reason: 'transformed' };
      if (cr && input[i + 1] === '\n') {
        const boundary = source ? i : text;
        if (boundary < from) mappedFrom += delta;
        if (boundary < to) mappedTo += delta;
        i++;
      }
    }
    if (text !== rendered.length) return { kind: 'unavailable', reason: 'transformed' };
  }
  const mapped = { from: mappedFrom, to: mappedTo };
  return source
    ? { kind: 'exact', source: { from, to }, text: mapped }
    : { kind: 'exact', source: mapped, text: { from, to } };
}
