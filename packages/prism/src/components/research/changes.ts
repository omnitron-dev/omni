import type { ResearchSourceRange } from './selection.js';

/** Half-open UTF-16 offsets into the exact source strings. */
export interface ResearchChange {
  readonly fromA: number;
  readonly toA: number;
  readonly fromB: number;
  readonly toB: number;
}

export function split(text: string, at: number) {
  const left = text.charCodeAt(at - 1);
  const right = text.charCodeAt(at);
  return (left === 13 && right === 10) || (left >= 0xd800 && left <= 0xdbff && right >= 0xdc00 && right <= 0xdfff);
}

function validRange(s: string, start: number, end: number, previous: number) {
  return (
    Number.isSafeInteger(start) &&
    Number.isSafeInteger(end) &&
    start >= previous &&
    start <= end &&
    end <= s.length &&
    !split(s, start) &&
    !split(s, end)
  );
}

// Compare the gaps once, without constructing an edit history or an HTML diff.
export function matches(a: string, b: string, changes: readonly ResearchChange[]) {
  let i = 0,
    j = 0;
  for (const change of changes) {
    if (!change) return false;
    const { fromA, toA, fromB, toB } = change;
    if (
      !validRange(a, fromA, toA, i) ||
      !validRange(b, fromB, toB, j) ||
      (fromA === toA && fromB === toB) ||
      fromA - i !== fromB - j ||
      a.slice(i, fromA) !== b.slice(j, fromB)
    )
      return false;
    i = toA;
    j = toB;
  }
  return a.length - i === b.length - j && a.slice(i) === b.slice(j);
}

export interface ResearchRevision {
  /** Unique to this document and immutable edition. */
  readonly revision: string;
  readonly source: string;
}

/**
 * Bind one exact, committed edit batch to its adjacent revisions. Pass the
 * original operation ranges, including replacements that keep identical text.
 * A reconstructed diff cannot establish the identity of repeated passages.
 * Validate unchanged text once. Each subsequent lookup is logarithmic.
 */
export function createResearchQuoteMapper(
  { revision: base, source: before }: ResearchRevision,
  { revision: next, source: after }: ResearchRevision,
  changes: readonly ResearchChange[]
): ((quote: ResearchSourceRange) => ResearchSourceRange | undefined) | undefined {
  if (!base.trim() || !next.trim() || base === next) return undefined;
  const edits = changes.map((edit) => ({ ...edit }));
  if (!matches(before, after, edits)) return undefined;
  return ({ revision, from, to }) => {
    if (revision !== base || from === to || !validRange(before, from, to, 0)) return undefined;
    // Insertions exactly at either boundary are outside the quote. Any
    // replacement or insertion inside the quote requires the reader's review.
    let low = 0;
    let high = edits.length;
    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      if (edits[mid]!.toA <= from) low = mid + 1;
      else high = mid;
    }
    if (low < edits.length && edits[low]!.fromA < to) return undefined;
    const previous = edits[low - 1];
    const shift = previous ? previous.toB - previous.toA : 0;
    return { revision: next, from: from + shift, to: to + shift };
  };
}
