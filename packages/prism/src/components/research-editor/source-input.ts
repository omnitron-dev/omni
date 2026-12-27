import { matches, split, type ResearchChange } from '../research/changes.js';
import type { ResearchEdit } from './collaboration.js';

/** The textarea exposes LF offsets even if the document has CRLF or mixed endings. */
export const fieldValue = (source: string) => source.replace(/\r\n?/g, '\n');

export function sourceOffset(source: string, position: number) {
  let offset = 0;
  for (let i = 0; i < position && offset < source.length; i++, offset++) {
    if (source[offset] === '\r' && source[offset + 1] === '\n') offset++;
  }
  return offset;
}

// Anchor the unchanged suffix at the browser's POST-input caret. Matching a common
// prefix first would relocate insertions or deletions inside repeated words.
function changed(before: string, after: string, caret: number): ResearchChange {
  let a = before.length,
    b = after.length;
  while (a && b > caret && before[a - 1] === after[b - 1]) {
    a--;
    b--;
  }
  if (split(before, a) || split(after, b)) {
    a++;
    b++;
  }
  let from = 0;
  while (from < a && from < b && before[from] === after[from]) from++;
  if (split(before, from) || split(after, from)) from--;
  return { fromA: from, fromB: from, toA: a, toB: b };
}

/** Selection comes from beforeinput, caret from input. Both use textarea offsets. */
export function fieldEdit(
  source: string,
  value: string,
  caret: number,
  selection?: { readonly from: number; readonly to: number }
): ResearchEdit {
  const before = fieldValue(source);
  // A minimal diff can falsely preserve a quote inside the replaced range.
  // Trust the selection only when both unchanged gaps still match.
  const selected =
    selection && selection.from < selection.to
      ? { fromA: selection.from, toA: selection.to, fromB: selection.from, toB: caret }
      : undefined;
  const change = selected && matches(before, value, [selected]) ? selected : changed(before, value, caret);
  const from = sourceOffset(source, change.fromA),
    to = sourceOffset(source, change.toA);
  const newline = source.match(/\r\n|\r|\n/)?.[0] ?? '\n';
  let patch = value.slice(change.fromB, change.toB).replace(/\n/g, newline);

  // A lone CR meeting a lone LF would silently erase a line in the textarea.
  // Keep each break whole even at the new range boundaries used to map quotes.
  if (!patch && source[from - 1] === '\r' && source[to] === '\n') return { from, to: to + 1, patch: '\r\n' };
  if (source[from - 1] === '\r' && patch.startsWith('\n')) patch = '\r' + patch;
  if (source[to] === '\n' && patch.endsWith('\r')) patch += '\n';
  return { from, to, patch };
}

/** For a human-reviewed comparison only. Quotes move exclusively through committed operations. */
export function compareVersions(before: string, after: string) {
  return before === after ? [] : [changed(before, after, 0)];
}

// Split a display comparison at unchanged lines unique to the older text.
// Keep a bounded index and fall back to a single paged replacement for
// pathological inputs. Never use inferred ranges for edits or annotations.
export function comparisonRanges(before: string, after: string): ResearchChange[] {
  const whole = compareVersions(before, after);
  if (!whole.length) return whole;
  const { fromA, toA, fromB, toB } = whole[0]!;
  const lines = (s: string, from: number, to: number) => s.slice(from, to).matchAll(/[^\r\n]*(?:\r\n?|\n)/gy);
  const index = new Map<string, number>();
  for (const line of lines(before, fromA, toA)) {
    if (index.size >= 32768) return whole;
    index.set(line[0], index.has(line[0]) ? -1 : fromA + line.index);
  }
  let a = fromA,
    b = fromB;
  const result: ResearchChange[] = [];
  function gap(x: number, y: number) {
    const [edit] = compareVersions(before.slice(a, x), after.slice(b, y));
    if (edit) result.push({ fromA: a + edit.fromA, toA: a + edit.toA, fromB: b + edit.fromB, toB: b + edit.toB });
  }
  for (const line of lines(after, fromB, toB)) {
    const x = index.get(line[0]);
    if (x === undefined || x < a) continue;
    const y = fromB + line.index;
    gap(x, y);
    if (result.length >= 4096) return whole;
    a = x + line[0].length;
    b = y + line[0].length;
  }
  gap(toA, toB);
  return matches(before, after, result) ? result : whole;
}
