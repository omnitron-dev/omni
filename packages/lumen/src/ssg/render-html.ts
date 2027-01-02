import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { prerenderToNodeStream } from 'react-dom/static';
import { text } from 'node:stream/consumers';
import createCache from '@emotion/cache';
import { CacheProvider, ClassNames, Global } from '@emotion/react';
import createEmotionServer from '@emotion/server/create-instance';
import { LumenShell, type IslandRegistry } from '@omnitron-dev/lumen-ui';
import { mixins } from '@omnitron-dev/prism/theme';
import { DocSidebarScriptContext } from '@omnitron-dev/prism/components/doc-layout';
import { PrismThemeScriptContext } from '@omnitron-dev/prism/core';
import {
  createDocumentAccessPredicate,
  projectDocumentAccess,
  type LumenDocumentAst,
} from '@omnitron-dev/lumen-ast';
import type { CorpusProjectionOptions } from '../corpus/projection.js';
import type { ExternalStyleWriter } from './emotion-extractor.js';
import { buildHtmlPage, type HtmlPageOptions } from './assemble-html.js';
import { renderDocumentContent } from './render-react.js';
import type { CodeStyles } from './code-styles.js';

export interface RenderDocumentHtmlOptions extends CorpusProjectionOptions, Pick<HtmlPageOptions, 'titleTemplate' | 'siteTitle'> {
  macros?: Record<string, string>;
  compactCodeLines?: boolean;
  theme?: 'light' | 'dark' | string;
  locale?: string;
  baseUrl?: string;
  currentPath?: string;
  extraHead?: string[];
  writeStyle?: ExternalStyleWriter;
  themeScope?: React.ComponentType<{ children?: React.ReactNode }>;
  bodyScripts?: string[];
  renderLayout?: (content: React.ReactNode) => React.ReactNode;
  islands?: IslandRegistry;
  /** Cancels this document without producing a partial static page. */
  signal?: AbortSignal;
  /** Maximum asynchronous render time per document. Defaults to 30 seconds. */
  renderTimeoutMs?: number;
}

async function prerenderDocument(
  content: React.ReactNode,
  options: RenderDocumentHtmlOptions | undefined,
): Promise<string> {
  const timeoutMs = options?.renderTimeoutMs ?? 30_000;
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2_147_483_647) {
    throw new RangeError('renderTimeoutMs must be a positive integer no greater than 2147483647');
  }
  options?.signal?.throwIfAborted();
  const controller = new AbortController();
  const signal = options?.signal
    ? AbortSignal.any([options.signal, controller.signal])
    : controller.signal;
  const timer = setTimeout(() => {
    controller.abort(new Error(`Static rendering exceeded ${timeoutMs} ms for ${options?.currentPath ?? '/'}`));
  }, timeoutMs);
  const rejectIncompleteRender = (cause: unknown) => {
    if (!signal.aborted) {
      controller.abort(new Error(`Static rendering failed for ${options?.currentPath ?? '/'}`, { cause }));
    }
  };
  try {
    const { prelude, postponed } = await prerenderToNodeStream(content, {
      signal,
      // Static pages are buffered in full. React's streaming-size heuristic
      // otherwise outlines complete large boundaries behind browser-only scripts.
      progressiveChunkSize: Number.MAX_SAFE_INTEGER,
      onError: rejectIncompleteRender,
      onBrowserBailout: rejectIncompleteRender,
    });
    const html = await text(prelude);
    signal.throwIfAborted();
    if (postponed !== null) throw new Error('Static rendering returned an incomplete document');
    return html;
  } catch (error) {
    signal.throwIfAborted();
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

export async function renderDocumentHtml(ast: LumenDocumentAst, options?: RenderDocumentHtmlOptions): Promise<string> {
  return buildHtmlPage(await renderDocumentShell(ast, options));
}

/** SSG can choose client resources from the completed layout before assembling the page. */
export async function renderDocumentShell(
  ast: LumenDocumentAst, options?: RenderDocumentHtmlOptions & { codeStyles?: CodeStyles; fallbackTitle?: string },
): Promise<HtmlPageOptions> {
  options?.signal?.throwIfAborted();
  const theme = options?.theme ?? 'dark';
  const locale = options?.locale ?? 'en';
  const currentPath = options?.currentPath ?? '/';
  const roles = options?.roles ?? ['anonymous'];

  const { allowed: docAllowed, ast: effectiveAst } = projectDocumentAccess(
    ast,
    createDocumentAccessPredicate(roles, options?.accessFilter)
  );
  const declared = effectiveAst.frontmatter.title;
  const title = declared?.trim() ? declared : (docAllowed && options?.fallbackTitle) || 'Documentation';
  // Fill a blank authored heading only on the projected copy. Leave a
  // document without a declared heading in control of its own structure.
  if (declared !== undefined && !declared.trim()) effectiveAst.frontmatter.title = title;

  const cache = createCache({ key: 'css' });
  // Enable Emotion's SSR cache before rendering; extraction happens once in buildHtmlPage.
  createEmotionServer(cache);
  const article = docAllowed
    ? renderDocumentContent(effectiveAst, {
      macros: options?.macros, islands: options?.islands, codeStyles: options?.codeStyles,
      compactCodeLines: options?.compactCodeLines,
    })
    : React.createElement('article', { className: 'lumen-doc' }, React.createElement('h1', null, 'Restricted'));

  const shell = React.createElement(
    CacheProvider,
    { value: cache },
    React.createElement(Global, { styles: {
      ':is(.lumen-code-block,.lumen-doc pre,.lumen-doc table,.lumen-file-tree,.lumen-diagram-content,.lumen-api-explorer-list-container)':
        mixins.scrollbarStyles(undefined, {
          thumbColor: 'color-mix(in srgb,var(--lumen-muted) 55%,transparent)',
          hoverThumbColor: 'var(--lumen-muted)',
        }),
    } }),
    React.createElement(ClassNames, {
      children: ({ css, cx }) =>
        React.createElement(
          LumenShell,
          { theme, locale, currentPath, islands: options?.islands, disablePrismProvider: Boolean(options?.renderLayout) },
          (options?.renderLayout ?? ((content) => content))(
            React.createElement('div', {
              className: cx(
                'lumen-doc-container',
                css`
                  display: block;
                  width: 100%;
                  color: inherit;
                `
              ),
            }, article)
          )
        ),
    })
  );

  // Give React a real document boundary. In fragment mode React places
  // resource hints, links and metadata before the shell, inside our body.
  // A synchronous script inside the body waits for pending stylesheets. Browsers
  // can paint an empty shell at that point. Collect only Prism's initializer,
  // never scripts discovered by scanning user-authored HTML. A suspended render
  // can visit the same initializer more than once.
  const initializers: React.ReactElement[] = [];
  const collect = (script: React.ReactElement) => { initializers.push(script); };
  let sidebarScript: React.ComponentType<{ nonce?: string }> | undefined;
  const registerSidebar = (script: React.ComponentType<{ nonce?: string }>) => { sidebarScript = script; };
  const content = options?.themeScope ? React.createElement(options.themeScope, null, shell) : shell;
  const documentHtml = await prerenderDocument(React.createElement('html', null,
    React.createElement('head'),
    React.createElement('body', null, React.createElement(PrismThemeScriptContext.Provider, { value: collect },
      React.createElement(DocSidebarScriptContext.Provider, { value: registerSidebar }, content))),
  ), options);
  const scripts = new Set(initializers.map(script => renderToStaticMarkup(script)));
  if (scripts.size > 1) throw new Error('Conflicting PrismThemeScript settings in one document');
  // One early document initializer per page with a Prism rail. Never block
  // the body parser on pending styles or infer executable markup from HTML.
  const themeInit = scripts.values().next().value;
  const nonce = (initializers[0]?.props as { nonce?: string } | undefined)?.nonce;
  const prepaint = sidebarScript
    ? (themeInit ?? '') + renderToStaticMarkup(React.createElement(sidebarScript, { nonce }))
    : themeInit;
  const start = documentHtml.indexOf('<head>');
  const separator = '</head><body>';
  const boundary = documentHtml.indexOf(separator);
  const end = documentHtml.lastIndexOf('</body>');
  if (start < 0 || boundary <= start || end < boundary + separator.length)
    throw new Error('Unexpected static document structure');
  const head = documentHtml.slice(start + '<head>'.length, boundary);
  const renderedShellHtml = documentHtml.slice(boundary + separator.length, end);

  // A standalone document may use the shell's default path without being a homepage.
  const path = options?.currentPath;
  const home = effectiveAst.frontmatter?.['layout'] === 'home'
    || path === '/' || path === `/${locale}` || path === `/${locale}/`;
  const ogType = effectiveAst.frontmatter?.['ogType'];

  return {
    title,
    siteTitle: options?.siteTitle,
    titleTemplate: effectiveAst.frontmatter?.titleTemplate === false ? undefined : options?.titleTemplate,
    currentPath,
    ogType: ogType === 'website' || ogType === 'article' ? ogType : home ? 'website' : 'article',
    description: effectiveAst.frontmatter?.description ? String(effectiveAst.frontmatter.description) : undefined,
    lang: locale,
    theme,
    contentHtml: renderedShellHtml,
    themeScript: prepaint,
    baseUrl: options?.baseUrl,
    extraHead: [...(options?.extraHead ?? []), ...(head ? [head] : [])],
    writeStyle: options?.writeStyle,
    bodyScripts: options?.bodyScripts,
    shellWrapped: true,
    emotionCache: cache,
  };
}
