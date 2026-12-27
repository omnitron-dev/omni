import {
  referencesForPage,
  researchArticleLimits,
  type ResearchArticleIndex,
  type ResearchArticlePage,
} from '../research/article.js';
import { frontmatterOpening } from '../research/frontmatter.js';
import { prepareResearchSource, researchLimits, type Position } from '../research/parse.js';
import type { ResearchEdit } from './collaboration.js';

export type ArticleProfile = 'research' | 'docusaurus';
type Heading = { title: string; id: string; page: number; from: number; to: number };
export interface ArticleBook {
  source: string;
  profile: ArticleProfile;
  page: number;
  pages: readonly (ResearchArticlePage & { readonly span?: number })[];
  headings: readonly Heading[];
  definitions: ResearchArticleIndex['definitions'];
}

export function articleBook(article: ResearchArticleIndex, profile: ArticleProfile, offset: number): ArticleBook {
  return {
    source: article.source,
    profile,
    page: article.pageForOffset(Math.min(offset, article.source.length)) ?? 0,
    pages: article.pages,
    headings: article.headings,
    definitions: article.definitions,
  };
}

export function tablePage({ pages }: ArticleBook, page: number) {
  const current = pages[page]!;
  return (
    current.tableHeader ??
    (pages[page + 1]?.tableHeader?.from === current.from ? pages[page + 1]?.tableHeader : undefined)
  );
}

export type Direction = -1 | 1;

export function hasNeighbor(book: ArticleBook, direction: Direction) {
  const adjacent = book.page + direction;
  return !!book.pages[adjacent] && !tablePage(book, book.page) && !tablePage(book, adjacent);
}

/** Page breaks are a property of this view. Coalescing two neighboring ranges
 * does not write to the session or make an entry in the user's undo history. */
export function joinPages(book: ArticleBook, direction: Direction): ArticleBook | undefined {
  if (!hasNeighbor(book, direction)) return undefined;
  const page = Math.min(book.page, book.page + direction);
  const left = book.pages[page]!;
  const right = book.pages[page + 1]!;
  if (left.to !== right.from || right.to - left.from > researchLimits.source) return undefined;
  const pages = book.pages.slice();
  pages.splice(page, 2, { ...left, to: right.to, span: (left.span ?? 1) + (right.span ?? 1) });
  const shift = <T extends { page: number }>(item: T): T =>
    item.page <= page ? item : { ...item, page: item.page - 1 };
  const next = { ...book, page, pages, headings: book.headings.map(shift), definitions: book.definitions.map(shift) };
  const raw = pageText(next, page);
  const check = windowCheck(
    book.profile,
    page,
    pageText(next, page - 1),
    pageText(next, page + 1),
    next.definitions,
    left.from
  );
  // Verify the combined parser budgets and adjacent roots now, before
  // changing either the mounted editor or the active range.
  if (!check(raw, raw)) return undefined;
  return next;
}

export function pageNumbers(book: ArticleBook) {
  let first = 1,
    total = 0;
  for (const [i, entry] of book.pages.entries()) {
    const size = entry.span ?? 1;
    if (i < book.page) first += size;
    total += size;
  }
  return { first, last: first + (book.pages[book.page]!.span ?? 1) - 1, total };
}

function parse(raw: string, profile: ArticleProfile, continuation: boolean) {
  return prepareResearchSource(raw, undefined, profile, undefined, { continuation });
}

// A page ending in an unclosed fence could consume the next page, even
// through blank lines. Parse one complete neighboring root on either side.
export function pageText(book: ArticleBook, page: number) {
  const bounds = book.pages[page];
  if (!bounds) return '';
  const header = bounds.tableHeader;
  return (header ? book.source.slice(header.from, header.to) : '') + book.source.slice(bounds.from, bounds.to);
}

function edge(raw: string, profile: ArticleProfile, before: boolean) {
  if (!raw) return '';
  const { tree } = parse(raw, profile, true);
  const blocks = tree.children ?? [];
  if (before) {
    const at = blocks.at(-1)?.position?.start.offset;
    if (at === undefined) return raw;
    let start = at;
    while (start && !/[\r\n]/.test(raw[start - 1]!)) start--;
    return raw.slice(start);
  }
  return raw.slice(0, blocks[0]?.position?.end.offset);
}

type Root = ReturnType<typeof prepareResearchSource>['tree'];

function bindings(tree: Root, source: string, from: number, to: number) {
  const found: string[] = [];
  function visit(node: Root) {
    if (node.type === 'linkReference' || node.type === 'imageReference' || node.type === 'definition') {
      const start = node.position?.start.offset,
        end = node.position?.end.offset;
      if (start === undefined || end === undefined) throw Error('article_reference_boundary');
      if (start >= from && end <= to) found.push(source.slice(start, end));
    } else node.children?.forEach(visit);
  }
  visit(tree);
  return found;
}

export function windowCheck(
  profile: ArticleProfile,
  page: number,
  left: string,
  right: string,
  definitions: ArticleBook['definitions'] = [],
  offset = 0
) {
  // Neighbors are immutable while editing a page. Extract their boundary
  // blocks at most once, and never retain any syntax tree between keystrokes.
  let before: string | undefined, after: string | undefined;
  const references = referencesForPage(definitions, page);
  let original: string[] | undefined;
  return (next: string, previous = '') => {
    if (!next.trim() || (page > 0 && frontmatterOpening.test(next)) || (right && !/[\r\n]$/.test(next)))
      return undefined;
    before ??= edge(left, profile, true);
    after ??= edge(right, profile, false);
    const start = before.length;
    const end = start + next.length;
    const ranges: { from: number; to: number }[] = [];
    const context = {
      continuation: page > 0,
      references,
      headingId: (base: string, position?: Position) => {
        const at = position?.start.offset;
        const stop = position?.end.offset;
        if (at === undefined || at < start || at >= end || stop === undefined || stop < at || stop > end)
          throw Error('invalid_block_position');
        ranges.push({ from: offset + at - start, to: offset + stop - start });
        return 'page-' + page + '-' + ranges.length + '-' + base;
      },
    };
    const probe = before + next + after;
    const { tree, metadata, convert, headings } = prepareResearchSource(probe, undefined, profile, undefined, context);
    if ((metadata && metadata.end > end) || (page === 0 && after && frontmatterOpening.test(next) && !metadata))
      return undefined;
    const roots = tree.children ?? [];
    for (const root of roots) {
      const from = root.position?.start.offset;
      const to = root.position?.end.offset;
      if (from === undefined || to === undefined || (from < start && to > start) || (from < end && to > end))
        return undefined;
      if (from >= start && to <= end) convert(root);
    }
    // The isolated editor can see literal brackets where the full document
    // resolves a forward reference. Never let a serializer silently escape
    // those brackets or rewrite a definition that another page depends on.
    if (definitions.length || next.includes('[')) {
      original ??= definitions.length
        ? bindings(
            prepareResearchSource(previous, undefined, profile, undefined, context).tree,
            previous,
            0,
            previous.length
          )
        : [];
      const updated = bindings(tree, probe, start, end);
      if (original.length !== updated.length || original.some((text, i) => text !== updated[i])) return undefined;
    }
    return headings.map(({ title, id }, index) => ({ title, page, id, ...ranges[index]! }));
  };
}

export function withinBudget(book: ArticleBook, page: number, next: string, headings: readonly Heading[]) {
  const bounds = book.pages[page]!;
  if (book.source.length - (bounds.to - bounds.from) + next.length > researchArticleLimits.source) return false;
  let count = headings.length;
  let size = headings.reduce((n, h) => n + h.title.length + h.id.length, 0);
  for (const h of book.headings)
    if (h.page !== page) {
      count++;
      size += h.title.length + h.id.length;
    }
  return count <= researchArticleLimits.headings && size <= researchArticleLimits.headingCharacters;
}

// A change entirely in one page preserves all other page boundaries. A
// cross-page edit invalidates the partition and requires a fresh bounded scan.
export function updateBook(
  book: ArticleBook,
  source: string,
  remote?: ResearchEdit,
  approved?: { next: string; headings: readonly Heading[] }
) {
  const delta = source.length - book.source.length;
  let page = book.page;
  if (remote) {
    page = book.pages.findIndex((entry) => remote.from < entry.to);
    if (page < 0) page = book.pages.length - 1;
    if (remote.to > book.pages[page]!.to) return undefined;
  }
  const bounds = book.pages[page]!;
  const end = bounds.to + delta;
  if (end <= bounds.from) return undefined;
  const next = source.slice(bounds.from, end);
  if (
    !remote &&
    (source.slice(0, bounds.from) !== book.source.slice(0, bounds.from) ||
      source.slice(end) !== book.source.slice(bounds.to))
  )
    return undefined;

  let updated = approved?.next === next && !remote ? approved.headings : undefined;
  if (!updated) {
    if (tablePage(book, page)) return undefined;
    updated = windowCheck(
      book.profile,
      page,
      pageText(book, page - 1),
      pageText(book, page + 1),
      book.definitions,
      bounds.from
    )(next, book.source.slice(bounds.from, bounds.to));
    if (!updated || !withinBudget(book, page, next, updated)) return undefined;
  }
  const lines = (text: string) => text.match(/\r\n?|\n/g)?.length ?? 0;
  const lineDelta = lines(next) - lines(book.source.slice(bounds.from, bounds.to));
  const pages = book.pages.map((entry, index) => {
    if (index < page) return entry;
    if (index === page) return { ...entry, to: end };
    const { tableHeader } = entry;
    const shift = tableHeader && tableHeader.from >= bounds.to;
    return {
      ...entry,
      from: entry.from + delta,
      to: entry.to + delta,
      line: entry.line + lineDelta,
      tableHeader: !shift
        ? tableHeader
        : {
            from: tableHeader.from + delta,
            to: tableHeader.to + delta,
            line: tableHeader.line + lineDelta,
          },
    };
  });
  // Retain the article's anchor namespace while only body text changes.
  // Match the whole ordered outline, including explicit IDs and duplicates.
  const previous = book.headings.filter((h) => h.page === page);
  if (
    previous.length === updated.length &&
    updated.every((h, i) => {
      const old = previous[i]!;
      return source.slice(h.from, h.to) === book.source.slice(old.from, old.to);
    })
  )
    updated = updated.map((h, i) => ({ ...h, id: previous[i]!.id }));
  const headings = [
    ...book.headings.filter((h) => h.page < page),
    ...updated,
    ...book.headings
      .filter((h) => h.page > page)
      .map((h) => (delta ? { ...h, from: h.from + delta, to: h.to + delta } : h)),
  ];
  return { ...book, pages, headings, source };
}
