import type { ResearchEdit } from './collaboration.js';

/** Reuse the original delimiters, padding and line endings whenever possible.
 * Increase delimiter width only if a dollar run would close the expression. */
export function formulaEdit(
  raw: string,
  original: string,
  tex: string,
  display: boolean,
  newline = '\n'
): ResearchEdit {
  const opening = raw.match(/^\$+/)?.[0] ?? '';
  const width = Math.max(display ? 2 : 1, opening.length, ...Array.from(tex.matchAll(/\$+/g), (m) => m[0].length + 1));
  const fence = '$'.repeat(width);
  if (display) {
    const head = raw.match(/^\${2,}[ \t]*(?:\r\n?|\n)/)?.[0];
    const tail = raw.match(/(?:\r\n?|\n)[ \t]*\${2,}[ \t]*$/)?.[0];
    if (raw && (!head || !tail || raw.slice(head.length, -tail.length) !== original))
      throw Error('formula_block_boundary');
    if (head && tail && opening.length === width)
      return { from: head.length, to: raw.length - tail.length, patch: tex };
    return { from: 0, to: raw.length, patch: fence + newline + tex + newline + fence };
  }
  if (/[\r\n]/.test(tex)) throw Error('formula_inline_newline');
  if (opening && opening.length === width && !tex.startsWith('$') && !tex.endsWith('$')) {
    const inside = raw.slice(width, -width);
    if (inside === original && !(tex.startsWith(' ') && tex.endsWith(' ')))
      return { from: width, to: raw.length - width, patch: tex };
    if (inside === ' ' + original + ' ') return { from: width + 1, to: raw.length - width - 1, patch: tex };
  }
  const space = tex.startsWith('$') || tex.endsWith('$') || (tex.startsWith(' ') && tex.endsWith(' ')) ? ' ' : '';
  return { from: 0, to: raw.length, patch: fence + space + tex + space + fence };
}
