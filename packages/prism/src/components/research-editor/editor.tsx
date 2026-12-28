'use client';

import type { ReactNode } from 'react';
import { AddIcon } from '../../icons/controls.js';

import {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type Ref,
} from 'react';
import { getSchema, type JSONContent } from '@tiptap/core';
import { useEditor, EditorContent, useEditorState } from '@tiptap/react';
import { TextSelection, NodeSelection } from '@tiptap/pm/state';
import { closeHistory } from '@tiptap/pm/history';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Dialog from '@mui/material/Dialog';
import DialogTitle from '@mui/material/DialogTitle';
import DialogContent from '@mui/material/DialogContent';
import DialogActions from '@mui/material/DialogActions';
import TextField from '@mui/material/TextField';
import Autocomplete, { createFilterOptions } from '@mui/material/Autocomplete';
import type { SxProps, Theme } from '@mui/material/styles';
import type { ResearchWidgets, ResearchLabels } from '../research/document.js';
import { researchLimits } from '../research/parse.js';
import { researchExtensions, ResearchViewContext } from './extensions.js';
import {
  blockSource,
  editorSource,
  forEachEditorBlock,
  hydrateSource,
  snapshot,
  type ResearchSnapshot,
} from './source.js';
import type { ResearchCollaboration, ResearchEdit } from './collaboration.js';
import { inputTarget, isRemote, remoteTransaction, visualEdit } from './visual-sync.js';
import { useDiscussionSelection } from './discussion-selection.js';
import { PeerCursors } from './peer-cursors.js';
import { toEditorPosition, toMarkdownOffset } from './visual-positions.js';
import { edgeKey, expandPage, joinAtSeam, replaceAcrossBlocks, type PageEdges } from './page-edge.js';
import type { Direction } from './article-window.js';
import type { EditorView } from '@tiptap/pm/view';
import { currentBlock, findBlock, runBlockAction } from './block-commands.js';
import { BlockControls } from './block-controls.js';
import { EditorTableTools } from './table-tools.js';
import { tableLabels } from './table-grid.js';
import { ResearchMathContext, type ResearchMathOptions } from './math-node.js';
import { FormulaDialog, formulaLabels } from './formula-dialog.js';
import { formulaTarget, formulaTransaction, selectedFormula, type FormulaTarget } from './formula-transaction.js';
import type { FormulaState } from './formula-source.js';
/** @internal */
import './editor.css';

export const defaultResearchEditorLabels = {
  ...formulaLabels,
  ...tableLabels,
  authors: 'Coauthors in this section',
  author: (number: number) => 'Author ' + number,
  editor: 'Research document',
  insert: 'Insert block',
  search: 'Find a block',
  source: 'Document source',
  editBlock: 'Block source',
  up: 'Move block up',
  down: 'Move block down',
  duplicate: 'Duplicate block',
  remove: 'Delete block',
  undo: 'Undo',
  redo: 'Redo',
  bold: 'Bold',
  italic: 'Italic',
  link: 'Link',
  inlineMath: 'Inline equation',
  apply: 'Apply',
  cancel: 'Cancel',
  invalid: 'This source cannot be applied. Check the document limits and structure.',
  stale: 'The document changed while this dialog was open. Copy your input and reopen the dialog.',
  limit: 'Document exceeds the configured source limit.',
  hint: 'Type / for a new block. Ctrl/⌘ + Shift + M opens the equation editor. Add Alt for a display equation.',
  paragraph: 'Text',
  heading: 'Heading',
  list: 'Bullet list',
  ordered: 'Numbered list',
  tasks: 'Task list',
  quote: 'Quote',
  code: 'Code',
  equation: 'Equation',
  diagram: 'Diagram',
  table: 'Table',
  widget: 'Interactive block',
  blocks: 'blocks',
  blockMenu: 'Block actions',
  dragBlock: 'Drag to move; click for block actions. Keyboard: Ctrl/Command + Alt + Up/Down.',
};
export type ResearchEditorLabels = typeof defaultResearchEditorLabels;
export interface ResearchInsertion {
  id: string;
  label: string;
  source: string;
  keywords?: string[];
}
export interface ResearchEditorHandle {
  getSnapshot(): ResearchSnapshot;
  /** Moving selection endpoint in this fragment's literal Markdown, if representable. */
  getCaretOffset(): number | undefined;
  focus(): void;
}
export interface ResearchEditorProps {
  /** Initial source; replace the React key to load another edition or explicitly reconcile a draft. */
  initialSource: string;
  /** Bound by CollaborativeResearchEditor. Keep initialSource in sync with the session snapshot. */
  collaboration?: ResearchCollaboration;
  /** Window coordinates in the exact session source. Omit to edit the entire document. */
  sourceOffset?: number;
  /** A new request focuses the block containing this fragment-local Markdown offset. */
  focusRequest?: { readonly offset: number; readonly exact?: boolean };
  acceptWindowEdit?: (next: string, source: string, from: number) => boolean;
  pageEdges?: PageEdges;
  onChange?: (snapshot: ResearchSnapshot) => void;
  ref?: Ref<ResearchEditorHandle>;
  readOnly?: boolean;
  labels?: Partial<ResearchEditorLabels>;
  widgets?: ResearchWidgets;
  /** Localised labels for scientific block previews. */
  previewLabels?: Partial<ResearchLabels>;
  /** Extra insertion recipes, not executable code from the document. */
  insertions?: readonly ResearchInsertion[];
  maxSourceLength?: number;
  /** Contextual block controls; keyboard commands remain available when hidden. */
  blockControls?: boolean;
  /** In-place equation input configuration and localisation. */
  math?: ResearchMathOptions;
  className?: string;
  sx?: SxProps<Theme>;
}
const filterInsertions = createFilterOptions<ResearchInsertion>({
  stringify: (recipe) => [recipe.label, ...(recipe.keywords ?? [])].join(' '),
});
const noWidgets: ResearchWidgets = Object.freeze({});
const noInsertions: readonly ResearchInsertion[] = [];
function matchesWindow(source: string, fragment: string, offset?: number) {
  return offset === undefined
    ? source === fragment
    : Number.isSafeInteger(offset) &&
        offset >= 0 &&
        source.startsWith(fragment, offset) &&
        offset + fragment.length <= source.length;
}

function shiftEdit(edit: ResearchEdit, by: number): ResearchEdit {
  return by ? { from: edit.from + by, to: edit.to + by, patch: edit.patch } : edit;
}

const noSession = () => undefined;
const noSubscription = () => noSession;

// The session tracks the interval even when no page is mounted. A standalone
// editor retains its local dialog only for the lifetime of this component.
export function useFormulaSession(session?: ResearchCollaboration) {
  const [local, setLocal] = useState<FormulaState>();
  const saved = useSyncExternalStore(
    session?.subscribe ?? noSubscription,
    session?.getFormulaDraft ?? noSession,
    noSession
  );
  const formula = session ? saved : local;
  function open(target: FormulaTarget) {
    if (session) return session.openFormulaDraft(target);
    setLocal({ target, value: target.initial });
    return true;
  }
  function update(value?: string) {
    if (!formula) return false;
    if (session) return session.updateFormulaDraft(formula.target, value);
    setLocal(value === undefined ? undefined : { ...formula, value });
    return true;
  }
  return { formula, open, update, setLocal };
}

export const ArticleFormulaContext = createContext<
  | (ReturnType<typeof useFormulaSession> & {
      apply: { current: ((tex: string) => boolean) | null };
      setReady: (ready: boolean) => void;
    })
  | null
>(null);

export function ResearchEditor({
  initialSource,
  collaboration,
  sourceOffset,
  focusRequest,
  acceptWindowEdit,
  pageEdges,
  onChange,
  ref,
  readOnly = false,
  labels: overrides,
  widgets = noWidgets,
  previewLabels,
  insertions = noInsertions,
  maxSourceLength = researchLimits.source,
  blockControls = true,
  math,
  className,
  sx,
}: ResearchEditorProps) {
  const presentation = useMemo(() => ({ widgets, labels: previewLabels }), [widgets, previewLabels]);
  const labels = useMemo(() => ({ ...defaultResearchEditorLabels, ...overrides }), [overrides]);
  const workspace = useRef<HTMLDivElement>(null);
  const notify = useRef(onChange);
  const windowRef = useRef({ sourceOffset, acceptWindowEdit, initialSource, pageEdges });
  windowRef.current = { sourceOffset, acceptWindowEdit, initialSource, pageEdges };
  const joining = useRef<{ source: string; seam: number } | undefined>(undefined);
  function extend(view: EditorView, direction: Direction, action: Parameters<typeof expandPage>[3] = 'show') {
    const { pageEdges: edges, initialSource: current } = windowRef.current;
    if (
      !edges ||
      !(direction === -1 ? edges.previous : edges.next) ||
      view.composing ||
      !view.editable ||
      editorSource(view.state.doc) !== current
    )
      return false;
    edges.open(direction, (source) => {
      const { tr, seam } = expandPage(view.state, source, direction, action);
      return () => {
        view.dispatch(tr);
        if (editorSource(view.state.doc) !== source) return false;
        if (action === 'join') joining.current = { seam, source };
        view.focus();
        return true;
      };
    });
    return true;
  }
  const remote = useRef<ResearchEdit | undefined>(undefined);
  const nativeTarget = useRef<ReturnType<typeof inputTarget>>(undefined);
  const review = useDiscussionSelection();
  const reviewRef = useRef(review);
  reviewRef.current = review;
  const reviewing = !!review?.reviewing;
  const staleDialog = useRef(false);
  notify.current = onChange;
  const frame = useContext(ArticleFormulaContext);
  const shared = sourceOffset !== undefined ? frame : null;
  const local = useFormulaSession(shared ? undefined : collaboration);
  const { formula, open, update } = shared ?? local;
  const [palette, setPalette] = useState(false),
    [dialog, setDialog] = useState<{ kind: 'document' | 'block' | 'link'; text: string; pos?: number }>(),
    [invalid, setInvalid] = useState('');
  const extensions = useMemo(
    () =>
      researchExtensions(
        widgets,
        {
          source: maxSourceLength,
          onLimit: () => setInvalid(labels.limit),
          accept: collaboration
            ? (tr) => {
                if (isRemote(tr)) return true;
                // Guard keyboard shortcuts, drop, IME, commands and history, not only beforeinput.
                if (reviewRef.current?.reviewing && tr.docChanged) return false;
                const target = nativeTarget.current;
                if (tr.docChanged) nativeTarget.current = undefined;
                const edit = visualEdit(tr, target);
                if (!edit) return true;
                const { sourceOffset: start, acceptWindowEdit: guard } = windowRef.current;
                const source = collaboration.getSnapshot().source;
                const before = editorSource(tr.before);
                if (source === undefined || !matchesWindow(source, before, start)) return false;
                if (guard && !guard(editorSource(tr.doc), source, start ?? 0)) return false;
                return collaboration.canEdit(shiftEdit(edit, start ?? 0), source);
              }
            : undefined,
        },
        previewLabels
      ),
    [widgets, maxSourceLength, labels.limit, previewLabels, collaboration]
  );
  const [initial] = useState(() => hydrateSource(initialSource, getSchema(extensions)));
  const editor = useEditor({
    extensions,
    content: initial,
    editable: !readOnly || reviewing,
    immediatelyRender: false,
    shouldRerenderOnTransaction: false,
    editorProps: {
      attributes: { role: 'textbox', 'aria-multiline': 'true', 'aria-label': labels.editor },
      handleDOMEvents: {
        beforeinput(view, event) {
          nativeTarget.current = undefined;
          if (reviewRef.current?.reviewing) {
            const target = inputTarget(view, event);
            event.preventDefault();
            if (target && collaboration) {
              const { doc, from, to, patch } = target;
              const start = toMarkdownOffset(doc, from, true);
              const end = from === to ? start : toMarkdownOffset(doc, to, false);
              const offset = windowRef.current.sourceOffset;
              const current = collaboration.getSnapshot().source;
              if (
                start !== undefined &&
                end !== undefined &&
                current !== undefined &&
                matchesWindow(current, editorSource(doc), offset)
              ) {
                const anchor = collaboration.suggestions?.anchor(start + (offset ?? 0), end + (offset ?? 0));
                if (anchor) reviewRef.current.start?.(anchor, patch);
              }
            }
            return true;
          }
          if (replaceAcrossBlocks(view, event)) return true;
          if (collaboration) nativeTarget.current = inputTarget(view, event);
          return false;
        },
        input() {
          const captured = nativeTarget.current;
          if (captured)
            queueMicrotask(() => {
              if (nativeTarget.current === captured) nativeTarget.current = undefined;
            });
          return false;
        },
      },
      handleKeyDown: (view, event) => {
        if (reviewRef.current?.reviewing) return false;
        if (windowRef.current.pageEdges) {
          const key = edgeKey(view, event);
          if (key && extend(view, key.direction, key.action)) return true;
        }
        if (
          !readOnly &&
          !event.isComposing &&
          (event.metaKey || event.ctrlKey) &&
          event.shiftKey &&
          event.key.toLowerCase() === 'm'
        ) {
          event.preventDefault();
          openFormula(event.altKey ? 'display' : selectedFormula(view.state) ? 'edit' : 'inline');
          return true;
        }
        if (
          event.key === '/' &&
          !event.isComposing &&
          !view.composing &&
          view.state.selection.empty &&
          view.state.selection.$from.parent.type.name === 'paragraph' &&
          view.state.selection.$from.parent.content.size === 0
        ) {
          event.preventDefault();
          setPalette(true);
          return true;
        }
        return false;
      },
    },
    onUpdate: ({ editor: e, transaction }) => {
      if (isRemote(transaction)) return;
      if (collaboration) {
        const edit = visualEdit(transaction);
        if (edit) {
          const source = collaboration.getSnapshot().source;
          const offset = windowRef.current.sourceOffset;
          if (
            source === undefined ||
            !matchesWindow(source, editorSource(transaction.before), offset) ||
            !collaboration.edit(shiftEdit(edit, offset ?? 0), source, transaction.getMeta('prismAppliedFormula'))
          )
            return;
        }
      }
      setInvalid('');
      notify.current?.(snapshot(e.state.doc));
    },
  });
  useLayoutEffect(
    () =>
      collaboration?.observeRemoteEdit((edit, old) => {
        const { sourceOffset: offset, initialSource: before } = windowRef.current;
        const start = offset ?? 0;
        remote.current =
          matchesWindow(old, before, offset) && edit.from >= start && edit.to <= start + before.length
            ? shiftEdit(edit, -start)
            : undefined;
      }),
    [collaboration]
  );
  useLayoutEffect(() => {
    if (!dialog) staleDialog.current = false;
    if (!collaboration || !editor || editor.isDestroyed) return;
    const change = remoteTransaction(editor.state, initialSource, remote.current);
    remote.current = undefined;
    if (!change) return;
    if (dialog) {
      staleDialog.current = true;
      setInvalid(labels.stale);
    }
    editor.view.dispatch(change);
    if (editorSource(editor.state.doc) !== initialSource) throw Error('Visual update was refused');
  }, [collaboration, editor, initialSource, sourceOffset, dialog, labels.stale]);
  // Only the expanded page's validator may authorize a cross-page join.
  useLayoutEffect(() => {
    const pending = joining.current;
    joining.current = undefined;
    if (
      pending &&
      editor &&
      !editor.isDestroyed &&
      !readOnly &&
      initialSource === pending.source &&
      editorSource(editor.state.doc) === initialSource
    )
      joinAtSeam(editor.view, pending.seam);
  }, [editor, initialSource, readOnly]);
  useLayoutEffect(() => {
    if (!editor || editor.isDestroyed || !focusRequest) return;
    const { state, view } = editor;
    const { offset } = focusRequest;
    if (!Number.isSafeInteger(offset) || offset < 0) return;
    let end = 0;
    let target = focusRequest.exact ? toEditorPosition(state.doc, offset) : undefined;
    if (target === undefined)
      forEachEditorBlock(state.doc, (_node, pos, prefix, raw) => {
        const start = end + prefix.length;
        end = start + raw.length;
        if (offset >= start && offset < end) target = pos + 1;
      });
    if (target === undefined) return;
    const selection = TextSelection.near(state.doc.resolve(target), 1);
    view.dispatch(state.tr.setSelection(selection).setMeta('addToHistory', false).scrollIntoView());
    view.focus();
  }, [editor, focusRequest]);
  useImperativeHandle(
    ref,
    () => ({
      getCaretOffset: () =>
        editor && !editor.isDestroyed ? toMarkdownOffset(editor.state.doc, editor.state.selection.head) : undefined,
      getSnapshot: () =>
        editor
          ? snapshot(editor.state.doc)
          : { format: 'prism-research-source/1', blocks: initial.content?.length ?? 0, getSource: () => initialSource },
      focus: () => {
        editor?.commands.focus();
      },
    }),
    [editor, initial, initialSource]
  );
  // Review keeps native caret navigation. Its transaction filter blocks direct edits.
  const setLocalFormula = local.setLocal;
  useEffect(() => {
    editor?.setEditable(!readOnly || reviewing, false);
    if (readOnly) {
      setPalette(false);
      setLocalFormula(undefined);
      setDialog(undefined);
    }
  }, [editor, readOnly, reviewing, setLocalFormula]);
  const selection = useEditorState({
    editor,
    selector: ({ editor: e }) =>
      e
        ? {
            bold: e.isActive('bold'),
            italic: e.isActive('italic'),
            index: currentBlock(e)?.index ?? 0,
            blocks: e.state.doc.childCount,
            undo: e.can().undo(),
            redo: e.can().redo(),
            math: !!selectedFormula(e.state),
          }
        : null,
  });
  const blockIndex = selection?.index ?? (editor ? currentBlock(editor)?.index : undefined) ?? 0;
  const blockCount = selection?.blocks ?? editor?.state.doc.childCount ?? initial.content?.length ?? 1;
  const recipes = useMemo<ResearchInsertion[]>(
    () => [
      { id: 'text', label: labels.paragraph, source: '' },
      { id: 'heading', label: labels.heading, source: '## ' },
      { id: 'list', label: labels.list, source: '- ' },
      { id: 'ordered', label: labels.ordered, source: '1. ' },
      { id: 'tasks', label: labels.tasks, source: '- [ ] ' },
      { id: 'quote', label: labels.quote, source: '> ' },
      { id: 'code', label: labels.code, source: '```\n\n```' },
      { id: 'equation', label: labels.equation, source: '$$\n\\placeholder{}\n$$' },
      { id: 'diagram', label: labels.diagram, source: '```mermaid\nflowchart LR\n  A[Source] --> B[Question]\n```' },
      { id: 'table', label: labels.table, source: '| A | B |\n| --- | --- |\n|  |  |' },
      ...insertions,
    ],
    [labels, insertions]
  );
  function openFormula(mode: 'inline' | 'display' | 'edit') {
    if (!editor?.isEditable || readOnly) return;
    try {
      const source = collaboration ? collaboration.getSnapshot().source : editorSource(editor.state.doc);
      if (source === undefined) throw Error('stale_formula');
      if (!open(formulaTarget(editor.state, mode, source, windowRef.current.sourceOffset)))
        throw Error('stale_formula');
      setInvalid('');
    } catch {
      setInvalid(labels.formulaBoundary);
    }
  }
  function applyFormula(tex: string) {
    if (!formula || formula.stale || readOnly || !editor?.isEditable) return false;
    const { target } = formula;
    const source = collaboration ? collaboration.getSnapshot().source : editorSource(editor.state.doc);
    if (source !== target.source || (collaboration && collaboration.getFormulaDraft()?.target !== target)) return false;
    try {
      const tr = formulaTransaction(editor.state, target, tex, windowRef.current.sourceOffset);
      if (tr) {
        editor.view.dispatch(tr.setMeta('prismAppliedFormula', target));
        if (!tr.doc.eq(editor.state.doc)) return false;
        editor.view.dispatch(closeHistory(editor.state.tr));
      }
      update();
      editor.view.focus();
      return true;
    } catch {
      return false;
    }
  }
  const setReady = shared?.setReady;
  useLayoutEffect(() => {
    if (!setReady || !editor || readOnly) return undefined;
    setReady(true);
    return () => setReady(false);
  }, [editor, readOnly, setReady]);
  useImperativeHandle(shared?.apply ?? null, () => applyFormula);

  function applyDocument(source: string) {
    if (!editor) return;
    if (source.length > maxSourceLength) throw Error('document_limit');
    const json = hydrateSource(source, editor.schema),
      doc = editor.schema.nodeFromJSON(json);
    editor.view.dispatch(
      editor.state.tr
        .replaceWith(0, editor.state.doc.content.size, doc.content)
        .setDocAttribute('tail', doc.attrs.tail)
        .scrollIntoView()
    );
  }
  function insert(recipe: ResearchInsertion) {
    if (!editor?.isEditable) return;
    if (recipe.id === 'equation') {
      setPalette(false);
      openFormula('display');
      return;
    }
    const selected = currentBlock(editor),
      old = selected && editor.state.doc.child(selected.index);
    const blocks = hydrateSource(recipe.source, editor.schema).content ?? [];
    // Empty Markdown markers are parsed deliberately by recipe, not mistaken for literal prose.
    const simple: Record<string, JSONContent> = {
      heading: { type: 'heading', attrs: { level: 2 } },
      list: { type: 'bulletList', content: [{ type: 'listItem', content: [{ type: 'paragraph' }] }] },
      ordered: { type: 'orderedList', content: [{ type: 'listItem', content: [{ type: 'paragraph' }] }] },
      tasks: {
        type: 'taskList',
        content: [{ type: 'taskItem', attrs: { checked: false }, content: [{ type: 'paragraph' }] }],
      },
      quote: { type: 'blockquote', content: [{ type: 'paragraph' }] },
    };
    if (simple[recipe.id] && blocks[0]) {
      blocks[0].content = [simple[recipe.id]!];
      blocks[0].attrs!.baseline = '';
    }
    const empty =
      old?.childCount === 1 && old.firstChild?.type.name === 'paragraph' && old.firstChild.content.size === 0;
    const from = selected ? selected.pos + (empty ? 0 : old!.nodeSize) : editor.state.doc.content.size;
    const to = empty ? from + old!.nodeSize : from;
    const tr = editor.state.tr.replaceWith(
      from,
      to,
      blocks.map((b) => editor.schema.nodeFromJSON(b))
    );
    const first = tr.doc.nodeAt(from)?.firstChild;
    tr.setSelection(
      first?.isAtom && !first.isTextblock
        ? NodeSelection.create(tr.doc, from + 1)
        : TextSelection.near(tr.doc.resolve(Math.min(from + 2, tr.doc.content.size)))
    );
    editor.view.dispatch(tr.scrollIntoView());
    setPalette(false);
    editor.commands.focus();
  }
  function openSource(id?: string) {
    if (!editor?.isEditable) return;
    const block = id ? findBlock(editor.state.doc, id) : currentBlock(editor);
    if (!block) return;
    setDialog({
      kind: 'block',
      pos: block.pos,
      text: blockSource(editor.state.doc.child(block.index).toJSON(), editor.schema),
    });
  }
  function applyDialog(text: string) {
    if (!editor?.isEditable || !dialog || staleDialog.current) return;
    try {
      const previous = editor.state;
      if (dialog.kind === 'document') applyDocument(text);
      else if (dialog.kind === 'block') {
        const old = editor.state.doc.nodeAt(dialog.pos!);
        if (!old) throw Error('stale_selection');
        const blocks = hydrateSource(text, editor.schema).content!;
        blocks[0]!.attrs = { ...blocks[0]!.attrs, id: old.attrs.id, prefix: old.attrs.prefix };
        const tr = editor.state.tr.replaceWith(
          dialog.pos!,
          dialog.pos! + old.nodeSize,
          blocks.map((b) => editor.schema.nodeFromJSON(b))
        );
        if (snapshot(tr.doc).getSource().length > maxSourceLength) throw Error('document_limit');
        editor.view.dispatch(tr.scrollIntoView());
      } else {
        if (text && !/^(https?:\/\/|mailto:)/i.test(text)) throw Error('invalid_link');
        const chain = editor.chain().extendMarkRange('link');
        const command = text ? chain.setLink({ href: text }) : chain.unsetLink();
        if (!command.run()) throw Error('invalid_link');
      }
      // ProseMirror keeps the previous state when a page or session filter
      // rejects the transaction. The dialog still owns the only copy of the edit.
      if (editor.state === previous) throw Error('source_rejected');
      setDialog(undefined);
      setInvalid('');
      editor.commands.focus();
    } catch {
      setInvalid(labels.invalid);
    }
  }
  const button = (label: string, action: () => void, disabled = false, pressed?: boolean, icon?: ReactNode) => (
    <Button
      size="small"
      startIcon={icon}
      variant={pressed ? 'contained' : 'text'}
      type="button"
      title={label}
      aria-label={label}
      aria-pressed={pressed}
      disabled={readOnly || !editor || disabled}
      onMouseDown={(e) => e.preventDefault()}
      onClick={() => action()}
    >
      {label}
    </Button>
  );
  return (
    <Box
      className={['prism-science', className].filter(Boolean).join(' ')}
      sx={[
        (theme) => ({
          '--prism-editor-border': theme.palette.divider,
          '--prism-editor-bg': theme.palette.background.paper,
          '--prism-editor-muted': theme.palette.text.secondary,
          '--prism-editor-accent': theme.palette.primary.main,
          '--prism-editor-radius': `${theme.shape.borderRadius}px`,
        }),
        ...(Array.isArray(sx) ? sx : [sx]),
      ]}
    >
      <div className="prism-science__toolbar" role="toolbar" aria-label={labels.editor}>
        {button(labels.insert, () => setPalette(true), false, undefined, <AddIcon />)}
        {button(
          labels.bold,
          () => {
            editor?.chain().focus().toggleBold().run();
          },
          false,
          selection?.bold
        )}
        {button(
          labels.italic,
          () => {
            editor?.chain().focus().toggleItalic().run();
          },
          false,
          selection?.italic
        )}
        {button(labels.link, () => setDialog({ kind: 'link', text: String(editor?.getAttributes('link').href ?? '') }))}
        {selection?.math
          ? button(labels.editFormula, () => openFormula('edit'))
          : button(labels.inlineMath, () => openFormula('inline'))}
        {button(labels.displayMath, () => openFormula('display'))}
        {button(
          labels.undo,
          () => {
            editor?.chain().focus().undo().run();
          },
          !selection?.undo
        )}
        {button(
          labels.redo,
          () => {
            editor?.chain().focus().redo().run();
          },
          !selection?.redo
        )}
        {button(labels.source, () => {
          if (editor) setDialog({ kind: 'document', text: snapshot(editor.state.doc).getSource() });
        })}
      </div>
      <p className="prism-science__hint">{labels.hint}</p>
      {editor && (
        <EditorTableTools
          editor={editor}
          readOnly={readOnly}
          labels={labels}
          limits={collaboration?.getSnapshot().limits}
        />
      )}
      {pageEdges?.previous && !readOnly && (
        <div className="prism-science__page-edge">
          {button(pageEdges.previous, () => {
            if (editor) extend(editor.view, -1);
          })}
        </div>
      )}
      {collaboration && editor && (
        <PeerCursors
          editor={editor}
          session={collaboration}
          source={initialSource}
          offset={sourceOffset ?? 0}
          label={labels.author}
          title={labels.authors}
        />
      )}
      {invalid && !dialog && <p role="alert">{invalid}</p>}
      <div
        ref={workspace}
        className={`prism-science__workspace${blockControls ? ' prism-science__workspace--controls' : ''}`}
      >
        <ResearchViewContext.Provider value={presentation}>
          <ResearchMathContext.Provider value={{ ...math, readOnly: readOnly || !!formula }}>
            <EditorContent editor={editor} className="prism-science__content" />
          </ResearchMathContext.Provider>
        </ResearchViewContext.Provider>
        {editor && blockControls && (
          <BlockControls
            editor={editor}
            container={workspace}
            labels={labels}
            readOnly={readOnly}
            onSource={openSource}
            onInsert={(id) => {
              if (!editor.isEditable) return;
              const block = findBlock(editor.state.doc, id);
              if (block) {
                editor.commands.setNodeSelection(block.pos);
                setPalette(true);
              }
            }}
          />
        )}
      </div>
      {pageEdges?.next && !readOnly && (
        <div className="prism-science__page-edge">
          {button(pageEdges.next, () => {
            if (editor) extend(editor.view, 1);
          })}
        </div>
      )}
      <div className="prism-science__block-tools" role="group" aria-label={labels.editBlock}>
        <span aria-live="polite" aria-atomic="true">
          {blockIndex + 1} / {blockCount} {labels.blocks}
        </span>
        {button(labels.editBlock, openSource)}
        {button(
          labels.up,
          () => {
            if (editor) runBlockAction(editor, 'up');
          },
          blockIndex === 0
        )}
        {button(
          labels.down,
          () => {
            if (editor) runBlockAction(editor, 'down');
          },
          blockIndex === blockCount - 1
        )}
        {button(labels.duplicate, () => {
          if (editor) runBlockAction(editor, 'duplicate');
        })}
        {button(labels.remove, () => {
          if (editor) runBlockAction(editor, 'remove');
        })}
      </div>
      <Dialog open={palette} onClose={() => setPalette(false)} fullWidth maxWidth="sm">
        <DialogTitle>{labels.insert}</DialogTitle>
        <DialogContent>
          <Autocomplete
            value={null}
            openText={labels.insert}
            closeText={labels.cancel}
            options={recipes}
            filterOptions={filterInsertions}
            getOptionLabel={(r) => r.label}
            onChange={(_e, value) => {
              if (value) insert(value);
            }}
            renderInput={(params) => <TextField {...params} autoFocus label={labels.search} margin="dense" />}
            openOnFocus
            disablePortal
          />
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setPalette(false)}>{labels.cancel}</Button>
        </DialogActions>
      </Dialog>
      {formula && !readOnly && !shared && (
        <FormulaDialog
          target={formula.target}
          value={formula.value}
          onChange={update}
          storage={collaboration?.getSnapshot().storage}
          pending={!editor}
          math={math}
          labels={labels}
          stale={!!formula.stale}
          onCancel={() => {
            update();
            editor?.view.focus();
          }}
          onApply={applyFormula}
        />
      )}
      {dialog && (
        <SourceDialog
          key={`${dialog.kind}:${dialog.pos}`}
          title={dialog.kind === 'document' ? labels.source : dialog.kind === 'link' ? labels.link : labels.editBlock}
          initial={dialog.text}
          maxLength={maxSourceLength}
          labels={labels}
          error={invalid}
          onCancel={() => {
            setDialog(undefined);
            setInvalid('');
          }}
          onApply={applyDialog}
        />
      )}
    </Box>
  );
}
function SourceDialog({
  title,
  initial,
  maxLength,
  labels,
  error,
  onCancel,
  onApply,
}: {
  title: string;
  initial: string;
  maxLength: number;
  labels: ResearchEditorLabels;
  error: string;
  onCancel: () => void;
  onApply: (value: string) => void;
}) {
  const [text, setText] = useState(initial);
  return (
    <Dialog open onClose={onCancel} fullWidth maxWidth="md">
      <DialogTitle>{title}</DialogTitle>
      <DialogContent>
        <TextField
          label={title}
          value={text}
          onChange={(e) => setText(e.target.value)}
          multiline
          minRows={5}
          maxRows={20}
          fullWidth
          autoFocus
          margin="dense"
          slotProps={{ htmlInput: { maxLength, spellCheck: false } }}
        />
        {error && <p role="alert">{error}</p>}
      </DialogContent>
      <DialogActions>
        <Button onClick={onCancel}>{labels.cancel}</Button>
        <Button onClick={() => onApply(text)} variant="contained">
          {labels.apply}
        </Button>
      </DialogActions>
    </Dialog>
  );
}
