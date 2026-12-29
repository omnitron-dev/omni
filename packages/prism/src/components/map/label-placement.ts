/** CSS pixels in one coordinate space. Right and bottom edges are exclusive. */
export interface MapLabelRect {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
}

export interface MapLabelCandidate {
  readonly id: string | number;
  /** Resolved text opacity for this frame. Invisible labels neither reserve space nor receive hits. */
  readonly opacity?: number;
  readonly placements: readonly { readonly anchor: string; readonly bounds: MapLabelRect }[];
}

export interface MapLabelPlacement {
  readonly id: string | number;
  readonly anchor: string;
  readonly bounds: MapLabelRect;
}

export interface MapLabelLayout {
  readonly placements: readonly MapLabelPlacement[];
  /** Match feature IDs against the same frame that was drawn, preserving string vs numeric IDs. */
  getPlacement(id: string | number | undefined): MapLabelPlacement | undefined;
  hitTest(x: number, y: number): MapLabelPlacement | undefined;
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

/** Take the first fitting anchor in priority order. Only the first visible candidate for each id participates. */
export function placeMapLabels(
  labels: readonly MapLabelCandidate[],
  viewport: MapLabelRect,
  exclusions: readonly MapLabelRect[] = []
): MapLabelLayout {
  if (!valid(viewport))
    return { placements: Object.freeze([]), getPlacement: () => undefined, hitTest: () => undefined };
  const { left, top, right, bottom } = viewport;
  const controls = exclusions.filter(valid);
  const byId = new Map<string | number, MapLabelPlacement | undefined>();
  const placements: MapLabelPlacement[] = [];
  const grid: MapLabelPlacement[][] = [];
  for (const { id, opacity = 1, placements: choices } of labels) {
    if (!Number.isFinite(opacity) || opacity <= 0) continue;
    if ((typeof id !== 'string' && !Number.isFinite(id)) || byId.has(id)) continue;
    byId.set(id, undefined);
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
      byId.set(id, placement);
      for (const key of cells) (grid[key] ??= []).push(placement);
      break;
    }
  }
  return {
    placements: Object.freeze(placements),
    getPlacement: (id) => (id === undefined ? undefined : byId.get(id)),
    hitTest(x, y) {
      if (!Number.isFinite(x) || !Number.isFinite(y) || x < left || x >= right || y < top || y >= bottom) {
        return undefined;
      }
      const key = cell(y, top, bottom) * side + cell(x, left, right);
      return grid[key]?.find(({ bounds: r }) => x >= r.left && x < r.right && y >= r.top && y < r.bottom);
    },
  };
}

export interface MapLabelOptions {
  /** Minimum gap to all four canvas edges in map CSS pixels. */
  readonly edgePadding?: number;
  /** Extra clearance around measured controls in map CSS pixels. */
  readonly controlPadding?: number;
  /** Extra rectangles already in map coordinates, e.g. for controls outside the map container. */
  readonly exclusions?: readonly MapLabelRect[];
}

/** Measure MapLibre controls and custom overlays once for a projected frame. */
export function placeMapLabelsOnMap(
  labels: readonly MapLabelCandidate[],
  map: { getContainer(): HTMLElement; getCanvas(): HTMLCanvasElement },
  { edgePadding = 0, controlPadding = 0, exclusions = [] }: MapLabelOptions = {}
): MapLabelLayout {
  if (![edgePadding, controlPadding].every((n) => Number.isFinite(n) && n >= 0))
    throw new RangeError('Map label padding must be finite and non-negative');
  const canvas = map.getCanvas();
  const frame = canvas.getBoundingClientRect();
  const { clientWidth: width, clientHeight: height } = canvas;
  const viewport = { left: edgePadding, top: edgePadding, right: width - edgePadding, bottom: height - edgePadding };
  if (!valid(frame) || !valid(viewport)) return placeMapLabels([], viewport);

  // Client rectangles include page offset and CSS scaling. Map.project and
  // event.point use local CSS pixels, independent of the canvas backing store.
  const scaleX = width / frame.width;
  const scaleY = height / frame.height;
  const controls = [...exclusions];
  for (const element of map.getContainer().querySelectorAll('.maplibregl-ctrl, [data-prism-map-control]')) {
    const box = element.getBoundingClientRect();
    if (!valid(box) || element.ownerDocument.defaultView?.getComputedStyle(element).visibility === 'hidden') continue;
    controls.push({
      left: (box.left - frame.left) * scaleX - controlPadding,
      top: (box.top - frame.top) * scaleY - controlPadding,
      right: (box.right - frame.left) * scaleX + controlPadding,
      bottom: (box.bottom - frame.top) * scaleY + controlPadding,
    });
  }
  return placeMapLabels(labels, viewport, controls);
}
