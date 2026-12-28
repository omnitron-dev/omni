import { StrictMode } from 'react';
import { renderToString } from 'react-dom/server';
import { cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { Map, type MapProps } from './Map.js';

const probe = vi.hoisted(() => ({
  engine: vi.fn(),
  archive: vi.fn(),
  tile: vi.fn(),
  events: [] as string[],
  received: vi.fn(),
  rejected: vi.fn(),
}));

vi.mock('maplibre-gl', () => {
  probe.engine();
  throw Error('engine import failed');
});
vi.mock('pmtiles', () => {
  probe.archive();
  return {
    Protocol: class {
      tile = probe.tile;
    },
  };
});

// Resolve the supplied mapLib before starting the engine, as react-map-gl
// does. Neither engine double creates a WebGL context or requests tiles.
vi.mock('react-map-gl/maplibre', async () => {
  const { useEffect, useRef } = await import('react');
  return {
    Map: function Engine({ mapLib, onError }: { mapLib: unknown; onError: (event: { error: Error }) => void }) {
      const initial = useRef({ mapLib, onError });
      useEffect(() => {
        let active = true;
        void Promise.resolve(initial.current.mapLib).then(
          (library) => {
            if (!active) return;
            probe.received(library);
            probe.events.push('map');
          },
          (error) => {
            probe.rejected(error);
            initial.current.onError({ error });
          }
        );
        return () => {
          active = false;
        };
      }, []);
      return null;
    },
    NavigationControl: () => null,
    ScaleControl: () => null,
  };
});

afterEach(cleanup);

it('keeps imports, SSR, an unconfigured view and a supplied mapLib independent of the default engine', async () => {
  expect(renderToString(<Map styleUrl="/style" />)).toContain('Loading map');
  const { rerender, getByText } = render(<Map />);
  expect(getByText('A map source has not been configured.')).toBeInTheDocument();
  const supplied = { Map: class {} } as unknown as MapProps['mapLib'];
  rerender(<Map mapLib={supplied} styleUrl="/custom" />);
  await waitFor(() => expect(probe.received).toHaveBeenCalledWith(supplied));
  expect(probe.engine).not.toHaveBeenCalled();
  expect(probe.archive).not.toHaveBeenCalled();
});

it('surfaces an engine import failure, then retries on reopen and registers before both maps start', async () => {
  const onError = vi.fn();
  const failed = render(
    <StrictMode>
      <Map styleUrl="/first" onError={onError} />
    </StrictMode>
  );
  await failed.findByText('Some map data could not be loaded. Check the connection or map source.');
  expect(onError).toHaveBeenCalledTimes(1);
  expect(probe.engine).toHaveBeenCalledTimes(1);
  failed.unmount();

  let release!: () => void;
  const offline = new Promise<void>((resolve) => {
    release = resolve;
  });
  const late = Error('late import failure');
  vi.doMock('maplibre-gl', async () => {
    await offline;
    throw late;
  });
  const abandoned = render(<Map styleUrl="/abandoned" onError={onError} />);
  abandoned.unmount();
  probe.rejected.mockClear();
  release();
  await waitFor(() => expect(probe.rejected).toHaveBeenCalled());
  expect(onError).toHaveBeenCalledTimes(1);

  probe.events.length = 0;
  const register = vi.fn(() => {
    probe.events.push('registered');
  });
  vi.doMock('maplibre-gl', () => ({ addProtocol: register }));
  const maps = render(
    <StrictMode>
      <Map styleUrl="/one" />
      <Map styleUrl="/two" />
    </StrictMode>
  );
  await waitFor(() => expect(probe.events).toEqual(['registered', 'map', 'map']));
  expect(register).toHaveBeenCalledExactlyOnceWith('pmtiles', probe.tile);
  maps.unmount();
  render(<Map styleUrl="/third" />);
  await waitFor(() => expect(probe.events).toEqual(['registered', 'map', 'map', 'map']));
  expect(register).toHaveBeenCalledTimes(1);
});
