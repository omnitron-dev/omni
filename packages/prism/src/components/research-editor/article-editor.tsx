'use client';

import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { Box, Table, TableBody, TableCell, TableContainer, TableHead, TableRow, Typography } from '@mui/material';
import { ErrorBoundary } from '../error-boundary/error-boundary.js';
import { CursorPagination } from '../table/cursor-pagination.js';
import { ArticleContents, defaultResearchArticleLabels } from '../research/article-view.js';
import { createResearchArticleAsync } from '../research/article.js';
import {
  articleBook,
  pageText,
  tablePage,
  tableRows,
  updateBook,
  windowCheck,
  withinBudget,
  type ArticleBook,
  type ArticleProfile,
} from './article-window.js';
import type { ResearchCollaboration, ResearchEdit } from './collaboration.js';
import type { CollaborativeResearchEditorProps } from './collaborative-editor.js';
import { ResearchEditor } from './editor.js';
import { fieldEdit } from './source-input.js';

export const defaultWindowLabels = {
  pageSource: 'Page source',
  boundary: 'This change would affect another block or page. Use Edit source to change the full article.',
  table: 'Table rows on this page. Edit cell Markdown here. Use Edit source to change the header or structure.',
  cell: (row: number, column: number) => 'Row ' + row + ', column ' + column,
  earlierRows: 'Earlier rows',
  laterRows: 'Later rows',
};
type Labels = typeof defaultWindowLabels & { loading: string; visualError: string };

interface Props {
  session: ResearchCollaboration;
  source: string;
  readOnly: boolean;
  profile: ArticleProfile;
  position: RefObject<number>;
  editor: CollaborativeResearchEditorProps['editor'];
  labels: Labels;
  articleLabels?: Partial<typeof defaultResearchArticleLabels>;
}

type Approval = { next: string; headings: ArticleBook['headings'] };

function Rows({
  book,
  session,
  labels,
  readOnly,
  approve,
}: Pick<Props, 'session' | 'labels' | 'readOnly'> & {
  book: ArticleBook;
  approve: (value?: Approval) => void;
}) {
  const [start, setStart] = useState(0);
  // GFM strips trailing padding. Keep it visible while a new word is
  // being typed, but discard the local span on any different source.
  const [editing, setEditing] = useState<{ raw: string; row: number; column: number; from: number; value: string }>();
  const page = book.pages[book.page]!;
  const raw = book.source.slice(page.from, page.to);
  const rows = useMemo(() => tableRows(book, book.page, raw), [book, raw]);
  const columns = Math.max(...rows.map((row) => row.length));
  if (!columns || columns > 128 || rows.length < 2) return <p role="alert">{labels.visualError}</p>;
  const count = Math.max(1, Math.min(20, Math.floor(128 / columns)));
  const last = Math.min(rows.length - 1, start + count);

  function activeCell(row: number, column: number) {
    return editing?.raw === raw && editing.row === row && editing.column === column ? editing : rows[row]![column]!;
  }
  function replace(row: number, column: number, input: HTMLInputElement) {
    const cell = activeCell(row, column);
    const value = input.value;
    const edit = fieldEdit(cell.value, input.value, input.selectionEnd ?? input.value.length);
    const next = raw.slice(0, cell.from + edit.from) + edit.patch + raw.slice(cell.from + edit.to);
    try {
      // Keep the exact number and position of cells. An unescaped pipe
      // would split a cell and shift the rest of a potentially ragged row.
      const updated = tableRows(book, book.page, next);
      if (
        updated.length !== rows.length ||
        updated[row]?.length !== rows[row]?.length ||
        updated[row]?.[column]?.value !== value.trim() ||
        !withinBudget(book, book.page, next, [])
      ) {
        approve();
        return;
      }
    } catch {
      approve();
      return;
    }
    approve({ next, headings: [] });
    if (
      session.edit(
        { ...edit, from: page.from + cell.from + edit.from, to: page.from + cell.from + edit.to },
        book.source
      )
    )
      setEditing({ raw: next, row, column, from: cell.from, value });
  }
  return (
    <Box sx={{ minWidth: 0 }}>
      <Typography variant="body2">{labels.table}</Typography>
      <CursorPagination
        previous={start ? () => setStart(start - count) : null}
        next={last < rows.length - 1 ? () => setStart(last) : null}
        status={`${start + 1}–${last} / ${rows.length - 1}`}
        labels={{ navigation: labels.table, previous: labels.earlierRows, next: labels.laterRows }}
      />
      <TableContainer>
        <Table size="small" aria-label={labels.table}>
          <TableHead>
            <TableRow>
              {Array.from({ length: columns }, (_, i) => (
                <TableCell key={i} scope="col">
                  {rows[0]?.[i]?.value}
                </TableCell>
              ))}
            </TableRow>
          </TableHead>
          <TableBody>
            {rows.slice(start + 1, last + 1).map((row, i) => (
              <TableRow key={start + i}>
                {row.map((_, j) => (
                  <TableCell key={j} sx={{ p: 0.5 }}>
                    <Box
                      component="input"
                      value={activeCell(start + i + 1, j).value}
                      aria-label={labels.cell(start + i + 1, j + 1)}
                      readOnly={readOnly}
                      onChange={(event) => replace(start + i + 1, j, event.currentTarget as HTMLInputElement)}
                      sx={{
                        boxSizing: 'border-box',
                        width: '100%',
                        minWidth: 120,
                        px: 1,
                        py: 0.75,
                        font: 'inherit',
                        color: 'text.primary',
                        bgcolor: 'background.paper',
                        border: '1px solid',
                        borderColor: 'divider',
                        borderRadius: 1,
                      }}
                    />
                  </TableCell>
                ))}
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </TableContainer>
    </Box>
  );
}

export function ArticleEditor({ source, session, readOnly, labels, editor, position, profile, articleLabels }: Props) {
  const id = 'editor-' + useId().replace(/[^\w-]/g, '');
  const [book, setBook] = useState<ArticleBook>();
  const [error, setError] = useState(false);
  const [blocked, setBlocked] = useState(false);
  const [visit, setVisit] = useState<{ anchor?: string; focus?: { offset: number } }>();
  const region = useRef<HTMLDivElement>(null);
  const outline = useRef<HTMLDivElement>(null);
  const approved = useRef<Approval | undefined>(undefined);
  const ready = book && book.profile === profile;
  const navigation = { ...defaultResearchArticleLabels, ...articleLabels };
  const current = ready && book.pages[book.page];
  const page = book?.page ?? 0;
  const left = book ? pageText(book, page - 1) : '';
  const right = book ? pageText(book, page + 1) : '';
  const definitions = book?.definitions;
  const offset = current ? current.from : 0;
  const check = useMemo(
    () => windowCheck(profile, page, left, right, definitions, offset),
    [profile, page, left, right, definitions, offset]
  );

  useEffect(() => {
    if (ready) return undefined;
    const controller = new AbortController();
    const { signal } = controller;
    setError(false);
    setVisit(undefined);
    setBlocked(false);
    void createResearchArticleAsync(source, { documentId: id, sourceProfile: profile, signal }).then(
      (article) => {
        if (!signal.aborted && session.getSnapshot().source === source) {
          setBook(articleBook(article, profile, position.current));
        }
      },
      () => {
        if (!signal.aborted) setError(true);
      }
    );
    return () => controller.abort();
  }, [ready, source, id, session, profile, position]);

  useLayoutEffect(() => {
    let incoming: ResearchEdit | undefined;
    const unwatch = session.observeRemoteEdit((edit) => {
      incoming = edit;
      if (edit.from < position.current) {
        position.current = edit.from + edit.patch.length + Math.max(0, position.current - edit.to);
      }
    });
    const stop = session.subscribe(() => {
      const changed = session.getSnapshot().source;
      const remote = incoming;
      incoming = undefined;
      if (changed === undefined) return;
      const admission = approved.current;
      approved.current = undefined;
      setBook((previous) => {
        if (!previous || previous.source === changed) return previous;
        try {
          return updateBook(previous, changed, remote, admission);
        } catch {
          return undefined;
        }
      });
    });
    return () => {
      unwatch();
      stop();
    };
  }, [session, position]);

  useLayoutEffect(() => {
    if (current && book) {
      const selected = visit?.anchor
        ? book.headings.find((h) => h.page === book.page && h.id === visit.anchor)
        : undefined;
      position.current = selected?.from ?? current.from;
    }
  }, [current, position, book, visit]);
  useLayoutEffect(() => {
    const panel = region.current;
    if (!visit || visit.focus || !panel) return;
    panel.focus({ preventScroll: true });
    panel.scrollIntoView?.({ block: 'start' });
  }, [visit]);

  if (error) return <p role="alert">{labels.visualError}</p>;
  if (!book || !current) return <p role="status">{labels.loading}</p>;
  const fragment = book.source.slice(current.from, current.to);
  const go = (target: number, anchor?: string) => {
    setBook((previous) => previous && { ...previous, page: target });
    setBlocked(false);
    const heading = anchor && book.headings.find((h) => h.page === target && h.id === anchor);
    setVisit({ anchor, focus: heading ? { offset: heading.from - book.pages[target]!.from } : undefined });
  };
  function approve(input?: Approval) {
    approved.current = input;
    setBlocked(input === undefined);
    return !!input;
  }
  function accept(next: string, expected: string, at: number) {
    if (!book || !current || expected !== book.source || at !== current.from) return approve();
    try {
      const headings = check(next, fragment);
      return approve(headings && withinBudget(book, book.page, next, headings) ? { next, headings } : undefined);
    } catch {
      return approve();
    }
  }
  const status = navigation.page(book.page + 1, book.pages.length);
  const locked = readOnly || source !== book.source;
  return (
    <Box sx={{ minWidth: 0 }}>
      {book.headings.length > 0 && (
        <div ref={outline}>
          <ArticleContents article={book} identity={session} labels={navigation} anchor={visit?.anchor} go={go} />
        </div>
      )}
      <CursorPagination
        previous={book.page > 0 ? () => go(book.page - 1) : null}
        next={book.page + 1 < book.pages.length ? () => go(book.page + 1) : null}
        labels={{ navigation: navigation.pages, previous: navigation.previous, next: navigation.next }}
        status={status}
        sx={{ mb: 1 }}
      />
      {blocked && <Typography role="alert">{labels.boundary}</Typography>}
      <div
        data-article-window=""
        data-source-from={current.from}
        data-source-to={current.to}
        ref={region}
        tabIndex={-1}
        role="region"
        aria-label={status}
        onKeyDown={(event) => {
          if (event.key !== 'Escape' || event.target !== event.currentTarget) return;
          const sections = outline.current?.querySelector('details');
          if (!sections) return;
          event.preventDefault();
          event.stopPropagation();
          sections.open = true;
          const focus =
            sections.querySelector<HTMLElement>('[aria-current="location"]') ?? sections.querySelector('summary');
          focus?.focus({ preventScroll: true });
          focus?.scrollIntoView?.({ block: 'nearest' });
        }}
      >
        <ErrorBoundary key={book.page} fallback={<Typography role="alert">{labels.visualError}</Typography>}>
          {tablePage(book, book.page) ? (
            <Rows book={book} session={session} labels={labels} approve={approve} readOnly={locked} />
          ) : (
            <ResearchEditor
              {...editor}
              labels={{ source: labels.pageSource, ...editor?.labels }}
              initialSource={fragment}
              collaboration={session}
              readOnly={locked}
              sourceOffset={current.from}
              focusRequest={visit?.focus}
              acceptWindowEdit={accept}
            />
          )}
        </ErrorBoundary>
      </div>
    </Box>
  );
}
