import { common, createLowlight } from 'lowlight';
import CodeBlockLowlightExtension, { type CodeBlockLowlightOptions } from '@tiptap/extension-code-block-lowlight';
import { ReactNodeViewRenderer } from '@tiptap/react';

import { EditorCore } from './editor-core.js';
import { CodeHighlightBlock } from './toolbar/code-highlight-block.js';
import { DEFAULT_EDITOR_LABELS, type EditorProps } from './types.js';

function highlightedCodeBlock(autoLanguageLabel: string) {
  return CodeBlockLowlightExtension.extend<CodeBlockLowlightOptions & { autoLanguageLabel: string }>({
    addOptions() {
      const inherited = this.parent?.() as CodeBlockLowlightOptions;
      return { ...inherited, autoLanguageLabel: DEFAULT_EDITOR_LABELS.codeLanguageAuto };
    },
    addNodeView: () => ReactNodeViewRenderer(CodeHighlightBlock),
  }).configure({ lowlight: createLowlight(common), autoLanguageLabel });
}

/**
 * PrismEditor — configurable rich text editor built on TipTap.
 *
 * Use `toolbar` prop to select a preset or provide custom toolbar items:
 * - `"full"` — CMS pages, blog articles (all features)
 * - `"standard"` — blog posts, forums (default)
 * - `"compact"` — comments, replies
 * - `"minimal"` — short feedback
 * - `"chat"` — messaging
 * - `"inline"` — no toolbar (titles, captions)
 * - `{ items: [...], bubbleMenu: true }` — custom
 */
export function Editor(props: EditorProps) {
  return <EditorCore {...props} createCodeBlock={highlightedCodeBlock} />;
}
