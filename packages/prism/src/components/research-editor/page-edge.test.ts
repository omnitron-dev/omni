import { afterEach, it, expect } from 'vitest';
import { Editor, getSchema } from '@tiptap/core';
import { TextSelection } from '@tiptap/pm/state';
import { researchExtensions } from './extensions.js';
import { editorSource, hydrateSource } from './source.js';
import { expandPage, joinAtSeam } from './page-edge.js';
import { articleBook, joinPages, pageNumbers, pageText, updateBook } from './article-window.js';
import { createResearchArticle } from '../research/article.js';

const active: Editor[] = [];
function make(text: string) {
  const extensions = researchExtensions();
  const e = new Editor({ extensions, content: hydrateSource(text, getSchema(extensions)) });
  active.push(e);
  return e;
}
afterEach(() => active.splice(0).forEach((e) => e.destroy()));

it.each([-1, 1] as const)('joins paragraphs on side %i without including materialization in undo', (direction) => {
  const prefix = 'Same 🔬\r\n\r\n';
  const e = make(prefix);
  const { tr, seam } = expandPage(e.state, prefix.repeat(2), direction, 'join');
  e.view.dispatch(tr);
  expect(editorSource(e.state.doc)).toBe(prefix.repeat(2));
  expect(e.can().undo()).toBe(false);
  joinAtSeam(e.view, seam);
  expect(editorSource(e.state.doc)).toBe('Same 🔬Same 🔬\r\n\r\n');
  expect(e.state.selection.$head.parentOffset).toBe('Same 🔬'.length);
  expect(e.commands.undo()).toBe(true);
  expect(editorSource(e.state.doc)).toBe(prefix.repeat(2));
  expect(e.commands.redo()).toBe(true);
  expect(e.state.doc.childCount).toBe(1);
});

it('anchors a reversed selection at the correct occurrence after prepending identical content', () => {
  const e = make('Same\n\n');
  e.view.dispatch(e.state.tr.setSelection(TextSelection.create(e.state.doc, 5, 2)));
  const { tr } = expandPage(e.state, 'Same\n\nSame\n\n', -1, 'select');
  expect(tr.selection.anchor).toBe(13);
  expect(tr.selection.head).toBe(6);
  e.view.dispatch(tr);
  e.commands.insertContent('!');
  expect(editorSource(e.state.doc)).toBe('Same!e\n\n');
  e.commands.undo();
  expect(editorSource(e.state.doc)).toBe('Same\n\nSame\n\n');
});

it('keeps undo mapped to the original block and will not flatten scientific content', () => {
  const e = make('Alpha\r\n\r\n');
  e.view.dispatch(e.state.tr.insertText('Z', 2));
  const { tr, seam } = expandPage(e.state, '## Note\r\n\r\nZAlpha\r\n\r\n', -1, 'join');
  e.view.dispatch(tr);
  joinAtSeam(e.view, seam);
  expect(editorSource(e.state.doc)).toBe('## Note\r\n\r\nZAlpha\r\n\r\n');
  expect(e.commands.undo()).toBe(true);
  expect(editorSource(e.state.doc)).toBe('## Note\r\n\r\nAlpha\r\n\r\n');
  expect(() => expandPage(e.state, 'wrong source', 1, 'show')).toThrow('stale_article_window');
});

it('remaps anchor ownership, references and absolute coordinates through a spanning edit', () => {
  const text = '# First\r\n\r\nAaaaa\r\n\r\nBbbbb\r\n\r\n## Next\r\n\r\n[t]: /doc\r\n';
  const initial = articleBook(
    createResearchArticle(text, { documentId: 'test', pageSize: 5 }),
    'research',
    text.indexOf('Bbbbb')
  );
  const joined = joinPages(initial, -1)!;
  expect(pageNumbers(joined)).toEqual({ first: 2, last: 3, total: initial.pages.length });
  expect(pageText(joined, joined.page)).toBe('Aaaaa\r\n\r\nBbbbb\r\n\r\n');
  expect(joined.definitions[0]!.page).toBe(initial.definitions[0]!.page - 1);
  const from = text.indexOf('aaa'),
    to = text.indexOf('Bbbbb') + 2;
  const next = text.slice(0, from) + 'Δ' + text.slice(to);
  const after = updateBook(joined, next, { from, to, patch: 'Δ' })!;
  expect(after.headings[1]!.from).toBe(next.indexOf('## Next'));
  expect(after.headings[1]!.id).toBe(initial.headings[1]!.id);
  expect(after.pages.map((_, i) => pageText(after, i)).join('')).toBe(next);
  expect(initial.source).toBe(text);
});

it('does not insert a repeated table header or mix the paged grid with prose', () => {
  const text = 'Intro\n\n| A | B |\n|---|---|\n' + '| X | Y |\n'.repeat(20);
  const initial = articleBook(createResearchArticle(text, { documentId: 't', pageSize: 6 }), 'research', 0);
  expect(joinPages(initial, 1)).toBeUndefined();
  expect(joinPages({ ...initial, page: 2 }, -1)).toBeUndefined();
});
