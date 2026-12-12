import { toCleanMarkdown } from '@omnitron-dev/lumen-ast';
import type { CorpusGraph } from '../corpus/graph.js';
import { projectCorpus, type CorpusProjectionOptions } from '../corpus/projection.js';
import type { LumenConfig } from '../config/schema.js';
import { corpusDocumentRoute, markdownMirrorPath } from '../corpus/routes.js';

export function generateRouteMirrors(
  corpus: CorpusGraph,
  _config?: LumenConfig,
  options?: CorpusProjectionOptions
): Map<string, string> {
  const mirrors = new Map<string, string>();
  const projectedCorpus = projectCorpus(corpus, options);
  const docs = projectedCorpus.getAllDocuments();

  for (const doc of docs) {
    const cleanMd = doc.ast
      ? toCleanMarkdown(doc.ast, {
          includeFrontmatter: true,
        })
      : `# ${doc.title}\n\n${doc.path}`;

    const route = corpusDocumentRoute(doc);
    for (const key of [route, markdownMirrorPath(route)]) {
      if (mirrors.has(key)) throw new Error(`Duplicate Markdown mirror: ${key}`);
      mirrors.set(key, cleanMd);
    }
  }

  return mirrors;
}
