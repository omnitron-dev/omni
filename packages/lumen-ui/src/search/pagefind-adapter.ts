export interface PagefindSearchResult {
  id: string;
  url: string;
  title: string;
  excerpt: string;
  score?: number;
}

interface PagefindModule {
  init?: () => Promise<unknown>;
  search: (query: string, options?: { filters: { language: string } }) => Promise<unknown>;
  lumenTitleIndexes?: Record<string, string>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function searchResults(response: unknown): unknown[] {
  if (!isRecord(response) || !Array.isArray(response.results)) {
    throw new Error('Pagefind returned an invalid search response');
  }
  return response.results;
}

const cjk = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;

function quotedCjkPhrase(query: string): string | undefined {
  const phrase = /^"([^"]+)"$/u.exec(query.trim())?.[1];
  return phrase && cjk.test(phrase) ? phrase.normalize('NFC') : undefined;
}

// Pagefind provides ordered token positions before data() fetches a fragment.
// Consecutive hits are a hint only. Repeated positions count once.
function longestRun(result: unknown): number {
  if (!isRecord(result) || !Array.isArray(result.words)) return 0;
  let previous = -1, run = 0, best = 0;
  for (const position of result.words) {
    if (!Number.isSafeInteger(position) || position < 0 || position < previous) return 0;
    if (position === previous) continue;
    run = position === previous + 1 ? run + 1 : 1;
    best = Math.max(best, run);
    previous = position;
  }
  return best < 2 ? 0 : best;
}

// Retain only a bounded window. Ties and the order within the chosen set
// follow Pagefind, until the fragment text confirms a literal match.
function phraseWindow(results: unknown[], limit: number): unknown[] {
  if (results.length <= limit) return results;
  // Protect the leading native hits when tokenization splits a phrase
  // differently in the query and the page. Leave at least one slot to rank.
  const reserved = Math.min(2, limit - 1);
  const selected: { index: number; run: number }[] = [];
  for (let index = reserved; index < results.length; index++) {
    const run = longestRun(results[index]);
    let at = selected.length;
    while (at > 0 && selected[at - 1].run < run) at--;
    if (at === limit - reserved) continue;
    if (selected.length === limit - reserved) selected.pop();
    selected.splice(at, 0, { index, run });
  }
  selected.sort((a, b) => a.index - b.index);
  return results.slice(0, reserved).concat(selected.map(({ index }) => results[index]));
}

type TitleIndex = Map<string, PagefindSearchResult[]>;

const cachedIndexes = new WeakMap<PagefindModule, Map<string, Promise<TitleIndex>>>();

function normalizedTitle(text: string, locale: string): string {
  return text.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLocaleLowerCase(locale);
}

const foldWord = (value: string) => value.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase();

// Pagefind can fall back to an indexed prefix of the query, down to a single
// letter. Check long words even when they touch CJK text. Keep stems and
// completions by requiring only the first half of each such word.
function evidencePrefixes(query: string, mixed: boolean): string[] {
  const text = foldWord(query.trim());
  const words = text.match(/[\p{Script=Latin}\p{Script=Cyrillic}\p{Nd}]{6,}/gu);
  if (!words || (!mixed && words[0] !== text)) return [];
  return words.map(word => {
    const points = Array.from(word);
    return points.slice(0, Math.floor(points.length / 2)).join('');
  });
}

function supportsWord(prefix: string, title: string, excerpt: string): boolean {
  if (!excerpt.includes('<mark>') || foldWord(title).includes(prefix)) return true;
  let marked = false;
  for (const match of excerpt.matchAll(/<mark>([^<]+)<\/mark>/gu)) {
    marked = true;
    if (foldWord(match[1]!).includes(prefix)) return true;
  }
  return !marked;
}

function loadTitles(pagefind: PagefindModule, path: string, language: string): Promise<TitleIndex> {
  const name = pagefind.lumenTitleIndexes?.[language];
  if (typeof name !== 'string' || !/^lumen-titles\.[a-zA-Z0-9-]+\.[a-f0-9]{16}\.json$/.test(name)) {
    throw new Error('Invalid local title index');
  }
  const url = new URL(name, new URL(path, typeof document === 'undefined' ? undefined : document.baseURI));
  const cache = cachedIndexes.get(pagefind) ?? new Map<string, Promise<TitleIndex>>();
  cachedIndexes.set(pagefind, cache);
  const hit = cache.get(url.href);
  if (hit) return hit;
  const pending = (async () => {
    const response = await fetch(url);
    if (!response.ok) throw new Error('Local title index is unavailable');
    const rows: unknown = await response.json();
    if (!Array.isArray(rows)) throw new Error('Invalid local title index');
    const index: TitleIndex = new Map();
    for (const row of rows) {
      if (!Array.isArray(row) || row.length < 2 || !row.every(v => typeof v === 'string') ||
          !/^\/(?![\\/])/.test(row[0])) throw new Error('Invalid local title entry');
      const [route, ...labels] = row as string[];
      const seen = new Set<string>();
      for (const label of labels) {
        const key = normalizedTitle(label, language);
        if (!key || seen.has(key)) continue;
        seen.add(key);
        const matches = index.get(key) ?? [];
        matches.push({ id: 'title:' + route, url: route, title: label, excerpt: '' });
        index.set(key, matches);
      }
    }
    return index;
  })();
  cache.set(url.href, pending);
  void pending.catch(() => cache.delete(url.href));
  return pending;
}

function resultKey(url: string): string {
  try {
    const base = typeof document === 'undefined' ? 'https://localhost/' : document.baseURI;
    return new URL(url, base).href;
  } catch {
    return url;
  }
}

/** Loads only the explicitly configured index; failures can be retried. */
export class PagefindAdapter {
  private pagefindInstance: PagefindModule | null = null;
  private loadPromise: Promise<boolean> | null = null;
  private loadError: unknown;

  private generation = 0;

  constructor(
    private readonly pagefindPath: string = '/pagefind/pagefind.js',
    private readonly language?: string | false,
  ) {}

  /** Suppress fragment reads for a query abandoned while its index was loading. */
  cancelPending(): void { this.generation++; }

  get isFailedState(): boolean { return this.loadError !== undefined; }
  get isReady(): boolean { return this.pagefindInstance !== null; }

  async init(): Promise<boolean> {
    if (this.pagefindInstance) return true;
    if (typeof window === 'undefined' && !this.pagefindPath.startsWith('file:')) return false;
    if (this.loadPromise) return this.loadPromise;

    this.loadPromise = (async () => {
      try {
        const module: unknown = await import(/* @vite-ignore */ this.pagefindPath);
        if (!isRecord(module) || typeof module.search !== 'function' ||
          (module.init !== undefined && typeof module.init !== 'function')) {
          throw new Error('The configured module does not expose the Pagefind search API');
        }
        const pagefind = module as unknown as PagefindModule;
        await pagefind.init?.();
        this.pagefindInstance = pagefind;
        this.loadError = undefined;
        return true;
      } catch (error) {
        this.loadError = error;
        return false;
      }
    })().finally(() => { this.loadPromise = null; });

    return this.loadPromise;
  }

  async search(query: string, maxResults: number = 10): Promise<PagefindSearchResult[]> {
    if (!Number.isInteger(maxResults) || maxResults < 0 || maxResults > 100) {
      throw new RangeError('Search result limit must be an integer between 0 and 100');
    }
    if (typeof query !== 'string' || new TextEncoder().encode(query).length > 4096) {
      throw new RangeError('Search query must be text of at most 4096 UTF-8 bytes');
    }
    if (!query.trim() || maxResults === 0) return [];
    const generation = this.generation;
    if (!await this.init() || !this.pagefindInstance) {
      throw new Error('Local search index is unavailable. Try again when the connection is restored.', { cause: this.loadError });
    }

    try {
      if (generation !== this.generation) return [];
      const api = this.pagefindInstance;
      const requested = this.language ? Intl.getCanonicalLocales(this.language)[0] : undefined;
      const directory = api.lumenTitleIndexes;
      let language = requested;
      if (language && directory && !Object.hasOwn(directory, language)) {
        language = new Intl.Locale(language).language;
        if (!Object.hasOwn(directory, language)) return [];
      }
      const lookup = (text: string) => language ? api.search(text, { filters: { language } }) : api.search(text);
      const [response, titles] = await Promise.all([
        lookup(query),
        language && directory ? loadTitles(api, this.pagefindPath, language) : undefined,
      ]);
      if (generation !== this.generation) return [];
      let results = searchResults(response);
      // Promote exact titles even for words omitted by the full-text tokenizer.
      // A full title-only window needs no fragment reads.
      const found = new Map<string, PagefindSearchResult>();
      if (titles && language) {
        for (const title of titles.get(normalizedTitle(query, language)) ?? []) {
          found.set(resultKey(title.url), { ...title });
          if (found.size === maxResults) return [...found.values()];
        }
      }
      // Browser and index tokenizers can disagree on CJK word boundaries.
      // Only an empty exact search warrants one broader candidate window.
      const phrase = !found.size && !results.length ? quotedCjkPhrase(query) : undefined;
      if (phrase) {
        const candidates = await lookup(phrase);
        if (generation !== this.generation) return [];
        results = searchResults(candidates);
      }
      const text = query.trim();
      const unquoted = !text.includes('"') && cjk.test(text) && /^.{2}/su.test(text)
        ? text.normalize('NFC') : undefined;
      const literal = phrase ?? unquoted;
      const prefixes = evidencePrefixes(query, Boolean(unquoted));
      // Pagefind discloses URLs only in data(). Fetch one window in parallel.
      const candidates = literal ? phraseWindow(results, maxResults) : results.slice(0, maxResults);
      const fragments = await Promise.all(candidates.map(async result => {
        if (generation !== this.generation) return undefined;
        if (!isRecord(result) || typeof result.data !== 'function') {
          throw new Error('Pagefind returned an invalid search result');
        }
        const data: unknown = await result.data();
        if (generation !== this.generation) return undefined;
        if (!isRecord(data) || typeof data.url !== 'string' ||
          (data.excerpt !== undefined && typeof data.excerpt !== 'string')) {
          throw new Error('Pagefind returned invalid result data');
        }
        // Strip only Pagefind's segmentation markers. Preserve whitespace,
        // punctuation and case, and never join titles to body text.
        const raw = literal && typeof data.raw_content === 'string'
          ? data.raw_content.replace(/\u200b/gu, '').normalize('NFC') : undefined;
        const exact = Boolean(literal && raw?.includes(literal));
        if (phrase && !exact) return undefined;
        const fragment = {
          id: typeof result.id === 'string' ? result.id : data.url,
          url: data.url,
          title: isRecord(data.meta) && typeof data.meta.title === 'string' ? data.meta.title : data.url,
          excerpt: typeof data.excerpt === 'string' ? data.excerpt : '',
          score: typeof result.score === 'number' && Number.isFinite(result.score) ? result.score : undefined,
        };
        if (!exact && prefixes.length) {
          // Mixed-script tokens may occur far outside the highlighted excerpt.
          const body = raw === undefined ? undefined : foldWord(raw);
          if (!prefixes.every(prefix => body === undefined
            ? supportsWord(prefix, fragment.title, fragment.excerpt)
            : body.includes(prefix) || foldWord(fragment.title).includes(prefix))) return undefined;
        }
        return { fragment, exact };
      }));
      if (generation !== this.generation) return [];
      if (unquoted) fragments.sort((a, b) => (b?.exact ? 1 : 0) - (a?.exact ? 1 : 0));
      for (const hit of fragments) {
        if (!hit) continue;
        const { fragment } = hit;
        const key = resultKey(fragment.url);
        const match = found.get(key);
        if (!match && found.size < maxResults) found.set(key, fragment);
        else if (match?.id.startsWith('title:')) match.excerpt = fragment.excerpt;
      }
      return [...found.values()];
    } catch (cause) {
      throw new Error('Local search failed. Try the search again.', { cause });
    }
  }
}
