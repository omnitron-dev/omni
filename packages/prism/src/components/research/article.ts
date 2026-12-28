import type { TipTapNode } from '../tiptap-renderer/index.js';
import { frontmatterOpening } from './frontmatter.js';
import {
  createHeadingAllocator,
  prepareResearchSource,
  researchLimits,
  type Position,
  type ResearchDocumentData,
} from './parse.js';

/** The index retains the authorized source string, page ranges, headings and
 * a bounded set of link definitions. It never retains page syntax trees. */
export const researchArticleLimits = {
  source: 8 * 1024 * 1024,
  pages: 4096,
  headings: 16384,
  headingCharacters: 512 * 1024,
  referenceCharacters: 16384,
  references: 512,
} as const;

export interface ResearchArticleOptions {
  documentId: string;
  sourceProfile?: 'research' | 'docusaurus';
  /** Preferred number of UTF-16 units. Never cuts a Markdown block. */
  pageSize?: number;
}

export interface ResearchArticlePage {
  readonly from: number;
  readonly to: number;
  /** One-based first line, including any leading whitespace. */
  readonly line: number;
  /** A continuation repeats the original GFM header without reassigning its offsets. */
  readonly tableHeader?: { readonly from: number; readonly to: number; readonly line: number };
}

export interface ResearchArticleHeading extends ResearchArticlePage {
  readonly id: string;
  readonly title: string;
  readonly level: number;
  /** Zero-based page number. */
  readonly page: number;
}

export interface ResearchArticleIndex {
  readonly source: string;
  readonly documentId: string;
  readonly pages: readonly ResearchArticlePage[];
  readonly headings: readonly ResearchArticleHeading[];
  /** Bounded definitions used to resolve references crossing a page boundary. */
  readonly definitions: readonly Reference[];
  pageForOffset(offset: number): number | undefined;
  pageForAnchor(anchor: string): number | undefined;
  headingForAnchor(anchor: string): ResearchArticleHeading | undefined;
  readPage(page: number, positions?: WeakMap<TipTapNode, Position>): ResearchDocumentData;
}

type Reference = { readonly page: number; readonly raw: string; readonly lines: number };
type Settings = Required<ResearchArticleOptions>;

// Keep CRLF indivisible. The line scanner never interprets Markdown.
function lineBreaks(source: string, from = 0, to = source.length) {
  let count = 0;
  for (let i = from; i < to; i++) {
    if (source[i] === '\r') {
      count++;
      if (source[i + 1] === '\n') i++;
    } else if (source[i] === '\n') count++;
  }
  return count;
}

function lineStart(source: string, at: number) {
  if (source[at] === '\n' && source[at - 1] === '\r') at--;
  while (at && source[at - 1] !== '\n' && source[at - 1] !== '\r') at--;
  return at;
}

/** Ask the existing Markdown grammar for independent root blocks. A partial
 * parse can prove only the boundary BEFORE its last block. On dense pages
 * shrink the probe after a structure limit. On a long fence grow it, always
 * within the original parser's hard limit. */
function scan(
  source: string,
  from: number,
  line: number,
  options: Settings,
  header?: ResearchArticlePage['tableHeader']
) {
  const { documentId, pageSize, sourceProfile } = options;
  const prefix = header ? source.slice(header.from, header.to) : '';
  let lower = 0,
    upper = Math.min(source.length - from, researchLimits.source - prefix.length);
  if (header && (prefix.length >= researchLimits.source || lineBreaks(prefix) !== 2))
    throw new Error('article_table_boundary');
  let size = Math.min(pageSize + Math.max(128, Math.min(pageSize, 2048)), upper);
  for (;;) {
    const end = from + size === source.length ? source.length : lineStart(source, from + size);
    const incomplete = end < source.length;
    if (end > from || !incomplete) {
      const window = prefix + source.slice(from, end);
      try {
        const parsed = prepareResearchSource(window, documentId, sourceProfile, undefined, {
          continuation: from > 0,
          incomplete,
        });
        if (!incomplete || from > 0 || !frontmatterOpening.test(window) || parsed.metadata) {
          const roots = parsed.tree.children ?? [];
          const first = roots[0];
          const blockStart = (block: typeof first) => {
            const start = block?.position?.start.offset;
            if (start === undefined) throw new Error('invalid_block_position');
            return lineStart(window, start);
          };
          // A table is the only root block we can continue. The Markdown
          // grammar establishes every row boundary and the original header.
          // Never split the delimiter from its header or a cell from its row.
          if (header && first?.type !== 'table') throw new Error('article_table_boundary');
          if (first?.type === 'table' && blockStart(first) === 0) {
            const rows = first.children ?? [];
            if (header && rows[1] && blockStart(rows[1]) !== prefix.length) throw new Error('article_table_boundary');
            if (rows.length > 2) {
              const cut =
                rows.find((row, i) => i >= 2 && blockStart(row) >= pageSize + prefix.length) ??
                (incomplete && roots.length === 1 ? rows.at(-1) : undefined);
              if (cut) {
                return {
                  to: from + blockStart(cut) - prefix.length,
                  definitions: [],
                  nextHeader: header ?? Object.freeze({ from, to: from + blockStart(rows[1]), line }),
                };
              }
            }
            // Keep the last group of continued rows isolated too. A following
            // chapter is a normal block page, independent of the repeated header.
            if (header && roots[1]) {
              return { to: from + blockStart(roots[1]) - prefix.length, definitions: [], nextHeader: undefined };
            }
          }
          let stop = 0;
          for (const node of roots) {
            const at = blockStart(node);
            // The Markdown tokenizer would silently skip a BOM at page start.
            if (at === 0 || window[at] === '\uFEFF') continue;
            stop = at;
            if (at >= pageSize + prefix.length) break;
          }
          if (!incomplete && stop < pageSize + prefix.length) stop = window.length;
          if (!parsed.tree.children?.length && !parsed.metadata) stop = window.length;
          if (stop > 0 || !incomplete) {
            const definitions: { name: string; value: string }[] = [];
            const topLevel = new Set(roots);
            for (const node of parsed.declarations) {
              const start = node.position?.start.offset,
                last = node.position?.end.offset;
              if (start === undefined || last === undefined) throw new Error('invalid_block_position');
              if (start >= stop) continue;
              if (last > stop || (!topLevel.has(node) && (from !== 0 || stop !== source.length)))
                throw new Error('article_reference_boundary');
              if (typeof node.identifier !== 'string') throw new Error('article_reference_boundary');
              definitions.push({ name: node.identifier, value: window.slice(start, last) });
            }
            return { to: from + stop - prefix.length, definitions, nextHeader: undefined };
          }
        }
      } catch (error) {
        if (!(error instanceof Error) || error.message !== 'structure_limit' || size <= lower + 1) throw error;
        upper = size - 1;
        size = Math.ceil((upper + lower) / 2);
        continue;
      }
    }
    if (size >= upper) throw new Error('article_block_limit');
    lower = size;
    size = Math.min(upper, size * 2);
  }
}

export function referencesForPage(references: readonly Reference[], page: number) {
  let raw = '',
    lines = 0;
  for (const definition of references) {
    if (definition.page === page) continue;
    raw += definition.raw;
    lines += definition.lines;
  }
  return raw ? { raw, lines } : undefined;
}

function absolute(position: Position, page: ResearchArticlePage): Position {
  const header = page.tableHeader;
  const prefix = header ? header.to - header.from : 0;
  function point(input: Position['start']) {
    if (input.offset === undefined || input.offset < 0 || input.offset > page.to - page.from + prefix)
      throw new Error('invalid_block_position');
    if (header && input.offset < prefix) {
      return { line: input.line + header.line - 1, column: input.column, offset: input.offset + header.from };
    }
    // A GFM table header occupies one line followed by the delimiter line.
    return {
      line: input.line + page.line - 1 - (header ? 2 : 0),
      column: input.column,
      offset: input.offset + page.from - prefix,
    };
  }
  return { start: point(position.start), end: point(position.end) };
}

function read(
  source: string,
  options: Settings,
  page: ResearchArticlePage,
  references: Reference[],
  index: number,
  headingId: (base: string, position?: Position) => string,
  positions?: WeakMap<TipTapNode, Position>
): ResearchDocumentData {
  const header = page.tableHeader;
  const prefix = header ? source.slice(header.from, header.to) : '';
  const { tree, metadata, convert, headings, diagnostics } = prepareResearchSource(
    prefix + source.slice(page.from, page.to),
    options.documentId,
    options.sourceProfile,
    positions,
    { continuation: index > 0, references: referencesForPage(references, index), headingId }
  );
  if (header && (tree.children?.[0]?.type !== 'table' || !tree.children[0].children?.[1])) {
    throw new Error('article_table_boundary');
  }
  const content = convert(tree);
  if (page.from) {
    const shift = (node: TipTapNode) => {
      if (node.attrs?.source) {
        const range = absolute(node.attrs.source as Position, page);
        if (header && node.type === 'table' && range.start.offset! < page.from) {
          range.start = { line: page.line, column: 1, offset: page.from };
        }
        node.attrs.source = range;
      }
      const local = positions?.get(node);
      if (local) positions!.set(node, absolute(local, page));
      node.content?.forEach(shift);
    };
    content.forEach(shift);
    for (const diagnostic of diagnostics) {
      diagnostic.line += (header ? (diagnostic.line <= 2 ? header.line : page.line - 2) : page.line) - 1;
    }
  }
  return { format: 'prism-research/1', metadata, doc: { type: 'doc', content }, headings, diagnostics };
}

function* indexArticle(source: string, settings: ResearchArticleOptions): Generator<void, ResearchArticleIndex> {
  const { documentId, pageSize = 16384, sourceProfile = 'research' } = settings;
  if (!Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > researchLimits.source)
    throw new Error('invalid_article_page_size');
  if (source.length > researchArticleLimits.source) throw new Error('article_limit');
  const options = { documentId, sourceProfile, pageSize };
  const pages: ResearchArticlePage[] = [],
    references: Reference[] = [];
  const definitionsByName = new Set<string>();
  let tableHeader: ResearchArticlePage['tableHeader'];
  let from = 0,
    line = 1,
    totalReferences = 0;
  do {
    if (pages.length >= researchArticleLimits.pages) throw new Error('article_page_limit');
    const { to, definitions, nextHeader } = scan(source, from, line, options, tableHeader);
    if (to <= from && source.length) throw new Error('article_page_boundary');
    for (const { name, value } of definitions) {
      if (definitionsByName.has(name)) throw new Error('article_reference_conflict');
      definitionsByName.add(name);
      const raw = value + '\n\n';
      totalReferences += raw.length;
      if (
        references.length >= researchArticleLimits.references ||
        totalReferences > researchArticleLimits.referenceCharacters
      )
        throw new Error('article_reference_limit');
      references.push(Object.freeze({ page: pages.length, raw, lines: lineBreaks(raw) }));
    }
    pages.push(Object.freeze({ from, to, line, ...(tableHeader && { tableHeader }) }));
    tableHeader = nextHeader;
    line += lineBreaks(source, from, to);
    from = to;
    yield;
  } while (from < source.length);

  // Link definitions in later pages can change how Markdown interprets an
  // earlier heading. Resolve them before assigning any permanent IDs.
  const allocate = createHeadingAllocator();
  const headings: ResearchArticleHeading[] = [];
  const anchors = new Map<string, ResearchArticleHeading>();
  const headingStarts = [0];
  let characters = 0;
  for (const [index, page] of pages.entries()) {
    const ranges: ResearchArticlePage[] = [];
    const parsed = read(source, options, page, references, index, (base, position) => {
      if (!position) throw new Error('invalid_block_position');
      const { start, end } = absolute(position, page);
      if (headings.length + ranges.length >= researchArticleLimits.headings) throw new Error('article_heading_limit');
      ranges.push({ from: start.offset!, to: end.offset!, line: start.line });
      return allocate(base);
    });
    for (const [i, heading] of parsed.headings.entries()) {
      characters += heading.title.length + heading.id.length;
      if (characters > researchArticleLimits.headingCharacters) throw new Error('article_heading_limit');
      const entry = Object.freeze({ ...heading, ...ranges[i]!, page: index });
      anchors.set(entry.id, entry);
      headings.push(entry);
    }
    headingStarts.push(headings.length);
    yield;
  }

  function headingForAnchor(anchor: string) {
    const raw = anchor.startsWith('#') ? anchor.slice(1) : anchor;
    const find = (id: string) => anchors.get(id) ?? anchors.get(documentId + '-' + id);
    const exact = find(raw);
    if (exact) return exact;
    try {
      return find(decodeURIComponent(raw));
    } catch {
      return undefined;
    }
  }

  const article: ResearchArticleIndex = {
    source,
    documentId,
    pages: Object.freeze(pages),
    headings: Object.freeze(headings),
    definitions: Object.freeze(references),
    headingForAnchor,
    pageForAnchor: (anchor) => headingForAnchor(anchor)?.page,
    pageForOffset(offset) {
      if (!Number.isSafeInteger(offset) || offset < 0 || offset > source.length) return undefined;
      let low = 0,
        high = pages.length;
      while (low + 1 < high) {
        const mid = Math.floor((low + high) / 2);
        if (offset < pages[mid]!.from) high = mid;
        else low = mid;
      }
      return low;
    },
    readPage(index, positions) {
      const page = pages[index];
      if (!Number.isSafeInteger(index) || !page) throw new RangeError('invalid_article_page');
      let cursor = headingStarts[index]!;
      const result = read(source, options, page, references, index, () => headings[cursor++]!.id, positions);
      if (cursor !== headingStarts[index + 1]) throw new Error('invalid_article_headings');
      return result;
    },
  };
  return Object.freeze(article);
}

/** Index an immutable edition synchronously, for example during SSR. */
export function createResearchArticle(source: string, options: ResearchArticleOptions): ResearchArticleIndex {
  const steps = indexArticle(source, options);
  for (;;) {
    const step = steps.next();
    if (step.done) return step.value;
  }
}

/** Yield between bounded parsing windows on interactive clients. */
export async function createResearchArticleAsync(
  source: string,
  options: ResearchArticleOptions & { signal?: AbortSignal }
): Promise<ResearchArticleIndex> {
  const { signal } = options;
  signal?.throwIfAborted();
  const { documentId, pageSize, sourceProfile } = options;
  const steps = indexArticle(source, { documentId, pageSize, sourceProfile });
  // Capture this edition's settings now, but let a same-turn replacement
  // cancel it before the first synchronous parse, even in a background tab.
  if (signal) await Promise.resolve();
  for (;;) {
    signal?.throwIfAborted();
    const step = steps.next();
    if (step.done) return step.value;
    signal?.throwIfAborted();
    // In a background tab even a zero-delay timer can be suspended. Release
    // the cancelled edition immediately and let throwIfAborted report its reason.
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        signal?.removeEventListener('abort', cancel);
        resolve();
      }, 0);
      function cancel() {
        clearTimeout(timer);
        resolve();
      }
      signal?.addEventListener('abort', cancel, { once: true });
    });
  }
}
