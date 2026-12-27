import { expect, it } from 'vitest';
import { createResearchArticle } from '../research/article.js';
import { articleBook, pageText } from './article-window.js';
import { parseSheet, planTable, replace, type TableCommand } from './table-structure.js';
import { planArticleTable } from './table-article.js';
const original = '| A  | B |\r\n| :--  | ---: |\r\n| a\\|b | $x$ |\r\n| 😀 | **Hi** |';
it('projects a repeated header but maps each body cell to its exact original UTF-16 offsets', () => {
  const source = '| header | b |\r\n| --- | ---- |\r\n' + '| 😀 | **b** |\r\n'.repeat(16) + '\r\n# Next\r\n';
  const book = articleBook(createResearchArticle(source, { documentId: 'paper', pageSize: 60 }), 'research', 0);
  const page = book.pages[1]!;
  const prefix = page.tableHeader!.to - page.tableHeader!.from;
  const sheet = parseSheet(pageText(book, 1));
  expect(sheet.header.cells[0]!.content.from - prefix).toBeLessThan(0);
  expect(sheet.rows[0]!.cells[0]!.content.value).toBe('😀');
  expect(() => parseSheet(pageText(book, 1).slice(0, prefix) + '## Not a row\r\n')).toThrow('unsupported_table_shape');
  for (const row of sheet.rows)
    for (const { content: cell } of row.cells) {
      expect(source.slice(page.from - prefix + cell.from, page.from - prefix + cell.to)).toBe(cell.value);
    }
  expect(book.pages.at(-1)!.tableHeader).toBeUndefined();
});
function action(source: string, action: Exclude<TableCommand['action'], 'text'>, row = 1, column = 1) {
  return planTable(parseSheet(source), { action, row, column }).next.raw;
}
it('keeps alignment, original padding, TeX, escaped pipes and line endings across column and row changes', () => {
  const plus = action(original, 'columnBefore');
  expect(plus).toBe('| A  |  | B |\r\n| :--  | --- | ---: |\r\n| a\\|b |  | $x$ |\r\n| 😀 |  | **Hi** |');
  expect(action(plus, 'deleteColumn')).toBe(original);
  const row = action(original, 'rowAfter');
  expect(action(row, 'deleteRow', 2)).toBe(original);
  expect(action(original, 'alignCenter')).toBe(original.replace('---:', ':---:'));
  expect(action(original, 'alignDefault', 1, 0)).toBe(original.replace(':--', '--'));
  expect(action(action(original, 'columnLeft'), 'columnRight', 1, 0)).toBe(original);
  expect(action(action(original, 'rowDown'), 'rowUp', 2)).toBe(original);
  expect(action(original, 'deleteRow', 2)).toBe(original.split('\r\n').slice(0, -1).join('\r\n'));
});
it('preserves compact tables and rejects destructive changes to unsupported row shapes', () => {
  const compact = 'A|B\n--|--\nX|Y';
  expect(action(compact, 'deleteColumn', 1, 0)).toBe('|B|\n|--|\n|Y|');
  expect(action(compact, 'columnAfter')).toBe('A|B|  |\n--|--| --- \nX|Y|  |');
  expect(() => action('A|B\n--|--\nX|Y|Z', 'deleteColumn')).toThrow('unsupported_table_shape');
  expect(() => action('| A |\n|---|\n| B |', 'deleteColumn', 1, 0)).toThrow('unsupported_table_shape');
});
it('plans a single exact edit from a continuation, checking old and new UTF-8 sizes', async () => {
  const head = '\uFEFF| Name | Value |\r\n| --- | ---: |\r\n';
  const row = '| 😀 | $x$ |\r\n';
  const source = head + row.repeat(33) + '\r\n# After';
  const article = createResearchArticle(source, { documentId: 'p', pageSize: 85 });
  const book = articleBook(article, 'research', article.pages[2]!.from);
  const signal = new AbortController().signal;
  const update = { action: 'deleteColumn', column: 0, row: 1 } as const;
  const { edit } = await planArticleTable(book, update, signal);
  expect(replace(source, edit)).toBe('\uFEFF| Value |\r\n| ---: |\r\n' + '| $x$ |\r\n'.repeat(33) + '\r\n# After');
  await expect(
    planArticleTable(book, update, signal, { maxDocumentBytes: 10000, maxPatchBytes: edit.to - edit.from })
  ).rejects.toThrow('table_patch_limit');
  const remove = await planArticleTable(book, { action: 'deleteRow', row: 1, column: 0 }, signal);
  expect(remove.edit).toEqual({ from: article.pages[2]!.from, to: article.pages[2]!.from + row.length, patch: '' });
});
it('moves a row across two table pages in one operation while preserving mixed line endings', async () => {
  const head = '| A | B |\r\n| -- | -- |\r\n';
  const rows = Array.from({ length: 43 }, (_, i) => '| ' + i + ' | why |' + (i % 2 ? '\r\n' : '\n'));
  const source = head + rows.join('') + '\n# After';
  const article = createResearchArticle(source, { documentId: 'p', pageSize: 95 });
  const book = articleBook(article, 'research', article.pages[1]!.from);
  const signal = new AbortController().signal;
  const row = rows.findIndex((r) => source.startsWith(r, article.pages[1]!.from));
  const { edit, anchor } = await planArticleTable(book, { action: 'rowUp', row: 1, column: 0 }, signal);
  const left = rows[row - 1]!,
    right = rows[row]!;
  const after = replace(source, edit);
  expect(after).toBe(
    source.replace(
      left + right,
      right.trimEnd() + left.substring(left.trimEnd().length) + left.trimEnd() + right.substring(right.trimEnd().length)
    )
  );
  expect(after.startsWith(right.trimEnd(), anchor)).toBe(true);
});
