import { describe, expect, it } from 'vitest';
import { placeMapLabels, placeMapLabelsOnMap, type MapLabelRect } from './label-placement.js';

const rect = (left: number, top: number, right: number, bottom: number) => ({ left, top, right, bottom });
const label = (id: string | number, ...bounds: MapLabelRect[]) => ({
  id,
  placements: bounds.map((box, i) => ({ anchor: 'anchor-' + i, bounds: box })),
});
const viewport = rect(0, 0, 320, 568);

describe('placeMapLabels', () => {
  it('tries anchors in order and keeps accepted labels ahead of later candidates', () => {
    const a = rect(20, 20, 100, 40);
    const b = rect(100, 20, 150, 40);
    const result = placeMapLabels(
      [
        label('a', rect(-1, 10, 50, 30), rect(5, 5, 40, 25), a, rect(200, 0, 250, 20)),
        label('b', rect(99.9, 27, 120, 45), b),
        label('hidden', rect(145, 10, 180, 35), rect(290, 500, 321, 520)),
      ],
      viewport,
      [rect(-10, -10, 20, 20)]
    );
    expect(result.placements).toEqual([
      { id: 'a', anchor: 'anchor-2', bounds: a },
      { id: 'b', anchor: 'anchor-1', bounds: b },
    ]);
    expect(result.hitTest(20, 20)).toBe(result.placements[0]);
    expect(result.hitTest(100, 20)).toBe(result.placements[1]);
    for (const [x, y] of [
      [7, 7],
      [100, 40],
      [150, 30],
      [165, 20],
      [222, 10],
      [310, 505],
      [NaN, 25],
      [25, Infinity],
    ]) {
      expect(result.hitTest(x, y)).toBeUndefined();
    }
  });

  it('distinguishes numeric and string ids, reserves the first occurrence and snapshots the inputs', () => {
    const frame = rect(-12.5, -20, 0, 0);
    const a = rect(-12.5, -20, -1, 0);
    const b = rect(-1, -20, 0, 0);
    const labels = [label(1, a), label(1, b), label(2), label(2, b), label('1', b)];
    const result = placeMapLabels(labels, frame);
    labels[0]!.id = 7;
    labels[0]!.placements[0]!.anchor = 'changed';
    frame.left = a.left = 10;
    expect(result.placements.map((p) => p.id)).toEqual([1, '1']);
    expect(result.hitTest(-12.5, -20)).toEqual({ id: 1, anchor: 'anchor-0', bounds: rect(-12.5, -20, -1, 0) });
    expect(result.hitTest(-1, -1)?.id).toBe('1');
    expect(result.hitTest(0, -1)).toBeUndefined();
  });

  it('filters invisible symbols before collisions and uses one frame for rendering, queries and hits', () => {
    const box = rect(10, 10, 90, 30);
    const first = { ...label(1, box), opacity: 0 };
    const candidates = [
      first,
      { ...label('hidden', box), opacity: NaN },
      { ...label('1', box), opacity: 0.2 },
      label('covered', box),
    ];
    const frame = placeMapLabels(candidates, viewport);
    expect(frame.placements.map((p) => p.id)).toEqual(['1']);
    expect([1, 'hidden', '1', 'covered', undefined].filter((id) => frame.getPlacement(id))).toEqual(['1']);
    expect(frame.getPlacement('1')).toBe(frame.hitTest(12, 15));
    first.opacity = 1;
    const next = placeMapLabels(candidates, viewport);
    expect(next.hitTest(12, 15)?.id).toBe(1);
    expect(next.getPlacement('1')).toBeUndefined();
    expect(frame.getPlacement(1)).toBeUndefined();
  });

  it('leaves all cells free when the last cell rejects an anchor', () => {
    const result = placeMapLabels(
      [label(1, rect(319, 567, 320, 568)), label(2, viewport), label(3, rect(0, 0, 70, 30))],
      viewport
    );
    expect(result.placements.map((p) => p.id)).toEqual([1, 3]);
    expect(result.hitTest(0, 0)?.id).toBe(3);
    expect(result.hitTest(150, 200)).toBeUndefined();
  });

  it('rejects invalid geometry without blocking a valid alternative', () => {
    const invalid = [rect(0, 0, 0, 2), rect(1, 2, 3, 1), rect(NaN, 1, 10, 10), rect(0, 0, Infinity, 10)];
    for (const frame of invalid) {
      const empty = placeMapLabels([label(1, viewport)], frame);
      expect(empty.placements).toHaveLength(0);
      expect(empty.hitTest(1, 1)).toBeUndefined();
    }
    const result = placeMapLabels([label(NaN, viewport), label(1, ...invalid, viewport)], viewport, invalid);
    expect(result.placements).toEqual([{ id: 1, anchor: 'anchor-4', bounds: viewport }]);
    expect(result.hitTest(319.5, 567.5)?.id).toBe(1);
  });

  it('bounds the grid even when the finite endpoints span more than Number.MAX_VALUE', () => {
    const n = Number.MAX_VALUE;
    const frame = rect(-n, -n, n, n);
    const result = placeMapLabels([label('origin', viewport), label('large', frame, rect(-n, -n, 0, n))], frame);
    expect(result.hitTest(-1, 0)?.id).toBe('large');
    expect(result.hitTest(0, 0)?.id).toBe('origin');
    expect(result.hitTest(n / 2, n / 2)).toBeUndefined();
  });

  it('selects and indexes thousands of adjacent labels without admitting overlapping copies', () => {
    const labels = Array.from({ length: 4096 }, (_, i) => {
      const x = i % 64;
      const y = Math.floor(i / 64);
      return label(i, rect(x, y, x + 1, y + 1));
    });
    const copies = labels.map((candidate) => ({ ...candidate, id: String(candidate.id) }));
    const { placements, hitTest } = placeMapLabels([...labels, ...copies], rect(0, 0, 64, 64));
    expect(placements).toHaveLength(labels.length);
    expect(labels.every(({ id }, i) => hitTest(i % 64, Math.floor(i / 64))?.id === id)).toBe(true);
  });
});

describe('placeMapLabelsOnMap', () => {
  function surface() {
    const container = document.createElement('div');
    const canvas = document.createElement('canvas');
    container.append(canvas);
    // A high-DPI canvas offset from the window and scaled independently on each axis.
    canvas.width = 780;
    canvas.height = 960;
    Object.defineProperties(canvas, { clientWidth: { value: 390 }, clientHeight: { value: 480 } });
    canvas.getBoundingClientRect = () => new DOMRect(20, 50, 780, 720);
    const addControl = (box: DOMRect) => {
      const element = document.createElement('div');
      container.append(element);
      element.getBoundingClientRect = () => box;
      return element;
    };
    return { map: { getContainer: () => container, getCanvas: () => canvas }, addControl };
  }

  it('measures controls at 390 CSS pixels and selects an alternative outside controls and edge clearance', () => {
    const { map, addControl } = surface();
    const nav = addControl(new DOMRect(700, 50, 100, 135)); // x = 340..390, y = 0..90
    nav.className = 'maplibregl-ctrl maplibregl-ctrl-group';
    addControl(new DOMRect(40, 710, 200, 45)).setAttribute('data-prism-map-control', '');
    const route = rect(250, 15, 338, 35);
    const candidates = [
      label('station', rect(310, 100, 383, 120), rect(251, 15, 339, 35), route),
      label('blocked', rect(348, 10, 360, 20)),
      label('custom', rect(15, 450, 95, 470)),
      label('overlay', rect(100, 200, 140, 220)),
    ];
    const options = { edgePadding: 8, controlPadding: 2, exclusions: [rect(95, 190, 160, 220)] };
    const result = placeMapLabelsOnMap(candidates, map, options);
    expect(result.placements).toEqual([{ id: 'station', anchor: 'anchor-2', bounds: route }]);
    expect(result.hitTest(300, 20)).toBe(result.getPlacement('station'));
    expect(result.hitTest(350, 19)).toBeUndefined();
    nav.remove();
    const next = placeMapLabelsOnMap(candidates, map, options);
    expect(next.getPlacement('station')?.anchor).toBe('anchor-1');
    expect(next.hitTest(350, 19)?.id).toBe('blocked');
    expect(next.hitTest(350, 20)).toBeUndefined();
    expect(result.getPlacement('blocked')).toBeUndefined();
  });

  it('ignores collapsed controls and produces no stale selections for a collapsed map', () => {
    const { map, addControl } = surface();
    addControl(new DOMRect(50, 80, 0, 0)).className = 'maplibregl-ctrl';
    const labels = [label(0, rect(10, 10, 25, 25))];
    expect(placeMapLabelsOnMap(labels, map, { controlPadding: 10 }).getPlacement(0)?.id).toBe(0);
    expect(placeMapLabelsOnMap(labels, map, { edgePadding: 195 }).placements).toHaveLength(0);
    for (const value of [-1, Infinity, NaN]) {
      expect(() => placeMapLabelsOnMap(labels, map, { controlPadding: value })).toThrow(RangeError);
      expect(() => placeMapLabelsOnMap(labels, map, { edgePadding: value })).toThrow(RangeError);
    }
    map.getCanvas().getBoundingClientRect = () => new DOMRect();
    const empty = placeMapLabelsOnMap(labels, map);
    expect(empty.getPlacement(0)).toBeUndefined();
    expect(empty.hitTest(15, 15)).toBeUndefined();
  });
});
