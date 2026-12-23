import type { CorpusGraph } from '../corpus/graph.js';
import type { CorpusProjectionOptions } from '../corpus/projection.js';
import type { LumenConfig } from '../config/schema.js';
import { renderCorpusMarkdown, type CorpusMarkdown } from './corpus-markdown.js';

export function generateLlmsFullTxt(
  corpus: CorpusGraph,
  config: LumenConfig,
  options?: CorpusProjectionOptions
): string {
  return llmsFullFromMarkdown(renderCorpusMarkdown(corpus, config, options));
}

export function llmsFullFromMarkdown({ corpus, sections }: CorpusMarkdown): string {
  const documentSections: string[] = [];
  for (const id of corpus.getTopologicalOrder()) {
    const doc = corpus.getDocument(id);
    if (!doc) continue;
    const section = (sections.get(id) ?? `# ${doc.title || id}`).trim();
    if (section) documentSections.push(section);
  }
  const body = documentSections.join('\n\n---\n\n');
  return `# Complete Knowledge Graph Corpus\n\n${body}`.trim();
}
