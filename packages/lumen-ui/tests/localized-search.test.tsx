import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, it, expect, vi } from 'vitest';
import { LumenContext, defaultLumenContextValue } from '../src/hydration/context.js';
import { PagefindAdapter, LumenSearchDialogContent, getLumenSearchMessages, resolveSearchSelection } from '../src/search/index.js';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('checks published fragments once and keeps invalid results on the document', () => {
  const target = { anchors: new Set(['a#b', 'a%23b']) };
  const select = (url: string) => resolveSearchSelection({ url, title: 'Page' }, target);
  expect(select('/docs?a=1#a%23b')).toEqual({ url: '/docs?a=1#a%23b', title: 'Page', sectionMissing: false });
  expect(select('/docs#a%2523b').url).toBe('/docs#a%2523b');
  for (const fragment of ['%zz', '%FF', 'old', '']) {
    expect(select('/docs#' + fragment)).toEqual({ url: '/docs', title: 'Page', sectionMissing: true });
  }
  expect(select('/docs')).toEqual({ url: '/docs', title: 'Page' });
  expect(resolveSearchSelection({ url: '/docs', title: 'Page' }, { anchor: 'a#b' }).sectionMissing).toBe(true);
});

it.each([
  ['en', 'Search query', 'Close search'], ['ru', 'Поисковый запрос', 'Закрыть поиск'],
  ['uk', 'Пошуковий запит', 'Закрити пошук'], ['es', 'Consulta de búsqueda', 'Cerrar búsqueda'],
  ['de-DE', 'Suchanfrage', 'Suche schließen'], ['fr', 'Requête de recherche', 'Fermer la recherche'],
  ['zh-Hans', '搜索关键词', '关闭搜索'], ['ja-JP', '検索キーワード', '検索を閉じる'],
])('localizes the whole %s surface through the shell without loading an index', (locale, query, close) => {
  const init = vi.spyOn(PagefindAdapter.prototype, 'init');
  const text = getLumenSearchMessages(locale);
  const markup = renderToStaticMarkup(<LumenContext.Provider value={{ ...defaultLumenContextValue, locale }}>
    <LumenSearchDialogContent onClose={() => {}} rpcClient={{ search: async () => [] }} />
  </LumenContext.Provider>);
  for (const value of [query, close, text.hint, text.prompt, text.placeholder, text.source, text.local, text.semantic, text.navigate, text.dismiss]) {
    expect(markup).toContain(value);
  }
  expect(init).not.toHaveBeenCalled();
});

it('uses plural categories, regional locale tags and per-string overrides', () => {
  const ru = getLumenSearchMessages('ru-RU', { open: 'Перейти' });
  expect([1, 3, 11, 21, 25].map(ru.resultCount)).toEqual(['1 результат', '3 результата', '11 результатов', '21 результат', '25 результатов']);
  expect(ru.open).toBe('Перейти');
  expect(getLumenSearchMessages('uk').resultCount(2)).toBe('2 результати');
  expect(getLumenSearchMessages('en', { resultCount: n => 'Found ' + n }).resultCount(3)).toBe('Found 3');
});

it('loads one title file on demand, promotes exact headings before slicing and caps fragment reads', async () => {
  const url = pathToFileURL(resolve(import.meta.dirname, 'fixtures/pagefind-titles.js')).href;
  const api = await import(/* @vite-ignore */ url);
  const fetch = vi.fn(async () => ({ ok: true, json: async () => [
    ['/ja/31', 'Document', '同期処理'], ['/ja/0', 'Title', '見出し'], ['/ja/1', 'Ｆｉｌｅｓ'],
    ['/ja/public', '公開（ＡＰＩ）', '概要 (API)'], ['/ja/web', 'Reference', 'Web (API)'],
    ['/ja/direct', 'API'], ['/ja/text', '符号化 (UTF8)'], ['/ja/draft', 'Notes (draft) (2025)'],
    ['/ja/lookup', 'ＤＮＳ（名前解決）', 'DNS — 名前解決'],
    ['/ja/fallback', 'Guide', 'DNS (Domain Name System)'],
    ['/ja/encoding', 'Unicode', 'UTF16 – 符号化方式'],
    ['/ja/intro', 'API（概要）'],
    ['/ja/invalid', 'draft（下書き）', '2025 (年)', 'URL (  )', 'TLS-like', 'Notes on RPC (概要)'],
  ] }));
  vi.stubGlobal('fetch', fetch);
  const adapter = new PagefindAdapter(url, 'ja-JP');
  expect(await adapter.search('  ')).toEqual([]);
  expect(fetch).not.toHaveBeenCalled();
  const first = await adapter.search('同期処理', 14);
  expect(first[0]).toMatchObject({ title: '同期処理', url: '/ja/31' });
  expect(first).toHaveLength(14);
  expect(api.calls).toEqual([['同期処理', 'ja']]);
  expect(api.reads).toHaveLength(14);
  expect((await adapter.search('見出し', 3)).map(row => row.url)).toEqual(['/ja/0', '/ja/1', '/ja/2']);
  expect((await new PagefindAdapter(url, 'ja').search('files', 1))[0]?.url).toBe('/ja/1');
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(api.reads).toHaveLength(17);
  const aliases = await adapter.search('api', 3);
  expect(aliases.map(row => row.url)).toEqual(['/ja/direct', '/ja/public', '/ja/web']);
  expect(aliases[1]?.title).toBe('公開（ＡＰＩ）');
  expect((await adapter.search('ＵＴＦ８', 1))[0]?.url).toBe('/ja/text');
  // Neither of these pages occurs in the native window. A title and its H1
  // may use different separators for the same abbreviation.
  expect((await adapter.search('dns', 1))[0]).toMatchObject({ url: '/ja/lookup', title: 'ＤＮＳ（名前解決）' });
  expect((await adapter.search('ＤＮＳ', 2)).map(row => row.url)).toEqual(['/ja/lookup', '/ja/fallback']);
  expect((await adapter.search('utf16', 1))[0]?.url).toBe('/ja/encoding');
  expect((await adapter.search('api', 4)).map(row => row.url)).toEqual(['/ja/direct', '/ja/public', '/ja/web', '/ja/intro']);
  expect(api.reads).toHaveLength(17);
  for (const term of ['URL', 'TLS', 'RPC']) expect((await adapter.search(term, 1))[0]?.url).toBe('/ja/0');
  expect((await adapter.search('draft', 1))[0]?.url).toBe('/ja/0');
  expect((await adapter.search('2025', 1))[0]?.url).toBe('/ja/0');
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(await new PagefindAdapter(url, 'fr').search('files')).toEqual([]);
});

it('drops excessive reverse prefixes without another fragment window or losing stems and completions', async () => {
  const url = pathToFileURL(resolve(import.meta.dirname, 'fixtures/pagefind-highlights.js')).href;
  const api = await import(/* @vite-ignore */ url);
  const adapter = new PagefindAdapter(url, 'uk');
  const names = async (q: string, limit = 7) => (await adapter.search(q, limit)).map(row => row.title);
  expect(await names('zzunknownword', 1)).toEqual([]);
  expect(await names('notanindexedtoken123', 2)).toEqual([]);
  expect(api.reads).toEqual([0, 0, 1]);
  expect(await names('zed', 1)).toEqual(['Letter']);
  expect(await names('running')).toContain('English');
  expect(await names('documentation')).toContain('Documentation');
  expect(await names('referen')).toContain('Accents');
  expect(await names('читателя')).toContain('Reading');
  expect(await names('未知の単語検索', 1)).toEqual(['Letter']);
  expect(await names('one two', 1)).toEqual(['Letter']);
  expect(await names('"quoted"', 1)).toEqual(['Letter']);
  expect(await names('external')).toContain('Unmarked');
});

it('drops stale work before reading fragments and permits a fresh request after a failed title load', async () => {
  const url = pathToFileURL(resolve(import.meta.dirname, 'fixtures/pagefind-titles.js')).href;
  const api = await import(/* @vite-ignore */ url);
  const before = api.reads.length;
  let finish!: (rows: string[][]) => void;
  const rows = new Promise<string[][]>(resolve => { finish = resolve; });
  const fetch = vi.fn().mockResolvedValueOnce({ ok: false }).mockResolvedValue({ ok: true, json: () => rows });
  vi.stubGlobal('fetch', fetch);
  const adapter = new PagefindAdapter(url, 'zh');
  await expect(adapter.search('标题')).rejects.toThrow('Local search failed');
  const pending = adapter.search('标题');
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
  adapter.cancelPending();
  finish([['/zh/31', '标题']]);
  expect(await pending).toEqual([]);
  expect(api.reads).toHaveLength(before);
  expect((await adapter.search('标题', 1))[0]?.url).toBe('/zh/31');
});

it('replaces results and errors on a locale change, and never displays a superseded response', async () => {
  vi.spyOn(PagefindAdapter.prototype, 'init').mockResolvedValue(true);
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  let finish!: (results: unknown[]) => void;
  const pending = new Promise<unknown[]>(resolve => { finish = resolve; });
  const search = vi.spyOn(PagefindAdapter.prototype, 'search')
    .mockImplementationOnce(() => pending as Promise<[]>)
    .mockResolvedValueOnce([])
    .mockRejectedValueOnce(new Error('private diagnostic'));
  try {
    const render = async (locale: string, count: number) => {
      await act(async () => root.render(<LumenSearchDialogContent locale={locale} initialQuery="query" />));
      await act(async () => vi.waitFor(() => expect(search).toHaveBeenCalledTimes(count)));
    };
    await render('en', 1);
    await render('ru', 2);
    await act(async () => {
      finish([{ id: 'old', url: '/old', title: 'Outdated' }]);
      await pending;
    });
    expect(host.textContent).not.toContain('Outdated');
    expect(host.textContent).toContain('По запросу «query» ничего не найдено.');
    await render('fr', 3);
    expect(host.querySelector('[role=alert]')?.textContent).toBe(getLumenSearchMessages('fr').localError);
    expect(host.textContent).not.toContain('private diagnostic');
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

it.each([
  ['ru', 'Нет перевода', 'Раздел недоступен'],
  ['en', 'Translation missing', 'Section unavailable'],
])('selects only published sections in %s without browser storage', async (locale, translation, unavailable) => {
  vi.stubGlobal('localStorage', locale === 'ru' ? undefined : new Proxy({}, {
    get() { throw new DOMException('Storage is blocked', 'SecurityError'); },
  }));
  const page = '/guide?edition=2&view=full';
  const anchor = 'раздел-1';
  const contentLocale = locale === 'ru' ? 'en' : 'ru';
  const first = { id: 'one', url: page + '#obsolete', title: locale === 'ru' ? 'Подготовка руководства' : 'Preparing a guide' };
  const second = { id: 'two', url: page + '#old', title: locale === 'ru' ? 'Публикация главы' : 'Publishing a chapter' };
  const excerpt = contentLocale === 'en' ? 'Add a <mark>chapter</mark> to the guide.' : 'Добавьте <mark>главу</mark> в руководство.';
  vi.spyOn(PagefindAdapter.prototype, 'init').mockResolvedValue(true);
  const search = vi.spyOn(PagefindAdapter.prototype, 'search')
    .mockResolvedValue([first, second].map(hit => ({ ...hit, excerpt })));
  const describeResult = vi.fn(({ id }: { id: string }, _locale: string) => ({
    anchor, anchors: new Set(id === first.id ? [anchor] : ['another']), translationMissing: true,
    contentLocale,
  }));
  const onSelectResult = vi.fn();
  const host = document.createElement('div');
  host.addEventListener('click', event => event.preventDefault());
  document.body.appendChild(host);
  const root = createRoot(host);
  const props = { locale, initialQuery: 'guide', debounceMs: 0, onSelectResult };
  try {
    await act(async () => root.render(<LumenSearchDialogContent {...props} describeResult={describeResult} />));
    await act(async () => vi.waitFor(() => expect(search).toHaveBeenCalledOnce()));
    const links = host.querySelectorAll('a');
    expect(links).toHaveLength(2);
    expect(describeResult).toHaveBeenCalledWith(first, locale);
    expect(describeResult).toHaveBeenCalledWith(second, locale);
    const href = page + '#' + encodeURIComponent(anchor);
    expect(links[0]!.getAttribute('href')).toBe(href);
    expect(links[1]!.getAttribute('href')).toBe(page);
    for (const link of links) {
      const title = link === links[0] ? first.title : second.title;
      const heading = Array.from(link.querySelectorAll('*')).find(node => node.firstChild?.nodeValue === title);
      expect(heading?.closest('[lang]')?.getAttribute('lang')).toBe(locale);
      const snippet = link.querySelector('mark')?.closest('[lang]');
      expect(snippet?.getAttribute('lang')).toBe(contentLocale);
      expect(snippet?.textContent).toBe(excerpt.replace(/<\/?mark>/g, ''));
      expect(link.getAttribute('hreflang')).toBe(contentLocale);
      expect(link.textContent).toContain(translation);
      expect(link.textContent).toContain(locale === 'ru' ? 'английский' : 'Russian');
    }
    expect(links[0]!.textContent).not.toContain(unavailable);
    expect(links[1]!.textContent).toContain(unavailable);

    await act(async () => {
      const input = host.querySelector('input')!;
      input.focus();
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
    });
    expect(document.activeElement).toBe(links[0]);
    await act(async () => {
      const link = document.activeElement as HTMLAnchorElement;
      // happy-dom does not synthesize the browser's default link activation.
      if (link.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))) link.click();
    });
    expect(onSelectResult).toHaveBeenCalledExactlyOnceWith({
      url: href, title: first.title, contentLocale, translationMissing: true, sectionMissing: false,
    });
    await act(async () => { links[1]!.click(); });
    expect(onSelectResult).toHaveBeenNthCalledWith(2, {
      url: page, title: second.title, contentLocale, translationMissing: true, sectionMissing: true,
    });

    // The same cached hits must preserve their original URL and payload when
    // no publication manifest is supplied.
    await act(async () => root.render(<LumenSearchDialogContent {...props} />));
    expect(search).toHaveBeenCalledOnce();
    expect(host.textContent).not.toContain(unavailable);
    expect(host.textContent).not.toContain(translation);
    const original = host.querySelector('a')!;
    expect(original.getAttribute('href')).toBe(first.url);
    await act(async () => { original.click(); });
    expect(onSelectResult.mock.calls[2]).toEqual([{ url: first.url, title: first.title }]);
    expect(onSelectResult).toHaveBeenCalledTimes(3);
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

it('waits for composition to finish and displays cached hits synchronously without a timer', async () => {
  const init = vi.spyOn(PagefindAdapter.prototype, 'init').mockResolvedValue(true);
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const search = vi.spyOn(PagefindAdapter.prototype, 'search').mockImplementation(async term => [
    { id: 'one', url: '/one', title: term, excerpt: '' },
  ]);
  vi.useFakeTimers();
  try {
    await act(async () => root.render(<LumenSearchDialogContent locale="ja" debounceMs={90} />));
    const field = host.querySelector('input')!;
    const type = async (value: string) => act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, value);
      field.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
    await act(async () => { field.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true })); });
    await type('けん');
    await advance(300);
    expect(init).not.toHaveBeenCalled();
    expect(search).not.toHaveBeenCalled();
    await type('検索');
    await act(async () => { field.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true })); });
    expect(init).toHaveBeenCalledOnce();
    await advance(89);
    expect(search).not.toHaveBeenCalled();
    await advance(1);
    expect(search).toHaveBeenCalledWith('検索', 10);
    await type('他');
    expect(host.querySelector('a')).toBeNull();
    await advance(90);
    await type('検索');
    expect(host.querySelector('a')?.textContent).toContain('検索');
    expect(init).toHaveBeenCalledTimes(2);
    await advance(90);
    expect(search).toHaveBeenCalledTimes(2);
  } finally {
    await act(async () => root.unmount());
    vi.useRealTimers();
    host.remove();
  }
});
