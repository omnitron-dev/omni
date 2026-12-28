import type { ReactNode } from 'react';
import { PrismProviderRoot, type PrismProviderProps } from './provider-root.js';

export type { PrismProviderProps } from './provider-root.js';
export { PrismContext, usePrismContext } from './context.js';
export { createPrismSsrThemeScope } from './ssr-theme-scope.js';
export { PrismThemeScript, PrismThemeScriptContext } from './theme-script.js';
export type { PrismThemeScriptProps } from './theme-script.js';
export type { PrismThemeOverrides, PrismThemeOverrideContext } from '../theme/create-theme.js';

/** Fixed LTR for applications without a direction switch. Saved RTL preferences remain intact. */
export function PrismProvider(props: PrismProviderProps): ReactNode {
  return <PrismProviderRoot {...props} createRtlCache={undefined} />;
}
