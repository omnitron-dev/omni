import { act } from 'react';
import { hydrateRoot, type Root } from 'react-dom/client';
import { renderToString } from 'react-dom/server';
import { cleanup, renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { useResponsiveQuery, useWindowSize } from './use-window-size.js';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const narrow = '(max-width: 480px)';

function viewport(width: number, height: number) {
  vi.stubGlobal('innerWidth', width);
  vi.stubGlobal('innerHeight', height);
}

it('hydrates the server layout without replacing the DOM on narrow screens', async () => {
  function Layout() {
    const { width, height, isDesktop } = useWindowSize({
      initialWidth: 740,
      initialHeight: 560,
      breakpoints: { md: 700 },
    });
    const compact = useResponsiveQuery(narrow);
    return <button>{`${width}x${height} ${isDesktop} ${compact}`}</button>;
  }

  const host = document.createElement('div');
  vi.stubGlobal('window', undefined);
  try {
    host.innerHTML = renderToString(<Layout />);
  } finally {
    vi.unstubAllGlobals();
  }
  const button = host.firstChild;
  expect(host.textContent).toBe('740x560 true false');

  viewport(360, 800);
  vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  const onRecoverableError = vi.fn();
  let root: Root | undefined;
  try {
    await act(async () => {
      root = hydrateRoot(host, <Layout />, { onRecoverableError });
    });
    expect(onRecoverableError).not.toHaveBeenCalled();
    expect(host.firstChild).toBe(button);
    expect(host.textContent).toBe('360x800 false true');
  } finally {
    await act(async () => root?.unmount());
  }
});

it('reads the viewport on the first client render and debounces only changes', () => {
  vi.useFakeTimers();
  viewport(360, 800);
  const sizes: number[] = [];
  const { result, rerender, unmount } = renderHook(
    (debounce: number) => {
      const size = useWindowSize({ debounce, breakpoints: { sm: 400 } });
      sizes.push(size.width);
      return size;
    },
    { initialProps: 100 }
  );
  expect(sizes).toEqual([360]);
  expect(result.current.isMobile).toBe(true);
  const resize = (width: number) => {
    viewport(width, 760);
    window.dispatchEvent(new Event('resize'));
  };
  act(() => {
    resize(400);
    vi.advanceTimersByTime(50);
    resize(420);
    vi.advanceTimersByTime(99);
  });
  expect(sizes).toEqual([360]);
  const pending = result.current;
  rerender(100);
  expect(result.current).toBe(pending);
  act(() => {
    vi.advanceTimersByTime(1);
  });
  expect(result.current).toMatchObject({ width: 420, height: 760, isTablet: true });
  rerender(0);
  act(() => resize(900));
  expect(result.current.isDesktop).toBe(true);
  rerender(100);
  act(() => resize(1000));
  unmount();
  expect(vi.getTimerCount()).toBe(0);
});

it('reads a new media query immediately and releases modern and legacy listeners', () => {
  const mobile = { matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() };
  const wide = { matches: false, addListener: vi.fn(), removeListener: vi.fn() };
  const media = vi.fn((query: string) => (query === narrow ? mobile : wide));
  vi.stubGlobal('matchMedia', media);
  const values: boolean[] = [];
  const { result, rerender, unmount } = renderHook(
    (query: string) => {
      const matches = useResponsiveQuery(query);
      values.push(matches);
      return matches;
    },
    { initialProps: narrow }
  );
  expect(values).toEqual([true]);
  rerender('(min-width: 900px)');
  expect(values).toEqual([true, false]);
  expect(mobile.removeEventListener).toHaveBeenCalledWith('change', mobile.addEventListener.mock.calls[0][1]);
  const notify = wide.addListener.mock.calls[0][0];
  act(() => {
    wide.matches = true;
    notify({ matches: true });
  });
  expect(result.current).toBe(true);
  expect(media).toHaveBeenCalledTimes(2);
  unmount();
  expect(wide.removeListener).toHaveBeenCalledWith(notify);
});
