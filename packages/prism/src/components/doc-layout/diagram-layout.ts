import { useEffect, useState, type CSSProperties } from 'react';

const svgNumber = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;

/** Shared by inline SVGs and isolated SVG images inside a horizontal scrollport. */
export function diagramMediaStyle(viewBox: string | null, fit = false): CSSProperties | undefined {
  const fields = viewBox?.trim().split(/\s*,\s*|\s+/);
  if (fields?.length !== 4 || !fields.every((field) => svgNumber.test(field))) return undefined;
  const coordinates = fields.map(Number);
  const [, , width, height] = coordinates;
  if (!coordinates.every(Number.isFinite) || width <= 0 || height <= 0) return undefined;

  // Keep 16px labels at least 12px tall unless the reader requests a full overview.
  // Block auto margins collapse on overflow, keeping the start edge reachable.
  return {
    display: 'block',
    marginInline: 'auto',
    width: fit ? `min(100%, ${width}px)` : `clamp(${width * 0.75}px, 100%, ${width}px)`,
    minWidth: 0,
    maxWidth: 'none',
    height: 'auto',
    minHeight: 0,
    maxHeight: 'none',
    aspectRatio: `${width} / ${height}`,
  };
}

function familyName(family: string) {
  return family.trim().replace(/^(['"])(.*)\1$/, '$2').toLowerCase();
}

/** Re-measure inline diagrams only when a font used for their labels arrives. */
export function useDiagramFontRevision(fontFamily: string): number {
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    const fonts = document.fonts;
    if (!fonts) return undefined;
    const families = new Set(fontFamily.match(/"[^"]*"|'[^']*'|[^,'"]+/g)?.map(familyName).filter(Boolean));
    const refresh = (event: FontFaceSetLoadEvent) => {
      if (event.fontfaces.some((face) => families.has(familyName(face.family)))) {
        setRevision((previous) => previous + 1);
      }
    };
    fonts.addEventListener('loadingdone', refresh);
    return () => fonts.removeEventListener('loadingdone', refresh);
  }, [fontFamily]);
  return revision;
}
