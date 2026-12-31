import { createContext, lazy, memo, Suspense, useContext, type ClipboardEvent } from 'react';
import type { Options } from 'react-markdown';
import { math } from 'micromark-extension-math';
import { mathFromMarkdown } from 'mdast-util-math';
import type { Extension } from 'mdast-util-from-markdown';
import { researchLimits } from '../research/limits.js';

const Formula = lazy<typeof import('../research/formula.js').Formula>(() =>
  import('../research/formula.js').then(
    (module) => ({ default: module.Formula }),
    () => ({ default: ({ source }: { source?: string }) => <code className="prism-research__invalid-math">{source}</code> })
  )
);
type Syntax = ReturnType<typeof math>;

// Let the Markdown tokenizer decide where text is allowed (never inside
// backticks or escapes). Preserve incomplete expressions as inert text.
const delimiters: Syntax = { text: {} };
const literal: NonNullable<Syntax['text']>[number] = {
  tokenize(effects, ok, nok) {
    let end: number | undefined;
    let token = false;
    let escaped = false;
    return (code) => {
      effects.enter('mathText');
      effects.enter('mathTextSequence');
      token = true;
      effects.consume(code);
      if (code === 36) return scan; // Only after the standard dollar syntax failed.
      return (open) => {
        if (open !== 40 && open !== 91) return nok(open);
        end = open + 1;
        effects.consume(open);
        return scan;
      };
    };
    function scan(code: number | null): ReturnType<typeof ok> {
      if (code === null) {
        if (token) effects.exit('mathTextSequence');
        effects.exit('mathText');
        return ok(code);
      }
      // Micromark needs a distinct token for every physical line ending.
      if (code < -2) {
        if (token) effects.exit('mathTextSequence');
        token = escaped = false;
        effects.enter('lineEnding');
        effects.consume(code);
        effects.exit('lineEnding');
        return scan;
      }
      if (!token) effects.enter('mathTextSequence');
      token = true;
      effects.consume(code);
      if (escaped && code === end) {
        effects.exit('mathTextSequence');
        effects.exit('mathText');
        return ok;
      }
      escaped = !escaped && code === 92;
      return scan;
    }
  },
};
delimiters.text = { 92: literal, 36: literal };

function chatMath(source: string): Syntax {
  const syntax = math();
  // A currency sign must fall back to plain text before either tokenizer
  // consumes the next formula's opener or treats the paragraph as unfinished.
  const money = /\$\d+(?:[.,]\d+)?(?=$|[.,:;!?](?!\d)|\s(?![+/=-]|\*(?!\*)))/y;
  const price: typeof literal = {
    tokenize(effects, ok, nok) {
      return code => {
        money.lastIndex = this.now().offset;
        if (!money.test(source)) return nok(code);
        effects.enter('data');
        effects.consume(code);
        effects.exit('data');
        return ok;
      };
    },
  };
  const text = syntax.text?.[36];
  if (text && syntax.text) syntax.text[36] = [price, ...(Array.isArray(text) ? text : [text])];

  // Native fences only close on their own line. For an attached closing
  // pair use the standard text tokenizer within the flow construct so
  // blank lines and "+ y" cannot interrupt an in-progress display.
  const flow = syntax.flow?.[36];
  if (flow && !Array.isArray(flow) && syntax.flow) syntax.flow[36] = {
    ...flow,
    resolve(events, context) {
      // Keep micromark's whitespace handling and exclusion of quote/list prefixes.
      const parser = events[0]?.[1].type === 'mathText' && !Array.isArray(text) ? text : flow;
      return parser?.resolve?.(events, context) ?? events;
    },
    tokenize(effects, ok, nok) {
      const start = this.now().offset;
      if (source.startsWith('$$', start) && source[start + 2] !== '$') {
        const end = source.indexOf('$$', start + 2);
        if (end > start + 2 && source[end - 1] !== '\\' && source[end + 2] !== '$' &&
          !/[\r\n][ \t]*$/.test(source.slice(start + 2, end))) {
          if (text && !Array.isArray(text) && (end + 2 === source.length || /[\r\n]/.test(source[end + 2]!)))
            return text.tokenize.call(this, effects, ok, nok);
          // A mid-line close belongs to a paragraph, which owns the rest of the line.
          return nok;
        }
      }
      return flow.tokenize.call(this, effects, ok, nok);
    },
  };
  return syntax;
}

type Expression = { tex: string; display: boolean; raw: string };
export const MathExpressions = createContext<ReadonlyMap<number, Expression> | undefined>(undefined);

export function markdownMath(source: string) {
  const formulas = new Map<number, Expression>();
  function syntax(this: { data(): object }) {
    const data = this.data() as { micromarkExtensions?: Syntax[]; fromMarkdownExtensions?: Extension[] };
    (data.micromarkExtensions ??= []).push(delimiters, chatMath(source));
    // Micromark accepts a fence at EOF. Count actual tokens rather than
    // guessing from the last line (which may still belong to the body).
    const fences = new WeakSet<object>();
    const closed = new WeakSet<object>();
    (data.fromMarkdownExtensions ??= []).push(mathFromMarkdown(), {
      afterExit(token) {
        if (token.type !== 'codeFencedFence' && token.type !== 'mathFlowFence') return;
        const node = this.stack.find(item => item.type === 'math' || item.type === 'code');
        if (!node) return;
        if (fences.has(node)) closed.add(node);
        fences.add(node);
      },
      transforms: [(tree) => {
        const visit = (node: (typeof tree.children)[number]) => {
          if ('children' in node) node.children.forEach(visit);
          if (node.type !== 'inlineMath' && node.type !== 'math' &&
            !(node.type === 'code' && /^(math|latex|tex)$/i.test(node.lang ?? ''))) return;
          const start = node.position?.start.offset;
          const end = node.position?.end.offset;
          if (start === undefined || end === undefined) return;
          const raw = source.slice(start, end);
          const slash = raw.startsWith('\\');
          const display = node.type !== 'inlineMath' || raw.startsWith('$$') || raw.startsWith('\\[');
          // In chat a display can begin or end on the line of a marker.
          // The document parser otherwise treats opening-line TeX as metadata.
          const paired = node.type === 'math' && raw.length > 4 && raw.startsWith('$$') &&
            !raw.startsWith('$$$') && raw.endsWith('$$') && !raw.endsWith('\\$$');
          const complete = node.type !== 'inlineMath' ? paired || closed.has(node) : slash
            ? raw.endsWith(display ? '\\]' : '\\)')
            : raw.endsWith('$') && !!node.value && !(/^\$\d/.test(raw) && (/\s\$$/.test(raw) || /\d/.test(source[end] ?? '')));
          const tex = paired && (!closed.has(node) || node.meta)
            ? raw.slice(2, -2).trim()
            : slash ? raw.slice(2, -2) : node.type === 'inlineMath' && display ? node.value.trim() : node.value;
          if (complete && tex.trim() && tex.length <= researchLimits.block) formulas.set(start, { tex, display, raw });
          // Preserve the original text through the ordinary HTML sanitizer.
          if (node.type === 'code') Object.assign(node, { type: 'math' });
          node.data = { hName: 'span', hChildren: [{ type: 'text', value: raw }] };
        };
        tree.children.forEach(visit);
      }],
    });
  }
  return { syntax, formulas };
}

// Keep the component type and the rendered KaTeX subtree stable as text streams in.
const MemoizedEquation = memo(function Equation({ raw, display, tex }: Expression) {
  return (
    <Suspense fallback={raw}>
      <Formula source={raw} node={{ type: display ? 'mathBlock' : 'mathInline', attrs: { tex } }} />
    </Suspense>
  );
});

export const MathSpan: NonNullable<Options['components']>['span'] = ({ node, children, ...props }) => {
  const match = useContext(MathExpressions)?.get(node?.position?.start.offset ?? -1);
  if (!match || match.raw !== children) return <span {...props}>{children}</span>;
  return <MemoizedEquation {...match} />;
};

export function copyMath(event: ClipboardEvent<HTMLDivElement>) {
  const selection = event.currentTarget.ownerDocument.getSelection();
  if (!selection || selection.isCollapsed || !selection.rangeCount) return;
  const range = selection.getRangeAt(0);
  if (!event.currentTarget.contains(range.commonAncestorContainer)) return;
  const fragment = range.cloneContents();
  const formulas = fragment.querySelectorAll('[data-tex]');
  const parent = range.commonAncestorContainer;
  const single = (parent.nodeType === 1 ? parent as Element : parent.parentElement)?.closest('[data-tex]');
  if (!single && !formulas.length) return;
  for (const formula of formulas) formula.replaceWith(formula.getAttribute('data-tex')!);
  // A detached clone has no layout. Restore visible breaks, counting the
  // newline text nodes that Markdown already emits after hard breaks.
  for (const block of fragment.querySelectorAll('br, p, li, pre, blockquote, h1, h2, h3, h4, h5, h6, tr')) {
    const next = block.nextSibling;
    if (!next && block.localName !== 'br') continue;
    const breaks = block.localName === 'p' ? '\n\n' : '\n';
    const existing = next?.nodeValue?.match(/^\n+/)?.[0].length ?? 0;
    if (existing < breaks.length) block.after(breaks.slice(existing));
  }
  event.clipboardData.setData('text/plain', single?.getAttribute('data-tex') ?? fragment.textContent ?? '');
  event.preventDefault();
}
