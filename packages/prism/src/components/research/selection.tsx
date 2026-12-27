import type { RefObject } from 'react';
import { TextNode, type TipTapNode } from '../tiptap-renderer/tiptap-renderer.js';
import type { Position } from './parse.js';

type Interval = { readonly from: number; readonly to: number };
type TextLeaf = { readonly type: 'text'; readonly position: Position; readonly value: string };

/** Trusted adapter for a single text leaf. Source offsets are absolute, text offsets local. */
export type ResearchTextProjector = (
  source: string,
  leaf: TextLeaf,
  rendered: string,
  space: 'source' | 'text',
  range: Interval
) => { kind: 'exact'; source: Interval; text: Interval } | { kind: 'unavailable'; reason: string };

export interface ResearchSelectionOptions {
  /** Unique to this document and immutable edition. Change it with the source. */
  revision: string;
  /** Accessible name of the focusable reader. */
  label: string;
  projectTextRange: ResearchTextProjector;
}

/** Half-open UTF-16 offsets into the original Markdown of this revision. */
export interface ResearchSourceRange extends Interval {
  readonly revision: string;
}

export interface ResearchDocumentHandle {
  toSourceRange(range: Range): ResearchSourceRange | undefined;
  toDomRange(range: ResearchSourceRange): Range | undefined;
  /** Focus the reader and restore the selection. Returns false if unavailable. */
  focusSourceRange(range: ResearchSourceRange): boolean;
}

function within(range: Interval, start: number, end: number) {
  return (
    Number.isSafeInteger(range.from) &&
    Number.isSafeInteger(range.to) &&
    range.from >= start &&
    range.from <= range.to &&
    range.to <= end
  );
}

export const unavailableSelection: ResearchDocumentHandle = Object.freeze({
  toSourceRange: () => undefined,
  toDomRange: () => undefined,
  focusSourceRange: () => false,
});

/** Each parse owns a distinct set of mounted leaves. No document offsets or source data enter HTML. */
export function createResearchSelection(
  root: RefObject<HTMLElement | null>,
  source: string,
  revision: string,
  project: ResearchTextProjector
) {
  const positions = new WeakMap<TipTapNode, Position>();
  const mounted = new Map<Text, { span: HTMLSpanElement; leaf: TextLeaf; data: string }>();

  function SelectableText({ node }: { node: TipTapNode }) {
    const position = positions.get(node);
    const value = node.text;
    if (!position || !value) return <TextNode node={node} />;
    const attach = (span: HTMLSpanElement | null) => {
      const child = span?.firstChild;
      if (!span || !child || child.nodeType !== 3 || child.nextSibling) return undefined;
      const text = child as Text;
      const leaf: TextLeaf = { type: 'text', value, position };
      mounted.set(text, { span, leaf, data: text.data });
      return () => {
        mounted.delete(text);
      };
    };
    return (
      <TextNode node={node}>
        {/* Tabs can render identical text at the same React index. A live Range must not follow it. */}
        <span key={position.start.offset} ref={attach}>
          {value}
        </span>
      </TextNode>
    );
  }

  function resolve(text: Text, space: 'source' | 'text', range: Interval) {
    const entry = mounted.get(text);
    if (!entry) return undefined;
    const { span, leaf, data } = entry;
    const { start, end } = leaf.position;
    if (
      start.offset === undefined ||
      end.offset === undefined ||
      !span.isConnected ||
      !root.current?.contains(span) ||
      span.firstChild !== text ||
      text.nextSibling ||
      text.data !== data ||
      span.closest('[hidden], [inert], [aria-hidden="true"]')
    )
      return undefined;
    const result = project(source, leaf, data, space, { from: range.from, to: range.to });
    if (
      result.kind !== 'exact' ||
      mounted.get(text) !== entry ||
      text.data !== data ||
      result[space].from !== range.from ||
      result[space].to !== range.to ||
      !within(result.source, start.offset, end.offset) ||
      !within(result.text, 0, text.length)
    )
      return undefined;
    return result;
  }

  function toSourceRange(range: Range): ResearchSourceRange | undefined {
    try {
      if (range.startContainer !== range.endContainer) return undefined;
      const result = resolve(range.startContainer as Text, 'text', { from: range.startOffset, to: range.endOffset });
      return result ? { revision, from: result.source.from, to: result.source.to } : undefined;
    } catch {
      return undefined;
    }
  }

  function toDomRange(range: ResearchSourceRange): Range | undefined {
    try {
      if (range.revision !== revision || !within(range, 0, source.length)) return undefined;
      let candidate: Text | undefined;
      for (const [text, { leaf }] of mounted) {
        const { start, end } = leaf.position;
        if (
          start.offset === undefined ||
          end.offset === undefined ||
          range.from < start.offset ||
          range.to > end.offset
        )
          continue;
        if (candidate) return undefined; // An ambiguous caret cannot identify a leaf.
        candidate = text;
      }
      if (!candidate) return undefined;
      const result = resolve(candidate, 'source', range);
      if (!result) return undefined;
      const dom = candidate.ownerDocument.createRange();
      dom.setStart(candidate, result.text.from);
      dom.setEnd(candidate, result.text.to);
      return dom;
    } catch {
      return undefined;
    }
  }

  function focusSourceRange(range: ResearchSourceRange) {
    try {
      const reader = root.current;
      const dom = toDomRange(range);
      const selection = reader?.ownerDocument.getSelection();
      if (!dom || !reader || !selection) return false;
      reader.focus({ preventScroll: true });
      // A focus handler may have replaced the document or unmounted a tab.
      const current = toSourceRange(dom);
      if (
        reader.ownerDocument.activeElement !== reader ||
        !current ||
        current.from !== range.from ||
        current.to !== range.to
      )
        return false;
      selection.setBaseAndExtent(dom.startContainer, dom.startOffset, dom.endContainer, dom.endOffset);
      if (
        selection.anchorNode !== dom.startContainer ||
        selection.anchorOffset !== dom.startOffset ||
        selection.focusNode !== dom.endContainer ||
        selection.focusOffset !== dom.endOffset
      )
        return false;
      dom.startContainer.parentElement?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
      return true;
    } catch {
      return false;
    }
  }

  const handle: ResearchDocumentHandle = { toSourceRange, toDomRange, focusSourceRange };
  return { positions, SelectableText, handle };
}
