import type { Node as ProseNode } from '@tiptap/pm/model';
import { prepareResearchSource, type Position } from '../research/parse.js';
import { split } from '../research/changes.js';
import { forEachEditorBlock } from './source.js';

interface Span {
  from: number;
  to: number;
  start: number;
  end: number;
}
interface Envelope extends Span {
  block: ProseNode;
  raw: string;
}
interface Leaf {
  type: string;
  value?: unknown;
  position?: Position;
  children?: Leaf[];
}
const blocks = new WeakMap<ProseNode, readonly Span[]>();
const documents = new WeakMap<ProseNode, readonly Envelope[]>();

// One immutable block at a time. Markdown offsets come from the parser,
// never from a search for a rendered word in a possibly repeated passage.
function spans(block: ProseNode, raw: string): readonly Span[] {
  const existing = blocks.get(block);
  if (existing) return existing;
  const result: Span[] = [];
  if (block.firstChild?.type.name === 'researchSource') {
    result.push({ from: 0, to: raw.length, start: 0, end: block.content.size });
  } else if (!raw && block.firstChild?.isTextblock) {
    result.push({ from: 0, to: 0, start: 1, end: 1 });
  } else {
    let tree: Leaf;
    try {
      tree = prepareResearchSource(raw, undefined, undefined, undefined, { continuation: true }).tree;
    } catch {
      // A transient edit may be incomplete. Don't advertise an unverified position.
      blocks.set(block, result);
      return result;
    }
    const leaves: Leaf[] = [];
    const walk = (node: Leaf) => {
      if (node.children) node.children.forEach(walk);
      else if (node.position) leaves.push(node);
    };
    walk(tree);
    let next = 0;
    let valid = true;
    block.descendants((child, start) => {
      if (!child.isLeaf || !valid) return;
      let consumed = 0;
      do {
        const leaf = leaves[next++];
        const a = leaf?.position?.start.offset,
          b = leaf?.position?.end.offset;
        if (!leaf || a === undefined || b === undefined) {
          valid = false;
          return;
        }
        if (!child.isText) {
          const kind = {
            mathInline: 'inlineMath',
            mathBlock: 'math',
            hardBreak: 'break',
            horizontalRule: 'thematicBreak',
          }[child.type.name];
          if (kind !== leaf.type || ((kind.endsWith('Math') || kind === 'math') && child.attrs.tex !== leaf.value)) {
            valid = false;
            return;
          }
          result.push({ from: a, to: b, start, end: start + child.nodeSize });
          return;
        }
        const value = leaf.value;
        if (typeof value !== 'string' || !value.length || !child.text!.startsWith(value, consumed)) {
          valid = false;
          return;
        }
        const word = raw.slice(a, b);
        let from = a,
          to = b;
        if (leaf.type === 'inlineCode') {
          const ticks = word.match(/^`+/)?.[0].length ?? 0;
          from += ticks;
          to -= ticks;
          if (to - from === value.length + 2) {
            from++;
            to--;
          }
        } else if (leaf.type === 'code' && /^`{3,}|^~{3,}/.test(word)) {
          from += word.match(/^[^\r\n]*(?:\r\n?|\n)/)?.[0].length ?? 0;
          to = from + value.length;
        }
        const pos = start + consumed;
        if (raw.slice(from, to) === value) result.push({ from, to, start: pos, end: pos + value.length });
        else if (leaf.type === 'text') {
          // An escape can consume two source units. Only retain boundaries
          // we can verify. Entities and normalized whitespace stay opaque.
          let at = from;
          const segments: Span[] = [];
          for (let i = 0; i < value.length; i++) {
            const prev = at;
            if (raw[at] === '\\' && /^[!-/:-@[-`{-~]$/.test(raw[at + 1] ?? '')) at++;
            if (raw[at++] !== value[i]) break;
            const last = segments.at(-1);
            if (last && at - prev === 1 && last.to - last.from === last.end - last.start) {
              last.end++;
              last.to++;
            } else segments.push({ from: prev, to: at, start: pos + i, end: pos + i + 1 });
          }
          if (at === to && segments.at(-1)?.end === pos + value.length) result.push(...segments);
        }
        consumed += value.length;
      } while (consumed < child.nodeSize);
    });
    if (!valid || next !== leaves.length) result.length = 0;
  }
  blocks.set(block, result);
  return result;
}

function envelopes(doc: ProseNode) {
  const cached = documents.get(doc);
  if (cached) return cached;
  let at = 0;
  const result: Envelope[] = [];
  forEachEditorBlock(doc, (block, pos, prefix, raw) => {
    const from = at + prefix.length;
    at = from + raw.length;
    result.push({ block, raw, from, to: at, start: pos + 1, end: pos + 1 + block.content.size });
  });
  documents.set(doc, result);
  return result;
}

// preferRight disambiguates a boundary between two differently marked runs.
function position(doc: ProseNode, offset: number, source: boolean, preferRight: boolean) {
  const a = source ? 'from' : 'start',
    b = source ? 'to' : 'end';
  const c = source ? 'start' : 'from',
    d = source ? 'end' : 'to';
  const entries = envelopes(doc);
  let lo = 0,
    hi = entries.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (entries[mid]![b] < offset) lo = mid + 1;
    else hi = mid;
  }
  const entry = entries[lo];
  if (!entry || offset < entry[a]) return undefined;
  const relative = offset - entry[a];
  let found: number | undefined;
  for (const span of spans(entry.block, entry.raw)) {
    if (relative < span[a]) break;
    if (relative > span[b]) continue;
    const point =
      relative === span[a]
        ? span[c]
        : relative === span[b]
          ? span[d]
          : span[b] - span[a] === span[d] - span[c]
            ? span[c] + relative - span[a]
            : undefined;
    if (point === undefined || split(entry.raw, source ? relative : point)) return undefined;
    found = entry[c] + point;
    if (!preferRight || relative < span[b]) break;
  }
  return found;
}

export const toMarkdownOffset = (doc: ProseNode, pos: number, preferRight = false) =>
  position(doc, pos, false, preferRight);
export const toEditorPosition = (doc: ProseNode, pos: number, preferRight = false) =>
  position(doc, pos, true, preferRight);
