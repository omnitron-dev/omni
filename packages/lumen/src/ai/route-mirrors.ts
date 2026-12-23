import type { CorpusGraph } from '../corpus/graph.js';
import type { CorpusProjectionOptions } from '../corpus/projection.js';
import type { LumenConfig } from '../config/schema.js';
import { corpusDocumentRoute, markdownMirrorPath } from '../corpus/routes.js';
import { renderCorpusMarkdown, type CorpusMarkdown } from './corpus-markdown.js';

export function generateRouteMirrors(
  corpus: CorpusGraph,
  config?: LumenConfig,
  options?: CorpusProjectionOptions
): Map<string, string> {
  return mirrorsFromMarkdown(renderCorpusMarkdown(corpus, config, options));
}

export function mirrorsFromMarkdown({ corpus, sections }: CorpusMarkdown): Map<string, string> {
  const mirrors = new Map<string, string>();
  for (const doc of corpus.getAllDocuments()) {
    const cleanMd = sections.get(doc.id) ?? `# ${doc.title}\n\n${doc.path}`;
    const route = corpusDocumentRoute(doc);
    for (const key of [route, markdownMirrorPath(route)]) {
      if (mirrors.has(key)) throw new Error(`Duplicate Markdown mirror: ${key}`);
      mirrors.set(key, cleanMd);
    }
  }
  return mirrors;
}
