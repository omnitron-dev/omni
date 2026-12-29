import { gfm } from 'micromark-extension-gfm';

/** GFM registers email attempts on every ASCII letter, digit and several
 * punctuation marks. On prose this repeatedly scans and backtracks. Remove
 * only impossible literal matches from a fresh table. Keep the mdast
 * transforms for autolinks that appear after character references decode. */
export function documentGfm(source: string): ReturnType<typeof gfm> {
  const syntax = gfm();
  const text = syntax.text;
  // For short fragments rebuilding the dispatch table costs more than it saves.
  if (!text || source.length < 1024 || source.includes('@')) return syntax;
  const protocol = source.includes(':');
  const www = /www\./i.test(source);
  for (const [code, rules] of Object.entries(text)) {
    if (!Array.isArray(rules)) continue;
    const remaining = rules.filter(({ name }) => name !== 'emailAutolink' &&
      (protocol || name !== 'protocolAutolink') && (www || name !== 'wwwAutolink'));
    if (remaining.length) text[code] = remaining;
    else delete text[code];
  }
  return syntax;
}
