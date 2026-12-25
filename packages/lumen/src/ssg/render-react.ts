import React, { type ComponentProps } from 'react';
import { Fragment, jsx, jsxs } from 'react/jsx-runtime';
import { toJsxRuntime, type ExtraProps } from 'hast-util-to-jsx-runtime';
import { toHtmlTree, type LumenDocumentAst, type SsrOptions } from '@omnitron-dev/lumen-ast';
import { getIslandComponent, type IslandRegistry } from '@omnitron-dev/lumen-ui';
import { ComponentExample } from '@omnitron-dev/lumen-ui/blocks';
import type { CodeStyles } from './code-styles.js';

/** React adapts the compiler's HTML tree; document semantics and sanitization stay in AST. */
export function renderDocumentContent(
  ast: LumenDocumentAst,
  options: Pick<SsrOptions, 'macros' | 'compactCodeLines'> & { islands?: IslandRegistry; codeStyles?: CodeStyles } = {},
): React.ReactNode {
  function island(tag: 'div' | 'span', { node, children, ...props }: React.HTMLAttributes<HTMLElement> & ExtraProps) {
    const token = node?.properties['dataLt'];
    if (tag === 'span' && typeof token === 'string') options.codeStyles?.markUsed(token);
    const metadata = node?.data?.lumen;
    const Component = metadata?.kind === 'widget' && options.islands
      ? getIslandComponent(options.islands, metadata.name)
      : undefined;
    return React.createElement(tag, props,
      Component && metadata?.kind === 'widget' ? React.createElement(Component, metadata.props) : children);
  }

  function Pre({ node, ...props }: ComponentProps<'pre'> & ExtraProps) {
    const style = node?.properties['style'];
    const classes = node?.properties['className'];
    if (typeof style === 'string' && Array.isArray(classes) && classes.includes('lumen-code-block') &&
        typeof node?.properties['dataCode'] === 'string') {
      const id = options.codeStyles?.useRoot(style);
      if (id !== undefined) return jsx('pre', { ...props, style: undefined, 'data-lr': id });
    }
    return jsx('pre', props);
  }

  function Example({ node, children, ...props }: ComponentProps<'section'> & ExtraProps) {
    const metadata = node?.data?.lumen;
    if (metadata?.kind !== 'example') return React.createElement('section', props, children);
    const { id: _id, ...source } = metadata.source;
    // The compiler emits the island first and a native source disclosure second.
    // ComponentExample owns that disclosure for React without rendering it twice.
    return React.createElement('section', props,
      React.createElement(ComponentExample, { ...source, children: React.Children.toArray(children)[0] }));
  }

  // No JavaScript evaluator or document-controlled component map is supplied.
  const tree = toHtmlTree(ast, {
    macros: options.macros,
    writeCodeStyle: options.codeStyles?.write,
    compactCodeLines: options.compactCodeLines,
  });
  return toJsxRuntime(tree, {
    Fragment, jsx, jsxs, passNode: true,
    components: {
      div: props => island('div', props), span: props => island('span', props), section: Example,
      ...(options.codeStyles ? { pre: Pre } : {}),
    },
  }) as React.ReactNode;
}
