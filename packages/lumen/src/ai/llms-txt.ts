import type { CorpusGraph } from '../corpus/graph.js';
import { corpusDocumentRoute, markdownMirrorPath } from '../corpus/routes.js';
import { extractFirstParagraphSummary, projectCorpus, type CorpusProjectionOptions } from '../corpus/projection.js';
import type { LumenConfig } from '../config/schema.js';

export function generateLlmsTxt(corpus: CorpusGraph, config: LumenConfig, options?: CorpusProjectionOptions): string {
  return llmsTxtFromProjection(projectCorpus(corpus, options), config);
}

export function llmsBase(config: LumenConfig): string {
  const url = (config.url ?? 'http://localhost:3000').replace(/\/+$/, '');
  let baseUrl = config.baseUrl ?? '/';
  if (!baseUrl.startsWith('/')) baseUrl = `/${baseUrl}`;
  if (!baseUrl.endsWith('/')) baseUrl = `${baseUrl}/`;
  return url + baseUrl;
}

export function llmsTxtFromProjection(projectedCorpus: CorpusGraph, config: LumenConfig): string {
  const title = config.title || 'Lumen Documentation';
  const tagline =
    config.tagline || 'High performance documentation system for modern scientific and engineering projects.';

  const base = llmsBase(config);
  const lines = [`# ${title}`, '', `> ${tagline}`, ''];
  if (config.llmsFull?.mode === 'split') lines.push(`[Full text by language and part](${base}llms-full.txt)`, '');
  lines.push('## Documentation Index');
  const docs = projectedCorpus.getAllDocuments();

  if (docs.length === 0) {
    lines.push('- No documents currently registered.');
  } else {
    for (const doc of docs) {
      const mirror = markdownMirrorPath(corpusDocumentRoute(doc)).slice(1);

      let summary = typeof doc.frontmatter?.['description'] === 'string' ? doc.frontmatter['description'] : undefined;
      if (!summary && doc.ast?.children) {
        summary = extractFirstParagraphSummary(doc.ast.children);
      }
      if (!summary) {
        summary = doc.title || 'Documentation module';
      }

      const cleanSummary = summary.replace(/[\r\n]+/g, ' ').trim();
      lines.push(`- [${doc.title || doc.id}](${base}${mirror}): ${cleanSummary}`);
    }
  }

  return lines.join('\n').trim();
}
