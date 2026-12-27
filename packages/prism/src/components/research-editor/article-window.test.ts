import { it, expect } from 'vitest';
import { createResearchArticle } from '../research/article.js';
import { articleBook, windowCheck, pageText, tableRows, updateBook } from './article-window.js';

function make(text: string, size = 14) {
  return articleBook(createResearchArticle(text, { documentId: 'paper', pageSize: size }), 'research', 0);
}

it('uses the Markdown grammar to reject newly open containers across the window boundary', () => {
  const book = make('# First\n\nAlpha\n\nSecond paragraph\n\n# Next');
  expect(book.pages.length).toBeGreaterThan(1);
  const check = windowCheck(book.profile, 0, '', pageText(book, 1));
  expect(check('### Replacement\n\n')).toBeTruthy();
  expect(check('deleted break')).toBeUndefined();
  expect(check('~~~txt\n\n')).toBeUndefined();
  expect(check('$$\n\n')).toBeUndefined();
  expect(check(':::warning\n\n')).toBeUndefined();
  expect(check('~~~txt\n\n~~~\n\n')).toBeTruthy();
});

it('invalidates a spanning remote change rather than rebinding a repeated paragraph', () => {
  const book = make('Same paragraph.\r\n\r\n'.repeat(6));
  const to = book.pages[2]!.from;
  expect(updateBook(book, book.source.slice(to), { from: 0, to, patch: '' })).toBeUndefined();
});

it('protects a reference in one chapter whose definition is in another chapter', () => {
  const source =
    'Before [paper][target] and ![figure][image].\n\n' +
    'Later.\n\n'.repeat(18) +
    '[target]: https://example.org/paper\n\n[image]: ./figure.svg\n';
  const book = make(source, 40);
  const raw = pageText(book, 0);
  expect(book.definitions.length).toBe(2);
  expect(book.definitions.every((d) => d.page > 0)).toBe(true);
  const check = windowCheck('research', 0, '', pageText(book, 1), book.definitions);
  expect(check(raw.replace('Before', 'Around'), raw)).toBeTruthy();
  expect(check(raw.replace('[paper]', '\\[paper]'), raw)).toBeUndefined();
  expect(check(raw.replace('![figure][image]', '[figure]'), raw)).toBeUndefined();
  expect(check(raw + '[extra]: /another\n\n', raw)).toBeUndefined();
  const at = source.indexOf('[target]:');
  expect(
    updateBook(book, source.replace('[target]:', '[changed]:'), {
      from: at,
      to: at + 9,
      patch: '[changed]',
    })
  ).toBeUndefined();
});

it('projects a repeated header but maps each body cell to its exact original UTF-16 offsets', () => {
  const source = '| header | b |\r\n| --- | ---- |\r\n' + '| 😀 | **b** |\r\n'.repeat(16) + '\r\n# Next\r\n';
  const book = make(source, 60);
  const page = book.pages[1]!;
  const rows = tableRows(book, 1, source.slice(page.from, page.to));
  expect(rows[0]![0]!.from).toBeLessThan(0);
  expect(rows[1]![0]!.value).toBe('😀');
  expect(() => tableRows(book, 1, '## Not a row\r\n')).toThrow('article_table_boundary');
  for (const row of rows.slice(1))
    for (const cell of row) {
      expect(source.slice(page.from + cell.from, page.from + cell.to)).toBe(cell.value);
    }
  expect(book.pages.at(-1)!.tableHeader).toBeUndefined();
});
