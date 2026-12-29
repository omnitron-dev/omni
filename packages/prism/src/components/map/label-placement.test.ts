import { describe, expect, it } from 'vitest';
import { placeMapLabels, type MapLabelRect } from './label-placement.js';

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
