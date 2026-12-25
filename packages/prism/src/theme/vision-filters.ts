import type { VisionMode } from '../accessibility/vision-mode.js';

export function getVisionModeStyles(attributeName = 'data-vision'): Record<string, { filter: string }> {
  const modes: Array<Exclude<VisionMode, 'normal'>> = ['protanopia', 'deuteranopia', 'tritanopia', 'achromatopsia'];

  return Object.fromEntries(
    modes.map((mode) => [`html[${attributeName}="${mode}"]:not([data-showcase])`, { filter: `url("#${mode}-filter")` }])
  ) as Record<string, { filter: string }>;
}
