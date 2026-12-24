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
async function phraseWindow(
  results: unknown[], limit: number, segmentCount: number, exactIds: () => Promise<unknown[]>,
): Promise<unknown[]> {
  if (results.length <= limit) return results;
  // Protect the leading native hits when tokenization splits a phrase
  // differently in the query and the page. Leave at least one slot to rank.
  const reserved = Math.min(2, limit - 1);
  const selected: { index: number; run: number }[] = [];
  let fullRuns = 0;
  for (let index = 0; index < results.length; index++) {
    const run = longestRun(results[index]);
    if (run >= segmentCount) fullRuns++;
    if (index < reserved) continue;
    let at = selected.length;
    while (at > 0 && selected[at - 1].run < run) at--;
    if (at === limit - reserved) continue;
    if (selected.length === limit - reserved) selected.pop();
    selected.splice(at, 0, { index, run });
  }
  // Positions alone cannot distinguish word order or repeated tokens. Only
  // break a crowded window with another metadata lookup. Intersect by ID
  // before data(), keeping native order and the original fragment budget.
  const ranked = selected.map(item => item.index);
  for (let index = reserved - 1; index >= 0; index--) ranked.unshift(index);
  const chosen = new Set<number>();
  if (fullRuns >= Math.max(2, limit)) {
    const ids = new Set<string>();
    for (const hit of await exactIds()) {
      if (isRecord(hit) && typeof hit.id === 'string') ids.add(hit.id);
    }
    // Keep every already selected exact candidate, even if many more
    // documents match than can fit. Fill vacancies in native order.
    const prefer = (index: number) => {
      const hit = results[index];
      if (isRecord(hit) && typeof hit.id === 'string' && ids.delete(hit.id)) chosen.add(index);
    };
    for (const index of ranked) prefer(index);
    for (let index = 0; index < results.length && ids.size && chosen.size < limit; index++) prefer(index);
  }
  for (const index of ranked) {
    if (chosen.size === limit) break;
    chosen.add(index);
  }
  return [...chosen].sort((a, b) => a - b).map(index => results[index]);
}

function wordPhrase(text: string) {
  const quoted = text.startsWith('"') && text.endsWith('"');
  const value = quoted ? text.slice(1, -1).trim() : text;
  if (cjk.test(value) || !/\s/u.test(value) || /[^\p{L}\p{M}\p{N}\s]/u.test(value)) return undefined;
  return { value: value.normalize('NFC'), quoted, count: value.split(/\s+/u).length };
}

function foldPhrase(text: string, language?: string): string {
  return text.toLocaleLowerCase(language ?? 'und').replace(/\s+/gu, ' ');
}

function containsWords(body: string, phrase: string): boolean {
  const word = /^[\p{L}\p{M}\p{N}_]/u;
  for (let at = body.indexOf(phrase); at !== -1; at = body.indexOf(phrase, at + 1)) {
    const end = at + phrase.length;
    // Read the preceding code point explicitly. An end-anchored Unicode
    // property test can miss a final surrogate pair on Node 26.
    const before = Array.from(body.slice(Math.max(0, at - 2), at)).at(-1) ?? '';
    if (!word.test(before) && !word.test(body.slice(end, end + 2))) return true;
  }
  return false;
}

// Phrase searches can return many equally ranked inflections. Use ordinary
// relevance to choose among them, but only read hits from the original search.
function intersectWindow(results: unknown[], other: unknown[], limit: number, quoted: boolean): unknown[] {
  const byId = new Map<string, number>();
  for (const [index, hit] of (quoted ? results : other).entries()) {
    if (isRecord(hit) && typeof hit.id === 'string' && !byId.has(hit.id)) byId.set(hit.id, index);
  }
  // Keep the leading hits even if the other query drops a term.
  const chosen = new Set<number>();
  for (let i = 0; i < Math.min(2, limit - 1); i++) chosen.add(i);
  for (const [index, hit] of (quoted ? other : results).entries()) {
    if (!isRecord(hit) || typeof hit.id !== 'string') continue;
    const position = byId.get(hit.id);
    if (position === undefined) continue;
    byId.delete(hit.id);
    chosen.add(quoted ? position : index);
    if (chosen.size === limit) break;
  }
  for (let i = 0; i < results.length && chosen.size < limit; i++) chosen.add(i);
  return [...chosen].sort((a, b) => a - b).map(index => results[index]);
}

type TitleIndex = Map<string, PagefindSearchResult[]>;

const cachedIndexes = new WeakMap<PagefindModule, Map<string, Promise<TitleIndex>>>();

function normalizedTitle(text: string, locale: string): string {
  return text.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLocaleLowerCase(locale);
}

// Check casing before folding. NFKC covers full-width letters and parentheses.
// An abbreviation can precede its expansion in the title or in the first H1.
function* titleAbbreviations(label: string): Iterable<string> {
  const text = label.normalize('NFKC').trim();
  const leading = /^(\p{Lu}[\p{Lu}\p{Nd}]{1,15})(?:\s*\(([^()]+)\)|\s+[–—]\s+(.+))$/u.exec(text);
  if (leading && /\p{L}/u.test(leading[2] ?? leading[3]!)) yield leading[1]!;
  for (const match of text.matchAll(/\(\s*(\p{Lu}[\p{Lu}\p{Nd}]{1,15})\s*\)/gu)) yield match[1]!;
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
    const pendingAliases: [string, PagefindSearchResult][] = [];
    for (const row of rows) {
      if (!Array.isArray(row) || row.length < 2 || !row.every(v => typeof v === 'string') ||
          !/^\/(?![\\/])/.test(row[0])) throw new Error('Invalid local title entry');
      const [route, ...labels] = row as string[];
      const seen = new Set<string>();
      const aliases = new Map<string, string>();
      for (const label of labels) {
        const key = normalizedTitle(label, language);
        if (!key || seen.has(key)) continue;
        seen.add(key);
        const matches = index.get(key) ?? [];
        matches.push({ id: 'title:' + route, url: route, title: label, excerpt: '' });
        index.set(key, matches);
        for (const abbreviation of titleAbbreviations(label)) {
          const alias = normalizedTitle(abbreviation, language);
          if (!aliases.has(alias)) aliases.set(alias, label);
        }
      }
      for (const [key, label] of aliases) {
        if (!seen.has(key)) pendingAliases.push([key, { id: 'title:' + route, url: route, title: label, excerpt: '' }]);
      }
    }
    // Literal title or H1 matches always precede aliases, even when their route appears later.
    for (const [key, aliasResult] of pendingAliases) {
      const matches = index.get(key) ?? [];
      matches.push(aliasResult);
      index.set(key, matches);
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
  private segmenter?: Intl.Segmenter;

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
      let segmentCount = Infinity;
      if (unquoted && results.length > maxResults && typeof Intl.Segmenter === 'function') {
        this.segmenter ??= new Intl.Segmenter(language, { granularity: 'word' });
        let words = 0;
        for (const part of this.segmenter.segment(unquoted)) if (part.isWordLike) words++;
        segmentCount = Math.max(2, words);
      }
      const words = !found.size && !literal && maxResults > 1 ? wordPhrase(text) : undefined;
      const target = words && foldPhrase(words.value, language);
      let candidates = results.slice(0, maxResults);
      if (results.length > maxResults) {
        if (literal) {
          candidates = await phraseWindow(results, maxResults, segmentCount, async () => searchResults(await lookup('"' + literal + '"')));
        } else if (words && (words.quoted || results.some((row, i) => i >= maxResults && longestRun(row) >= words.count))) {
          const other = await lookup(words.quoted ? words.value : '"' + words.value + '"');
          if (generation !== this.generation) return [];
          candidates = intersectWindow(results, searchResults(other), maxResults, words.quoted);
        }
      }
      if (generation !== this.generation) return [];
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
        // Never join titles to body text. For CJK only strip segmentation
        // markers, preserving whitespace, punctuation and case.
        const raw = (literal || target) && typeof data.raw_content === 'string'
          ? data.raw_content.replace(/\u200b/gu, '').normalize('NFC') : undefined;
        const exact = Boolean(raw && (target ? containsWords(foldPhrase(raw, language), target) : literal && raw.includes(literal)));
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
      const uniquePhrase = words && new Set(fragments.flatMap(hit => hit?.exact ? [resultKey(hit.fragment.url)] : [])).size === 1;
      if (unquoted || uniquePhrase) fragments.sort((a, b) => (b?.exact ? 1 : 0) - (a?.exact ? 1 : 0));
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
