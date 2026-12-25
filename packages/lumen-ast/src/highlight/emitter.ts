/**
 * Code Block HTML Emitter with Real Shiki Dual-Theme CSS Variable Token Mapping
 */

import { escapeHtml } from '../katex/render-math.js';
import { parseCodeDirectives } from './directives.js';
import { getShikiHighlighter } from './highlighter.js';
import { tokenizeCode, type HighlightedToken } from './tokenizer.js';
import type { TwoslashAnnotation } from './twoslash.js';
import { parseTwoslashAnnotations } from './twoslash.js';

/** An SSR stylesheet may assign a token ID or decline an unfamiliar style. */
export type CodeTokenStyleWriter = (declarations: string) => string | undefined;

interface BaseStyle {
  pair: string;
  used: boolean;
}

function renderTokenizedLine(tokens: HighlightedToken[], write?: CodeTokenStyleWriter, base?: BaseStyle): string {
  let html = '';
  let previous: string | undefined;
  let content = '';
  const flush = () => {
    if (previous === undefined) return;
    const text = escapeHtml(content);
    if (write && !previous) {
      html += text;
    } else if (base && previous.toLowerCase() === base.pair) {
      base.used = true;
      html += text;
    } else {
      const id = write?.(previous);
      const attribute = id !== undefined ? ` data-lt="${escapeHtml(id)}"`
        : previous ? ` style="${escapeHtml(previous)}"` : '';
      html += `<span${attribute}>${text}</span>`;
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
  return html;
}

export function renderCodeBlockHtml(code: string, language?: string, meta?: string, writeCodeStyle?: CodeTokenStyleWriter): string {
  // Compiler directives and Twoslash use line indexes. Normalize their input
  // together so tokenization cannot split a different number of display lines.
  code = code.replace(/\r\n?/g, '\n');
  const lang = (language || 'text').trim().toLowerCase();
  const isTwoslash = Boolean(meta?.includes('twoslash') || /\btwoslash\b/.test(lang));
  const cleanLang = lang.replace(/\s*\btwoslash\b\s*/g, '').trim() || 'text';

  const twoslashData = isTwoslash
    ? parseTwoslashAnnotations(code)
    : {
        code,
        annotations: [] as TwoslashAnnotation[],
        hasNoErrors: false,
        expectedErrors: [] as number[],
        actualErrors: [] as number[],
        errorsValid: true,
      };

  const parsedLines = parseCodeDirectives(twoslashData.code);
  const cleanCodeText = parsedLines.map((l) => l.text).join('\n');
  const hasFocusedLines = parsedLines.some((l) => l.type === 'focus');

  const annotationsByLine = new Map<number, TwoslashAnnotation[]>();
  for (const ann of twoslashData.annotations) {
    const bucket = annotationsByLine.get(ann.lineIndex);
    if (bucket) {
      bucket.push(ann);
    } else {
      annotationsByLine.set(ann.lineIndex, [ann]);
    }
  }

  getShikiHighlighter();
  const highlighted = tokenizeCode(cleanCodeText, cleanLang);
  // Let Prism project the exact same two foregrounds on <code>. Never
  // recolor tooltips or an unhighlighted tail of a partially tokenized block.
  const pair = writeCodeStyle && highlighted.highlighted && !annotationsByLine.size &&
    highlighted.lines.every(line => line.tokens.every(token => token.style['--shiki-light']))
    ? /^(--shiki-light:#[\da-f]{6};--shiki-dark:#[\da-f]{6});/i.exec(highlighted.rootStyle)?.[1]
    : undefined;
  const base = pair ? { pair: pair.toLowerCase(), used: false } : undefined;

  const linesHtml = parsedLines
    .map((line, idx) => {
      let lineClass = 'line';
      if (line.type === 'diff-add') lineClass += ' diff add diff-add';
      if (line.type === 'diff-del') lineClass += ' diff remove diff-remove';
      if (line.type === 'highlight') lineClass += ' highlighted';
      if (line.type === 'focus') lineClass += ' focused';

      const lineAnnotations = annotationsByLine.get(idx);
      if (lineAnnotations && lineAnnotations.length > 0) {
        lineClass += ' has-twoslash';
      }

      const lineTokens = highlighted.lines[idx]?.tokens;
      const innerTokensHtml = lineTokens ? renderTokenizedLine(lineTokens, writeCodeStyle, base) : escapeHtml(line.text);

      let popupHtml = '';
      if (lineAnnotations && lineAnnotations.length > 0) {
        popupHtml = lineAnnotations
          .map((ann) => {
            const popupClass =
              ann.type === 'error'
                ? 'twoslash-popup-error lumen-twoslash-error'
                : 'twoslash-popup-info lumen-twoslash-popup';
            const errAttr = ann.code !== undefined ? ` data-error-code="${ann.code}"` : '';
            return `<span class="${popupClass}" role="tooltip" data-col="${ann.column}"${errAttr}>${escapeHtml(ann.text || ann.content)}</span>`;
          })
          .join('');
      }

      return `<span class="${lineClass}" data-line="${idx + 1}">${innerTokensHtml}${popupHtml}</span>`;
    })
    .join('\n');

  const escapedLang = escapeHtml(cleanLang);
  const codeClasses = `shiki language-${escapedLang}${hasFocusedLines ? ' has-focused-lines' : ''}`;

  return `<pre class="lumen-code-block language-${escapedLang}"${cleanCodeText ? ' tabindex="0"' : ''} data-language="${escapedLang}" data-code="${escapeHtml(cleanCodeText)}" style="${escapeHtml(highlighted.rootStyle)}"><code class="${codeClasses}"${base?.used ? ' data-lt=""' : ''}>${linesHtml}</code></pre>`;
}
