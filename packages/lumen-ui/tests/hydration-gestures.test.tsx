import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { PortalIslandManager } from '../src/hydration/shell.js';

const mounted: { container: HTMLElement; root: Root }[] = [];
afterEach(async () => {
  for (const { container, root } of mounted.splice(0)) {
    await act(async () => root.unmount());
    container.remove();
  }
  vi.restoreAllMocks();
});

function Navigation() {
  return <nav>
    <a data-lumen-focus="topic" href="#topic">Live topic</a>
    <details data-lumen-disclosure="notes"><summary data-lumen-focus="toggle">Live notes</summary></details>
  </nav>;
}

async function fixture(lazy = false) {
  const container = document.createElement('div');
  container.innerHTML = `
    <div data-lumen-island="menu" data-component="Menu" data-hydrate="onactivate">
      <a data-lumen-focus="topic" href="#topic">Topic</a>
      <details data-lumen-disclosure="notes"><summary data-lumen-focus="toggle">Notes</summary></details>
    </div>
    <div data-lumen-island="other" data-component="Other" data-hydrate="onactivate">Other</div>
    <div id="topic"></div><div id="runtime"></div>`;
  document.body.append(container);
  const host = container.querySelector<HTMLElement>('[data-lumen-island="menu"]')!;
  const sibling = container.querySelector<HTMLElement>('[data-lumen-island="other"]')!;
  const root = createRoot(container.querySelector('#runtime')!);
  mounted.push({ container, root });
  let resolve!: (module: { default: typeof Navigation }) => void;
  const pending = new Promise<{ default: typeof Navigation }>(done => { resolve = done; });
  const Menu = lazy ? React.lazy(() => pending) : Navigation;
  await act(async () => root.render(<PortalIslandManager registry={{ Menu, Other: Navigation }} />));
  const clicks = vi.fn();
  host.addEventListener('click', clicks);
  return {
    host, sibling, clicks,
    replay: vi.spyOn(HTMLElement.prototype, 'click'),
    activate: () => act(async () => {
      host.dispatchEvent(new Event('activate'));
      sibling.dispatchEvent(new Event('activate'));
    }),
    finish: () => act(async () => { resolve({ default: Navigation }); }),
  };
}

function pointer(target: HTMLElement, type: string) {
  target.dispatchEvent(new PointerEvent(type, { bubbles: true, isPrimary: true, pointerType: 'mouse', pointerId: 7 }));
}

// The native click follows pointerup or Space keyup in the same task.
function click(target: HTMLElement) {
  const event = new MouseEvent('click', { bubbles: true, cancelable: true });
  expect(target.dispatchEvent(event)).toBe(true);
  return event;
}

async function expectReplaced(target: HTMLElement) {
  await vi.waitFor(async () => {
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
    expect(target.isConnected).toBe(false);
  });
}

it.each([false, true])('keeps the pressed SSR link through its click, including deferred code (lazy=%s)', async lazy => {
  const { host, sibling, clicks, replay, activate, finish } = await fixture(lazy);
  const link = host.querySelector('a')!;
  if (lazy) await activate();
  pointer(link, 'pointerdown');
  link.focus();
  if (lazy) await finish(); else await activate();
  expect(sibling.querySelector('a')?.textContent).toBe('Live topic');
  expect(document.activeElement).toBe(link);
  expect(link.isConnected).toBe(true);
  pointer(link, 'pointerup');
  expect(link.isConnected).toBe(true);
  const event = click(link);
  await expectReplaced(link);
  expect(host.querySelector('a')?.textContent).toBe('Live topic');
  expect(clicks).toHaveBeenCalledOnce();
  expect(clicks.mock.calls[0]![0]).toBe(event);
  expect(replay).not.toHaveBeenCalled();
});

it('waits for Space activation on a summary before copying the final disclosure state and focus', async () => {
  const { host, activate, clicks, replay } = await fixture();
  const summary = host.querySelector('summary')!;
  summary.focus();
  const space = { key: ' ', code: 'Space', bubbles: true, cancelable: true };
  expect(summary.dispatchEvent(new KeyboardEvent('keydown', space))).toBe(true);
  await activate();
  expect(document.activeElement).toBe(summary);
  expect(summary.dispatchEvent(new KeyboardEvent('keyup', space))).toBe(true);
  expect(summary.isConnected).toBe(true);
  click(summary);
  await expectReplaced(summary);
  expect(host.querySelector('details')!.open).toBe(true);
  expect(document.activeElement).toBe(host.querySelector('summary'));
  expect(clicks).toHaveBeenCalledOnce();
  expect(replay).not.toHaveBeenCalled();
});

it('resumes after pointer cancellation without dispatching an activation', async () => {
  const { host, activate, clicks, replay } = await fixture();
  const link = host.querySelector('a')!;
  pointer(link, 'pointerdown');
  await activate();
  expect(link.isConnected).toBe(true);
  pointer(link, 'pointercancel');
  await expectReplaced(link);
  expect(host.querySelector('a')?.textContent).toBe('Live topic');
  expect(clicks).not.toHaveBeenCalled();
  expect(replay).not.toHaveBeenCalled();
});
