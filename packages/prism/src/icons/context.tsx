'use client';

import { createContext, forwardRef, useContext } from 'react';
import type { SvgIconProps } from '@mui/material/SvgIcon';
import type { PrismIconComponent, PrismIconName } from './catalog.js';

export type IconResolver = (name: PrismIconName) => PrismIconComponent | undefined;
export const IconContext = createContext<IconResolver>(() => undefined);

/** Stable component identity preserves focus and forwards the entire MUI SVG contract. */
export function createPrismIcon(name: PrismIconName, Fallback: PrismIconComponent) {
  const Icon = forwardRef<SVGSVGElement, SvgIconProps>(function PrismIconSlot(props, ref) {
    const resolve = useContext(IconContext);
    const Component = resolve(name) ?? Fallback;
    return <Component {...props} ref={ref} data-prism-icon={name} />;
  });
  Icon.displayName = `PrismIcon(${name})`;
  return Icon;
}
