'use client';

import { createContext, forwardRef, useContext, useMemo, type ComponentType, type ReactNode } from 'react';
import { isValidElementType } from 'react-is';
import SvgIcon from '@mui/material/SvgIcon';
import type { SvgIconProps } from '@mui/material/SvgIcon';

/** Stroke artwork must not inherit MUI's solid root fill. Paint each tonal layer explicitly. */
export const DuotoneIcon = forwardRef<SVGSVGElement, SvgIconProps>(function DuotoneArtwork({ children, ...props }, ref) {
  return (
    <SvgIcon {...props} ref={ref}>
      <g fill="none">{children}</g>
    </SvgIcon>
  );
});

/** Semantic slots shared by controls, layouts and scientific tools. */
export const prismIconNames = [
  'add',
  'alignCenter',
  'alignJustify',
  'alignLeft',
  'alignRight',
  'arrowDown',
  'arrowLeft',
  'arrowRight',
  'arrowUp',
  'arrowUpRight',
  'bold',
  'bulletList',
  'calendar',
  'check',
  'checkList',
  'checkbox',
  'checkboxChecked',
  'checkboxMixed',
  'chevronDown',
  'chevronLeft',
  'chevronRight',
  'chevronUp',
  'clearMarks',
  'close',
  'codeBlock',
  'copy',
  'download',
  'drag',
  'empty',
  'error',
  'eye',
  'eyeOff',
  'filter',
  'firstPage',
  'fitView',
  'fullscreen',
  'fullscreenExit',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'hardBreak',
  'horizontalRule',
  'image',
  'info',
  'inlineCode',
  'italic',
  'keyboard',
  'lastPage',
  'link',
  'lock',
  'menu',
  'more',
  'orderedList',
  'panelCollapse',
  'panelExpand',
  'paragraph',
  'play',
  'quote',
  'radio',
  'radioChecked',
  'refresh',
  'redo',
  'remove',
  'search',
  'share',
  'star',
  'starEmpty',
  'strike',
  'success',
  'table',
  'themeDark',
  'themeLight',
  'themePicker',
  'themeSystem',
  'underline',
  'undo',
  'unlink',
  'unlock',
  'upload',
  'warning',
  'zoomIn',
  'zoomOut',
] as const;
export type PrismIconName = (typeof prismIconNames)[number];
export type PrismIconComponent = ComponentType<SvgIconProps>;
export type PrismIconSet = Readonly<Partial<Record<PrismIconName, PrismIconComponent>>>;
const slots: ReadonlySet<string> = new Set(prismIconNames);

function readArtwork(icons: PrismIconSet, name: PrismIconName) {
  const icon = icons[name];
  if (icon !== undefined && typeof icon !== 'function' && (typeof icon !== 'object' || !isValidElementType(icon))) {
    throw new TypeError(`Invalid Prism icon component for ${name}`);
  }
  return icon;
}

/** Extract requested overrides from an application profile without reading unrelated artwork.
 * Missing slots in older profiles still inherit the parent artwork or built-in fallback.
 */
export function selectPrismIcons(icons: PrismIconSet, names: readonly PrismIconName[]): PrismIconSet {
  const selected: Partial<Record<PrismIconName, PrismIconComponent>> = {};
  const requested = new Set(names);
  for (const name of requested) {
    if (!slots.has(name)) throw new TypeError(`Unknown Prism icon slot: ${name}`);
  }
  for (const name of requested) {
    if (Object.hasOwn(icons, name)) selected[name] = readArtwork(icons, name);
  }
  return selected;
}

type IconResolver = (name: PrismIconName) => PrismIconComponent | undefined;
const IconContext = createContext<IconResolver>(() => undefined);

/** Application-owned artwork; nested providers override only the supplied slots.
 * React context crosses MUI portals. No DOM rewriting or remote icon requests.
 */
export function PrismIconProvider({ icons, children }: { icons: PrismIconSet; children: ReactNode }) {
  const parent = useContext(IconContext);
  // A spread eagerly evaluates every getter, even for slots absent from the rendered page.
  const value = useMemo<IconResolver>(() => {
    const cache: Partial<Record<PrismIconName, PrismIconComponent>> = {};
    return (name) => {
      if (!Object.hasOwn(icons, name)) return parent(name);
      if (!Object.hasOwn(cache, name)) cache[name] = readArtwork(icons, name);
      return cache[name];
    };
  }, [parent, icons]);
  return <IconContext.Provider value={value}>{children}</IconContext.Provider>;
}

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
