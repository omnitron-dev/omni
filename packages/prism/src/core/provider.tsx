import type { ReactNode } from 'react';
import { PrismProviderRoot, type PrismProviderProps } from './provider-root.js';
import createCache from '@emotion/cache';
import rtlPlugin from 'stylis-plugin-rtl';

export type { PrismProviderProps } from './provider-root.js';

const createRtlCache = () => createCache({ key: 'prism-rtl', stylisPlugins: [rtlPlugin] });

/**
 * PrismProvider - Root provider for Prism design system.
 *
 * Provides theme, settings, and configuration to all child components.
 * An explicit mode belongs to this provider; otherwise mode follows the persisted settings store.
 *
 * @example
 * ```tsx
 * import { PrismProvider } from '@omnitron-dev/prism';
 *
 * function App() {
 *   return (
 *     <PrismProvider
 *       mode="dark"
 *       config={{
 *         theme: { preset: 'luxury' },
 *         features: { darkMode: true, rtl: true },
 *       }}
 *     >
 *       <YourApp />
 *     </PrismProvider>
 *   );
 * }
 * ```
 */
export function PrismProvider(props: PrismProviderProps): ReactNode {
  return <PrismProviderRoot {...props} createRtlCache={createRtlCache} />;
}
