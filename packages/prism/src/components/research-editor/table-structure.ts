import { prepareResearchSource } from '../research/parse.js';
import type { ResearchEdit } from './collaboration.js';

export const tableLimit = 128;

type Interval = { from: number; to: number };
type Segment = Interval & { value: string };
type Part = Segment & { content: Segment };
type Row = Interval & { cells: Part[]; start: number; end: number };
export interface Sheet {
  header: Row;
  delimiter: Row;
  rows: Row[];
  raw: string;
  newline: string;
}
type Action =
  | 'columnBefore'
  | 'columnAfter'
  | 'columnLeft'
  | 'columnRight'
  | 'deleteColumn'
  | 'rowBefore'
  | 'rowAfter'
  | 'rowUp'
  | 'rowDown'
  | 'deleteRow'
  | 'alignLeft'
  | 'alignRight'
  | 'alignCenter'
  | 'alignDefault';
export type TableCommand =
  | { action: Action; column: number; row: number }
  | { action: 'text'; row: number; column: number; edit: ResearchEdit; value: string };

function requireShape(valid: unknown): asserts valid {
  if (!valid) throw new Error('unsupported_table_shape');
}
function segment(raw: string, from: number, to: number): Segment {
  requireShape(from >= 0 && to >= from && to <= raw.length);
  return { from, to, value: raw.slice(from, to) };
}
const isBreak = (c?: string) => c === '\n' || c === '\r';
function line(raw: string, from: number, to: number, cells: Part[]): Row {
  let start = from;
  while (start > 0 && !isBreak(raw[start - 1]) && raw[start - 1] !== '\uFEFF') start--;
  let end = to;
  while (end < raw.length && !isBreak(raw[end])) end++;
  requireShape(/^[ \t]*$/.test(raw.slice(start, from)) && /^[ \t]*$/.test(raw.slice(to, end)));
  return { start, end, from, to, cells };
}

// Content separators are supplied by the GFM tokenizer, never by splitting
// body lines. In particular, an escaped pipe belongs to the surrounding cell.
export function parseSheet(raw: string): Sheet {
  const { tree } = prepareResearchSource(raw, undefined, undefined, undefined, { continuation: true });
  const table = tree.children?.[0];
  requireShape(tree.children?.length === 1 && table?.type === 'table' && table.children?.length);
  const rows = table.children.map((row) => {
    const from = row.position?.start.offset;
    const to = row.position?.end.offset;
    requireShape(from !== undefined && to !== undefined && row.children?.length && row.children.length <= tableLimit);
    const cells = row.children.map((cell) => {
      const a = cell.position?.start.offset,
        b = cell.position?.end.offset;
      requireShape(a !== undefined && b !== undefined);
      const inner = a + Number(raw[a] === '|');
      const lo = cell.children?.[0]?.position?.start.offset ?? inner;
      const hi = cell.children?.at(-1)?.position?.end.offset ?? lo;
      let stop = b;
      while (stop > hi && /[ \t]/.test(raw[stop - 1]!)) stop--;
      const last = stop > hi && raw[stop - 1] === '|' ? stop - 1 : b;
      requireShape(inner <= lo && hi <= last);
      return { ...segment(raw, inner, last), content: segment(raw, lo, hi) };
    });
    return line(raw, from, to, cells);
  });
  const header = rows.shift()!;
  const newline = raw.slice(header.end).match(/^(?:\r\n?|\n)/)?.[0];
  requireShape(newline);
  // A confirmed GFM delimiter is a single line of alignment markers alone.
  const start = header.end + newline.length;
  let end = start;
  while (end < raw.length && !isBreak(raw[end])) end++;
  let a = start,
    b = end;
  while (a < end && /[ \t]/.test(raw[a]!)) a++;
  while (b > a && /[ \t]/.test(raw[b - 1]!)) b--;
  if (raw[a] === '|') a++;
  if (raw[b - 1] === '|') b--;
  const parts: Part[] = [];
  for (let at = a; at <= b; at++) {
    if (at !== b && raw[at] !== '|') continue;
    const cell = segment(raw, a, at);
    requireShape(/^[ \t]*:?-+:?[ \t]*$/.test(cell.value));
    const inner = a + cell.value.length - cell.value.trimStart().length;
    parts.push({ ...cell, content: segment(raw, inner, inner + cell.value.trim().length) });
    a = at + 1;
  }
  requireShape(parts.length === header.cells.length);
  return { header, rows, raw, delimiter: line(raw, start, end, parts), newline };
}

export function replace(raw: string, { from, to, patch }: ResearchEdit) {
  return raw.slice(0, from) + patch + raw.slice(to);
}

// Edits never overlap. Deliver a single exact replacement covering the
// first through last splice, including any unmodified bytes in between.
export function oneEdit(raw: string, edits: ResearchEdit[]): ResearchEdit {
  const from = edits[0]?.from;
  requireShape(from !== undefined);
  const chunks: string[] = [];
  let to = from;
  for (const part of edits) {
    requireShape(part.from >= to && part.from <= part.to && part.to <= raw.length);
    chunks.push(raw.slice(to, part.from), part.patch);
    to = part.to;
  }
  return { from, to, patch: chunks.join('') };
}

function changeColumn(sheet: Sheet, action: Action, column: number) {
  const width = sheet.header.cells.length;
  const adding = action === 'columnBefore' || action === 'columnAfter';
  requireShape(adding ? width < tableLimit : width > 1);
  const edits: ResearchEdit[] = [];
  for (const row of [sheet.header, sheet.delimiter, ...sheet.rows]) {
    requireShape(row.cells.length === width);
    const part = row.cells[column]!;
    if (action === 'columnLeft' || action === 'columnRight') {
      const target = row.cells[column + (action === 'columnLeft' ? -1 : 1)];
      requireShape(target);
      const [left, right] = part.from < target.from ? [part, target] : [target, part];
      edits.push(
        { from: left.from, to: left.to, patch: right.value },
        { from: right.from, to: right.to, patch: left.value }
      );
    } else if (adding) {
      const before = action === 'columnBefore';
      const content = row === sheet.delimiter ? ' --- ' : '  ';
      const from = before ? part.from : part.to;
      const frame =
        row !== sheet.delimiter &&
        (before ? column === 0 && sheet.raw[from - 1] !== '|' : column === width - 1 && sheet.raw[from] !== '|');
      edits.push({
        from,
        to: from,
        patch: before ? (frame ? '|' : '') + content + '|' : '|' + content + (frame ? '|' : ''),
      });
    } else {
      const first = row.cells[0]!,
        last = row.cells.at(-1)!;
      // A compact two-column table would become a setext heading without
      // outer pipes. Frame the remaining cell without touching its content.
      if (width === 2 && sheet.raw[first.from - 1] !== '|' && sheet.raw[last.to] !== '|') {
        const other = row.cells[column === 0 ? 1 : 0]!;
        edits.push({ from: first.from, to: last.to, patch: '|' + other.value + '|' });
      } else if (column === 0) {
        edits.push({ from: part.from, to: row.cells[1]!.from, patch: '' });
      } else {
        requireShape(sheet.raw[part.from - 1] === '|');
        edits.push({ from: part.from - 1, to: part.to, patch: '' });
      }
    }
  }
  return edits;
}

function modify(sheet: Sheet, command: TableCommand): ResearchEdit[] {
  const { action, column: col, row: index } = command;
  const width = sheet.header.cells.length;
  const row = index === 0 ? sheet.header : sheet.rows[index - 1];
  requireShape(Number.isInteger(col) && col >= 0 && col < width);
  if (
    action === 'columnBefore' ||
    action === 'columnAfter' ||
    action === 'deleteColumn' ||
    action === 'columnLeft' ||
    action === 'columnRight'
  ) {
    return changeColumn(sheet, action, col);
  }
  if (action === 'rowUp' || action === 'rowDown') {
    const a = sheet.rows[index - (action === 'rowUp' ? 2 : 1)];
    const b = sheet.rows[index - (action === 'rowUp' ? 1 : 0)];
    requireShape(a && b);
    return [
      { from: a.start, to: a.end, patch: sheet.raw.slice(b.start, b.end) },
      { from: b.start, to: b.end, patch: sheet.raw.slice(a.start, a.end) },
    ];
  }
  if (action === 'text') {
    requireShape(row);
    const { from, to, patch } = command.edit;
    requireShape(typeof patch === 'string' && !/[\r\n]/.test(patch));
    const at = row.cells[col]?.from;
    requireShape(at !== undefined && from >= at && to <= row.cells[col]!.to);
    return [{ from, to, patch }];
  }
  if (action === 'rowAfter' || action === 'rowBefore' || action === 'deleteRow') {
    requireShape(row);
    if (action === 'deleteRow') {
      requireShape(index > 0);
      const next = row.end + (sheet.raw.slice(row.end).match(/^(?:\r\n?|\n)/)?.[0].length ?? 0);
      if (next > row.end) return [{ from: row.start, to: next, patch: '' }];
      return [{ from: (sheet.rows[index - 2] ?? sheet.delimiter).end, to: row.end, patch: '' }];
    }
    const blank = '|' + '  |'.repeat(width);
    if (index > 0 && action === 'rowBefore') return [{ from: row.start, to: row.start, patch: blank + sheet.newline }];
    const from = (index > 0 ? row : sheet.delimiter).end;
    return [{ from, to: from, patch: sheet.newline + blank }];
  }
  const { from, to, value } = sheet.delimiter.cells[col]!.content;
  const left = action === 'alignCenter' || action === 'alignLeft';
  const right = action === 'alignCenter' || action === 'alignRight';
  return [{ from, to, patch: (left ? ':' : '') + value.replaceAll(':', '') + (right ? ':' : '') }];
}

/** Reparse before accepting a change. Verify every surviving cell, including
 * header strings and the untouched content of ragged rows. */
export function planTable(sheet: Sheet, command: TableCommand) {
  const edits = modify(sheet, command);
  const edit = oneEdit(sheet.raw, edits);
  const result = replace(sheet.raw, edit);
  const next = parseSheet(result);
  const { action, row, column } = command;
  const expected = [sheet.header, ...sheet.rows].map((r) => r.cells.map((c) => c.content.value));
  switch (action) {
    case 'columnLeft':
    case 'columnRight':
      expected.forEach((values) =>
        values.splice(column + (action === 'columnLeft' ? -1 : 1), 0, ...values.splice(column, 1))
      );
      break;
    case 'rowUp':
    case 'rowDown':
      expected.splice(row + (action === 'rowUp' ? -1 : 1), 0, ...expected.splice(row, 1));
      break;
    case 'columnAfter':
    case 'columnBefore':
      expected.forEach((values) => values.splice(column + Number(action === 'columnAfter'), 0, ''));
      break;
    case 'deleteColumn':
      expected.forEach((values) => values.splice(column, 1));
      break;
    case 'rowAfter':
    case 'rowBefore':
      expected.splice(
        Math.max(1, row + Number(action === 'rowAfter')),
        0,
        Array<string>(sheet.header.cells.length).fill('')
      );
      break;
    case 'deleteRow':
      expected.splice(row, 1);
      break;
    case 'text':
      expected[row]![column] = command.value.replace(/^[ \t]+|[ \t]+$/g, '');
      break;
    default:
      // Only the delimiter line changes when setting alignment.
      break;
  }
  const actual = [next.header, ...next.rows];
  requireShape(
    expected.length === actual.length &&
      expected.every(
        (values, i) =>
          values.length === actual[i]!.cells.length &&
          values.every((value, j) => value === actual[i]!.cells[j]?.content.value)
      )
  );
  return { edit, edits, next };
}
