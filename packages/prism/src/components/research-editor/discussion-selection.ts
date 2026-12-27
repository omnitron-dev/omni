'use client';

import { createContext, useContext, useLayoutEffect, type RefObject } from 'react';
import type { Editor } from '@tiptap/core';
import { Decoration } from '@tiptap/pm/view';
import { TextSelection } from '@tiptap/pm/state';
import type { ResearchCollaboration } from './collaboration.js';
import type { ResearchAnchor, ResearchThread } from './discussions.js';
import { editorSource } from './source.js';
import { fieldValue, sourceOffset } from './source-input.js';
import { toEditorPosition, toMarkdownOffset } from './visual-positions.js';

import { researchAnchor } from './review-channel.js';
import type { ResearchSuggestion } from './suggestions.js';

interface DiscussionSelection {
  reviewing: boolean;
  suggestions: readonly ResearchSuggestion[];
  start?: (range: ResearchAnchor, patch: string) => void;
  showSuggestion: (id: number) => void;
  pick: (range?: ResearchAnchor) => void;
  threads: readonly ResearchThread[];
  active?: number;
  show: (id: number) => void;
  jump?: ResearchAnchor;
  arrived: () => void;
  showSource: () => void;
}
export const DiscussionContext = createContext<DiscussionSelection | undefined>(undefined);
export const useDiscussionSelection = () => useContext(DiscussionContext);

export function useDiscussionSource(
  input: RefObject<HTMLTextAreaElement | null>,
  source: string,
  session: ResearchCollaboration,
  value: string
) {
  const discussion = useDiscussionSelection();
  const { jump, arrived, pick } = discussion ?? {};
  useLayoutEffect(() => {
    const field = input.current;
    if (!field || !pick) return undefined;
    const capture = () => {
      if (document.activeElement !== field || field.value !== value) return;
      pick(
        researchAnchor(
          session.getSnapshot(),
          sourceOffset(source, field.selectionStart),
          sourceOffset(source, field.selectionEnd),
          true
        )
      );
    };
    field.addEventListener('select', capture);
    field.addEventListener('selectionchange', capture);
    return () => {
      field.removeEventListener('select', capture);
      field.removeEventListener('selectionchange', capture);
      pick();
    };
  }, [input, source, pick, session, value]);
  useLayoutEffect(() => {
    if (!jump || !input.current || source.slice(jump.from, jump.to) !== jump.quote) return;
    const field = input.current;
    const start = fieldValue(source.slice(0, jump.from)).length;
    // Collapse first to let native textarea scrolling reveal a distant selection.
    field.setSelectionRange(start, start);
    field.focus();
    field.setSelectionRange(start, start + fieldValue(jump.quote).length);
    field.scrollIntoView?.({ block: 'nearest' });
    arrived?.();
  }, [input, source, jump, arrived]);
}

/** The same exact source map is used to capture, paint and revisit a passage. */
export function useVisualDiscussion(editor: Editor, session: ResearchCollaboration, offset: number, source: string) {
  const discussion = useDiscussionSelection();
  const { pick, jump, arrived, showSource, show, showSuggestion } = discussion ?? {};
  useLayoutEffect(() => {
    if (!pick || editor.isDestroyed) return undefined;
    const capture = () => {
      if (editor.isDestroyed || !editor.isFocused) return;
      const { doc, selection } = editor.state;
      if (!session.getSnapshot().source?.startsWith(source, offset) || editorSource(doc) !== source) {
        pick();
        return;
      }
      const from = toMarkdownOffset(doc, selection.from, true);
      const to = selection.empty ? from : toMarkdownOffset(doc, selection.to, false);
      pick(
        from === undefined || to === undefined
          ? undefined
          : researchAnchor(session.getSnapshot(), offset + from, offset + to, true)
      );
    };
    const open = (event: MouseEvent) => {
      if (
        !(event.target instanceof Element) ||
        event.target.closest('a,button,input,textarea') ||
        !editor.state.selection.empty
      )
        return;
      const id = event.target.closest<HTMLElement>('[data-discussion]')?.dataset.discussion;
      if (id) show?.(Number(id));
      const suggestion = event.target.closest<HTMLElement>('[data-suggestion]')?.dataset.suggestion;
      if (suggestion) showSuggestion?.(Number(suggestion));
    };
    const dom = editor.view.dom;
    dom.addEventListener('click', open);
    editor.on('selectionUpdate', capture).on('focus', capture);
    capture();
    return () => {
      editor.off('selectionUpdate', capture).off('focus', capture);
      dom.removeEventListener('click', open);
      pick();
    };
  }, [editor, session, source, offset, pick, show, showSuggestion]);

  useLayoutEffect(() => {
    if (!jump || jump.from < offset || jump.to > offset + source.length) return undefined;
    let cancelled = false;
    queueMicrotask(() => {
      if (cancelled || editor.isDestroyed || !session.isCurrentRevision(jump.baseRevision, jump.baseHash)) return;
      const { state, view } = editor;
      if (editorSource(state.doc) !== source || source.slice(jump.from - offset, jump.to - offset) !== jump.quote)
        return;
      const from = toEditorPosition(state.doc, jump.from - offset, true);
      const to = jump.from === jump.to ? from : toEditorPosition(state.doc, jump.to - offset, false);
      if (
        from === undefined ||
        to === undefined ||
        from > to ||
        !state.doc.resolve(from).parent.inlineContent ||
        !state.doc.resolve(to).parent.inlineContent
      ) {
        showSource?.();
        return;
      }
      view.dispatch(
        state.tr
          .setSelection(TextSelection.create(state.doc, from, to))
          .setMeta('addToHistory', false)
          .scrollIntoView()
      );
      view.focus();
      arrived?.();
    });
    return () => {
      cancelled = true;
    };
  }, [editor, session, source, offset, jump, arrived, showSource]);
  return discussion;
}

export function discussionMarks(editor: Editor, offset: number, length: number, discussion: DiscussionSelection) {
  const marks: Decoration[] = [];
  for (const item of discussion.threads) {
    if (item.from === null || item.to === null || item.to <= offset || item.from >= offset + length) continue;
    const { doc } = editor.state;
    const from = item.from < offset ? 0 : toEditorPosition(doc, item.from - offset, true);
    const to = item.to > offset + length ? doc.content.size : toEditorPosition(doc, item.to - offset, false);
    if (from === undefined || to === undefined || from >= to) continue;
    marks.push(
      Decoration.inline(from, to, {
        class: 'prism-discussion-mark' + (discussion.active === item.id ? ' is-active' : ''),
        'data-discussion': String(item.id),
      })
    );
  }
  for (const item of discussion.suggestions) {
    if (item.from === null || item.to === null || item.to < offset || item.from > offset + length) continue;
    const { doc } = editor.state;
    const from = item.from < offset ? 0 : toEditorPosition(doc, item.from - offset, true);
    if (from === undefined) continue;
    if (item.from === item.to) {
      marks.push(
        Decoration.widget(
          from,
          () => {
            const node = document.createElement('span');
            node.className = 'prism-suggestion-caret';
            node.dataset.suggestion = String(item.id);
            node.setAttribute('aria-hidden', 'true');
            return node;
          },
          { key: 'suggestion-' + item.id, side: -1, ignoreSelection: true }
        )
      );
      continue;
    }
    const to = item.to > offset + length ? doc.content.size : toEditorPosition(doc, item.to - offset, false);
    if (to !== undefined && from < to)
      marks.push(Decoration.inline(from, to, { 'data-suggestion': String(item.id), class: 'prism-suggestion-mark' }));
  }
  return marks;
}
