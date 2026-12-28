import { createRef } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { screen, render, fireEvent, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import * as parser from './parse.js';
import {
  createResearchArticle,
  createResearchArticleAsync,
  parseResearchMarkdown,
  researchArticleLimits,
  researchLimits,
  ResearchArticle,
  type ResearchDocumentHandle,
} from './index.js';

const options = { documentId: 'paper', sourceProfile: 'docusaurus', pageSize: 45 } as const;

describe('Indexed research articles', () => {
  it('opens a late fragment in a million-unit chapter without retaining other pages in the DOM', () => {
    const section = 'Bounded paragraph ' + 'x'.repeat(2000) + '\n\n';
    const source = '# Introduction\n\n' + section.repeat(501) + '## Gaps {#gaps}\n\nHere $x+1$ remains.\n';
    expect(source.length).toBeGreaterThan(1_000_000);
    expect(() => parseResearchMarkdown(source)).toThrow('document_limit');
    const article = createResearchArticle(source, { ...options, pageSize: 32000 });
    const last = article.pages.length - 1;
    expect(article.pageForAnchor('#gaps')).toBe(last);
    expect(article.pageForAnchor('paper-gaps')).toBe(last);
    expect(article.pageForOffset(source.indexOf('## Gaps'))).toBe(last);
    expect(article.pageForOffset(source.length)).toBe(last);
    expect(article.pageForOffset(-1)).toBeUndefined();
    expect(article.pageForOffset(source.length + 1)).toBeUndefined();
    expect(article.headings.at(-1)).toMatchObject({ from: source.indexOf('## Gaps'), line: 1005 });
    expect(article.pages.map(({ from, to }) => source.slice(from, to)).join('')).toBe(source);
    const html = renderToStaticMarkup(<ResearchArticle article={article} contents={false} initialAnchor="#gaps" />);
    expect(html).toContain('id="paper-gaps"');
    expect(html).toContain('<math');
    expect(html).not.toContain('Introduction');
    expect(html.length).toBeLessThan(100_000);
  });

  it('matches the ordinary renderer across page boundaries for headings, references, tables, math and literal fences', () => {
    const source = [
      '\uFEFF---',
      'title: 🌊',
      '---',
      '# First {#a}',
      '',
      '[Next](#later) [proof][id]',
      '',
      '## Другой {#a}',
      '',
      ':::tip Detail',
      '## Inside {#nested}',
      'paragraph',
      ':::',
      '',
      '~~~txt',
      '## Fake {#fake}',
      '~~~',
      '',
      '$$',
      '# not a heading',
      '$$',
      '',
      '| a | b |',
      '|---|---|',
      '| 🌿 | $x$ |',
      '',
      '## Last {#later}',
      '',
      '[id]: https://example.org/notes',
      '',
      'Another heading',
      '==============',
      '',
      '---',
      'This is a separator, not YAML.',
      '---',
      '',
      '## Last {#a}',
      '',
    ].join('\r\n');
    const article = createResearchArticle(source, options);
    const whole = parseResearchMarkdown(source, options.documentId, options.sourceProfile);
    const rendered = article.pages.map((_, i) => article.readPage(i));
    expect(rendered.length).toBeGreaterThan(2);
    expect(rendered[0]!.metadata).toEqual(whole.metadata);
    expect(rendered.slice(1).every((fragment) => !fragment.metadata)).toBe(true);
    expect(rendered.flatMap((fragment) => fragment.headings)).toEqual(whole.headings);
    expect(rendered.flatMap((fragment) => fragment.diagnostics)).toEqual(whole.diagnostics);
    expect(rendered.flatMap((fragment) => fragment.doc.content)).toEqual(whole.doc.content);
    expect(article.pageForAnchor('#fake')).toBeUndefined();
    expect(article.pageForAnchor('#a-3')).toBeDefined();
    expect(article.pageForAnchor('#nested')).toBeDefined();
    expect(article.pages.every((p) => source[p.from] !== '\n')).toBe(true);
    expect(() => article.readPage(article.pages.length)).toThrow('invalid_article_page');
  });

  it('never uses a heading inside a partially scanned block as a cut', () => {
    const interior = ('\n### False {#false}\n\n' + '…'.repeat(150)).repeat(25);
    for (const [open, close] of [
      [':::warning A title', ':::'],
      ['~~~~', '~~~~'],
      ['$$', '$$'],
    ]) {
      const source = '# Before\n\n' + open + interior + '\n' + close + '\n\n# Real {#real}';
      const article = createResearchArticle(source, options);
      expect(article.pages.every((p) => p.to <= source.indexOf(open!) || p.to > source.lastIndexOf(close!))).toBe(true);
      expect(article.pageForAnchor('#real')).toBeDefined();
      expect(article.pages.flatMap((_, i) => article.readPage(i).doc.content)).toEqual(
        parseResearchMarkdown(source, 'paper', 'docusaurus').doc.content
      );
    }
  });

  it('paginates one oversized GFM table by parsed rows and retains original header and cell offsets', () => {
    const header = '| Key | Value |\r\n| :-- | --: |\r\n';
    const rows = Array.from({ length: 1300 }, (_, i) => `| item-${i} | $${i}$ 🌊 ${'x'.repeat(202)} |\r\n`);
    const source = '# Start\r\n\r\n' + header + rows.join('') + '\r\n## End {#result}\r\n';
    const article = createResearchArticle(source, { ...options, pageSize: 16000 });
    expect(source.length).toBeGreaterThan(researchLimits.source);
    expect(article.pages.length).toBeGreaterThan(10);
    const names: string[] = [];
    for (const [index, page] of article.pages.entries()) {
      const positions = new WeakMap();
      const table = article.readPage(index, positions).doc.content.find((node) => node.type === 'table');
      if (!table) continue;
      expect(page.to - page.from).toBeLessThanOrEqual(researchLimits.source);
      const firstColumn = table.content!.map((row) => row.content![0]!.content![0]!.content![0]!);
      const heading = firstColumn.shift()!;
      expect(heading.text).toBe('Key');
      expect(positions.get(heading).start).toMatchObject({ line: 3, offset: source.indexOf('Key') });
      for (const cell of firstColumn) {
        const { start, end } = positions.get(cell);
        expect(source.slice(start.offset, end.offset)).toBe(cell.text);
        expect(start.line).toBe(names.length + 5);
        expect(start.offset).toBeGreaterThanOrEqual(page.from);
        names.push(cell.text!);
      }
    }
    expect(names).toEqual(rows.map((_, i) => `item-${i}`));
    expect(article.headingForAnchor('result')).toMatchObject({ line: 1306, from: source.indexOf('## End') });
  });

  it('skips the first parse for editions discarded in the same turn and snapshots the current options', async () => {
    const parse = vi.spyOn(parser, 'prepareResearchSource');
    try {
      const discarded = Array.from({ length: 12 }, (_, revision) => {
        const controller = new AbortController();
        const reason = new Error('replaced edition');
        const pending = createResearchArticleAsync('# Old ' + revision, { ...options, signal: controller.signal });
        controller.abort(reason);
        return expect(pending).rejects.toBe(reason);
      });
      await Promise.all(discarded);
      const obsoleteWindows = parse.mock.calls.length;
      parse.mockClear();
      const settings = { ...options, documentId: 'current', signal: new AbortController().signal };
      const pending = createResearchArticleAsync('# Result', settings);
      settings.documentId = 'next';
      const article = await pending;
      expect(article.documentId).toBe('current');
      expect(article.headings[0]?.title).toBe('Result');
      expect(parse).toHaveBeenCalled();
      expect({ obsoleteWindows }).toEqual({ obsoleteWindows: 0 });
    } finally {
      parse.mockRestore();
    }
  });

  it('releases pending article windows on abort without waiting for background timers', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const source = '## A\n\n' + 'Line\n\n'.repeat(50);
      const before = vi.getTimerCount();
      for (let revision = 0; revision < 12; revision++) {
        const controller = new AbortController();
        const reason = new Error('replaced edition');
        const pending = createResearchArticleAsync(source + revision, { ...options, signal: controller.signal });
        await Promise.resolve();
        expect(vi.getTimerCount()).toBe(before + 1);
        const rejected = expect(pending).rejects.toBe(reason);
        controller.abort(reason);
        expect(vi.getTimerCount()).toBe(before);
        await rejected;
      }
      const controller = new AbortController();
      const remove = vi.spyOn(controller.signal, 'removeEventListener');
      const add = vi.spyOn(controller.signal, 'addEventListener');
      const current = createResearchArticleAsync(source, { ...options, signal: controller.signal });
      await vi.runAllTimersAsync();
      expect((await current).headings).toHaveLength(1);
      expect(remove.mock.calls.map(([, listener]) => listener)).toEqual(add.mock.calls.map(([, listener]) => listener));
      expect(vi.getTimerCount()).toBe(before);
    } finally {
      vi.restoreAllMocks();
      vi.useRealTimers();
    }
  });

  it('keeps immutable indices, checks limits and supports cooperative cancellation', async () => {
    const source = '## A\n\n' + 'Line\n\n'.repeat(100);
    const asyncIndex = await createResearchArticleAsync(source, options);
    expect(asyncIndex.pages).toEqual(createResearchArticle(source, options).pages);
    expect(Object.isFrozen(asyncIndex.pages[0])).toBe(true);
    const stop = new AbortController();
    const pending = createResearchArticleAsync(source, { ...options, signal: stop.signal });
    stop.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(() => createResearchArticle('~~~~\n' + 'x'.repeat(researchLimits.source) + '\n~~~~', options)).toThrow(
      'article_block_limit'
    );
    expect(() => createResearchArticle('x'.repeat(researchArticleLimits.source + 1), options)).toThrow('article_limit');
    expect(() => createResearchArticle('abc', { ...options, pageSize: 0 })).toThrow('invalid_article_page_size');
    expect(() => createResearchArticle('abc', { ...options, documentId: '??' })).toThrow('invalid_document_prefix');
    const repeated = '[ref]: https://example.org/first\n\n' + 'abc\n\n'.repeat(40) + '[ref]: https://example.org/last';
    expect(() => createResearchArticle(repeated, options)).toThrow('article_reference_conflict');
    // Both definitions appear in the same scan window but straddle a page boundary.
    const overlapping = '[id]: /one\n\n' + 'Body.\n\n'.repeat(6) + '[ID]: /two\n';
    expect(() => createResearchArticle(overlapping, options)).toThrow('article_reference_conflict');
  });

  it('retains BOM and CRLF coordinates for a long table header and the later Unicode anchor', () => {
    const title = 'Ω'.repeat(600);
    const source =
      '\uFEFF| ' +
      title +
      ' | ID |\r\n| --- | --- |\r\n' +
      Array.from({ length: 25 }, (_, i) => `| 🌊 ${i} | ${i} |\r\n`).join('') +
      '\r\n## Раздел {#ответ}';
    const article = createResearchArticle(source, options);
    const continuation = article.pages.findIndex((page) => !!page.tableHeader);
    expect(continuation).toBeGreaterThan(0);
    const positions = new WeakMap();
    const table = article.readPage(continuation, positions).doc.content[0]!;
    const cell = table.content![0]!.content![0]!.content![0]!.content![0]!;
    expect(cell.text).toBe(title);
    expect(positions.get(cell).start).toMatchObject({ offset: source.indexOf(title), line: 1 });
    const anchor = '#' + encodeURIComponent('ответ');
    expect(article.headingForAnchor(anchor)).toMatchObject({ line: 29, from: source.indexOf('## Раздел') });
    render(<ResearchArticle article={article} initialAnchor={anchor} />);
    expect(screen.getByRole('heading', { name: 'Раздел' })).toHaveFocus();
  });

  it('navigates from a body link, restores focus and projects text against the complete immutable source', () => {
    const source =
      '# Start\r\n\r\n[Continue](#gaps)\r\n\r\n' + 'filler\r\n\r\n'.repeat(8) + '## Final {#gaps}\r\n\r\nΩ🌊x';
    const article = createResearchArticle(source, options);
    const change = vi.fn();
    const ref = createRef<ResearchDocumentHandle>();
    const at = source.indexOf('Ω');
    const selection = {
      label: 'Reader',
      revision: 'v2',
      projectTextRange: vi.fn((input: string, leaf: { position: { start: { offset?: number } } }) => {
        expect(input).toBe(source);
        expect(leaf.position.start.offset).toBe(at);
        return { kind: 'exact' as const, source: { from: at + 1, to: at + 3 }, text: { from: 1, to: 3 } };
      }),
    };
    render(<ResearchArticle ref={ref} article={article} onPageChange={change} selection={selection} />);
    const first = ref.current!;
    fireEvent.click(screen.getByRole('link', { name: 'Continue' }));
    expect(change).toHaveBeenCalledWith(article.pageForAnchor('gaps'), 'paper-gaps');
    expect(screen.getByRole('heading', { name: 'Final' })).toHaveFocus();
    const range = { revision: 'v2', from: at + 1, to: at + 3 };
    const dom = ref.current!.toDomRange(range)!;
    expect(dom.toString()).toBe('🌊');
    expect(ref.current!.toSourceRange(dom)).toEqual(range);
    expect(first.toDomRange(range)).toBeUndefined();
    fireEvent.click(screen.getByRole('button', { name: 'Previous page' }));
    expect(ref.current!.toDomRange(range)).toBeUndefined();
    expect(screen.queryByRole('heading', { name: 'Final' })).toBeNull();
  });

  it('offers bounded section search, local labels, page navigation and missing-fragment recovery', () => {
    const source = Array.from({ length: 60 }, (_, i) => '# Topic ' + i + '\n\n' + 'q'.repeat(50)).join('\n\n');
    const article = createResearchArticle(source, options);
    const { container } = render(
      <ResearchArticle article={article} initialAnchor="#lost" labels={{ search: 'Поиск' }} />
    );
    expect(screen.getByRole('alert')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Open the first page' }));
    const details = container.querySelector('details')!;
    details.open = true;
    expect(within(details).getAllByRole('link')).toHaveLength(20);
    fireEvent.change(screen.getByRole('textbox', { name: 'Поиск' }), { target: { value: 'topic 55' } });
    fireEvent.click(within(details).getByRole('link', { name: 'Topic 55' }));
    const heading = screen.getByRole('heading', { name: 'Topic 55' });
    expect(heading).toHaveFocus();
    expect(details.open).toBe(false);
    fireEvent.keyDown(heading, { key: 'Escape' });
    expect(within(details).getByRole('link', { name: 'Topic 55' })).toHaveFocus();
    expect(screen.getByRole('textbox', { name: 'Поиск' })).toHaveValue('topic 55');
  });
});
