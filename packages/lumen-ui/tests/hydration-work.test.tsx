import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { LumenShell, PortalIslandManager, useLumen } from '../src/hydration/index.js';
import { ISLAND_SELECTOR } from '../src/hydration/portal-handoff.js';

let content: HTMLElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  content = document.createElement('main');
  document.body.append(content);
  root = createRoot(document.createElement('div'));
});

afterEach(async () => {
  vi.restoreAllMocks();
  await act(async () => root.unmount());
  content.remove();
  vi.unstubAllGlobals();
});

it('skips descendant searches on leaf updates but discovers a nested island in a new subtree', async () => {
  const Badge = () => <span>Ready</span>;
  await act(async () => root.render(<PortalIslandManager registry={{ Badge }} />));
  const lookup = vi.spyOn(Element.prototype, 'querySelector');
  await act(async () => {
    for (let i = 0; i < 128; i++) {
      const row = document.createElement('span');
      row.textContent = String(i);
      content.append(row);
    }
  });
  expect(lookup.mock.calls.filter(([selector]) => selector === ISLAND_SELECTOR)).toHaveLength(0);

  const section = document.createElement('section');
  section.innerHTML = '<div><div data-widget="Badge" data-hydrate="interaction">Pending</div></div>';
  await act(async () => content.append(section));
  await act(async () => section.querySelector<HTMLElement>('[data-widget]')!.click());
  expect(section.textContent).toBe('Ready');
});

it('ignores cosmetic classes on known hosts but discovers a new class-only host', async () => {
  content.innerHTML = '<div data-lumen-island="Badge" data-hydrate="interaction"></div>' +
    '<div data-component="Badge" data-hydrate="interaction">Waiting</div>';
  const [first, second] = content.querySelectorAll('div');
  const Badge = () => <span>Ready</span>;
  await act(async () => root.render(<PortalIslandManager registry={{ Badge }} />));
  const scan = vi.spyOn(document, 'querySelectorAll');
  await act(async () => first.classList.add('selected'));
  expect(scan).not.toHaveBeenCalledWith(ISLAND_SELECTOR);

  await act(async () => second.classList.add('lumen-portal-island'));
  await act(async () => second.click());
  expect(second.textContent).toBe('Ready');
});

it('does not recreate a removed island when its old trigger fires before mutation delivery', async () => {
  content.innerHTML = '<div data-lumen-island="one" data-component="Badge" data-hydrate="interaction">Preview</div>';
  const host = content.querySelector('div')!;
  const Badge = () => <span>Ready</span>;
  await act(async () => root.render(<PortalIslandManager registry={{ Badge }} />));
  await act(async () => {
    delete host.dataset.lumenIsland;
    host.click();
  });
  expect(host.hasAttribute('data-lumen-island')).toBe(false);
  expect(host.textContent).toBe('Preview');
  await act(async () => { host.dataset.lumenIsland = 'two'; });
  expect(host.textContent).toBe('Preview');
  await act(async () => host.click());
  expect(host.textContent).toBe('Ready');
});

it('rearms an interaction consumed while the host was detached and reinserted in one task', async () => {
  content.innerHTML = '<div data-lumen-island="Badge" data-hydrate="interaction">Preview</div>';
  const host = content.querySelector('div')!;
  const Badge = () => <span>Ready</span>;
  await act(async () => root.render(<PortalIslandManager registry={{ Badge }} />));
  await act(async () => {
    host.remove();
    host.click();
    content.append(host);
  });
  expect(host.textContent).toBe('Preview');
  await act(async () => host.click());
  expect(host.textContent).toBe('Ready');
});

it('ignores a queued visibility notification after switching to an interaction trigger', async () => {
  let notify!: () => void;
  vi.stubGlobal('IntersectionObserver', class {
    constructor(callback: (entries: Pick<IntersectionObserverEntry, 'isIntersecting'>[]) => void) {
      notify = () => callback([{ isIntersecting: true }]);
    }
    observe() {}
    disconnect() {}
  });
  content.innerHTML = '<div data-lumen-island="Badge" data-hydrate="visible">Preview</div>';
  const host = content.querySelector('div')!;
  const Badge = () => <span>Ready</span>;
  await act(async () => root.render(<PortalIslandManager registry={{ Badge }} />));
  await act(async () => { host.dataset.hydrate = 'interaction'; });
  await act(async () => notify());
  expect(host.textContent).toBe('Preview');
  await act(async () => host.click());
  expect(host.textContent).toBe('Ready');
});

it('allows synchronous visibility activation when IntersectionObserver is unavailable', async () => {
  vi.stubGlobal('IntersectionObserver', undefined);
  content.innerHTML = '<div data-lumen-island="Badge" data-hydrate="visible">Preview</div>';
  const Badge = () => <span>Ready</span>;
  await act(async () => root.render(<PortalIslandManager registry={{ Badge }} />));
  expect(content.textContent).toBe('Ready');
});

it('renders only the newly activated island while its neighbours still receive context updates', async () => {
  let renders = 0;
  function Status() {
    const { locale, activeIslands } = useLumen();
    return <span>{locale} {activeIslands.size}</span>;
  }
  function Badge() {
    renders++;
    return <Status />;
  }
  const hosts = Array.from({ length: 8 }, (_, index) => {
    const host = document.createElement('div');
    host.dataset.lumenIsland = 'row-' + index;
    host.dataset.component = 'Badge';
    host.dataset.hydrate = 'interaction';
    content.append(host);
    return host;
  });
  await act(async () => root.render(<LumenShell disablePrismProvider islands={{ Badge }} />));
  for (const host of hosts) await act(async () => host.click());
  expect(renders).toBe(hosts.length);
  expect(hosts[0].textContent).toBe('en 8');
  await act(async () => root.render(<LumenShell disablePrismProvider locale="fr" islands={{ Badge }} />));
  expect(hosts[0].textContent).toBe('fr 8');
  expect(renders).toBe(hosts.length);
});
