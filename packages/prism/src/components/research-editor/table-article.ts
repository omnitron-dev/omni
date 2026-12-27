import { createResearchArticleAsync } from '../research/article.js';
import { pageText, tablePage, type ArticleBook } from './article-window.js';
import { parseSheet, oneEdit, planTable, replace, type TableCommand } from './table-structure.js';
import type { ResearchEdit, ResearchEditLimits } from './collaboration.js';

export function reversible(source: string, edit: ResearchEdit, limits?: ResearchEditLimits) {
  if (!limits) return true;
  const bytes = (s: string) => new TextEncoder().encode(s).length;
  return (
    edit.to - edit.from <= limits.maxPatchBytes &&
    edit.patch.length <= limits.maxPatchBytes &&
    bytes(edit.patch) <= limits.maxPatchBytes &&
    bytes(source.slice(edit.from, edit.to)) <= limits.maxPatchBytes
  );
}

/** Plan one range spanning the affected rows. The repeated header on a
 * continuation is for parsing only. It is never copied into the document. */
export async function planArticleTable(
  book: ArticleBook,
  command: TableCommand,
  signal: AbortSignal,
  limits?: ResearchEditLimits
) {
  const header = tablePage(book, book.page);
  const first = book.pages.findIndex((page) => page.from === header?.from);
  if (!header || first < 0) throw Error('article_table_boundary');
  const all = command.action === 'deleteColumn' || command.action.startsWith('column');
  const edits: ResearchEdit[] = [];
  let anchor = book.pages[book.page]!.from;
  const body = command.action === 'deleteRow' || command.action.startsWith('row');
  // Reject an impossible cross-page operation before allocating any patches.
  if (all && limits) {
    let last = first;
    while (book.pages[last + 1]?.tableHeader?.from === header.from) last++;
    if (book.pages[last]!.from - header.to > limits.maxPatchBytes) throw Error('table_patch_limit');
  }
  const start = body ? book.page : first;
  for (let i = start; i < book.pages.length; i++) {
    if (i !== start && (!all || book.pages[i]!.tableHeader?.from !== header.from)) break;
    signal.throwIfAborted();
    const page = book.pages[i]!;
    const prefix = page.tableHeader ? header.to - header.from : 0;
    const sheet = parseSheet(pageText(book, i));
    const up = command.action === 'rowUp';
    if ((up && command.row === 1) || (command.action === 'rowDown' && command.row === sheet.rows.length)) {
      const adjacent = up ? i - 1 : i + 1;
      if (!book.pages[adjacent] || tablePage(book, adjacent)?.from !== header.from)
        throw Error('article_table_boundary');
      const a = up ? parseSheet(pageText(book, adjacent)) : sheet;
      const b = up ? sheet : parseSheet(pageText(book, adjacent));
      const x = a.rows.at(-1)!,
        y = b.rows[0]!;
      // Preserve the original end-of-line between the two physical rows.
      const left = a.raw.slice(x.start, x.end),
        right = b.raw.slice(y.start, y.end);
      const from =
        book.pages[up ? adjacent : i]!.from + x.start - (Math.min(i, adjacent) === first ? 0 : header.to - header.from);
      const to = book.pages[up ? i : adjacent]!.from + y.end - (header.to - header.from);
      const separator = book.source.slice(from + left.length, to - right.length);
      if (!/^(?:\r\n?|\n)$/.test(separator)) throw Error('article_table_boundary');
      const check = parseSheet(book.source.slice(header.from, header.to) + right + separator + left);
      if (check.rows.length !== 2) throw Error('article_table_boundary');
      edits.push({ from, to, patch: right + separator + left });
      anchor = up ? from : from + right.length + separator.length;
      break;
    }
    const { edits: local, next } = planTable(sheet, command);
    const move = page.from - prefix;
    const changes: ResearchEdit[] = [];
    for (const edit of local) {
      if (edit.from < prefix) {
        if (edit.to <= prefix) continue;
        // A final row without a terminal newline owns only its body here.
        if (command.action !== 'deleteRow' || edit.patch) throw Error('article_table_boundary');
      }
      changes.push({ from: move + Math.max(prefix, edit.from), to: move + edit.to, patch: edit.patch });
    }
    if (!changes.length) throw Error('article_table_boundary');
    const exact = oneEdit(book.source, changes);
    edits.push(exact);
    if (i < book.page) anchor += exact.patch.length - (exact.to - exact.from);
    if (i === book.page && command.row > 0) {
      const line =
        next.rows[
          Math.min(
            next.rows.length,
            command.row +
              Number(command.action === 'rowAfter' || command.action === 'rowDown') -
              Number(command.action === 'rowUp')
          ) - 1
        ];
      if (line) anchor += line.start - (prefix ? next.rows[0]!.start : 0);
    }
    if (all) await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
  const edit = oneEdit(book.source, edits);
  if (!reversible(book.source, edit, limits)) throw Error('table_patch_limit');
  const candidate = replace(book.source, edit);
  // A valid row alone is insufficient. The new page partition, reference
  // context and neighboring blocks must fit the same reader budgets.
  await createResearchArticleAsync(candidate, { documentId: 'table-review', sourceProfile: book.profile, signal });
  return { edit, anchor: Math.min(anchor, candidate.length) };
}
