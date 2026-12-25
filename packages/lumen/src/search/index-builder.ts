import * as pagefind from 'pagefind';
import { computeContentHash } from '../manifest/hashing.js';
import { toHtmlSsr, type LumenNode } from '@omnitron-dev/lumen-ast';
import type { CorpusDocument } from '../corpus/types.js';
import type { CorpusGraph } from '../corpus/graph.js';
import { canonicalRoutePath, corpusDocumentRoute } from '../corpus/routes.js';
import { extractAstPlainText, projectCorpus, projectCorpusDocument, type CorpusProjectionOptions } from '../corpus/projection.js';
import type { LumenConfig } from '../config/schema.js';
import { pagefindClients } from './pagefind-clients.js';
import { pagefindSegmentAssets } from './pagefind-segments.js';
import { tokenizeMultilingual } from './tokenizer.js';

// Inline markup must not introduce spaces into a title (especially in CJK).
function headingText(node: LumenNode): string {
  if (node.type === 'rawHtmlPlaceholder') return '';
  if (typeof node.value === 'string') return node.value;
  return node.children?.map(headingText).join('') ?? '';
}

function pageTitles(title: string, nodes: LumenNode[] = []): string[] {
  const labels = new Set<string>();
  if (title.trim()) labels.add(title.trim());
  const visit = (items: LumenNode[]) => {
    for (const node of items) {
      if (node.type === 'heading' && node.depth === 1) {
        const heading = headingText(node).trim();
        if (heading) labels.add(heading);
      } else if (node.children) visit(node.children);
    }
  };
  visit(nodes);
  return [...labels];
}

let activeSearchBuilds = 0;

export interface SearchIndexEntry {
  id?: string;
  path: string;
  url?: string;
  title: string;
  excerpt?: string;
  tokens: string[];
}

export interface SearchIndexResult {
  manifestEntries: Record<string, string>;
  entries: SearchIndexEntry[];
  files: Record<string, string | Uint8Array>;
}

function buildExcerptText(projectedBodyText?: string, fallbackTitle?: string): string {
  if (!projectedBodyText) {
    return fallbackTitle ?? '';
  }
  const stripped = projectedBodyText.replace(/\s+/g, ' ').trim();
  return stripped.slice(0, 240);
}

export async function buildSearchIndex(
  corpus: CorpusGraph,
  config?: LumenConfig,
  options?: CorpusProjectionOptions
): Promise<SearchIndexResult> {
  // Public callers may mutate their graph as soon as this promise yields.
  const documents = projectCorpus(corpus, options).getAllDocuments();
  const entries: SearchIndexEntry[] = [];
  const assets = await pagefindAssets(documents, config, entries);
  return { ...assets, entries };
}

type SearchAssets = Pick<SearchIndexResult, 'files' | 'manifestEntries'>;

/** The static builder owns its snapshot. Enforce the audience policy again
 * one document at a time, without retaining another graph or a token index
 * that isn't part of the published Pagefind files. */
export function buildSearchAssets(
  corpus: CorpusGraph, config: LumenConfig, options: CorpusProjectionOptions,
): Promise<SearchAssets> {
  function* documents() {
    for (const doc of corpus.getAllDocuments()) {
      const projected = projectCorpusDocument(doc, options);
      if (projected) yield projected;
    }
  }
  return pagefindAssets(documents(), config);
}

function searchEntry(doc: CorpusDocument, path: string, url: string, title: string): SearchIndexEntry {
  const parts = [title, doc.path, ...(doc.anchors ?? [])];
  for (const math of doc.mathObjects ?? []) {
    if (math.id) parts.push(math.id);
    if (math.title) parts.push(math.title);
  }
  // Never index rawContent, which may include hidden sections.
  const text = doc.ast?.children ? extractAstPlainText(doc.ast.children) : '';
  parts.push(text);
  return {
    id: doc.id, path, url, title,
    excerpt: buildExcerptText(text, title),
    tokens: [...new Set(tokenizeMultilingual(parts.join(' ')))],
  };
}

async function pagefindAssets(
  documents: Iterable<CorpusDocument>, config?: LumenConfig, entries?: SearchIndexEntry[],
): Promise<SearchAssets> {
  const basePrefix = (config?.baseUrl ?? '/').replace(/\/+$/, '');
  activeSearchBuilds++;
  const created = await pagefind.createIndex({ keepIndexUrl: true }).catch(async (error: unknown) => {
    if (--activeSearchBuilds === 0) await pagefind.close();
    throw error;
  });
  if (created.errors.length || !created.index) {
    if (--activeSearchBuilds === 0) await pagefind.close();
    throw new Error(`Pagefind index creation failed: ${created.errors.join('; ')}`);
  }
  const index = created.index;
  const files: Record<string, string | Uint8Array> = {};
  const manifestEntries: Record<string, string> = {};
  const titles = new Map<string, string[][]>();
  try {
    for (const doc of documents) {
      const path = corpusDocumentRoute(doc);
      const route = canonicalRoutePath(path, config?.trailingSlash);
      const url = basePrefix + route;
      const title = typeof doc.title === 'string' ? doc.title : '';
      entries?.push(searchEntry(doc, path, url, title));
      const body = doc.ast
        ? toHtmlSsr(doc.ast, { macros: config?.katexMacros, codePresentation: 'search' })
        : `<p>${String(doc.title).replace(/[<>&]/g, '')}</p>`;
      // Pagefind chooses its language index from HTML, not corpus metadata.
      // Canonicalization also rejects attributes masquerading as language tags.
      const locale = Intl.getCanonicalLocales(doc.locale ?? config?.defaultLocale ?? 'en')[0];
      if (!locale) throw new Error(`Search document ${doc.path} has no valid locale`);
      const labels = pageTitles(title, doc.ast?.children);
      const rows = titles.get(locale) ?? [];
      if (labels.length) rows.push([url, ...labels]);
      titles.set(locale, rows);
      const result = await index.addHTMLFile({
        // Pagefind prefixes raw fragment paths with its deployment base in the browser.
        url: route,
        content: `<html lang="${locale}"><body data-pagefind-filter="language:${locale}">${body}</body></html>`,
      });
      if (result.errors.length)
        throw new Error(`Pagefind indexing failed for ${doc.path}: ${result.errors.join('; ')}`);
    }
    const result = await index.getFiles();
    if (result.errors.length) throw new Error(`Pagefind output failed: ${result.errors.join('; ')}`);
    // Keep the public Pagefind module and its native shards relocatable. Only a
    // tiny language directory is loaded up front, never another locale's titles.
    const directory: Record<string, string> = {};
    for (const [language, rows] of titles) {
      const content = JSON.stringify(rows);
      const name = `lumen-titles.${language}.${computeContentHash(content, 16)}.json`;
      directory[language] = name;
      const path = 'pagefind/' + name;
      files[path] = content;
      manifestEntries[path] = path;
    }
    const segments = pagefindSegmentAssets(result.files);
    const clients = pagefindClients(result.files, segments);
    for (const asset of segments) {
      const path = 'pagefind/' + asset.path;
      files[path] = asset.content;
      manifestEntries[path] = path;
    }
    for (const file of result.files) {
      const path = `pagefind/${file.path}`;
      files[path] = file.path === 'pagefind.js'
        ? clients.main + `\nexport const lumenTitleIndexes = ${JSON.stringify(directory)};\n`
        : file.path === 'pagefind-worker.js' ? new TextEncoder().encode(clients.worker) : file.content;
      manifestEntries[path] = path;
    }
  } finally {
    await index.deleteIndex();
    if (--activeSearchBuilds === 0) await pagefind.close();
  }

  return {
    manifestEntries,
    files,
  };
}

export async function generateSearchIndex(
  corpus: CorpusGraph,
  config?: LumenConfig,
  options?: CorpusProjectionOptions
): Promise<SearchIndexResult> {
  return buildSearchIndex(corpus, config, options);
}
