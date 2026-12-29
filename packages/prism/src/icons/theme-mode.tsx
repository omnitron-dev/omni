import { forwardRef } from 'react';
import SvgIcon, { type SvgIconProps } from '@mui/material/SvgIcon';
import PaletteTwoTone from '@mui/icons-material/PaletteTwoTone';
import type { ThemeMode } from '../types/theme.js';
import { createPrismIcon } from './context.js';

/** Stable launcher for the theme chooser, independent of the selected or resolved mode. */
export const ThemePickerIcon = createPrismIcon('themePicker', PaletteTwoTone);

const Light = createPrismIcon('themeLight', forwardRef<SVGSVGElement, SvgIconProps>(function LightGlyph(props, ref) {
  return <SvgIcon {...props} ref={ref} viewBox="0 0 24 24">
    <path opacity="0.4" d="M17 12C17 14.7614 14.7614 17 12 17C9.23858 17 7 14.7614 7 12C7 9.23858 9.23858 7 12 7C14.7614 7 17 9.23858 17 12Z" fill="currentColor" />
    <path fill="none" d="M17 12C17 14.7614 14.7614 17 12 17C9.23858 17 7 14.7614 7 12C7 9.23858 9.23858 7 12 7C14.7614 7 17 9.23858 17 12Z" stroke="currentColor" strokeWidth="1.5" />
    <path fill="none" d="M12 2V3.5M12 20.5V22M19.0708 19.0713L18.0101 18.0106M5.98926 5.98926L4.9286 4.9286M22 12H20.5M3.5 12H2M19.0713 4.92871L18.0106 5.98937M5.98975 18.0107L4.92909 19.0714" stroke="currentColor" strokeLinecap="round" strokeWidth="1.5" />
  </SvgIcon>;
}));

const Dark = createPrismIcon('themeDark', forwardRef<SVGSVGElement, SvgIconProps>(function DarkGlyph(props, ref) {
  return <SvgIcon {...props} ref={ref} viewBox="0 0 24 24">
    <path opacity="0.4" d="M21.5 14.0784C20.3003 14.7189 18.9301 15.0821 17.4751 15.0821C12.7491 15.0821 8.91792 11.2509 8.91792 6.52485C8.91792 5.06986 9.28105 3.69968 9.92163 2.5C5.66765 3.49698 2.5 7.31513 2.5 11.8731C2.5 17.1899 6.8101 21.5 12.1269 21.5C16.6849 21.5 20.503 18.3324 21.5 14.0784Z" fill="currentColor" />
    <path fill="none" d="M21.5 14.0784C20.3003 14.7189 18.9301 15.0821 17.4751 15.0821C12.7491 15.0821 8.91792 11.2509 8.91792 6.52485C8.91792 5.06986 9.28105 3.69968 9.92163 2.5C5.66765 3.49698 2.5 7.31513 2.5 11.8731C2.5 17.1899 6.8101 21.5 12.1269 21.5C16.6849 21.5 20.503 18.3324 21.5 14.0784Z" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.5" />
  </SvgIcon>;
}));

const System = createPrismIcon('themeSystem', forwardRef<SVGSVGElement, SvgIconProps>(function SystemGlyph(props, ref) {
  return <SvgIcon {...props} ref={ref} viewBox="0 0 24 24">
    <path opacity="0.4" d="M16 3H8C5.17157 3 3.75736 3 2.87868 3.87868C2 4.75736 2 6.17157 2 9V11C2 13.8284 2 15.2426 2.87868 16.1213C3.75736 17 5.17157 17 8 17H16C18.8284 17 20.2426 17 21.1213 16.1213C22 15.2426 22 13.8284 22 11V9C22 6.17157 22 4.75736 21.1213 3.87868C20.2426 3 18.8284 3 16 3Z" fill="currentColor" />
    <path fill="none" d="M16 3H8C5.17157 3 3.75736 3 2.87868 3.87868C2 4.75736 2 6.17157 2 9V11C2 13.8284 2 15.2426 2.87868 16.1213C3.75736 17 5.17157 17 8 17H16C18.8284 17 20.2426 17 21.1213 16.1213C22 15.2426 22 13.8284 22 11V9C22 6.17157 22 4.75736 21.1213 3.87868C20.2426 3 18.8284 3 16 3Z" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.5" />
    <path fill="none" d="M14 21H16M14 21C13.1716 21 12.5 20.3284 12.5 19.5V17L12 17M14 21H10M10 21H8M10 21C10.8284 21 11.5 20.3284 11.5 19.5V17L12 17M12 17V21" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.5" />
  </SvgIcon>;
}));

const icons = { light: Light, dark: Dark, system: System };

/** The chosen preference, independently of the system's resolved color scheme. */
export const ThemeModeIcon = forwardRef<SVGSVGElement, SvgIconProps & { mode: ThemeMode }>(
  function ThemeModeGlyph({ mode, ...props }, ref) {
    const Icon = icons[mode];
    return <Icon {...props} ref={ref} data-theme-icon={mode} />;
  },
);
