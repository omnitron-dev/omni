'use client';

import { useState, useMemo } from 'react';
import { Box, Button } from '@mui/material';
import { useEditorState } from '@tiptap/react';
import { closeHistory } from '@tiptap/pm/history';
import { Selection } from '@tiptap/pm/state';
import type { Editor } from '@tiptap/core';
import { currentBlock } from './block-commands.js';
import { editorSource, forEachEditorBlock, hydrateSource } from './source.js';
import { markVisualEdit } from './visual-sync.js';
import { reversible } from './table-article.js';
import { parseSheet, planTable, type TableCommand } from './table-structure.js';
import { TableGrid, type TableLabels } from './table-grid.js';
import type { ResearchEditLimits } from './collaboration.js';

function tableAt(editor: Editor) {
  const block = currentBlock(editor);
  if (!block) return undefined;
  const { doc, selection } = editor.state;
  const node = doc.child(block.index);
  const kind = node.firstChild;
  if (
    node.childCount !== 1 ||
    !(kind?.type.name === 'table' || (kind?.type.name === 'researchSource' && kind.attrs.kind === 'table'))
  )
    return undefined;
  const anchor = selection.$from;
  let end = 0;
  let source = '';
  let start = 0;
  forEachEditorBlock(doc, (_node, pos, prefix, raw) => {
    if (pos === block.pos) {
      source = raw;
      start = end + prefix.length;
    }
    end += prefix.length + raw.length;
  });
  const point = anchor.depth >= 4 ? { row: Math.max(1, anchor.index(2)), column: anchor.index(3) } : undefined;
  return { ...block, source, start, id: String(node.attrs.id), point };
}

type Context = NonNullable<ReturnType<typeof tableAt>>;

/** Replace exactly the selected source envelope, retaining its identity,
 * neighboring separators and a single native ProseMirror undo step. */
export function changeTable(editor: Editor, current: Context, command: TableCommand, limits?: ResearchEditLimits) {
  const actual = tableAt(editor);
  if (
    !editor.isEditable ||
    editor.isDestroyed ||
    !actual ||
    actual.id !== current.id ||
    actual.source !== current.source ||
    actual.start !== current.start
  )
    throw Error('stale_table');
  const { schema, state, view } = editor;
  const { edit, next } = planTable(parseSheet(current.source), command);
  if (next.raw === current.source) return current.source;
  if (!reversible(current.source, edit, limits)) throw Error('table_patch_limit');
  const parsed = hydrateSource(next.raw, schema);
  const block = parsed.content?.[0];
  if (parsed.content?.length !== 1 || block?.attrs?.raw !== next.raw) throw Error('unsupported_table_shape');
  const old = state.doc.child(actual.index);
  const updated = schema.nodeFromJSON({
    ...block,
    attrs: { ...block.attrs, id: old.attrs.id, precededBy: old.attrs.precededBy, prefix: old.attrs.prefix },
  });
  const tr = closeHistory(state.tr.replaceWith(actual.pos, actual.pos + old.nodeSize, updated));
  tr.setSelection(Selection.near(tr.doc.resolve(actual.pos + 1)));
  markVisualEdit(tr, { from: current.start + edit.from, to: current.start + edit.to, patch: edit.patch });
  view.dispatch(tr);
  if (editorSource(editor.state.doc) !== editorSource(tr.doc)) throw Error('unsupported_table_shape');
  return next.raw;
}

export function EditorTableTools({
  editor,
  readOnly,
  labels,
  limits,
}: {
  editor: Editor;
  readOnly: boolean;
  labels: TableLabels & { table: string };
  limits?: ResearchEditLimits;
}) {
  const table = useEditorState({ editor, selector: ({ editor: instance }) => tableAt(instance) });
  const [open, setOpen] = useState<string>();
  const shown = !readOnly && !!table && table.id === open;
  const sheet = useMemo(() => {
    if (!shown) return undefined;
    try {
      return parseSheet(table.source);
    } catch {
      return undefined;
    }
  }, [table?.source, shown]);
  if (!table || readOnly) return null;
  return (
    <Box sx={{ mb: 1 }}>
      <Button
        type="button"
        size="small"
        aria-expanded={shown}
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => setOpen(shown ? undefined : table.id)}
      >
        {shown ? labels.closeTable : labels.editTable}
      </Button>
      {shown &&
        (sheet ? (
          <TableGrid
            key={table.id}
            sheet={sheet}
            title={labels.table}
            labels={labels}
            readOnly={readOnly}
            initial={table.point}
            apply={(cmd) => changeTable(editor, table, cmd, limits)}
          />
        ) : (
          <p role="alert">{labels.tableGridLimit}</p>
        ))}
    </Box>
  );
}
