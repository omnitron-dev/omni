import type { CorpusGraph } from '../corpus/graph.js';
import type { CorpusProjectionOptions } from '../corpus/projection.js';
import { LumenLlmsFullConfigSchema, type LumenConfig } from '../config/schema.js';
import { renderCorpusMarkdown, type CorpusMarkdown } from './corpus-markdown.js';
import { llmsLocales, localeKey } from './llms-locales.js';
import { llmsBase } from './llms-txt.js';

const heading = '# Complete Knowledge Graph Corpus';
const prefix = heading + '\n\n';
const separator = '\n\n---\n\n';
const prefixBytes = Buffer.byteLength(prefix);
const separatorBytes = Buffer.byteLength(separator);

export interface LlmsFullFiles {
  /** Contents of llms-full.txt. In split mode this is a Markdown index. */
  root: string;
  /** UTF-8 text keyed by output-relative path, in configured locale and reading order. */
  parts: Map<string, string>;
}

export function generateLlmsFullFiles(
  corpus: CorpusGraph,
  config: LumenConfig,
  options?: CorpusProjectionOptions
): LlmsFullFiles {
  return llmsFullFilesFromMarkdown(renderCorpusMarkdown(corpus, config, options), config);
}

/** Explicitly request one complete string, regardless of the SSG output mode. */
export function generateLlmsFullTxt(
  corpus: CorpusGraph,
  config: LumenConfig,
  options?: CorpusProjectionOptions
): string {
  return llmsFullFromMarkdown(renderCorpusMarkdown(corpus, config, options));
}

function* orderedSections({ corpus, sections }: CorpusMarkdown) {
  for (const id of corpus.getTopologicalOrder()) {
    const doc = corpus.getDocument(id);
    if (!doc) continue;
    const section = (sections.get(id) ?? `# ${doc.title || id}`).trim();
    if (section) yield { doc, section };
  }
}

function serialize(sections: string[]): string {
  return sections.length ? prefix + sections.join(separator) : heading;
}

function llmsFullFromMarkdown(markdown: CorpusMarkdown): string {
  return serialize(Array.from(orderedSections(markdown), entry => entry.section));
}

// Titles appear as text, even when an author used Markdown punctuation or HTML.
function label(title: string): string {
  return title.replace(/\s+/g, ' ').trim().replace(/[\\`*_{}[\]<>~&]/g, '\\$&');
}

interface Language {
  locale: string;
  count: number;
  sections: string[];
  bytes: number;
  first: string;
  last: string;
  parts: { path: string; content: string; link: string }[];
}

export function llmsFullFilesFromMarkdown(markdown: CorpusMarkdown, config: LumenConfig): LlmsFullFiles {
  const parts = new Map<string, string>();
  const mode = config.llmsFull === undefined ? undefined : LumenLlmsFullConfigSchema.parse(config.llmsFull);
  if (mode?.mode !== 'split') return { root: llmsFullFromMarkdown(markdown), parts };

  const { maxBytes } = mode;
  const base = llmsBase(config);
  const languages = new Map<string, Language>();
  for (const [key, locale] of llmsLocales(config.locales, config.defaultLocale)) {
    languages.set(key, { locale, count: 0, sections: [], bytes: prefixBytes, first: '', last: '', parts: [] });
  }

  function close(language: Language) {
    if (!language.sections.length) return;
    const number = String(language.parts.length + 1).padStart(4, '0');
    const path = `llms-full/${language.locale}/${number}.txt`;
    const range = language.sections.length === 1 ? label(language.first) : `${label(language.first)} – ${label(language.last)}`;
    const link = `- [Part ${number}](${base}${path}) (${language.bytes} bytes) — ${range}`;
    language.parts.push({ path, content: serialize(language.sections), link });
    language.sections = [];
    language.bytes = prefixBytes;
  }

  for (const { doc, section } of orderedSections(markdown)) {
    const key = localeKey(doc.locale ?? config.defaultLocale);
    const language = languages.get(key);
    if (!language) throw new Error(`Unsupported llmsFull locale ${key} for document ${doc.id}`);
    const bytes = Buffer.byteLength(section);
    if (prefixBytes + bytes > maxBytes) {
      throw new RangeError(`llmsFull document ${doc.id} (${language.locale}) requires at least ${prefixBytes + bytes} UTF-8 bytes including its heading (maxBytes: ${maxBytes})`);
    }
    if (language.sections.length && language.bytes + separatorBytes + bytes > maxBytes) close(language);
    if (!language.sections.length) language.first = doc.title || doc.id;
    else language.bytes += separatorBytes;
    language.last = doc.title || doc.id;
    language.sections.push(section);
    language.bytes += bytes;
    language.count++;
  }

  const lines = ['# Full text index by language and part'];
  for (const language of languages.values()) {
    if (!language.count) continue;
    close(language);
    lines.push('', `## ${language.locale} (${language.count} ${language.count === 1 ? 'document' : 'documents'})`, '');
    for (const { path, content, link } of language.parts) {
      parts.set(path, content);
      lines.push(link);
    }
  }
  const root = lines.join('\n');
  const bytes = Buffer.byteLength(root);
  if (bytes > maxBytes) throw new RangeError(`llms-full.txt index requires ${bytes} UTF-8 bytes (maxBytes: ${maxBytes})`);
  return { root, parts };
}
