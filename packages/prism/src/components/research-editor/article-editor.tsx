'use client';

import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react';
import { Box, Button, Typography } from '@mui/material';
import { ErrorBoundary } from '../error-boundary/error-boundary.js';
import { CursorPagination } from '../table/cursor-pagination.js';
import { ArticleContents, defaultResearchArticleLabels } from '../research/article-view.js';
import { createResearchArticleAsync } from '../research/article.js';
import { useDiscussionSelection } from './discussion-selection.js';
import {
  articleBook,
  hasNeighbor,
  joinPages,
  pageNumbers,
  pageText,
  tablePage,
  updateBook,
  windowCheck,
  withinBudget,
  type ArticleBook,
  type ArticleProfile,
  type Direction,
} from './article-window.js';
import type { ResearchCollaboration, ResearchEdit } from './collaboration.js';
import type { CollaborativeResearchEditorProps } from './collaborative-editor.js';
import {
  ArticleFormulaContext,
  defaultResearchEditorLabels,
  ResearchEditor,
  useFormulaSession,
  type ResearchEditorHandle,
} from './editor.js';
import { FormulaDialog } from './formula-dialog.js';
import { Rows, TableUndo, defaultTableLabels, type TableHistory } from './table-editor.js';

export const defaultWindowLabels = {
  pageSource: 'Page source',
  boundary:
    'This change affects a surrounding block or a reference. Include the adjacent page or edit a smaller range.',
  extendBack: 'Include previous page',
  extendForward: 'Include next page',
  together: (start: number, end: number, count: number) => `Pages ${start}–${end} of ${count}`,
  resetPages: 'Return to single pages',
  cannotExtend: 'These pages cannot be edited together within the document limits. Your changes are safe.',
  ...defaultTableLabels,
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

export function ArticleEditor({ source, session, readOnly, labels, editor, position, profile, articleLabels }: Props) {
  const id = 'editor-' + useId().replace(/[^\w-]/g, '');
  const [book, setBook] = useState<ArticleBook>();
  const [error, setError] = useState(false);
  const [blocked, setBlocked] = useState(false);
  const [extensionFailed, setExtensionFailed] = useState(false);
  const history = useRef<TableHistory>({});
  const [mount, setMount] = useState(0);
  const [visit, setVisit] = useState<{ anchor?: string; focus?: { offset: number; exact?: boolean } }>();
  const visual = useRef<ResearchEditorHandle>(null);
  const draft = useFormulaSession(session);
  const apply = useRef<((tex: string) => boolean) | null>(null);
  const [editorReady, setEditorReady] = useState(false);
  const draftOffset = draft.formula?.stale ? undefined : draft.formula?.target.from;
  const restoreCaret = useRef(false);
  const region = useRef<HTMLDivElement>(null);
  const outline = useRef<HTMLDivElement>(null);
  const approved = useRef<Approval | undefined>(undefined);
  const ready = book && book.profile === profile;
  const navigation = { ...defaultResearchArticleLabels, ...articleLabels };
  const current = ready && book.pages[book.page];
  const { jump, showSource } = useDiscussionSelection() ?? {};
  useLayoutEffect(() => {
    if (!jump) return;
    if (error) {
      showSource?.();
      return;
    }
    if (!book || book.source !== source) return;
    const target = book.pages.findIndex((p) => p.from <= jump.from && jump.to <= p.to);
    if (target < 0 || tablePage(book, target)) {
      showSource?.();
      return;
    }
    if (target === book.page) return;
    setMount((n) => n + 1);
    setBlocked(false);
    setExtensionFailed(false);
    setVisit(undefined);
    setBook({ ...book, page: target });
  }, [book, source, jump, error, showSource]);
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
    setExtensionFailed(false);
    void createResearchArticleAsync(source, { documentId: id, sourceProfile: profile, signal }).then(
      (article) => {
        if (!signal.aborted && session.getSnapshot().source === source) {
          const indexed = articleBook(article, profile, draftOffset ?? position.current);
          setBook(indexed);
          if (restoreCaret.current) {
            restoreCaret.current = false;
            setVisit({ focus: { offset: position.current - indexed.pages[indexed.page]!.from, exact: true } });
          }
        }
      },
      () => {
        if (!signal.aborted) setError(true);
      }
    );
    return () => controller.abort();
  }, [ready, source, id, session, profile, position, draftOffset]);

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

  function frame(content: ReactNode) {
    const { formula, update } = draft;
    const target = formula?.target;
    const indexing = !book || !current || book.source !== source;
    const stale =
      !!formula?.stale ||
      error ||
      !!(
        target &&
        !indexing &&
        (target.source !== source || target.from < current.from || target.to > current.to || tablePage(book, book.page))
      );
    return (
      <ArticleFormulaContext.Provider value={{ ...draft, apply, setReady: setEditorReady }}>
        {content}
        {formula && target && (
          <FormulaDialog
            target={target}
            value={formula.value}
            onChange={update}
            storage={session.getSnapshot().storage}
            labels={{ ...defaultResearchEditorLabels, ...editor?.labels }}
            math={editor?.math}
            stale={stale}
            pending={indexing || readOnly || !editorReady}
            onApply={(tex) => apply.current?.(tex) ?? false}
            onCancel={() => {
              update();
              visual.current?.focus();
            }}
          />
        )}
      </ArticleFormulaContext.Provider>
    );
  }

  if (error) return frame(<p role="alert">{labels.visualError}</p>);
  if (!book || !current) return frame(<p role="status">{labels.loading}</p>);
  const fragment = book.source.slice(current.from, current.to);
  const go = (target: number, anchor?: string) => {
    if (target !== book.page) setMount((n) => n + 1);
    setBook((previous) => previous && { ...previous, page: target });
    setBlocked(false);
    setExtensionFailed(false);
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
  const { first, last, total } = pageNumbers(book);
  const status = first === last ? navigation.page(first, total) : labels.together(first, last, total);
  const locked = readOnly || source !== book.source;
  const edges = {
    previous: hasNeighbor(book, -1) ? labels.extendBack : undefined,
    next: hasNeighbor(book, 1) ? labels.extendForward : undefined,
    open(direction: Direction, prepare: (combined: string) => () => boolean) {
      if (locked || session.getSnapshot().source !== book.source) return;
      let joined: ArticleBook | undefined;
      let commit: (() => boolean) | undefined;
      try {
        joined = joinPages(book, direction);
        if (joined) commit = prepare(pageText(joined, joined.page));
      } catch {
        // The expanded range may exceed a grammar or structure budget.
      }
      if (!joined || !commit?.()) {
        setExtensionFailed(true);
        return;
      }
      setVisit(undefined);
      setExtensionFailed(false);
      setBlocked(false);
      setBook(joined);
    },
  };
  return frame(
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
      {first !== last && (
        <Button
          size="small"
          type="button"
          onClick={() => {
            const caret = visual.current?.getCaretOffset();
            if (caret !== undefined) {
              position.current = current.from + caret;
              restoreCaret.current = true;
            }
            setBook(undefined);
          }}
        >
          {labels.resetPages}
        </Button>
      )}
      <TableUndo
        history={history}
        book={book}
        session={session}
        position={position}
        readOnly={locked}
        labels={labels}
      />
      {blocked && <Typography role="alert">{labels.boundary}</Typography>}
      {extensionFailed && <Typography role="alert">{labels.cannotExtend}</Typography>}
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
        <ErrorBoundary key={mount} fallback={<Typography role="alert">{labels.visualError}</Typography>}>
          {tablePage(book, book.page) ? (
            <Rows
              book={book}
              session={session}
              labels={labels}
              approve={approve}
              readOnly={locked}
              history={history}
              position={position}
            />
          ) : (
            <ResearchEditor
              {...editor}
              ref={visual}
              labels={{ source: labels.pageSource, ...editor?.labels }}
              initialSource={fragment}
              collaboration={session}
              readOnly={locked}
              sourceOffset={current.from}
              focusRequest={visit?.focus}
              acceptWindowEdit={accept}
              pageEdges={edges}
            />
          )}
        </ErrorBoundary>
      </div>
    </Box>
  );
}
