import InitColorSchemeScript from '@mui/material/InitColorSchemeScript';
import { type Theme, useTheme } from '@mui/material/styles';
import { createContext, useContext, type ReactElement } from 'react';
import type { ThemeMode } from '../types/theme.js';

export interface PrismThemeScriptProps {
  /** The same preference key passed to PrismProvider. Values are light, dark or system. */
  modeStorageKey: string;
  defaultMode?: ThemeMode;
  /** Outside PrismProvider, supply the selector used by createPrismTheme. */
  attribute?: string;
  nonce?: string;
}

/** Document renderers can collect the resolved MUI initializer for the head.
 * Supply a separate, idempotent collector for every server render. */
export const PrismThemeScriptContext = createContext<((script: ReactElement) => void) | null>(null);

// A document can be presented before its first stylesheet arrives. Use the
// provider's resolved palette and MUI's existing selector, so a later change
// of mode needs neither another storage read nor a cleanup effect.
function canvasRules(theme: Theme, attribute: string): string {
  if (attribute !== 'class' && !/^data-[a-z][a-z0-9_-]*$/i.test(attribute)) return '';
  return (['light', 'dark'] as const).map(mode => {
    const color = theme.colorSchemes?.[mode]?.palette?.background?.default;
    if (!color) return '';
    const selector = attribute === 'class' ? `.${mode}` : `[${attribute}="${mode}"]`;
    // An unresolved variable has no value until the external CSS loads. Never
    // splice general CSS expressions or arbitrary strings into raw style text.
    const literal = /^(?:#(?:[\da-f]{3}|[\da-f]{6})|(?:rgba?|hsla?|oklch)\([\d.,% /+-]+\))$/i.test(color);
    return `:where(html${selector}){color-scheme:${mode}${literal ? `;background-color:${color}` : ''}}`;
  }).join('');
}

function DocumentTheme({ script, css, nonce }: { script: ReactElement; css: string; nonce?: string }) {
  // A zero-specificity rule outside a layer would still outrank a site's
  // layered CSS. Give the first paint its own lowest-priority layer.
  return <>{script}<style nonce={nonce} data-prism-canvas="">{`@layer{${css}}`}</style></>;
}

/** Outside a static document renderer, place this before visible content. */
export function PrismThemeScript({ modeStorageKey, defaultMode = 'system', attribute, nonce }: PrismThemeScriptProps) {
  const theme = useTheme();
  const collect = useContext(PrismThemeScriptContext);
  const selector = attribute ?? theme.colorSchemeSelector ?? 'data-prism-color-scheme';
  const script = <InitColorSchemeScript attribute={selector} modeStorageKey={modeStorageKey}
    colorSchemeStorageKey={`${modeStorageKey}-scheme`} defaultMode={defaultMode} nonce={nonce} />;
  if (!collect) return script;
  const css = canvasRules(theme, selector);
  collect(css ? <DocumentTheme script={script} css={css} nonce={nonce} /> : script);
  return null;
}
