import type { SxProps, Theme } from '@mui/material/styles';

type Layers = Extract<SxProps<Theme>, readonly unknown[]>;

function isLayers(value: SxProps<Theme>): value is Layers {
  return Array.isArray(value);
}

/** Preserve theme functions and the order of conditional MUI style layers. */
export function mergeSx(...parts: (SxProps<Theme> | undefined)[]): Layers {
  const layers: Layers[number][] = [];
  for (const part of parts) {
    if (part === undefined) continue;
    if (isLayers(part)) layers.push(...part);
    else layers.push(part);
  }
  return layers;
}
