import { createContext, type ReactNode } from 'react';
import { buildPrismTheme, type CreatePrismThemeOptions } from '../theme/create-theme.js';
import type { PrismTheme } from '../types/theme.js';

type ThemeFactory = typeof buildPrismTheme;
export const ThemeFactoryContext = createContext<ThemeFactory>(buildPrismTheme);

/**
 * One bounded cache per static build. Use only with immutable theme inputs and
 * pure override functions. Each page still gets its own Emotion insertion cache.
 * Dropping the returned component releases its references to compiled themes.
 */
export function createPrismSsrThemeScope() {
  const entries: { options: CreatePrismThemeOptions; filters: Parameters<ThemeFactory>[1]; theme: PrismTheme }[] = [];
  const compile: ThemeFactory = (options, filters) => {
    const keys = Object.keys(options) as (keyof CreatePrismThemeOptions)[];
    const previous = entries.find(entry => filters === entry.filters && keys.length === Object.keys(entry.options).length
      && keys.every(key => Object.hasOwn(entry.options, key) && Object.is(entry.options[key], options[key])));
    if (previous) return previous.theme;
    const theme = buildPrismTheme(options, filters);
    if (entries.length >= 8) entries.shift();
    entries.push({ options, filters, theme });
    return theme;
  };

  return function PrismSsrThemeScope({ children }: { children?: ReactNode }) {
    return <ThemeFactoryContext.Provider value={compile}>{children}</ThemeFactoryContext.Provider>;
  };
}
