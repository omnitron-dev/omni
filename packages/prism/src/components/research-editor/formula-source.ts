import { split } from '../research/changes.js';
import type { ResearchEdit } from './collaboration.js';

function displayBody(raw: string, original: string) {
  const head = raw.match(/^\${2,}[ \t]*(?:\r\n?|\n)/)?.[0];
  const tail = raw.match(/(?:\r\n?|\n)[ \t]*\${2,}[ \t]*$/)?.[0];
  if (
    !head ||
    !tail ||
    head.length + tail.length + original.length !== raw.length ||
    !raw.startsWith(original, head.length)
  )
    return undefined;
  return { from: head.length, to: raw.length - tail.length };
}

/** Reuse the original delimiters, padding and line endings whenever possible.
 * Increase delimiter width only if a dollar run would close the expression. */
export function formulaEdit(
  raw: string,
  original: string,
  tex: string,
  display: boolean,
  newline = '\n'
): ResearchEdit {
  const opening = raw.match(/^\$+/)?.[0] ?? '';
  const width = Math.max(display ? 2 : 1, opening.length, ...Array.from(tex.matchAll(/\$+/g), (m) => m[0].length + 1));
  const fence = '$'.repeat(width);
  if (display) {
    const body = displayBody(raw, original);
    if (raw && !body) throw Error('formula_block_boundary');
    if (body && opening.length === width) return { ...body, patch: tex };
    return { from: 0, to: raw.length, patch: fence + newline + tex + newline + fence };
  }
  if (/[\r\n]/.test(tex)) throw Error('formula_inline_newline');
  if (opening && opening.length === width && !tex.startsWith('$') && !tex.endsWith('$')) {
    const inside = raw.slice(width, -width);
    if (inside === original && !(tex.startsWith(' ') && tex.endsWith(' ')))
      return { from: width, to: raw.length - width, patch: tex };
    if (inside === ' ' + original + ' ') return { from: width + 1, to: raw.length - width - 1, patch: tex };
  }
  const space = tex.startsWith('$') || tex.endsWith('$') || (tex.startsWith(' ') && tex.endsWith(' ')) ? ' ' : '';
  return { from: 0, to: raw.length, patch: fence + space + tex + space + fence };
}

export interface FormulaTarget {
  readonly source: string;
  readonly from: number;
  readonly to: number;
  readonly display: boolean;
  readonly editing: boolean;
  readonly initial: string;
}

export interface FormulaState {
  readonly target: FormulaTarget;
  readonly value: string;
  readonly stale?: boolean;
}

/** The checkpoint already owns the exact source. Never store a second copy
 * of the article or guess a replacement interval after losing the target. */
export interface FormulaCheckpoint {
  readonly value: string;
  readonly display: boolean;
  readonly editing: boolean;
  readonly range: Pick<FormulaTarget, 'from' | 'to' | 'initial'> | null;
}

export function validFormulaInput(value: string) {
  return typeof value === 'string' && value.length <= 65536 && !/[\0\uD800-\uDFFF]/u.test(value);
}

export function validFormulaRange(source: string, { display, editing, from, to, initial }: FormulaTarget) {
  if (
    typeof display !== 'boolean' ||
    typeof editing !== 'boolean' ||
    !validFormulaInput(initial) ||
    !Number.isSafeInteger(from) ||
    !Number.isSafeInteger(to) ||
    from < 0 ||
    from > to ||
    to > source.length ||
    split(source, from) ||
    split(source, to)
  )
    return false;
  if (!editing) return display ? from === to && initial === '' : source.slice(from, to) === initial;
  const raw = source.slice(from, to);
  if (display) return !!displayBody(raw, initial);
  const fence = raw.match(/^\$+/)?.[0];
  if (!fence || !raw.endsWith(fence) || raw.length < fence.length * 2) return false;
  const text = raw.slice(fence.length, -fence.length);
  return text === initial || text === ' ' + initial + ' ';
}

export function formulaCheckpoint({
  target: { display, editing, from, to, initial },
  value,
  stale,
}: FormulaState): FormulaCheckpoint {
  return { display, editing, value, range: stale ? null : { from, to, initial } };
}

/** Drop the old source and coordinates as soon as continuity is lost. */
export function loadFormula({ display, editing, value, range }: FormulaCheckpoint, source: string): FormulaState {
  const { from, to, initial } = range ?? { from: 0, to: 0, initial: '' };
  const target = Object.freeze({ display, editing, source: range ? source : '', from, to, initial });
  if (
    typeof display !== 'boolean' ||
    typeof editing !== 'boolean' ||
    !validFormulaInput(value) ||
    (range !== null && (!range || !validFormulaRange(source, target)))
  )
    throw new TypeError('Invalid research formula');
  return Object.freeze({ target, value, stale: !range });
}

/** Never rediscover an equation by matching TeX. Repeated expressions are
 * distinct. Only a confirmed disjoint operation may move the target. */
export function rebaseFormula(
  target: FormulaTarget,
  edit: ResearchEdit,
  old: string,
  updated?: string
): FormulaTarget | undefined {
  if (old !== target.source) return undefined;
  const before = edit.to <= target.from;
  if (!before && edit.from < target.to) return undefined;
  if (target.from === target.to && edit.from <= target.from && edit.to >= target.from) return undefined;
  const delta = before ? edit.patch.length - (edit.to - edit.from) : 0;
  return {
    ...target,
    source: updated ?? old.slice(0, edit.from) + edit.patch + old.slice(edit.to),
    from: target.from + delta,
    to: target.to + delta,
  };
}
