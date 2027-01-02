import { publishGeneration, type StaticFile } from './publish-generation.js';
import React from 'react';
import { createPrismSsrThemeScope } from '@omnitron-dev/prism/core';
import { pLimit } from '@omnitron-dev/common';
import { resolveExampleSources } from '../corpus/examples.js';
import { adjacentClientStyle, buildClientAssets } from './client-build.js';
import { hydrateStyles } from './hydrate-styles.js';
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { setImmediate as nextEventLoopTurn } from 'node:timers/promises';
import type { LumenNode } from '@omnitron-dev/lumen-ast';
import { BASE_LUMEN_THEME_CSS } from './emotion-extractor.js';
import { FILE_TREE_CSS } from './file-tree-styles.js';
import { prepareHtmlPage, escapeHtml } from './assemble-html.js';
import { CodeStyles } from './code-styles.js';
import { renderDocumentShell, type RenderDocumentHtmlOptions } from './render-html.js';
import { llmsTxtFromProjection } from '../ai/llms-txt.js';
import { renderProjectedMarkdown } from '../ai/corpus-markdown.js';
import { llmsFullFilesFromMarkdown } from '../ai/llms-full.js';
import { mirrorsFromMarkdown } from '../ai/route-mirrors.js';
import { canonicalRoutePath, corpusDocumentRoute, markdownMirrorPath, normalizeBaseUrl } from '../corpus/routes.js';
import { buildSearchAssets } from '../search/index-builder.js';
import { generateAssetManifest } from '../manifest/generator.js';
import { computeContentHash, computeSriHash } from '../manifest/hashing.js';
import { projectCorpus, type CorpusProjectionOptions } from '../corpus/projection.js';
import type { CorpusGraph } from '../corpus/graph.js';
import type { CorpusDocument } from '../corpus/types.js';
import type { LumenConfig } from '../config/schema.js';
import type { AssetManifest } from '../manifest/types.js';

export interface SsgBuildOptions extends CorpusProjectionOptions, Pick<RenderDocumentHtmlOptions, 'signal' | 'renderTimeoutMs'> {
  rootDir?: string;
  clientAssets?: Map<string, string | Uint8Array>;
  clientScripts?: string[];
  clientStyles?: string[];
  /** Resources emitted by the trusted SSR compiler, published with the same generation. */
  serverAssets?: Map<string, string | Uint8Array>;
  serverStyles?: string[];
  outDir?: string;
  writeToDisk?: boolean;
  previousManifest?: AssetManifest | null;
  carryPreviousBuildForward?: boolean;
}

export interface SsgBuildResult {
  pagesCount: number;
  pages: Map<string, string>;
  mirrors: Map<string, string>;
  llmsTxt: string;
  llmsFullTxt: string;
  manifest: AssetManifest;
  assets: Map<string, string | Uint8Array>;
  outDir?: string;
  writtenFiles?: string[];
}

function htmlOutputPath(route: string, trailingSlash?: boolean): string {
  if (route === '/') return 'index.html';
  const path = route.replace(/^\/+/, '');
  return path.endsWith('.html') ? path : `${path}${trailingSlash ? '/index.html' : '.html'}`;
}

/** Match both SSR emitters and explicitly opted-in examples, skipping inert markup. */
function hasCopyTarget(shell: string): boolean {
  if (!shell.includes('data-lumen-copy') && !shell.includes('data-code=')) return false;
  const tags = /<!--[\s\S]*?-->|<(script|style|title|template|textarea|noscript)\b[^>]*>[\s\S]*?<\/\1\s*>|<span data-lumen-copy-slot=""|<pre\s(?:[^"'>]|"[^"]*"|'[^']*')*>/gi;
  for (const [tag] of shell.matchAll(tags)) {
    if (tag.startsWith('<span ')) return true;
    if (!tag.startsWith('<pre ')) continue;
    if (/\sdata-lumen-copy=(?:"false"|'false'|false\b)/.test(tag)) continue;
    if (/\sdata-lumen-copy(?=[\s=>])/.test(tag) ||
        (tag.startsWith('<pre class="lumen-code-block ') && /\sdata-code="[^"]/.test(tag))) return true;
  }
  return false;
}

function createClientStylesheet(): string {
  return [
    BASE_LUMEN_THEME_CSS,
    FILE_TREE_CSS,
    // Prose owns its typography. Islands and example frames own their component
    // styles, including server-rendered content before any client hydration.
    '@scope (.lumen-doc) to (.lumen-portal-island,[data-lumen-island],[data-widget],[data-example]){',
    'h1,h2,h3,h4{color:var(--lumen-fg);line-height:1.3;margin-top:1.75em;margin-bottom:0.6em;}',
    'a{color:var(--lumen-accent);text-decoration:none;}',
    'a:hover{text-decoration:underline;}',
    'pre,code{font-family:var(--lumen-font-mono);background:var(--lumen-code-bg);border-radius:6px;}',
    'pre{font-size:var(--lumen-code-font-size);padding:1rem;overflow-x:auto;border:1px solid var(--lumen-border);}',
    '}',
    // CodeBlock is also used outside prose, for example in a ComponentExample.
    '.lumen-code-block{font-family:var(--lumen-font-mono);font-size:var(--lumen-code-font-size);background:var(--lumen-code-bg);border-radius:6px;padding:1rem;overflow-x:auto;border:1px solid var(--lumen-border);}',
    '.lumen-code-block code{font-family:inherit;font-size:inherit;background:transparent;}',
    '.lumen-math-block,.lumen-admonition{border:1px solid var(--lumen-border);background:var(--lumen-surface);border-radius:8px;padding:1rem 1.25rem;margin:1.25rem 0;}',
    '.lumen-portal-island{display:block;position:relative;}',
  ].join('\n');
}

export async function buildStaticSite(
  corpus: CorpusGraph,
  config: LumenConfig,
  options?: SsgBuildOptions
): Promise<SsgBuildResult> {
  options?.signal?.throwIfAborted();
  const renderConcurrency = config.renderConcurrency ?? 4;
  if (!Number.isSafeInteger(renderConcurrency) || renderConcurrency < 1) {
    throw new RangeError('renderConcurrency must be a positive safe integer');
  }
  const limitRender = pLimit(renderConcurrency);
  const themeScope = config.cacheSsrThemes ? createPrismSsrThemeScope() : undefined;
  const audience: CorpusProjectionOptions = {
    roles: options?.roles ?? ['anonymous'],
    accessFilter: options?.accessFilter,
  };
  const projectedCorpus = projectCorpus(corpus, audience);
  resolveExampleSources(projectedCorpus, config, options?.rootDir ?? process.cwd());
  const documents = projectedCorpus.getAllDocuments();

  const hasIslands = (nodes: LumenNode[]): boolean =>
    nodes.some((node) => node.type === 'jsxWidget' || node.type === 'diagram' || node.type === 'tabs' ||
      (Array.isArray(node.children) && hasIslands(node.children)));
  const islandPages = new Set(documents.filter(doc => hasIslands(doc.ast?.children ?? [])));
  const needsClient = Boolean(config.clientEntry) || islandPages.size > 0;
  const siteWideClient = Boolean(config.clientEntry || options?.clientScripts || (config.theme.layout && islandPages.size > 0));
  const pages = new Map<string, string>();
  const assets = new Map<string, string | Uint8Array>(options?.serverAssets);
  // SSR and client builds can emit the same sheet under different names.
  // Keep both positions in the cascade (including first @layer declarations)
  // but use Vite's client URL so later dynamic imports find the existing link.
  const sharedStyleUrls = new Map<string, string>();
  const addClientAssets = (files: Map<string, string | Uint8Array>, styles: readonly string[]) => {
    for (const [name, content] of files) {
      const existing = assets.get(name);
      if (existing === undefined) assets.set(name, content);
      else if (!options?.serverAssets?.has(name) || !Buffer.from(existing).equals(Buffer.from(content))) {
        throw new Error(`Conflicting server and client asset: ${name}`);
      }
    }
    if (!options?.serverStyles?.length || !styles.length) return;
    const byContent = new Map<string, string>();
    for (const name of styles) {
      const content = files.get(name);
      if (content !== undefined && /^assets\/[\w.-]+\.css$/.test(name))
        byContent.set(computeContentHash(content, 0), name);
    }
    for (const name of options.serverStyles) {
      const content = options.serverAssets?.get(name);
      // Limit sharing to emitted siblings. Relative imports and font URLs
      // would resolve differently if the stylesheet moved to another directory.
      if (content === undefined || !/^assets\/server\.[\w-]+\.css$/.test(name)) continue;
      const match = byContent.get(computeContentHash(content, 0));
      if (match && match !== name && Buffer.from(content).equals(Buffer.from(files.get(match)!)))
        sharedStyleUrls.set(name, match);
    }
  };
  // Only a site-wide entry can join the render-blocking sheet. A server
  // stylesheet or a custom link between the two is a cascade boundary.
  const adjacent = Boolean(config.singleClientStylesheet && config.externalSsrStyles && config.clientEntry &&
    !options?.clientAssets && !options?.serverStyles?.length &&
    !config.stylesheets?.length && !options?.clientStyles?.length);
  // A layout can introduce copy controls even when the entire corpus is prose.
  // Concurrent first users must share one build, including any build failure.
  let bundle: ReturnType<typeof buildClientAssets> | undefined;
  const loadClient = () => {
    bundle ??= buildClientAssets(options?.rootDir ?? process.cwd(), config, adjacent).then(result => {
      addClientAssets(result.assets, result.styles);
      return result;
    });
    return bundle;
  };
  if (options?.clientAssets) addClientAssets(options.clientAssets, options.clientStyles ?? []);
  const client = !options?.clientAssets && needsClient
    ? await loadClient()
    : { scripts: options?.clientScripts, styles: [], preloads: [] };
  options?.signal?.throwIfAborted();

  const rootStyle = adjacent ? adjacentClientStyle(client.styles, assets) : undefined;
  const sharedStyle = rootStyle && !options?.serverAssets?.has(rootStyle.path) ? rootStyle : undefined;
  const currentAssets: AssetManifest = {};
  const normalizedBase = normalizeBaseUrl(config.baseUrl);
  const assetUrl = (path: string) =>
    /^(https?:)?\/\//.test(path) ? path : `${normalizedBase}${path.replace(/^\/+/, '')}`;

  const clientAssetUrl = 'sourceAssets' in client ? (source: URL) => {
    const path = client.sourceAssets.get(source.href);
    return path === undefined ? undefined : assetUrl(path);
  } : undefined;

  if (config.publicDir) {
    const publicDir = resolve(options?.rootDir ?? process.cwd(), config.publicDir);
    if (!existsSync(publicDir)) throw new Error(`Public asset directory does not exist: ${publicDir}`);
    const root = realpathSync(publicDir);
    const walk = (directory: string) => {
      for (const entry of readdirSync(directory, { withFileTypes: true })) {
        const source = join(directory, entry.name);
        const real = realpathSync(source);
        if (real !== root && !real.startsWith(root + sep)) throw new Error(`Public asset escapes its root: ${source}`);
        if (entry.isSymbolicLink()) throw new Error(`Public assets must not contain symlinks: ${source}`);
        if (entry.isDirectory()) walk(source);
        else if (entry.isFile()) {
          const target = relative(root, source).replace(/\\/g, '/');
          if (assets.has(target)) throw new Error(`Duplicate public asset: ${target}`);
          assets.set(target, readFileSync(source));
        }
      }
    };
    walk(root);
  }

  // An already built entry cannot take an extra dependency. A preceding
  // module runs before the consumer's imports without rewriting its bytes.
  if (config.externalSsrStyles && options?.clientAssets && client.scripts?.length) {
    const path = `assets/lumen-emotion.${computeContentHash(hydrateStyles, 20)}.js`;
    if (assets.has(path) && assets.get(path) !== hydrateStyles) throw new Error(`Conflicting style client: ${path}`);
    assets.set(path, hydrateStyles);
    client.scripts = [path, ...client.scripts];
  }

  // The same resolved links are used by HTML and Markdown mirrors. Source-relative
  // .pdx/.md links must never leak into public navigation after route customisation.
  for (const doc of documents) {
    // The access projection created fresh nodes for this build. Resolve only
    // links on that private tree, leaving the caller's source AST untouched.
    const rewrite = (nodes: LumenNode[]) => {
      for (const node of nodes) {
        if (Array.isArray(node.children)) rewrite(node.children);
        if (node.type !== 'link' || typeof node.url !== 'string' || node.url.startsWith('#')) continue;
        const resolved = projectedCorpus.resolveLink(doc.id, node.url);
        const target = resolved.targetDocId ? projectedCorpus.getDocument(resolved.targetDocId) : undefined;
        if (!target) continue;
        const route = corpusDocumentRoute(target);
        const hash = node.url.includes('#') ? node.url.slice(node.url.indexOf('#')) : '';
        const originalPath = node.url.split('#', 1)[0];
        const publicPath =
          originalPath === markdownMirrorPath(route) ? originalPath : canonicalRoutePath(route, config.trailingSlash);
        node.url = `${normalizedBase}${publicPath.replace(/^\/+/, '')}${hash}`;
      }
    };
    if (doc.ast) rewrite(doc.ast.children);
  }

  const codeStyles = config.externalSsrStyles ? new CodeStyles() : undefined;
  const writeStyle = config.externalSsrStyles ? (css: string) => {
    const name = `assets/lumen-ssr.${computeContentHash(css, 20)}.css`;
    const existing = assets.get(name);
    if (existing !== undefined && existing !== css) throw new Error(`Conflicting stylesheet: ${name}`);
    if (existing === undefined) assets.set(name, css);
    return assetUrl(name);
  } : undefined;

  // Acquire a slot before starting a page's renderer and deadline.
  const renderController = new AbortController();
  const renderSignal = options?.signal
    ? AbortSignal.any([options.signal, renderController.signal])
    : renderController.signal;
  const renderPage = async (doc: CorpusDocument) => {
    const route = corpusDocumentRoute(doc);
    const canonicalRoute = canonicalRoutePath(route, config.trailingSlash);
    const titleOptions = {
      siteTitle: config.title,
      titleTemplate: doc.frontmatter?.['titleTemplate'] === false ? undefined : config.titleTemplate,
      currentPath: route,
    };
    const name = doc.frontmatter?.['title'];
    const fallbackTitle = typeof name === 'string' && name.trim() ? name : doc.title?.trim() ? doc.title : doc.id;
    if (!doc.ast) {
      const page = prepareHtmlPage({ ...titleOptions, title: fallbackTitle, lang: doc.locale ?? config.defaultLocale,
        contentHtml: `<h1>${escapeHtml(fallbackTitle)}</h1>`, shellWrapped: true });
      return { route, ...page };
    }

    const shell = await renderDocumentShell(doc.ast, {
      theme: config.theme?.defaultMode ?? 'dark',
      macros: config.katexMacros,
      locale: doc.locale ?? config.defaultLocale,
      baseUrl: config.baseUrl,
      ...titleOptions,
      fallbackTitle,
      signal: renderSignal,
      renderTimeoutMs: options?.renderTimeoutMs,
      writeStyle,
      codeStyles,
      compactCodeLines: config.compactCodeLines,
      themeScope,
      islands: config.islands,
      renderLayout: config.theme.layout
        ? (children) => React.createElement(config.theme.layout!, { children, document: doc, documents, config, clientAssetUrl })
        : undefined,
      ...audience,
    });
    const active = siteWideClient || islandPages.has(doc) || hasCopyTarget(shell.contentHtml);
    const pageClient = active && !needsClient && !options?.clientAssets && !options?.clientScripts
      ? await loadClient() : client;
    renderSignal.throwIfAborted();
    const scripts = active ? pageClient.scripts ?? [] : [];
    const styles = new Set([...(options?.serverStyles ?? []), ...(config.stylesheets ?? []),
      ...(options?.clientStyles ?? []), ...(sharedStyle ? [] : pageClient.styles)]);
    const page = prepareHtmlPage({
      ...shell,
      extraHead: [
        ...[...styles].map(path => {
          const shared = sharedStyleUrls.get(path);
          const url = assetUrl(shared && styles.has(shared) ? shared : path);
          return `<link rel="stylesheet" href="${escapeHtml(url)}" />`;
        }),
        ...(scripts.length ? pageClient.preloads.map(
          path => `<link rel="modulepreload" href="${escapeHtml(assetUrl(path))}" />`
        ) : []),
        ...(config.url
          ? [`<link rel="canonical" href="${escapeHtml(config.url.replace(/\/$/, '') + assetUrl(canonicalRoute))}" />`]
          : []),
        ...(shell.extraHead ?? []),
      ],
      bodyScripts: scripts.map(path => `<script type="module" src="${escapeHtml(assetUrl(path))}"></script>`),
    });

    return { route, head: page.head + '\n    ', tail: page.tail };
  };
  const renderPromises = documents.map(doc => limitRender(async () => {
    renderSignal.throwIfAborted();
    try {
      const page = await renderPage(doc);
      // Let pending module reads and sibling deadlines run before this slot starts another page.
      await nextEventLoopTurn();
      return page;
    } catch (error) {
      renderController.abort(error);
      throw error;
    }
  }));

  const rendered = await Promise.all(renderPromises).catch(async error => {
    await Promise.allSettled(renderPromises);
    throw error;
  });
  renderSignal.throwIfAborted();
  // Token rules join the existing render-blocking stylesheet. No JS, second
  // request, or substitution in a site's own HTML is required.
  const tokens = codeStyles?.css();
  // Keep the original until after public asset collision checks. All URLs
  // stay relative to assets/ and hashes cover precisely the published bytes.
  if (sharedStyle) assets.delete(sharedStyle.path);
  const stylesCss = [createClientStylesheet(), tokens, sharedStyle?.css].filter(Boolean).join('\n');
  const stylesHash = computeContentHash(stylesCss);
  const stylesRelPath = `assets/lumen-styles.${stylesHash}.css`;
  if (assets.has(stylesRelPath) && assets.get(stylesRelPath) !== stylesCss)
    throw new Error(`Conflicting stylesheet: ${stylesRelPath}`);
  assets.set(stylesRelPath, stylesCss);
  currentAssets['lumen-styles.css'] = {
    path: stylesRelPath,
    sri: computeSriHash(stylesCss),
    sizeBytes: Buffer.byteLength(stylesCss),
    hash: stylesHash,
  };
  const stylesheetLinkTag = `<link rel="stylesheet" href="${escapeHtml(normalizedBase + stylesRelPath)}" />`;
  for (const { route, head, tail } of rendered) {
    if (pages.has(route)) throw new Error(`Duplicate output route: ${route}`);
    const html = head + stylesheetLinkTag + tail;
    pages.set(route, html);
    currentAssets[`routes${route}.html`] = {
      path: htmlOutputPath(route, config.trailingSlash),
      sri: computeSriHash(html),
      sizeBytes: Buffer.byteLength(html, 'utf8'),
      hash: computeContentHash(html),
    };
  }

  // 3. Generate AI Agent endpoints strictly from projected public corpus
  const llmsTxt = llmsTxtFromProjection(projectedCorpus, config);
  const markdown = renderProjectedMarkdown(projectedCorpus, config);
  const { root: llmsFullTxt, parts } = llmsFullFilesFromMarkdown(markdown, config);
  const mirrors = mirrorsFromMarkdown(markdown);

  for (const [path, content] of [['llms.txt', llmsTxt], ['llms-full.txt', llmsFullTxt]] as const) {
    currentAssets[path] = config.llmsFull?.mode === 'split'
      ? { path, hash: computeContentHash(content), sri: computeSriHash(content), sizeBytes: Buffer.byteLength(content) }
      : path;
  }

  // 4. Generate Pagefind search index shards + portable ESM runtime strictly from projected public corpus
  const searchResult = await buildSearchAssets(projectedCorpus, config, audience);
  Object.assign(currentAssets, searchResult.manifestEntries);
  for (const [relPath, fileContent] of Object.entries(searchResult.files)) {
    assets.set(relPath, fileContent);
  }

  // /part.txt can alias a page even when HTML lives at part.txt.html. Check
  // files and their parents before inserting any generated assets into the map.
  const endpoints = new Set(['llms.txt', 'llms-full.txt', ...parts.keys()]);
  const directories = new Set<string>();
  if (parts.size) directories.add('llms-full');
  for (const path of parts.keys()) directories.add(path.slice(0, path.lastIndexOf('/')));
  const checkEndpoint = (name: string, route = false) => {
    const path = name.replace(/^\/+/, '');
    if (!path.startsWith('llms')) return;
    if (endpoints.has(path) || (!route && directories.has(path))) throw new Error(`Output collision: ${path}`);
    for (let end = path.indexOf('/'); end !== -1; end = path.indexOf('/', end + 1)) {
      const parent = path.slice(0, end);
      if (endpoints.has(parent)) throw new Error(`Output collision: ${parent}`);
    }
  };
  for (const path of assets.keys()) checkEndpoint(path);
  for (const path of mirrors.keys()) {
    if (path.endsWith('.md')) checkEndpoint(path);
  }
  for (const route of pages.keys()) checkEndpoint(route.includes('%') ? decodeURIComponent(route) : route, true);
  for (const [path, content] of parts) assets.set(path, content);

  // A generation inventories exactly the bytes it emits, never previous routes.
  for (const [path, content] of assets) {
    currentAssets[path] = {
      path,
      hash: computeContentHash(content),
      sri: computeSriHash(content),
      sizeBytes: Buffer.byteLength(content),
    };
  }
  for (const [path, content] of mirrors) {
    if (path.endsWith('.md'))
      currentAssets[path] = {
        path: path.replace(/^\//, ''),
        hash: computeContentHash(content),
        sri: computeSriHash(content),
        sizeBytes: Buffer.byteLength(content),
      };
  }
  const manifest = generateAssetManifest(currentAssets);
  assets.set('asset-manifest.json', JSON.stringify(manifest, null, 2));

  // 6. Optional disk materialization
  let resolvedOutDir: string | undefined;
  let writtenFiles: string[] | undefined;

  if (options?.writeToDisk) {
    options.signal?.throwIfAborted();
    resolvedOutDir = resolve(options.outDir ?? config.outDir ?? 'dist');

    const files = new Map<string, StaticFile>();
    const writeSafeDiskFile = (path: string, content: StaticFile) => {
      const key = path.replace(/^\/+/, '');
      if (files.has(key)) throw new Error(`Output collision: ${key}`);
      files.set(key, content);
    };

    for (const [route, html] of pages.entries()) {
      writeSafeDiskFile(htmlOutputPath(route, config.trailingSlash), html);
    }

    writeSafeDiskFile('llms.txt', llmsTxt);
    writeSafeDiskFile('llms-full.txt', llmsFullTxt);

    for (const [mirrorKey, mdContent] of mirrors.entries()) {
      if (mirrorKey.endsWith('.md')) {
        writeSafeDiskFile(mirrorKey, mdContent);
      }
    }

    for (const [assetPath, assetContent] of assets.entries()) {
      writeSafeDiskFile(assetPath, assetContent);
    }

    writtenFiles = await publishGeneration(resolvedOutDir, files, renderSignal);
  }

  return {
    pagesCount: pages.size,
    pages,
    mirrors,
    llmsTxt,
    llmsFullTxt,
    manifest,
    assets,
    ...(resolvedOutDir ? { outDir: resolvedOutDir } : {}),
    ...(writtenFiles ? { writtenFiles } : {}),
  };
}
