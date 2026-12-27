'use client';

import { useLayoutEffect, useMemo, useRef, useState, type MouseEvent } from 'react';
import { Box, Button } from '@mui/material';
import { SearchInput } from '../search-input/index.js';
import { CursorPagination } from '../table/cursor-pagination.js';
import type { ResearchArticleIndex } from './article.js';
import { ResearchView, type ResearchDocumentProps, defaultResearchLabels } from './document.js';

export const defaultResearchArticleLabels = {
  ...defaultResearchLabels,
  pages: 'Article pages',
  previous: 'Previous page',
  next: 'Next page',
  page: (index: number, total: number) => `Page ${index} of ${total}`,
  contents: 'Article sections',
  search: 'Find a section',
  clear: 'Clear section search',
  earlier: 'Earlier sections',
  later: 'Later sections',
  noMatches: 'No matching sections.',
  missing: 'This section is unavailable in the current edition.',
  start: 'Open the first page',
  back: 'Back to sections',
};

export interface ResearchArticleProps extends Omit<
  ResearchDocumentProps,
  'source' | 'documentId' | 'sourceProfile' | 'labels'
> {
  article: ResearchArticleIndex;
  /** Accepts a local fragment (#proof) or the namespaced heading ID. */
  initialAnchor?: string;
  /** Optional controlled, zero-based page. */
  page?: number;
  onPageChange?: (page: number, headingId?: string) => void;
  labels?: Partial<typeof defaultResearchArticleLabels>;
}

const groupSize = 20;

export function ArticleContents({
  article,
  identity = article,
  labels,
  anchor,
  go,
}: {
  article: { readonly headings: readonly { title: string; id: string; page: number }[] };
  identity?: object;
  labels: typeof defaultResearchArticleLabels;
  anchor?: string;
  go: (page: number, anchor?: string) => void;
}) {
  const [filter, setFilter] = useState({ identity, query: '', start: 0 });
  if (filter.identity !== identity) setFilter({ identity, query: '', start: 0 });
  const { query } = filter;
  const matches = useMemo(() => {
    const terms = query.trim().toLowerCase();
    return terms
      ? article.headings.filter((h) => h.title.toLowerCase().includes(terms) || h.id.toLowerCase().includes(terms))
      : article.headings;
  }, [article, query]);
  const start = filter.start < matches.length ? filter.start : 0;
  const end = Math.min(start + groupSize, matches.length);
  return (
    <details className="prism-research__contents">
      <summary>
        {labels.contents} ({article.headings.length})
      </summary>
      {(article.headings.length > groupSize || !!query) && (
        <Box sx={{ my: 1 }}>
          <SearchInput
            value={query}
            onChange={(value) => setFilter({ identity, query: value, start: 0 })}
            aria-label={labels.search}
            placeholder={labels.search}
            clearTooltip={labels.clear}
          />
        </Box>
      )}
      {matches.length ? (
        <ol start={start + 1}>
          {matches.slice(start, end).map((heading) => (
            <li key={heading.id}>
              <a
                href={'#' + heading.id}
                aria-current={heading.id === anchor ? 'location' : undefined}
                onClick={(event) => {
                  if (!localClick(event)) return;
                  event.preventDefault();
                  const outline = event.currentTarget.closest('details');
                  if (outline) outline.open = false;
                  go(heading.page, heading.id);
                }}
              >
                {heading.title || heading.id}
              </a>
            </li>
          ))}
        </ol>
      ) : (
        <p role="status">{labels.noMatches}</p>
      )}
      {matches.length > groupSize && (
        <CursorPagination
          labels={{ navigation: labels.contents, previous: labels.earlier, next: labels.later }}
          previous={start ? () => setFilter({ identity, query, start: start - groupSize }) : null}
          next={end < matches.length ? () => setFilter({ identity, query, start: end }) : null}
          status={`${start + 1}–${end} / ${matches.length}`}
        />
      )}
    </details>
  );
}

function localClick(event: MouseEvent) {
  return (
    !event.defaultPrevented &&
    event.button === 0 &&
    !event.altKey &&
    !event.ctrlKey &&
    !event.metaKey &&
    !event.shiftKey
  );
}

/** Display one indexed page. The host owns URLs, browser history and access
 * control. Navigation stays scoped to this reader, even with duplicate titles. */
export function ResearchArticle({
  article,
  initialAnchor,
  page: controlled,
  onPageChange,
  labels: overrides,
  contents = true,
  ...props
}: ResearchArticleProps) {
  const labels = { ...defaultResearchArticleLabels, ...overrides };
  const root = useRef<HTMLDivElement>(null);
  const outline = useRef<HTMLDivElement>(null);
  const hasOutline = contents && article.headings.length > 0;
  const back = () => {
    const sections = outline.current?.querySelector('details');
    if (!sections) return;
    sections.open = true;
    const target =
      sections.querySelector<HTMLElement>('[aria-current="location"]') ?? sections.querySelector('summary');
    target?.focus({ preventScroll: true });
    target?.scrollIntoView?.({ block: 'nearest' });
  };
  const initial = () => ({
    article,
    initialAnchor,
    page: initialAnchor ? article.pageForAnchor(initialAnchor) : 0,
    anchor: initialAnchor ? article.headingForAnchor(initialAnchor)?.id : undefined,
    moveFocus: !!initialAnchor,
  });
  const [visit, setVisit] = useState(initial);
  if (visit.article !== article || visit.initialAnchor !== initialAnchor) setVisit(initial());
  const page = controlled ?? visit.page;
  const move = (next: number, anchor?: string) => {
    setVisit({ article, initialAnchor, page: next, anchor, moveFocus: true });
    onPageChange?.(next, anchor);
  };

  useLayoutEffect(() => {
    const reader = root.current;
    if (!reader || !visit.moveFocus || visit.page !== page) return;
    const heading =
      visit.anchor &&
      Array.from(reader.querySelectorAll<HTMLElement>('h1,h2,h3,h4,h5,h6')).find((node) => node.id === visit.anchor);
    const target = heading || reader;
    target.tabIndex = -1;
    target.focus({ preventScroll: true });
    target.scrollIntoView?.({ block: 'start' });
  }, [visit, page]);

  if (page === undefined || !Number.isSafeInteger(page) || !article.pages[page]) {
    return (
      <Box>
        <p role="alert">{labels.missing}</p>
        <Button onClick={() => move(0)}>{labels.start}</Button>
      </Box>
    );
  }
  const status = labels.page(page + 1, article.pages.length);
  return (
    <Box sx={{ minWidth: 0, overflowWrap: 'anywhere' }}>
      {hasOutline && (
        <div ref={outline}>
          <ArticleContents
            article={article}
            labels={labels}
            anchor={visit.page === page ? visit.anchor : undefined}
            go={move}
          />
        </div>
      )}
      <CursorPagination
        labels={{ navigation: labels.pages, previous: labels.previous, next: labels.next }}
        previous={page > 0 ? () => move(page - 1) : null}
        next={page + 1 < article.pages.length ? () => move(page + 1) : null}
        status={status}
        sx={{ mb: 1 }}
      />
      <div
        ref={root}
        tabIndex={-1}
        role="region"
        aria-label={status}
        className="prism-research__page"
        onKeyDown={(event) => {
          if (
            hasOutline &&
            !event.defaultPrevented &&
            event.key === 'Escape' &&
            event.target instanceof HTMLElement &&
            (event.target === event.currentTarget || event.target.matches('h1,h2,h3,h4,h5,h6'))
          ) {
            event.preventDefault();
            event.stopPropagation();
            back();
          }
        }}
        onClick={(event) => {
          if (!localClick(event) || !(event.target instanceof Element)) return;
          const href = event.target.closest('a')?.getAttribute('href');
          if (!href?.startsWith('#') || href.length === 1) return;
          const heading = article.headingForAnchor(href);
          if (!heading) return;
          event.preventDefault();
          move(heading.page, heading.id);
        }}
      >
        <ResearchView
          {...props}
          article={article}
          source={article.source}
          documentId={article.documentId}
          labels={labels}
          page={page}
        />
      </div>
      {hasOutline && (
        <Button size="small" onClick={back}>
          {labels.back}
        </Button>
      )}
    </Box>
  );
}
