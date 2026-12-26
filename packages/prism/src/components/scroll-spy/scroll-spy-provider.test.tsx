import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ScrollSpyProvider, useScrollSpy } from './scroll-spy-provider.js';

function Current() {
  const { activeId } = useScrollSpy();
  return <output>{activeId ?? 'none'}</output>;
}

describe('ScrollSpyProvider lifecycle', () => {
  let host: HTMLDivElement;
  let root: Root;
  let resized: ResizeObserverCallback;
  let observe: ReturnType<typeof vi.fn>;
  let unobserve: ReturnType<typeof vi.fn>;
  let disconnect: ReturnType<typeof vi.fn>;
  const frame = async () => {
    await act(async () => { await new Promise<void>(resolve => requestAnimationFrame(() => resolve())); });
  };
  const heading = (id: string, top: number) => {
    const element = document.createElement('h2'); element.id = id;
    const rect = { top, bottom: top + 30, left: 0, right: 200, width: 200, height: 30, x: 0, y: top, toJSON() {} };
    element.getBoundingClientRect = () => rect;
    element.getClientRects = () => (element.hidden ? [] : [rect]) as unknown as DOMRectList;
    document.body.append(element);
    return element;
  };

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    observe = vi.fn();
    unobserve = vi.fn();
    disconnect = vi.fn();
    vi.stubGlobal('ResizeObserver', class {
      constructor(callback: ResizeObserverCallback) { resized = callback; }
      observe = observe;
      unobserve = unobserve;
      disconnect = disconnect;
    });
    host = document.createElement('div'); document.body.append(host); root = createRoot(host);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    document.body.replaceChildren();
    vi.unstubAllGlobals(); vi.restoreAllMocks();
  });

  it('keeps resize subscriptions across unrelated portal mutations and still measures layout shifts', async () => {
    const headings = Array.from({ length: 64 }, (_, index) => heading('part-' + index, index * 60));
    const ids = headings.map(element => element.id);
    await act(async () => root.render(<ScrollSpyProvider headingIds={ids} offset={80}><Current /></ScrollSpyProvider>));
    await frame(); await frame();
    expect(host.textContent).toBe('part-1');
    expect(observe).toHaveBeenCalledWith(headings[1]);
    observe.mockClear(); disconnect.mockClear();

    const portal = document.createElement('aside');
    document.body.append(portal);
    await frame(); await frame();
    portal.append(document.createElement('button'));
    await frame(); await frame();
    headings[1]!.getBoundingClientRect = () => ({ top: 100 }) as DOMRect;
    portal.remove();
    await frame(); await frame();
    expect(host.textContent).toBe('part-0');
    expect([observe.mock.calls.length, unobserve.mock.calls.length, disconnect.mock.calls.length]).toEqual([0, 0, 0]);
  });

  it('tracks hidden headings and updates only changed resize targets on replacement', async () => {
    heading('first', -300);
    const second = heading('second', 40);
    await act(async () => root.render(<ScrollSpyProvider headingIds={['first', 'second']} offset={80}><Current /></ScrollSpyProvider>));
    await frame(); await frame();
    observe.mockClear();
    second.hidden = true;
    await frame(); await frame(); expect(host.textContent).toBe('first');
    second.hidden = false;
    await frame(); await frame(); expect(host.textContent).toBe('second');
    second.remove();
    const replacement = heading('second', 400);
    await frame(); await frame(); expect(host.textContent).toBe('first');
    expect(unobserve).toHaveBeenCalledTimes(1);
    expect(unobserve.mock.calls[0]![0]).toBe(second);
    expect(observe).toHaveBeenCalledTimes(1);
    expect(observe.mock.calls[0]![0]).toBe(replacement);
  });

  it('rescans changed IDs and replacement elements instead of retaining detached entries', async () => {
    const first = heading('first', -300); const second = heading('second', 40);
    await act(async () => root.render(<ScrollSpyProvider headingIds={['first', 'second']} offset={80}><Current /></ScrollSpyProvider>));
    await frame(); expect(host.textContent).toBe('second');
    second.remove(); await frame(); await frame(); expect(host.textContent).toBe('first');
    heading('second', 40); await frame(); await frame(); expect(host.textContent).toBe('second');
    first.id = 'renamed';
    document.getElementById('second')!.id = 'also-renamed';
    await frame(); await frame(); expect(host.textContent).toBe('none');
  });

  it('reacts to layout resize without requiring a scroll event', async () => {
    heading('first', -300); const second = heading('second', 40);
    await act(async () => root.render(<ScrollSpyProvider headingIds={['first', 'second']} offset={80}><Current /></ScrollSpyProvider>));
    await frame(); expect(host.textContent).toBe('second');
    second.getBoundingClientRect = () => ({ top: 400 }) as DOMRect;
    await act(async () => resized([], {} as ResizeObserver));
    await frame(); expect(host.textContent).toBe('first');
  });

  it('retains a clamped destination while using a dialog or independent scroll area', async () => {
    const rail = document.createElement('main');
    Object.defineProperties(rail, { clientHeight: { value: 400 }, scrollHeight: { value: 1000 } });
    rail.scrollTop = 600;
    rail.append(heading('near', 120), heading('last', 240));
    const dialog = document.createElement('div');
    dialog.setAttribute('role', 'dialog');
    const nested = document.createElement('nav');
    nested.style.overflowY = 'auto';
    Object.defineProperty(nested, 'scrollHeight', { value: 700 });
    rail.append(dialog, nested);
    document.body.append(rail);
    history.replaceState(null, '', '#near');
    try {
      await act(async () => root.render(<ScrollSpyProvider root={rail} headingIds={['near', 'last']}><Current /></ScrollSpyProvider>));
      await frame();
      expect(host.textContent).toBe('near');
      dialog.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
      dialog.dispatchEvent(new Event('touchmove', { bubbles: true }));
      nested.dispatchEvent(new Event('wheel', { bubbles: true }));
      rail.dispatchEvent(new Event('touchstart', { bubbles: true }));
      await frame();
      expect(host.textContent).toBe('near');
      rail.dispatchEvent(new Event('wheel', { bubbles: true }));
      await frame();
      expect(host.textContent).toBe('last');
    } finally {
      history.replaceState(null, '', location.pathname);
    }
  });

  it('limits keyboard scroll intent to its own article, including an article inside a dialog', async () => {
    const article = document.createElement('main');
    Object.defineProperties(article, { clientHeight: { value: 400 }, scrollHeight: { value: 1000 } });
    article.scrollTop = 600;
    const near = heading('near', 120);
    const input = document.createElement('input');
    article.append(near, heading('last', 240), input);
    const toolbar = document.createElement('button');
    const overlay = document.createElement('div');
    overlay.setAttribute('role', 'dialog');
    overlay.append(article);
    document.body.append(toolbar, overlay);
    const pageDown = (element: Element) => element.dispatchEvent(new KeyboardEvent('keydown', { key: 'PageDown', bubbles: true }));
    history.replaceState(null, '', '#near');
    try {
      await act(async () => root.render(<ScrollSpyProvider root={article} headingIds={['near', 'last']}><Current /></ScrollSpyProvider>));
      await frame();
      expect(host.textContent).toBe('near');
      pageDown(toolbar);
      pageDown(input);
      await frame();
      expect(host.textContent).toBe('near');
      pageDown(near);
      await frame();
      expect(host.textContent).toBe('last');
    } finally {
      history.replaceState(null, '', location.pathname);
    }
  });

  it('disconnects observers, listeners and the queued frame on unmount', async () => {
    const removedWindow = vi.spyOn(window, 'removeEventListener');
    const removedDocument = vi.spyOn(document, 'removeEventListener');
    const requested = vi.spyOn(window, 'requestAnimationFrame');
    const cancelled = vi.spyOn(window, 'cancelAnimationFrame');
    heading('first', 40);
    await act(async () => root.render(<ScrollSpyProvider headingIds={['first']}><Current /></ScrollSpyProvider>));
    await frame();
    let scheduled: number | undefined;
    await act(async () => {
      window.dispatchEvent(new Event('scroll'));
      scheduled = requested.mock.results.at(-1)?.value;
      root.render(null);
    });
    expect(disconnect).toHaveBeenCalled();
    expect(scheduled).toBeDefined();
    expect(cancelled).toHaveBeenCalledWith(scheduled);
    for (const name of ['scroll', 'resize', 'hashchange', 'popstate', 'wheel', 'touchmove']) {
      expect(removedWindow.mock.calls.some(([type]) => type === name)).toBe(true);
    }
    for (const name of ['click', 'keydown']) expect(removedDocument.mock.calls.some(([type]) => type === name)).toBe(true);
  });
});
