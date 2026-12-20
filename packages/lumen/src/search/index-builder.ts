import * as pagefind from 'pagefind';
import { computeContentHash } from '../manifest/hashing.js';
import { toHtmlSsr, type LumenNode } from '@omnitron-dev/lumen-ast';
import type { CorpusGraph } from '../corpus/graph.js';
import { canonicalRoutePath, corpusDocumentRoute } from '../corpus/routes.js';
import { extractAstPlainText, projectCorpus, type CorpusProjectionOptions } from '../corpus/projection.js';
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
  const projectedCorpus = projectCorpus(corpus, options);
  const docs = projectedCorpus.getAllDocuments();
  const entries: SearchIndexEntry[] = [];

  const basePrefix = (config?.baseUrl ?? '/').replace(/\/+$/, '');

  for (const doc of docs) {
    const textParts: string[] = [];
    if (typeof doc.title === 'string' && doc.title.length > 0) {
      textParts.push(doc.title);
    }
    if (typeof doc.path === 'string' && doc.path.length > 0) {
      textParts.push(doc.path);
    }
    for (const anchor of doc.anchors ?? []) {
      if (anchor) textParts.push(anchor);
    }
    if (doc.mathObjects) {
      for (const m of doc.mathObjects) {
        if (m.id) textParts.push(m.id);
        if (m.title) textParts.push(m.title);
      }
    }

    // Derive body text strictly from projected AST child nodes (never rawContent!)
    const projectedBodyText = doc.ast?.children ? extractAstPlainText(doc.ast.children) : '';
    if (projectedBodyText) {
      textParts.push(projectedBodyText);
    }

    const normalizedPath = corpusDocumentRoute(doc);
    const resolvedUrl = basePrefix + canonicalRoutePath(normalizedPath, config?.trailingSlash);
    const safeTitle = typeof doc.title === 'string' ? doc.title : '';

    const tokens = tokenizeMultilingual(textParts.join(' '));
    entries.push({
      id: doc.id,
      path: normalizedPath,
      url: resolvedUrl,
      title: safeTitle,
      excerpt: buildExcerptText(projectedBodyText, safeTitle),
      tokens: Array.from(new Set(tokens)),
    });
  }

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
    for (const [i, doc] of docs.entries()) {
      const body = doc.ast ? toHtmlSsr(doc.ast, { macros: config?.katexMacros }) : `<p>${String(doc.title).replace(/[<>&]/g, '')}</p>`;
      // Pagefind chooses its language index from HTML, not corpus metadata.
      // Canonicalization also rejects attributes masquerading as language tags.
      const locale = Intl.getCanonicalLocales(doc.locale ?? config?.defaultLocale ?? 'en')[0];
      if (!locale) throw new Error(`Search document ${doc.path} has no valid locale`);
      const entry = entries[i]!;
      const labels = pageTitles(entry.title, doc.ast?.children);
      const rows = titles.get(locale) ?? [];
      if (labels.length) rows.push([entry.url!, ...labels]);
      titles.set(locale, rows);
      const result = await index.addHTMLFile({
        // Pagefind prefixes raw fragment paths with its deployment base in the browser.
        url: canonicalRoutePath(entries[i]!.path, config?.trailingSlash),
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
    entries,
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
