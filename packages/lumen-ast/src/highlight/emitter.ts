/**
 * Code Block HTML Emitter with Real Shiki Dual-Theme CSS Variable Token Mapping
 */

import type { Element, ElementContent } from 'hast';
import { element, text } from '../transformers/html-tree.js';
import { escapeHtml } from '../katex/render-math.js';
import { parseCodeDirectives } from './directives.js';
import { getShikiHighlighter } from './highlighter.js';
import { tokenizeCode, type HighlightedToken } from './tokenizer.js';
import type { TwoslashAnnotation } from './twoslash.js';
import { parseTwoslashAnnotations } from './twoslash.js';

/** An SSR stylesheet may assign a token ID or decline an unfamiliar style. */
export type CodeTokenStyleWriter = (declarations: string) => string | undefined;

export interface CodeBlockOptions {
  writeCodeStyle?: CodeTokenStyleWriter;
  /** Omit line wrappers only in blocks without directives or Twoslash. */
  compactCodeLines?: boolean;
}

interface BaseStyle {
  pair: string;
  used: boolean;
}

type Target = 'tree' | 'html';

// HTML tokenization replaces NULL in attributes but drops it in body text.
// Keep the standalone string verbatim until the host parses it.
function attribute(value: string, target: Target): string {
  return target === 'tree' ? value.replace(/\r\n?/g, '\n').replaceAll('\0', '\uFFFD') : value;
}

function appendText(children: ElementContent[], value: string, target: Target): void {
  if (target === 'tree') value = value.replaceAll('\0', '');
  if (!value) return;
  const last = children.at(-1);
  if (last?.type === 'text') last.value += value;
  else children.push(text(value));
}

function appendTokenizedLine(
  children: ElementContent[], tokens: HighlightedToken[], target: Target, write?: CodeTokenStyleWriter, base?: BaseStyle,
): void {
  let previous: string | undefined;
  let content = '';
  const flush = () => {
    if (previous === undefined) return;
    if (write && !previous) {
      appendText(children, content, target);
      return;
    }
    // A writer can decline the foreground pair just like any other style.
    const id = write?.(previous);
    if (id !== undefined && base && previous.toLowerCase() === base.pair) {
      base.used = true;
      appendText(children, content, target);
    } else {
      const span = element('span', id !== undefined ? { dataLt: attribute(id, target) }
        : previous ? { style: previous } : {});
      appendText(span.children, content, target);
      children.push(span);
    }
  };
  for (const token of tokens) {
    const style = Object.entries(token.style).map(([key, value]) => `${key}:${value}`).join(';');
    if (write && style === previous) content += token.content;
    else {
      flush();
      previous = style;
      content = token.content;
    }
  }
  flush();
}

export function renderCodeBlockTree(
  code: string, language?: string, meta?: string, { writeCodeStyle, compactCodeLines }: CodeBlockOptions = {},
  target: Target | 'search' = 'tree',
): Element {
  // Compiler directives and Twoslash use line indexes. Normalize their input
  // together so tokenization cannot split a different number of display lines.
  code = code.replace(/\r\n?/g, '\n');
  const lang = (language || 'text').trim().toLowerCase();
  const isTwoslash = Boolean(meta?.includes('twoslash') || /\btwoslash\b/.test(lang));
  const cleanLang = lang.replace(/\s*\btwoslash\b\s*/g, '').trim() || 'text';

  const twoslashData = isTwoslash ? parseTwoslashAnnotations(code) : { code, annotations: [] };
  const parsedLines = parseCodeDirectives(twoslashData.code);

  const annotationsByLine = new Map<number, TwoslashAnnotation[]>();
  for (const ann of twoslashData.annotations) {
    const bucket = annotationsByLine.get(ann.lineIndex);
    if (bucket) {
      bucket.push(ann);
    } else {
      annotationsByLine.set(ann.lineIndex, [ann]);
    }
  }

  // Search consumes text, including each visible tooltip in display order.
  // Avoid a second syntax pass and sending spans and clipboard data to the indexer.
  if (target === 'search') {
    const content = parsedLines.map((line, idx) => {
      let value = line.text;
      const annotations = annotationsByLine.get(idx);
      if (annotations) for (const ann of annotations) value += ann.text || ann.content;
      return value;
    }).join('\n');
    const children: ElementContent[] = [];
    appendText(children, content, 'tree');
    return element('pre', {}, [element('code', {}, children)]);
  }

  const cleanCodeText = parsedLines.map((l) => l.text).join('\n');
  const hasFocusedLines = parsedLines.some((l) => l.type === 'focus');
  getShikiHighlighter();
  const highlighted = tokenizeCode(cleanCodeText, cleanLang);
  // Let Prism project the exact same two foregrounds on <code>. Never
  // recolor tooltips or an unhighlighted tail of a partially tokenized block.
  const pair = writeCodeStyle && highlighted.highlighted && !annotationsByLine.size &&
    highlighted.lines.every(line => line.tokens.every(token => token.style['--shiki-light']))
    ? /^(--shiki-light:#[\da-f]{6};--shiki-dark:#[\da-f]{6});/i.exec(highlighted.rootStyle)?.[1]
    : undefined;
  const base = pair ? { pair: pair.toLowerCase(), used: false } : undefined;

  // Any consumed directive changes the source, even a standalone one at EOF.
  // Keep the entire line grid intact for focus, diffs, highlights and annotations.
  const compact = compactCodeLines && !isTwoslash && cleanCodeText === code;
  const lines: ElementContent[] = [];
  for (const [idx, line] of parsedLines.entries()) {
    if (idx) appendText(lines, '\n', target);
    const children: ElementContent[] = compact ? lines : [];
    const tokens = highlighted.lines[idx]?.tokens;
    if (tokens) appendTokenizedLine(children, tokens, target, writeCodeStyle, base);
    else appendText(children, line.text, target);
    if (compact) continue;

    const className = ['line'];
    if (line.type === 'diff-add') className.push('diff', 'add', 'diff-add');
    if (line.type === 'diff-del') className.push('diff', 'remove', 'diff-remove');
    if (line.type === 'highlight') className.push('highlighted');
    if (line.type === 'focus') className.push('focused');

    const annotations = annotationsByLine.get(idx);
    if (annotations) {
      className.push('has-twoslash');
      for (const ann of annotations) {
        const popup = element('span', {
          className: ann.type === 'error'
            ? ['twoslash-popup-error', 'lumen-twoslash-error']
            : ['twoslash-popup-info', 'lumen-twoslash-popup'],
          role: 'tooltip', dataCol: String(ann.column),
          ...(ann.code !== undefined ? { dataErrorCode: String(ann.code) } : {}),
        });
        appendText(popup.children, ann.text || ann.content, target);
        children.push(popup);
      }
    }
    lines.push(element('span', { className, dataLine: String(idx + 1) }, children));
  }

  const dataLanguage = attribute(cleanLang, target);
  const languageClass = 'language-' + dataLanguage;
  const classes = target === 'tree' ? languageClass.split(/[ \t\n\r\f]+/) : [languageClass];
  const codeClasses = ['shiki', ...classes];
  if (hasFocusedLines) codeClasses.push('has-focused-lines');
  return element('pre', {
    className: ['lumen-code-block', ...classes],
    ...(cleanCodeText ? { tabIndex: 0 } : {}),
    dataLanguage, dataCode: attribute(cleanCodeText, target), style: highlighted.rootStyle,
  }, [element('code', { className: codeClasses, ...(base?.used ? { dataLt: '' } : {}) }, lines)]);
}

// This public fragment escapes all five HTML metacharacters even in text.
// Tags and property names come exclusively from the closed code-block tree.
function serializeCode(node: ElementContent): string {
  if (node.type === 'text') return escapeHtml(node.value);
  if (node.type !== 'element') throw new TypeError('Expected a code block element');
  let html = '<' + node.tagName;
  for (const [property, value] of Object.entries(node.properties)) {
    const name = property === 'className' ? 'class' : property === 'tabIndex' ? 'tabindex'
      : property.replace(/[A-Z]/g, char => '-' + char.toLowerCase());
    html += ' ' + name + '="' + escapeHtml(Array.isArray(value) ? value.join(' ') : String(value)) + '"';
  }
  html += '>';
  for (const child of node.children) html += serializeCode(child);
  return html + '</' + node.tagName + '>';
}

export function renderCodeBlockHtml(code: string, language?: string, meta?: string, writeCodeStyle?: CodeTokenStyleWriter): string {
  return serializeCode(renderCodeBlockTree(code, language, meta, { writeCodeStyle }, 'html'));
}
