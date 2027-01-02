import { toCleanMarkdown, type LumenNode } from '@omnitron-dev/lumen-ast';
import type { LumenConfig } from '../config/schema.js';
import type { CorpusGraph } from '../corpus/graph.js';
import { projectCorpus, type CorpusProjectionOptions } from '../corpus/projection.js';
import { canonicalRoutePath, corpusDocumentRoute, normalizeBaseUrl } from '../corpus/routes.js';
import type { CorpusDocument } from '../corpus/types.js';

function documentLinks(
  document: CorpusDocument, documents: readonly CorpusDocument[], corpus: CorpusGraph, config?: LumenConfig
): LumenNode[] {
  const ids = config?.documentIndex?.({ document, documents });
  if (ids === undefined) return [];
  if (!Array.isArray(ids)) throw new TypeError('documentIndex must return an array of document IDs or undefined');
  if (!ids.length) return [];
  const seen = new Set<string>();
  const base = normalizeBaseUrl(config?.baseUrl);
  const children = ids.map((id): LumenNode => {
    const target = corpus.getDocument(id);
    if (!target || id === document.id || seen.has(id)) {
      throw new Error('documentIndex for ' + document.id + ' requires distinct, visible target documents');
    }
    seen.add(id);
    const route = canonicalRoutePath(corpusDocumentRoute(target), config?.trailingSlash);
    const url = base + route.slice(1);
    return {
      type: 'listItem',
      children: [{ type: 'paragraph', children: [{
        type: 'link', url, children: [{ type: 'text', value: target.title || target.id }],
      }] }],
    };
  });
  return [{ type: 'list', ordered: false, children }];
}

/** Resolve once against the audience projection, before either Markdown output is serialized. */
export function renderCorpusMarkdown(graph: CorpusGraph, config?: LumenConfig, options?: CorpusProjectionOptions) {
  return renderProjectedMarkdown(projectCorpus(graph, options), config);
}

/** The SSG has already filtered this graph and resolved its public URLs and examples. */
export function renderProjectedMarkdown(corpus: CorpusGraph, config?: LumenConfig) {
  const documents = corpus.getAllDocuments();
  const sections = new Map<string, string>();
  for (const document of documents) {
    const links = documentLinks(document, documents, corpus, config);
    const ast = document.ast;
    if (ast) {
      sections.set(document.id, toCleanMarkdown(links.length ? { ...ast, children: [...ast.children, ...links] } : ast,
        { includeFrontmatter: true }));
    } else if (links.length) {
      sections.set(document.id, toCleanMarkdown({
        frontmatter: {}, toc: [], diagnostics: [],
        children: [{ type: 'heading', depth: 1, children: [{ type: 'text', value: document.title || document.id }] }, ...links],
      }));
    }
  }
  return { corpus, sections };
}

export type CorpusMarkdown = ReturnType<typeof renderCorpusMarkdown>;
