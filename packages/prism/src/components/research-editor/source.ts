/** Lossless source envelope. Only edited blocks are serialised; unknown blocks stay inert source.
 * Session block IDs are not edition IDs or persisted citation anchors. */
import { toMarkdown } from 'mdast-util-to-markdown';
import { gfmToMarkdown } from 'mdast-util-gfm';
import { mathToMarkdown } from 'mdast-util-math';
import type { JSONContent } from '@tiptap/core';
import type { Node as ProseNode } from '@tiptap/pm/model';
import { prepareResearchSource, type Position } from '../research/parse.js';
import { compareVersions } from './source-input.js';
import { formulaEdit } from './formula-source.js';

type Ast = {
  type: string;
  children?: Ast[];
  [key: string]: unknown;
};
const opaque = new Set([
  'html',
  'frontmatter',
  'image',
  'imageReference',
  'linkReference',
  'definition',
  'footnoteDefinition',
  'footnoteReference',
  'containerDirective',
  'leafDirective',
  'textDirective',
]);
const hasOpaque = (n: Ast): boolean =>
  ((n.type === 'code' || n.type === 'math') && !!n.meta) ||
  (n.type === 'list' &&
    n.children?.some((c) => typeof c.checked === 'boolean') &&
    !n.children?.every((c) => typeof c.checked === 'boolean')) ||
  (n.type === 'table' && Array.isArray(n.align) && n.align.some(Boolean)) ||
  opaque.has(n.type) ||
  (n.type === 'code' && ['mermaid', 'pintora', 'prism'].includes(String(n.lang).toLowerCase())) ||
  !!n.children?.some(hasOpaque);
export const newBlockId = () => crypto.randomUUID();
function semantic(n: JSONContent): unknown {
  const attrs = Object.fromEntries(
    Object.entries(n.attrs ?? {}).filter(([k, v]) => !['source', 'id'].includes(k) && v != null)
  );
  return {
    type: n.type,
    ...(Object.keys(attrs).length ? { attrs } : {}),
    ...(n.text !== undefined ? { text: n.text } : {}),
    ...(n.marks?.length ? { marks: n.marks } : {}),
    ...(n.content?.length ? { content: n.content.map(semantic) } : {}),
  };
}
export const signature = (content: JSONContent[]) => JSON.stringify(content.map(semantic));
export function sourceDocument(source: string, id: () => string = newBlockId): JSONContent {
  const { tree, metadata, convert } = prepareResearchSource(source);
  const content: JSONContent[] = [];
  let end = 0;
  const append = (start: number, stop: number, kind: string, nodes?: JSONContent[]) => {
    const raw = source.slice(start, stop),
      prefix = source.slice(end, start);
    end = stop;
    const cleaned = nodes?.map(cleanNode) ?? [{ type: 'researchSource', attrs: { raw, kind } }];
    content.push({
      type: 'researchBlock',
      attrs: { id: id(), precededBy: content.at(-1)?.attrs?.id ?? null, raw, prefix, baseline: signature(cleaned) },
      content: cleaned.length ? cleaned : [{ type: 'paragraph' }],
    });
  };
  if (metadata) {
    const stop = metadata.end - (metadata.raw.endsWith('\r\n') ? 2 : metadata.raw.endsWith('\n') ? 1 : 0);
    append(0, stop, 'frontmatter');
  }
  for (const n of tree.children ?? []) {
    const start = n.position?.start.offset,
      stop = n.position?.end.offset;
    if (start === undefined || stop === undefined || start < end || stop < start || stop > source.length)
      throw new Error('invalid_block_position');
    append(
      start,
      stop,
      n.type === 'code' ? String(n.lang) : n.type,
      hasOpaque(n) ? undefined : (convert(n) as JSONContent[])
    );
  }
  return {
    type: 'doc',
    attrs: { tail: source.slice(end) },
    content: content.length
      ? content
      : [
          {
            type: 'researchBlock',
            attrs: { id: id(), raw: '', prefix: '', baseline: signature([{ type: 'paragraph' }]) },
            content: [{ type: 'paragraph' }],
          },
        ],
  };
}
function cleanNode(n: JSONContent): JSONContent {
  const attrs = Object.fromEntries(Object.entries(n.attrs ?? {}).filter(([k]) => !['source', 'id'].includes(k)));
  // ProseMirror defaults must be explicit in the baseline, or opening a document appears to edit it.
  if (n.type === 'orderedList') attrs.start ??= 1;
  if (n.type === 'codeBlock') attrs.language ||= null;
  if (n.type === 'taskItem') attrs.checked ??= false;
  return { ...n, attrs, content: n.content?.map(cleanNode) };
}
function astNode(n: JSONContent): Ast {
  const children = () => (n.content ?? []).map(astNode),
    a = n.attrs ?? {};
  let result: Ast;
  switch (n.type) {
    case 'paragraph':
      result = { type: 'paragraph', children: children() };
      break;
    case 'heading':
      result = { type: 'heading', depth: a.level, children: children() };
      break;
    case 'text':
      result = { type: 'text', value: n.text ?? '' };
      break;
    case 'hardBreak':
      return { type: 'break' };
    case 'horizontalRule':
      return { type: 'thematicBreak' };
    case 'blockquote':
      return { type: 'blockquote', children: children() };
    case 'codeBlock':
      return { type: 'code', lang: a.language || null, value: (n.content ?? []).map((x) => x.text ?? '').join('') };
    case 'mathBlock':
      return { type: 'math', value: a.tex ?? '' };
    case 'mathInline':
      result = { type: 'inlineMath', value: a.tex ?? '' };
      break;
    case 'bulletList':
    case 'orderedList':
    case 'taskList':
      return {
        type: 'list',
        ordered: n.type === 'orderedList',
        start: a.start ?? 1,
        spread: false,
        children: children(),
      };
    case 'listItem':
    case 'taskItem':
      return {
        type: 'listItem',
        spread: false,
        checked: n.type === 'taskItem' ? !!a.checked : null,
        children: children(),
      };
    case 'table':
      return { type: 'table', align: (n.content?.[0]?.content ?? []).map(() => null), children: children() };
    case 'tableRow':
      return { type: 'tableRow', children: children() };
    case 'tableCell':
    case 'tableHeader':
      if (
        (a.colspan ?? 1) !== 1 ||
        (a.rowspan ?? 1) !== 1 ||
        n.content?.length !== 1 ||
        n.content[0]?.type !== 'paragraph'
      )
        throw Error('unsupported_table_shape');
      return { type: 'tableCell', children: (n.content ?? []).flatMap((p) => (p.content ?? []).map(astNode)) };
    default:
      throw new Error(`unsupported_editor_node:${n.type}`);
  }
  for (const mark of n.marks ?? []) {
    const type = { bold: 'strong', italic: 'emphasis', strike: 'delete', code: 'inlineCode', link: 'link' }[mark.type];
    if (!type) throw new Error(`unsupported_editor_mark:${mark.type}`);
    if (type === 'inlineCode') result = { type, value: n.text ?? '' };
    else
      result = {
        type,
        ...(type === 'link' ? { url: mark.attrs?.href, title: mark.attrs?.title ?? null } : {}),
        children: [result],
      };
  }
  return result;
}
function leaves(content: JSONContent[]): JSONContent[] {
  const out: JSONContent[] = [];
  const visit = (item: JSONContent) => {
    if (item.type === 'text' || item.type === 'mathInline' || item.type === 'mathBlock') out.push(item);
    else item.content?.forEach(visit);
  };
  content.forEach(visit);
  return out;
}

// Replacing one literal should not also rewrite emphasis delimiters, adjacent
// reference links, line endings or the trailing whitespace of a long paragraph.
// Accept a splice only if parsing the candidate produces exactly the requested
// block, including every mark and atom. Structural edits use the full writer.
function editLiteral(raw: string, content: JSONContent[], schema: ProseNode['type']['schema'], expected: string) {
  if (!raw) return undefined;
  try {
    const positions = new WeakMap<object, Position>();
    const { tree, convert } = prepareResearchSource(raw, undefined, undefined, positions, { continuation: true });
    const original = leaves(convert(tree) as JSONContent[]);
    const changed = leaves(content);
    if (original.length !== changed.length) return undefined;
    let candidate: string | undefined;
    for (const [i, node] of original.entries()) {
      if (node.type !== changed[i]!.type) return undefined;
      if (node.type === 'mathInline' || node.type === 'mathBlock') {
        const before = node.attrs?.tex,
          after = changed[i]!.attrs?.tex;
        if (before === after) continue;
        const range = node.attrs?.source as Position | undefined;
        const from = range?.start.offset,
          to = range?.end.offset;
        if (
          from === undefined ||
          to === undefined ||
          candidate !== undefined ||
          typeof after !== 'string' ||
          typeof before !== 'string'
        )
          return undefined;
        const edit = formulaEdit(
          raw.slice(from, to),
          before,
          after,
          node.type === 'mathBlock',
          raw.match(/\r\n?|\n/)?.[0]
        );
        candidate = raw.slice(0, from + edit.from) + edit.patch + raw.slice(from + edit.to);
        continue;
      }
      const text = changed[i]!.text;
      if (text === node.text) continue;
      if (candidate !== undefined || !text) return undefined;
      const position = positions.get(node);
      const start = position?.start.offset,
        end = position?.end.offset;
      if (start === undefined || end === undefined || raw.slice(start, end) !== node.text) return undefined;
      const [edit] = compareVersions(node.text, text);
      if (!edit || /[\\*_[\]`$~|<>]/.test(text.slice(edit.fromB, edit.toB))) return undefined;
      candidate = raw.slice(0, start) + text + raw.slice(end);
    }
    if (candidate === undefined) return undefined;
    const doc = hydrateSource(candidate, schema);
    const only = doc.content?.[0]?.attrs;
    if (doc.content?.length === 1 && only?.baseline === expected && only.raw === candidate) return candidate;
  } catch {
    // A typed Markdown metacharacter may need the regular writer's escaping.
  }
  return undefined;
}

export function blockSource(block: JSONContent, schema?: ProseNode['type']['schema']): string {
  const content = block.content ?? [];
  const expected = signature(content);
  if (expected === block.attrs?.baseline) return String(block.attrs.raw ?? '');
  if (content.length === 1 && content[0]?.type === 'researchSource') return String(content[0].attrs?.raw ?? '');
  const literal = schema && editLiteral(String(block.attrs?.raw ?? ''), content, schema, expected);
  if (literal !== undefined) return literal;
  return toMarkdown({ type: 'root', children: content.map(astNode) } as Parameters<typeof toMarkdown>[0], {
    extensions: [gfmToMarkdown(), mathToMarkdown()],
    bullet: '-',
    fences: true,
  }).replace(/\n$/, '');
}
const blockCache = new WeakMap<ProseNode, string>();
/** Projection and serialization must count exactly the same separators. */
export function forEachEditorBlock(
  doc: ProseNode,
  visit: (block: ProseNode, pos: number, prefix: string, raw: string) => void
) {
  let previous: ProseNode | undefined,
    left = '';
  doc.forEach((block, offset) => {
    let raw = blockCache.get(block);
    if (raw === undefined) {
      raw = blockSource(block.toJSON(), block.type.schema);
      blockCache.set(block, raw);
    }
    let prefix = String(block.attrs.prefix ?? '');
    if (previous && !/(?:\n|\r(?!\n))[ \t]*[\r\n]/.test(prefix)) {
      const adjacent = previous.attrs.id && previous.attrs.id === block.attrs.precededBy;
      const metadata = previous.firstChild?.attrs.kind === 'frontmatter' && /[\r\n]/.test(prefix);
      // Preserve a single original line break only while it still separates
      // the blocks. Turning a heading into a paragraph may require a blank line.
      if (
        !metadata &&
        (!adjacent || ((raw !== block.attrs.raw || left !== previous.attrs.raw) && !separate(left, prefix, raw)))
      )
        prefix = '\n\n';
    }
    visit(block, offset, prefix, raw);
    previous = block;
    left = raw;
  });
}

function separate(left: string, prefix: string, right: string) {
  const boundary = left.length + prefix.length;
  const { tree } = prepareResearchSource(left + prefix + right, undefined, undefined, undefined, {
    continuation: true,
  });
  return tree.children?.some((child) => child.position?.start.offset === boundary);
}

// Selections can move frequently over the same immutable document. Reuse
// its exact bytes without walking blocks or rechecking compact separators.
const sourceCache = new WeakMap<ProseNode, string>();
export function editorSource(doc: ProseNode): string {
  const cached = sourceCache.get(doc);
  if (cached !== undefined) return cached;
  const parts: string[] = [];
  forEachEditorBlock(doc, (_block, _pos, prefix, raw) => parts.push(prefix, raw));
  const source = parts.join('') + String(doc.attrs.tail ?? '');
  sourceCache.set(doc, source);
  return source;
}
export interface ResearchSnapshot {
  readonly format: 'prism-research-source/1';
  readonly blocks: number;
  /** Synchronous, cached serialization of this immutable transaction snapshot. */
  getSource(): string;
}
export function snapshot(doc: ProseNode): ResearchSnapshot {
  let source: string | undefined;
  return Object.freeze({
    format: 'prism-research-source/1' as const,
    blocks: doc.childCount,
    getSource: () => (source ??= editorSource(doc)),
  });
}
/** Canonicalise baseline against the actual schema's default attributes without changing source. */
export function hydrateSource(source: string, schema: { nodeFromJSON: (j: JSONContent) => ProseNode }): JSONContent {
  const doc = sourceDocument(source);
  for (const block of doc.content ?? [])
    block.attrs!.baseline = signature(schema.nodeFromJSON(block).toJSON().content ?? []);
  schema.nodeFromJSON(doc).check();
  return doc;
}
