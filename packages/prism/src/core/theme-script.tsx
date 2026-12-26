import InitColorSchemeScript from '@mui/material/InitColorSchemeScript';
import { useTheme } from '@mui/material/styles';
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

/** Outside a static document renderer, place this before visible content. */
export function PrismThemeScript({ modeStorageKey, defaultMode = 'system', attribute, nonce }: PrismThemeScriptProps) {
  const theme = useTheme();
  const collect = useContext(PrismThemeScriptContext);
  const script = <InitColorSchemeScript attribute={attribute ?? theme.colorSchemeSelector ?? 'data-prism-color-scheme'} modeStorageKey={modeStorageKey}
    colorSchemeStorageKey={`${modeStorageKey}-scheme`} defaultMode={defaultMode} nonce={nonce} />;
  if (!collect) return script;
  collect(script);
  return null;
}
