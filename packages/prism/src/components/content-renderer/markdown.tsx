'use client';

/** @internal */
import './code-highlight.css';

import { useMemo } from 'react';
import rehypeHighlight from 'rehype-highlight';
import { MarkdownView, type MarkdownProps } from '../markdown-view/index.js';

// Keep syntax highlighting in the full renderer, after sanitization and
// before custom plugins. The read-only entry never imports the grammars.
export function Markdown({ rehypePlugins, ...props }: MarkdownProps) {
  const plugins = useMemo(() => [rehypeHighlight, ...(rehypePlugins ?? [])], [rehypePlugins]);
  return <MarkdownView {...props} rehypePlugins={plugins} />;
}
