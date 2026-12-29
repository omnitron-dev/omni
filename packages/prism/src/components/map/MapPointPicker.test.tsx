import { StrictMode, type ReactNode, type Ref } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { MapPointPicker, type MapPointPickerValue } from './MapPointPicker.js';

type Point = MapPointPickerValue;
type Pixel = { x: number; y: number };
type Sample = { point: Pixel; lngLat: Point; originalEvent?: { target: HTMLElement } };

// A horizontal section of the globe. All pixels beyond x=100 unproject
// to the same finite horizon point; the engine has no feature layers.
const events = new Map<string, (sample: Sample) => void>();
const engine = {
  getProjection: () => ({ type: 'globe' }),
  project: ({ lng, lat }: Point) => ({ x: lng, y: lat }),
  isPointOnSurface: undefined as undefined | ((pixel: number[]) => boolean),
  on(name: string, callback: (sample: Sample) => void) {
    expect(events.has(name)).toBe(false);
    events.set(name, callback);
    return { unsubscribe: () => events.delete(name) };
  },
};
const selected = { lng: 25, lat: 2 };
const pin = {
  getElement: () => screen.getByRole('img'),
  getLngLat: () => selected,
  setLngLat: vi.fn(),
};
const mapRef = { getMap: () => engine };
let click: (sample: Sample & { target: typeof engine }) => void;
let load: () => void;
let dragEnd: (event: { target: typeof pin; lngLat: Point }) => void;

vi.mock('./Map.js', async () => {
  const { useImperativeHandle } = await import('react');
  return {
    Map(props: { ref: Ref<typeof mapRef>; onClick: typeof click; onLoad: typeof load; children: ReactNode }) {
      useImperativeHandle(props.ref, () => mapRef, []);
      click = props.onClick;
      load = props.onLoad;
      return props.children;
    },
  };
});
vi.mock('react-map-gl/maplibre', async () => {
  const { useImperativeHandle } = await import('react');
  return {
    Marker(props: { ref: Ref<typeof pin>; onDragEnd: typeof dragEnd; children: ReactNode }) {
      useImperativeHandle(props.ref, () => pin, []);
      dragEnd = props.onDragEnd;
      return props.children;
    },
  };
});

function sample(x: number) {
  return { target: engine, point: { x, y: 2 }, lngLat: { lng: Math.min(x, 100), lat: 2 } };
}

afterEach(() => {
  cleanup();
  expect(events.size).toBe(0);
  vi.restoreAllMocks();
  engine.isPointOnSurface = undefined;
  pin.setLngLat.mockClear();
});

it('rejects the sky without selecting a horizon or clearing the input, while allowing ocean and centre', () => {
  const change = vi.fn(),
    clear = vi.fn();
  render(<MapPointPicker value={selected} onChange={change} onClear={clear} />);
  click(sample(120));
  click(sample(100.1));
  click(sample(NaN));
  click({ ...sample(50), lngLat: { lng: 50, lat: Infinity } });
  expect(change).not.toHaveBeenCalled();
  expect(clear).not.toHaveBeenCalled();
  expect(screen.getByText('2.00000, 25.00000')).toBeVisible();
  click({ ...sample(99.75), point: { x: 99.751, y: 2 } });
  expect(change).toHaveBeenCalledExactlyOnceWith({ lng: 99.75, lat: 2 });
  act(() => load());
  fireEvent.click(screen.getByRole('button', { name: 'Select map centre' }));
  expect(change).toHaveBeenLastCalledWith(selected);
});

it('respects a surface predicate when supplied, even within the projected tolerance', () => {
  const change = vi.fn();
  engine.isPointOnSurface = vi.fn(([x]) => x <= 100);
  const project = vi.spyOn(engine, 'project');
  render(<MapPointPicker value={null} onChange={change} />);
  click(sample(100.1));
  click(sample(100));
  expect(engine.isPointOnSurface).toHaveBeenCalledWith([100.1, 2]);
  expect(project).not.toHaveBeenCalled();
  expect(change).toHaveBeenCalledExactlyOnceWith({ lng: 100, lat: 2 });
});

it.each(['mouse', 'touch'])('rejects a %s drag beyond the globe and keeps the original grab offset', (kind) => {
  const change = vi.fn();
  const view = render(
    <StrictMode>
      <MapPointPicker value={selected} onChange={change} />
    </StrictMode>
  );
  const drag = (x: number, released = x) => {
    // Grab four pixels left of the marker centre, so the intended
    // anchor can be outside even while the pointer is over the globe.
    events.get(kind === 'mouse' ? 'mousedown' : 'touchstart')!({
      ...sample(21),
      originalEvent: { target: pin.getElement() },
    });
    events.get(kind + 'move')!(sample(x));
    events.get(kind === 'mouse' ? 'mouseup' : 'touchend')!(sample(released));
    // MapLibre emits no screen point here.
    dragEnd({ target: pin, lngLat: sample(x + 4).lngLat });
  };
  drag(110);
  drag(99);
  drag(96.1);
  drag(70, 115);
  expect(change).not.toHaveBeenCalled();
  expect(pin.setLngLat.mock.calls).toEqual([[selected], [selected], [selected], [selected]]);
  drag(90);
  expect(change).toHaveBeenCalledExactlyOnceWith({ lng: 94, lat: 2 });
  view.unmount();
  expect(events.size).toBe(0);
});

it('ignores a cancelled gesture, read-only clicks and late drag events', () => {
  const change = vi.fn();
  const view = render(<MapPointPicker value={selected} onChange={change} />);
  events.get('touchstart')!({ ...sample(25), originalEvent: { target: pin.getElement() } });
  events.get('touchmove')!(sample(75));
  events.get('touchcancel')!(sample(75));
  events.get('touchend')!(sample(75));
  dragEnd({ target: pin, lngLat: sample(75).lngLat });
  view.rerender(<MapPointPicker value={selected} readOnly onChange={change} />);
  expect(events.size).toBe(0);
  click(sample(45));
  dragEnd({ target: pin, lngLat: sample(75).lngLat });
  expect(change).not.toHaveBeenCalled();
});

it('retains ordinary wrapped Mercator clicks and drags', () => {
  vi.spyOn(engine, 'getProjection').mockReturnValue({ type: 'mercator' });
  const change = vi.fn();
  render(<MapPointPicker value={selected} onChange={change} />);
  click({ ...sample(10), lngLat: { lng: 385, lat: -7 } });
  dragEnd({ target: pin, lngLat: { lng: -390, lat: 20 } });
  expect(change.mock.calls).toEqual([[{ lng: 25, lat: -7 }], [{ lng: -30, lat: 20 }]]);
});
