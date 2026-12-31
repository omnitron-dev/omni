import katex from 'katex';
import type { TipTapNode } from '../tiptap-renderer/index.js';
import { researchLimits } from './limits.js';

export function Formula({ node, invalid, source }: { node: TipTapNode; invalid?: string; source?: string }) {
  const tex = String(node.attrs?.tex ?? '');
  try {
    if (tex.length > researchLimits.block) throw new Error('formula_limit');
    const html = katex.renderToString(tex, {
      displayMode: node.type === 'mathBlock',
      trust: false,
      strict: 'error',
      throwOnError: true,
      maxExpand: 1000,
      maxSize: 20,
      output: 'htmlAndMathml',
    });
    return (
      <span
        data-tex={source === undefined ? undefined : tex}
        className={node.type === 'mathBlock' ? 'prism-research__formula-block' : undefined}
        dangerouslySetInnerHTML={{ __html: html }}
      />
    );
  } catch {
    return (
      <code className="prism-research__invalid-math" title={invalid}>
        {source ?? tex}
      </code>
    );
  }
}
