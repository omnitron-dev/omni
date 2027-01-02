/** Canonicalize for identity only. Published paths use the site's configured spelling. */
export function localeKey(locale: string): string {
  if (typeof locale === 'string' && locale.length <= 255 && /^[A-Za-z0-9-]+$/.test(locale)) {
    try {
      return Intl.getCanonicalLocales(locale)[0]!;
    } catch {
      // Reject both invalid language tags and unsafe filename segments below.
    }
  }
  throw new Error('Invalid llmsFull locale. Expected a language tag safe for a single path segment.');
}

export function llmsLocales(locales: readonly string[], defaultLocale: string): Map<string, string> {
  const names = new Map<string, string>();
  for (const name of locales) {
    const key = localeKey(name);
    if (names.has(key)) throw new Error(`Duplicate llmsFull locale: ${name}`);
    names.set(key, name);
  }
  if (!names.has(localeKey(defaultLocale))) throw new Error('llmsFull defaultLocale must be in locales');
  return names;
}
