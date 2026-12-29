/** CSS pixels in one coordinate space. Right and bottom edges are exclusive. */
export interface MapLabelRect {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
}

export interface MapLabelCandidate {
  readonly id: string | number;
  readonly placements: readonly { readonly anchor: string; readonly bounds: MapLabelRect }[];
}

export interface MapLabelPlacement {
  readonly id: string | number;
  readonly anchor: string;
  readonly bounds: MapLabelRect;
}

function valid(rect: MapLabelRect) {
  return (
    Number.isFinite(rect?.left) &&
    Number.isFinite(rect.right) &&
    Number.isFinite(rect.top) &&
    Number.isFinite(rect.bottom) &&
    rect.left < rect.right &&
    rect.top < rect.bottom
  );
}

function overlaps(a: MapLabelRect, b: MapLabelRect) {
  return a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
}

// A bounded, sparse grid. Even an enormous viewport cannot create a loop over pixel coordinates.
// Include the cell at the far edge and let exact rectangle tests decide touching edges.
const side = 32;
function cell(value: number, start: number, end: number) {
  const span = end - start;
  return Number.isFinite(span) ? Math.min(side - 1, Math.floor(((value - start) / span) * side)) : 0;
}

/** Take the first fitting anchor in priority order. Only the first candidate for each id participates. */
export function placeMapLabels(
  labels: readonly MapLabelCandidate[],
  viewport: MapLabelRect,
  exclusions: readonly MapLabelRect[] = []
): {
  placements: readonly MapLabelPlacement[];
  hitTest(x: number, y: number): MapLabelPlacement | undefined;
} {
  if (!valid(viewport)) return { placements: Object.freeze([]), hitTest: () => undefined };
  const { left, top, right, bottom } = viewport;
  const controls = exclusions.filter(valid);
  const seen = new Set<string | number>();
  const placements: MapLabelPlacement[] = [];
  const grid: MapLabelPlacement[][] = [];
  for (const { id, placements: choices } of labels) {
    if ((typeof id !== 'string' && !Number.isFinite(id)) || seen.has(id)) continue;
    seen.add(id);
    choice: for (const { anchor, bounds } of choices) {
      if (!valid(bounds) || typeof anchor !== 'string') continue;
      const { left: x0, top: y0, right: x1, bottom: y1 } = bounds;
      if (x0 < left || y0 < top || x1 > right || y1 > bottom || controls.some((r) => overlaps(r, bounds))) continue;
      const firstX = cell(x0, left, right);
      const lastX = cell(x1, left, right);
      const firstY = cell(y0, top, bottom);
      const lastY = cell(y1, top, bottom);
      const cells: number[] = [];
      for (let y = firstY; y <= lastY; y++) {
        for (let x = firstX; x <= lastX; x++) {
          const key = y * side + x;
          if (grid[key]?.some((p) => overlaps(p.bounds, bounds))) continue choice;
          cells.push(key);
        }
      }
      const snapshot = Object.freeze({ left: x0, top: y0, right: x1, bottom: y1 });
      const placement = Object.freeze({ id, anchor, bounds: snapshot });
      placements.push(placement);
      for (const key of cells) (grid[key] ??= []).push(placement);
      break;
    }
  }
  return {
    placements: Object.freeze(placements),
    hitTest(x, y) {
      if (!Number.isFinite(x) || !Number.isFinite(y) || x < left || x >= right || y < top || y >= bottom) {
        return undefined;
      }
      const key = cell(y, top, bottom) * side + cell(x, left, right);
      return grid[key]?.find(({ bounds: r }) => x >= r.left && x < r.right && y >= r.top && y < r.bottom);
    },
  };
}
