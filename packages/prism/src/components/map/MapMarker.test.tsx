import { StrictMode, type ReactNode, type Ref } from 'react';
import { cleanup, createEvent, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { MapMarker } from './MapMarker.js';

// Mirror react-map-gl's stable host and imperative handle. A style on
// the child alone leaves this outer element in the hit test.
vi.mock('react-map-gl/maplibre', async () => {
  const { useImperativeHandle, useRef } = await import('react');

  type HostProps = {
    ref?: Ref<{ getElement(): HTMLElement }>;
    children: ReactNode;
    onClick?: (event: { originalEvent: MouseEvent }) => void;
  };

  return {
    Marker({ ref, children, onClick }: HostProps) {
      const host = useRef<HTMLDivElement>(null);
      useImperativeHandle(ref, () => ({ getElement: () => host.current! }), []);
      return (
        <div ref={host} style={{ pointerEvents: 'auto' }} onClick={(e) => onClick?.({ originalEvent: e.nativeEvent })}>
          {children}
        </div>
      );
    },
    Popup({ children }: { children: ReactNode }) {
      return <div>{children}</div>;
    },
  };
});

afterEach(cleanup);

it('makes the marker host inert without intercepting or handling a synthetic click', () => {
  const select = vi.fn();
  render(
    <StrictMode>
      <MapMarker longitude={10} latitude={12} interactive={false} popup="Details" onClick={select}>
        <button style={{ pointerEvents: 'auto' }}>Label</button>
      </MapMarker>
    </StrictMode>
  );
  const label = screen.getByText('Label');
  const host = label.parentElement!;
  expect(host.style.pointerEvents).toBe('none');
  expect(host).toHaveAttribute('inert');
  // fireEvent bypasses browser hit testing, exercising the callback guard.
  const click = createEvent.click(label);
  const stop = vi.spyOn(click, 'stopPropagation');
  fireEvent(label, click);
  expect(stop).not.toHaveBeenCalled();
  expect(select).not.toHaveBeenCalled();
  expect(screen.queryByText('Details')).toBeNull();
});

it('preserves default interaction and closes the popup permanently when switching to a label', () => {
  const select = vi.fn();
  const marker = (interactive?: boolean) => (
    <MapMarker longitude={10} latitude={12} interactive={interactive} popup="Details" onClick={select}>
      <span>City</span>
    </MapMarker>
  );
  const view = render(marker());
  const label = screen.getByText('City');
  const host = label.parentElement!;
  const click = createEvent.click(label);
  const stop = vi.spyOn(click, 'stopPropagation');
  fireEvent(label, click);
  expect(stop).toHaveBeenCalledTimes(1);
  expect(select).toHaveBeenCalledTimes(1);
  expect(screen.getByText('Details')).toBeInTheDocument();

  view.rerender(marker(false));
  expect(screen.queryByText('Details')).toBeNull();
  expect(host).toHaveAttribute('inert');
  expect(host.style.pointerEvents).toBe('none');
  view.rerender(marker(true));
  expect(screen.getByText('City').parentElement).toBe(host);
  expect(host).not.toHaveAttribute('inert');
  expect(host.style.pointerEvents).toBe('auto');
  expect(screen.queryByText('Details')).toBeNull();
  fireEvent.click(label);
  expect(select).toHaveBeenCalledTimes(2);
  expect(screen.getByText('Details')).toBeInTheDocument();
});
