'use client';

import type { Editor } from '@tiptap/core';
import { Plugin, PluginKey } from '@tiptap/pm/state';
import { Decoration, DecorationSet } from '@tiptap/pm/view';
import { useLayoutEffect, useMemo, useRef, useSyncExternalStore } from 'react';
import type { ResearchCollaboration } from './collaboration.js';
import { editorSource } from './source.js';
import { discussionMarks, useVisualDiscussion } from './discussion-selection.js';
import { toEditorPosition, toMarkdownOffset } from './visual-positions.js';

const key = new PluginKey<DecorationSet>('research:presence');
function selectionPlugin() {
  return new Plugin<DecorationSet>({
    key,
    state: {
      init: () => DecorationSet.empty,
      apply(tr, previous) {
        return tr.getMeta(key) ?? (tr.docChanged ? previous.map(tr.mapping, tr.doc) : previous);
      },
    },
    props: { decorations: (state) => key.getState(state) },
  });
}

interface CursorProps {
  editor: Editor;
  session: ResearchCollaboration;
  offset: number;
  source: string;
  label: (index: number) => string;
  title: string;
}

function cursor(name: string, number: number) {
  const span = document.createElement('span');
  span.className = 'prism-science__caret';
  span.dataset.peer = String(number);
  span.dataset.label = name;
  span.setAttribute('aria-hidden', 'true');
  span.setAttribute('contenteditable', 'false');
  span.style.setProperty('--peer-hue', String((263 + number * 137) % 360));
  return span;
}

/** Presence decorates the live view. Neither the Markdown nor undo stores it. */
export function PeerCursors({ editor, session, source, offset, label, title }: CursorProps) {
  const discussion = useVisualDiscussion(editor, session, offset, source);
  const peers = useSyncExternalStore(
    session.subscribePeerSelections,
    session.getPeerSelections,
    session.getPeerSelections
  );
  const edition = () => {
    const current = session.getSnapshot();
    return current.connection === 'live' && current.status === 'ready' && !current.pending
      ? current.revisionId
      : undefined;
  };
  const revision = useSyncExternalStore(session.subscribe, edition, edition);
  const names = useRef(new Map<string, number>());
  const last = useRef(0);
  const shared = useRef(false);
  const refresh = useRef<(() => void) | undefined>(undefined);
  const bounds = useRef({ offset, source });
  bounds.current = { offset, source };
  const badges = useMemo(
    () =>
      peers
        .filter(
          ({ anchor, head }) => Math.max(anchor, head) >= offset && Math.min(anchor, head) <= offset + source.length
        )
        .map((p) => {
          let index = names.current.get(p.id);
          if (!index) {
            index = ++last.current;
            names.current.set(p.id, index);
          }
          return { ...p, index, name: label(index), hue: (263 + index * 137) % 360 };
        }),
    [peers, offset, source.length, label]
  );

  useLayoutEffect(() => {
    if (editor.isDestroyed) return undefined;
    editor.registerPlugin(selectionPlugin());
    let stopped = false;
    let pending = false;
    const clear = () => {
      if (shared.current) session.updateSelection(null);
      shared.current = false;
    };
    const report = () => {
      if (stopped || editor.isDestroyed) return;
      if (!editor.isFocused || document.hidden) {
        clear();
        return;
      }
      const state = session.getSnapshot();
      if (state.pending || state.source === undefined || state.status !== 'ready' || state.connection !== 'live') {
        clear();
        return;
      }
      const { doc, selection } = editor.state;
      const { offset: start, source: fragment } = bounds.current;
      if (!state.source.startsWith(fragment, start) || editorSource(doc) !== fragment) return;
      const anchor = toMarkdownOffset(doc, selection.anchor, selection.anchor < selection.head);
      const head = toMarkdownOffset(doc, selection.head, selection.head < selection.anchor);
      if (anchor === undefined || head === undefined) {
        clear();
        return;
      }
      shared.current = session.updateSelection({ anchor: anchor + start, head: head + start }, state.source);
    };
    const schedule = () => {
      if (pending) return;
      pending = true;
      queueMicrotask(() => {
        pending = false;
        report();
      });
    };
    editor.on('selectionUpdate', schedule).on('focus', schedule).on('blur', clear);
    document.addEventListener('visibilitychange', schedule);
    refresh.current = schedule;
    schedule();
    return () => {
      stopped = true;
      clear();
      refresh.current = undefined;
      document.removeEventListener('visibilitychange', schedule);
      editor.off('selectionUpdate', schedule).off('focus', schedule).off('blur', clear);
      if (!editor.isDestroyed) editor.unregisterPlugin(key);
    };
  }, [editor, session]);

  // A commit in another window can change the absolute offset without a
  // ProseMirror selection event in this window.
  useLayoutEffect(() => {
    refresh.current?.();
  }, [revision, source, offset]);

  useLayoutEffect(() => {
    // The parent applies the matching remote transaction in its layout effect.
    // Defer decoration until that view is current, before the next paint.
    let disposed = false;
    queueMicrotask(() => {
      if (disposed || editor.isDestroyed) return;
      const { state, view } = editor;
      if (!key.getState(state)) return;
      const decorations: Decoration[] = [];
      if (
        (badges.length || discussion?.threads.length || discussion?.suggestions.length) &&
        editorSource(state.doc) === source
      ) {
        if (discussion) decorations.push(...discussionMarks(editor, offset, source.length, discussion));
        for (const peer of badges) {
          const position = (point: number, other: number) =>
            point < offset
              ? 0
              : point > offset + source.length
                ? state.doc.content.size
                : toEditorPosition(state.doc, point - offset, point < other);
          const anchor = position(peer.anchor, peer.head);
          const head = position(peer.head, peer.anchor);
          if (head === undefined || anchor === undefined) continue;
          if (anchor !== head) {
            decorations.push(
              Decoration.inline(Math.min(anchor, head), Math.max(anchor, head), {
                class: 'prism-science__selection',
                style: '--peer-hue:' + peer.hue,
                'data-peer': String(peer.index),
              })
            );
          }
          if (head > 0 && head < state.doc.content.size)
            decorations.push(
              Decoration.widget(head, () => cursor(peer.name, peer.index), {
                key: peer.id + '-' + peer.name,
                side: -1,
                ignoreSelection: true,
              })
            );
        }
      }
      const set = DecorationSet.create(state.doc, decorations);
      if (set !== key.getState(state))
        view.dispatch(state.tr.setMeta(key, set).setMeta('addToHistory', false).setMeta('preventUpdate', true));
      if (names.current.size > 1024) {
        const active = new Set(peers.map(({ id }) => id));
        for (const id of names.current.keys()) if (!active.has(id)) names.current.delete(id);
      }
    });
    return () => {
      disposed = true;
    };
  }, [editor, source, offset, revision, peers, badges, discussion]);

  return badges.length ? (
    <ul className="prism-science__peers" aria-label={title}>
      {badges.map(({ id, hue, name }) => (
        <li key={id} style={{ '--peer-hue': hue } as React.CSSProperties}>
          {name}
        </li>
      ))}
    </ul>
  ) : null;
}
