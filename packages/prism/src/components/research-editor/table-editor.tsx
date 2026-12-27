'use client';

import { useRef, useLayoutEffect, useMemo, type RefObject } from 'react';
import { Button } from '@mui/material';
import { pageText, withinBudget, type ArticleBook } from './article-window.js';
import type { ResearchCollaboration, ResearchEdit } from './collaboration.js';
import { planArticleTable, reversible } from './table-article.js';
import { TableGrid, tableLabels } from './table-grid.js';
import { parseSheet, planTable, replace, type TableCommand } from './table-structure.js';

export const defaultTableLabels = {
  ...tableLabels,
  table: 'Table rows on this page',
  undoTable: 'Undo table change',
  redoTable: 'Redo table change',
};

type RecordEdit = {
  session: ResearchCollaboration;
  source: string;
  edit: ResearchEdit;
  redo: boolean;
  focus: boolean;
  anchor: number;
};
export interface TableHistory {
  entry?: RecordEdit;
}
type Props = {
  session: ResearchCollaboration;
  book: ArticleBook;
  labels: typeof defaultTableLabels;
  readOnly: boolean;
  history: RefObject<TableHistory>;
  position: RefObject<number>;
};

function apply(props: Props, edit: ResearchEdit, anchor: number, focus: boolean, redo = false) {
  const { readOnly, session, book, history, position } = props;
  const { source } = book;
  if (readOnly || session.getSnapshot().source !== source) throw Error('stale_table');
  if (edit.patch === source.slice(edit.from, edit.to)) return;
  if (!reversible(source, edit, session.getSnapshot().limits)) throw Error('table_patch_limit');
  const inverse = { from: edit.from, to: edit.from + edit.patch.length, patch: source.slice(edit.from, edit.to) };
  const previous = history.current.entry;
  const at = position.current;
  history.current.entry = { session, source: replace(source, edit), edit: inverse, anchor: at, focus, redo };
  position.current = anchor;
  if (!session.edit(edit, source)) {
    history.current.entry = previous;
    position.current = at;
    throw Error('stale_table');
  }
}

export function TableUndo(props: Props) {
  const { session, book, readOnly, labels, history } = props;
  const button = useRef<HTMLButtonElement>(null);
  const entry = history.current.entry;
  const valid = entry && entry.session === session && entry.source === book.source;
  useLayoutEffect(() => {
    if (!entry || entry !== history.current.entry) return;
    if (!valid) history.current.entry = undefined;
    else if (entry.focus) {
      entry.focus = false;
      button.current?.focus();
    }
  }, [entry, history, valid]);
  if (!valid) return null;
  return (
    <Button
      size="small"
      type="button"
      ref={button}
      disabled={readOnly}
      onClick={() => {
        if (history.current.entry !== entry || session.getSnapshot().source !== book.source) return;
        try {
          apply(props, entry.edit, entry.anchor, true, !entry.redo);
        } catch {
          /* the session surfaces a rejected command */
        }
      }}
    >
      {entry.redo ? labels.redoTable : labels.undoTable}
    </Button>
  );
}

export function Rows(
  props: Props & { approve: (value?: { next: string; headings: ArticleBook['headings'] }) => void }
) {
  const { book, labels, readOnly, approve, session } = props;
  const page = book.pages[book.page]!;
  const prefix = page.tableHeader ? page.tableHeader.to - page.tableHeader.from : 0;
  const raw = pageText(book, book.page);
  const sheet = useMemo(() => {
    try {
      return parseSheet(raw);
    } catch {
      return undefined;
    }
  }, [raw]);
  const operation = useRef<AbortController | undefined>(undefined);
  useLayoutEffect(() => () => operation.current?.abort(), [book, session, readOnly]);
  if (!sheet) return <p role="alert">{labels.tableGridLimit}</p>;
  function change(cmd: TableCommand) {
    if (readOnly || session.getSnapshot().source !== book.source || !sheet) throw Error('stale_table');
    if (cmd.action === 'text' && cmd.row > 0) {
      const { next, edit } = planTable(sheet, cmd);
      const body = next.raw.slice(prefix);
      if (edit.from < prefix || !withinBudget(book, book.page, body, [])) throw Error('table_patch_limit');
      approve({ next: body, headings: [] });
      apply(
        props,
        { from: edit.from + page.from - prefix, to: edit.to + page.from - prefix, patch: edit.patch },
        page.from,
        false
      );
      return next.raw;
    }
    const controller = new AbortController();
    operation.current?.abort();
    operation.current = controller;
    return planArticleTable(book, cmd, controller.signal, session.getSnapshot().limits).then(({ edit, anchor }) => {
      controller.signal.throwIfAborted();
      apply(props, edit, anchor, true);
      return '';
    });
  }
  const later = book.pages[book.page + 1]?.tableHeader;
  return (
    <TableGrid
      sheet={sheet}
      title={labels.table}
      labels={labels}
      readOnly={readOnly}
      apply={change}
      earlier={!!page.tableHeader}
      later={!!later && later.from === (page.tableHeader?.from ?? page.from)}
    />
  );
}
