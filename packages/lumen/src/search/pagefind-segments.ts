import { gunzipSync } from 'node:zlib';
import { computeContentHash } from '../manifest/hashing.js';

type PagefindFile = { path: string; content: Uint8Array };

export interface SegmentAsset {
  path: string;
  language: string;
  digest: string;
  index: string;
  content: string;
}

const decoder = new TextDecoder('utf-8', { fatal: true });
const header = 'pagefind_dcd';

// Read only the authorized text that Pagefind actually indexed, including
// its U+200B boundaries. Metadata, HTML and the source corpus are not inputs.
function* fragmentTexts(file: PagefindFile, language: string): Generator<string> {
  const raw = decoder.decode(gunzipSync(file.content));
  if (!raw.startsWith(header)) throw Error('Unknown Pagefind fragment format');
  const value: unknown = JSON.parse(raw.slice(header.length));
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('Invalid Pagefind fragment');
  const group = file.path.startsWith('fragment/' + language + '_group_');
  if (group && !Object.keys(value).every(id => id.startsWith(language + '_'))) {
    throw Error('Mixed Pagefind fragment languages');
  }
  for (const row of group ? Object.values(value) : [value]) {
    if (!row || typeof row.content !== 'string' || typeof row.url !== 'string') {
      throw Error('Missing Pagefind fragment content');
    }
    yield row.content;
  }
}

// Retain an ambiguity marker even if subsequent observations agree. Never
// pick the first or most frequent segmentation in a conflicting corpus.
function record(seen: Map<string, string | null>, key: string, split: string) {
  const previous = seen.get(key);
  if (previous === undefined) seen.set(key, split);
  else if (previous !== split) seen.set(key, null);
}

function collectSpans(text: string, spans: Map<string, string | null>) {
  const words = text.normalize('NFC').split('\u200b');
  const plain = words.join('');
  const boundaries = new Uint8Array(plain.length + 1);
  let position = 0;
  for (const word of words) boundaries[position += word.length] = 1;

  for (const match of plain.matchAll(/[\p{Unified_Ideograph}\u3041-\u309f\u30a0-\u30ff]+/gu)) {
    const span = match[0];
    const parts: string[] = [];
    let start = 0;
    // Offsets use UTF-16, like Intl.Segmenter. Split only at actual markers,
    // never between the halves of a supplementary code point.
    for (let i = 1; i < span.length; i++) {
      if (boundaries[match.index + i]) {
        parts.push(span.slice(start, i));
        start = i;
      }
    }
    parts.push(span.slice(start));
    record(spans, span, parts.join('|'));
  }
}

/** Emit just the differences between consecutive shared token boundaries. */
export function segmentRules(texts: Iterable<string>, language: string): string[] {
  const spans = new Map<string, string | null>();
  for (const text of texts) collectSpans(text, spans);
  const segmenter = new Intl.Segmenter(language, { granularity: 'word' });
  const rules = new Map<string, string | null>();
  // An unchanged token inside a longer span is also evidence against
  // splitting that token in every context. Observations can arrive in any order.
  const unchanged = new Set<string>();
  for (const [span, observed] of spans) {
    if (observed === null) {
      rules.set(span, null);
      continue;
    }
    const source = Array.from(segmenter.segment(span), word => word.segment);
    const target = observed.split('|');
    let i = 0, j = 0;
    while (i < source.length) {
      const left = i, right = j;
      let a = source[i++]!.length, b = target[j++]!.length;
      while (a !== b) {
        if (a < b) a += source[i++]!.length;
        else b += target[j++]!.length;
      }
      if (left + 1 === i && right + 1 === j) {
        unchanged.add(source[left]!);
        continue;
      }
      record(rules, source.slice(left, i).join(''), target.slice(right, j).join('|'));
    }
  }
  // A differing subspan can also be an entire, unchanged token elsewhere.
  // Respect that evidence even though no correction was emitted for it.
  const output: string[] = [];
  for (const [key, split] of rules) {
    if (split !== null && !unchanged.has(key) && (!spans.has(key) || spans.get(key) === split)) output.push(split);
  }
  return output.sort();
}

export function pagefindSegmentAssets(files: readonly PagefindFile[]): SegmentAsset[] {
  const assets: SegmentAsset[] = [];
  const entry = files.find(file => file.path === 'pagefind-entry.json');
  if (!entry || typeof Intl.Segmenter === 'undefined' || !Intl.Segmenter.supportedLocalesOf('ja').length) {
    return assets;
  }
  const index = computeContentHash(entry.content, 0);
  const { languages } = JSON.parse(decoder.decode(entry.content)) as {
    languages: Record<string, { page_count: number }>;
  };
  for (const language of Object.keys(languages).sort()) {
    if (!/^ja(?:-[a-z0-9]+)*$/u.test(language)) continue;
    const texts: string[] = [];
    for (const file of files) {
      if (!file.path.startsWith('fragment/' + language + '_') || !file.path.endsWith('.pf_fragment')) continue;
      for (const text of fragmentTexts(file, language)) texts.push(text);
    }
    if (texts.length !== languages[language]!.page_count) throw Error('Incomplete Pagefind fragment set');
    const rules = segmentRules(texts, language);
    if (!rules.length) continue;
    const content = JSON.stringify({ schema: 1, language, index, rules });
    const digest = computeContentHash(content, 0);
    const path = 'lumen-segments.' + language + '.' + digest.slice(0, 16) + '.json';
    assets.push({ path, language, digest, index, content });
  }
  return assets;
}
