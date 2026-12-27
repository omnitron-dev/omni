/** Research Markdown v1: structured documents with source locations,
 * explicit diagnostics and isolated widgets.
 * Source is data: HTML and unknown syntax are retained as text, never executed. */
import { splitFrontmatter } from './frontmatter.js';
import { fromMarkdown } from 'mdast-util-from-markdown';
import { gfm } from 'micromark-extension-gfm';
import { gfmFromMarkdown } from 'mdast-util-gfm';
import { directive } from 'micromark-extension-directive';
import { directiveFromMarkdown } from 'mdast-util-directive';
import { math } from 'micromark-extension-math';
import { mathFromMarkdown } from 'mdast-util-math';
import type { TipTapDoc, TipTapNode, TipTapMark } from '../tiptap-renderer/index.js';

type Point = { line: number; column: number; offset?: number };
export type Position = { start: Point; end: Point };
type Ast = { type: string; children?: Ast[]; position?: Position; [key: string]: unknown };
export interface ResearchDiagnostic {
  code: string;
  line: number;
}
export interface ResearchDocumentData {
  format: 'prism-research/1';
  metadata?: { format: 'yaml'; raw: string; start: number; end: number };
  doc: TipTapDoc;
  headings: { id: string; title: string; level: number }[];
  diagnostics: ResearchDiagnostic[];
}
export const researchLimits = { source: 262144, nodes: 20000, depth: 64, block: 20000 } as const;
const str = (v: unknown) => (typeof v === 'string' ? v : '');
const plain = (n: Ast): string => str(n.value) || (n.children ?? []).map(plain).join('');

const admonitions = new Set(['note', 'tip', 'warning', 'danger', 'info', 'caution']);

function researchTree(input: string, profile: 'research' | 'docusaurus', incomplete = false): Ast {
  const parse = (source: string) =>
    fromMarkdown(source, {
      extensions: [gfm(), directive(), math()],
      mdastExtensions: [gfmFromMarkdown(), directiveFromMarkdown(), mathFromMarkdown()],
    }) as unknown as Ast;
  if (profile !== 'docusaurus' || !input.includes(':::')) return parse(input);

  // Micromark consumes one leading BOM before it starts counting offsets.
  const bom = input.startsWith('\uFEFF') ? '\uFEFF' : '';
  const body = input.slice(bom.length);
  // Older Docusaurus sources put a plain title after a space. Preserve
  // line breaks, tabs and UTF-16 coordinates. A title is inert text.
  const titles = new Map<number, string>();
  const mask = (allowed?: Set<number>) =>
    body.replace(
      /^( {0,3})(:{3,})([a-z]+)([ \t]+)([^ \t\r\n][^\r\n]*)/gm,
      (line: string, indent: string, fence: string, kind: string, gap: string, rest: string, offset: number) => {
        const start = offset + indent.length;
        if (
          !admonitions.has(kind) ||
          (allowed && !allowed.has(start)) ||
          (rest.startsWith('{') && rest.trimEnd().endsWith('}'))
        )
          return line;
        titles.set(start, rest.trimEnd());
        return indent + fence + kind + gap + rest.replace(/[^\t]/g, ' ');
      }
    );
  const tree = parse(bom + mask());
  if (!titles.size) return tree;
  // A block boundary scan may stop before a titled admonition closes.
  // Keep that last candidate intact until its closing fence is in view.
  // Only a complete, reparsed page may be used for rendering.
  if (incomplete) return tree;

  // Only a closed container recognized by the Markdown grammar is eligible.
  // Reparse from unmodified source if examples in code, math, HTML or
  // malformed blocks also resembled openers. No mutation of those literals.
  const attach = (root: Ast, allowed?: Set<number>) => {
    const accepted = new Set<number>();
    const pending = [root];
    let visited = 0;
    while (pending.length) {
      const n = pending.pop()!;
      if (++visited > researchLimits.nodes) throw new Error('structure_limit');
      const start = n.position?.start.offset,
        end = n.position?.end.offset;
      if (
        n.type === 'containerDirective' &&
        start !== undefined &&
        end !== undefined &&
        titles.has(start) &&
        (!allowed || allowed.has(start))
      ) {
        let last = end;
        while (last > start && body[last - 1] !== '\n' && body[last - 1] !== '\r') last--;
        if (
          last > start &&
          /^ {0,3}:{3,}[ \t]*$/.test(body.slice(last, end)) &&
          (n.children ?? []).every((child) => (child.position?.end.offset ?? end) <= last)
        ) {
          accepted.add(start);
          n.attributes = { title: titles.get(start) };
        }
      }
      for (const child of n.children ?? []) pending.push(child);
    }
    return accepted;
  };
  const accepted = attach(tree);
  if (accepted.size === titles.size) return tree;
  if (!accepted.size) return parse(input);
  const restored = parse(bom + mask(accepted));
  return attach(restored, accepted).size === accepted.size ? restored : parse(input);
}

function includeBom(point: Point): Point {
  return {
    line: point.line,
    column: point.column + (point.line === 1 ? 1 : 0),
    offset: point.offset === undefined ? undefined : point.offset + 1,
  };
}

/** Only a literal, unescaped suffix of the final text leaf can name a heading. */
function headingMarker(source: string, last?: Ast) {
  if (last?.type !== 'text' || !last.position) return undefined;
  const raw = str(last.value);
  const match = /\{#([^\s{}]+)\}\s*$/.exec(raw);
  const { start, end } = last.position;
  if (!match || end.offset === undefined || start.offset === undefined) return undefined;
  const marker = end.offset - match[0].length;
  if (marker < start.offset || !source.startsWith(match[0], marker)) return undefined;
  let slash = marker;
  while (slash > start.offset && source[slash - 1] === '\\') slash--;
  if ((marker - slash) % 2) return undefined;
  const value = raw.slice(0, match.index).trimEnd();
  const trimmed = raw.slice(value.length);
  // Decoded whitespace cannot establish an exact source boundary.
  const offset = end.offset - trimmed.length;
  const position =
    offset >= start.offset && !/[\r\n]/.test(trimmed) && source.startsWith(trimmed, offset)
      ? { start, end: { ...end, column: end.column - trimmed.length, offset } }
      : undefined;
  return { id: match[1], text: { ...last, value, position } };
}

export function parseResearchMarkdown(
  source: string,
  prefix = 'research',
  sourceProfile: 'research' | 'docusaurus' = 'research'
): ResearchDocumentData {
  return parseResearchDocument(source, prefix, sourceProfile);
}

/** One namespace across all pages, including collisions with explicit IDs. */
export function createHeadingAllocator() {
  const ids = new Set<string>();
  const suffixes = new Map<string, number>();
  return (base: string) => {
    let id = base,
      suffix = suffixes.get(base) ?? 1;
    while (ids.has(id)) id = `${base}-${++suffix}`;
    suffixes.set(base, suffix);
    ids.add(id);
    return id;
  };
}

interface ResearchPageContext {
  continuation?: boolean;
  incomplete?: boolean;
  headingId?: (base: string, position?: Position) => string;
  /** Complete, previously parsed link definitions from other pages. */
  references?: { raw: string; lines: number };
}

/** Mounted readers can retain exact text positions separately from the public JSON. */
export function parseResearchDocument(
  source: string,
  prefix: string,
  sourceProfile: 'research' | 'docusaurus',
  textPositions?: WeakMap<TipTapNode, Position>
): ResearchDocumentData {
  const { tree, metadata, convert, headings, diagnostics } = prepareResearchSource(
    source,
    prefix,
    sourceProfile,
    textPositions
  );
  return { format: 'prism-research/1', metadata, doc: { type: 'doc', content: convert(tree) }, headings, diagnostics };
}

/** Parse and validate once. The editor can project individual blocks of this same tree. */
export function prepareResearchSource(
  source: string,
  prefix = 'research',
  sourceProfile: 'research' | 'docusaurus' = 'research',
  textPositions?: WeakMap<TipTapNode, Position>,
  page: ResearchPageContext = {}
) {
  const references = page.references;
  if (source.length + (references?.raw.length ?? 0) > researchLimits.source) throw new Error('document_limit');
  if (!/^[a-zA-Z][\w-]{0,100}$/.test(prefix)) throw new Error('invalid_document_prefix');
  const { body, metadata } = page.continuation ? { body: source, metadata: undefined } : splitFrontmatter(source);
  // A frontmatter mask already accounts for every character, including a BOM.
  const adjustBom = body.startsWith('\uFEFF');
  const tree = researchTree(
    references ? references.raw + body.slice(adjustBom ? 1 : 0) : body,
    sourceProfile,
    page.incomplete
  );
  const headings: ResearchDocumentData['headings'] = [],
    diagnostics: ResearchDiagnostic[] = [];
  const headingId = page.headingId ?? createHeadingAllocator();
  let count = 0;
  const definitions = new Map<string, Ast>();
  const declarations: Ast[] = [];
  function sourcePoint(point: Point): Point {
    const local = references
      ? {
          ...point,
          line: point.line - references.lines,
          offset: point.offset === undefined ? undefined : point.offset - references.raw.length,
        }
      : point;
    return adjustBom ? includeBom(local) : local;
  }
  const collect = (n: Ast, depth: number) => {
    if (++count > researchLimits.nodes || depth > researchLimits.depth) throw new Error('structure_limit');
    if ((adjustBom || references) && n.position) {
      n.position = { start: sourcePoint(n.position.start), end: sourcePoint(n.position.end) };
    }
    if (n.type === 'definition') {
      // The article scanner must see every declaration, even when a later
      // definition in a lookahead block has the same normalized identifier.
      declarations.push(n);
      definitions.set(str(n.identifier), n);
    }
    for (const c of n.children ?? []) collect(c, depth + 1);
  };
  collect(tree, 0);
  if (references) {
    tree.children = (tree.children ?? []).filter((child) => {
      if ((child.position?.start.offset ?? -1) >= 0) return true;
      if (child.type !== 'definition' || (child.position?.end.offset ?? 1) > 0)
        throw new Error('article_reference_boundary');
      return false;
    });
  }
  const fallback = (n: Ast, code: string, inline = false): TipTapNode => {
    diagnostics.push({ code, line: n.position?.start.line ?? 1 });
    const raw = source.slice(n.position?.start.offset ?? 0, n.position?.end.offset ?? 0) || plain(n);
    return inline ? { type: 'text', text: raw } : { type: 'codeBlock', content: [{ type: 'text', text: raw }] };
  };
  const convert = (n: Ast, marks: TipTapMark[] = []): TipTapNode[] => {
    const children = () => (n.children ?? []).flatMap((c) => convert(c, marks));
    const node = (type: string, attrs?: Record<string, unknown>, content = children()): TipTapNode[] => [
      {
        type,
        attrs: { ...attrs, source: n.position },
        content,
      },
    ];
    switch (n.type) {
      case 'root':
        return children();
      case 'definition':
        return [];
      case 'text': {
        const text = { type: 'text', text: str(n.value), marks };
        if (n.position && text.text) textPositions?.set(text, n.position);
        return [text];
      }
      case 'inlineCode':
        return [{ type: 'text', text: str(n.value), marks: [...marks, { type: 'code' }] }];
      case 'strong':
      case 'emphasis':
      case 'delete':
        return (n.children ?? []).flatMap((c) =>
          convert(c, [...marks, { type: { strong: 'bold', emphasis: 'italic', delete: 'strike' }[n.type]! }])
        );
      case 'paragraph':
        return node('paragraph');
      case 'heading': {
        let content = n.children ?? [];
        const explicit = sourceProfile === 'docusaurus' && headingMarker(source, content.at(-1));
        if (explicit) content = [...content.slice(0, -1), explicit.text];
        const title = content.map(plain).join('');
        const base = `${prefix}-${
          (explicit && explicit.id) ||
          title
            .normalize('NFKC')
            .toLowerCase()
            .replace(/[^\p{L}\p{N}]+/gu, '-')
            .replace(/^-|-$/g, '') ||
          'section'
        }`;
        const id = headingId(base, n.position);
        if (explicit && id !== base)
          diagnostics.push({ code: 'duplicate_heading_id', line: n.position?.start.line ?? 1 });
        headings.push({ id, title, level: Number(n.depth) });
        return node(
          'heading',
          { level: n.depth, id },
          content.flatMap((c) => convert(c, marks))
        );
      }
      case 'linkReference':
      case 'imageReference': {
        const def = definitions.get(str(n.identifier));
        if (!def) return [fallback(n, 'unresolved_reference', true)];
        return convert(
          { ...n, type: n.type === 'linkReference' ? 'link' : 'image', url: def.url, title: def.title },
          marks
        );
      }
      case 'link':
        return (n.children ?? []).flatMap((c) =>
          convert(c, [
            ...marks,
            {
              type: 'link',
              attrs: {
                href:
                  sourceProfile === 'docusaurus' && str(n.url).startsWith('#')
                    ? `#${prefix}-${str(n.url).slice(1)}`
                    : str(n.url),
              },
            },
          ])
        );
      case 'image':
        return node('image', { src: str(n.url), alt: str(n.alt), title: str(n.title) }, []);
      case 'break':
        return node('hardBreak', {}, []);
      case 'blockquote':
        return node('blockquote');
      case 'thematicBreak':
        return node('horizontalRule', {}, []);
      case 'list':
        return node(
          (n.children ?? []).some((c) => typeof c.checked === 'boolean')
            ? 'taskList'
            : n.ordered
              ? 'orderedList'
              : 'bulletList',
          { start: n.start }
        );
      case 'listItem':
        return node(typeof n.checked === 'boolean' ? 'taskItem' : 'listItem', { checked: n.checked });
      case 'table':
        return node(
          'table',
          {},
          (n.children ?? []).map((row, i) => ({
            type: 'tableRow',
            content: (row.children ?? []).map((cell) => ({
              type: i === 0 ? 'tableHeader' : 'tableCell',
              content: [{ type: 'paragraph', content: (cell.children ?? []).flatMap((c) => convert(c)) }],
            })),
          }))
        );
      case 'inlineMath':
      case 'math':
        return node(n.type === 'math' ? 'mathBlock' : 'mathInline', { tex: str(n.value) }, []).map((mathNode) => ({
          ...mathNode,
          marks,
        }));
      case 'code': {
        const language = str(n.lang).toLowerCase(),
          codeText = str(n.value);
        if (['mermaid', 'pintora', 'prism'].includes(language) && codeText.length > researchLimits.block)
          return [fallback(n, 'block_limit')];
        if (language === 'mermaid' || language === 'pintora')
          return node('diagram', { engine: language, code: codeText }, []);
        if (language === 'prism') {
          try {
            return node('researchWidget', { descriptor: JSON.parse(codeText) }, []);
          } catch {
            return [fallback(n, 'invalid_widget_json')];
          }
        }
        return node('codeBlock', { language, title: str(n.meta) }, [{ type: 'text', text: codeText }]);
      }
      case 'containerDirective':
      case 'leafDirective': {
        const name = str(n.name),
          attrs = (n.attributes ?? {}) as Record<string, string>;
        if (admonitions.has(name)) return node('admonition', { kind: name, title: attrs.title || name });
        if (name === 'tabs') {
          if ((n.children ?? []).some((c) => c.type !== 'containerDirective' || c.name !== 'tab'))
            return [fallback(n, 'invalid_tabs')];
          return node(
            'tabs',
            {},
            (n.children ?? []).flatMap((c) => convert(c))
          );
        }
        if (name === 'tab') return node('tabItem', { label: attrs.label || attrs.value || 'Tab' });
        if (name === 'widget')
          return node(
            'researchWidget',
            {
              descriptor: {
                type: attrs.type,
                version: Number(attrs.version || 1),
                props: Object.fromEntries(Object.entries(attrs).filter(([key]) => key !== 'type' && key !== 'version')),
              },
            },
            []
          );
        return [fallback(n, 'unknown_directive')];
      }
      case 'html':
        return [fallback(n, 'raw_html', true)];
      default:
        return [
          fallback(
            n,
            `unsupported_${n.type}`,
            n.type.startsWith('inline') || n.type === 'textDirective' || n.type === 'footnoteReference'
          ),
        ];
    }
  };
  return { tree, metadata, convert, headings, diagnostics, declarations };
}
