import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DocSidebar } from './doc-sidebar.js';
let cleanup: (() => void) | undefined;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
});
afterEach(() => {
  cleanup?.();
  cleanup = undefined;
  vi.unstubAllGlobals();
});
it('preserves native links, active identity and modified navigation', async () => {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host),
    onItemClick = vi.fn();
  cleanup = () => {
    act(() => root.unmount());
    host.remove();
  };
  await act(async () =>
    root.render(
      <DocSidebar
        items={[{ id: 'doc', label: 'Document', href: '/corpus?revision=frozen' }]}
        activeId="doc"
        onItemClick={onItemClick}
      />
    )
  );
  const link = host.querySelector('a')!;
  expect(link.getAttribute('href')).toBe('/corpus?revision=frozen');
  expect(link.getAttribute('aria-current')).toBe('page');
  const modified = new MouseEvent('click', { bubbles: true, cancelable: true, ctrlKey: true });
  await act(async () => {
    link.dispatchEvent(modified);
  });
  expect(modified.defaultPrevented).toBe(false);
  expect(onItemClick).not.toHaveBeenCalled();
  const normal = new MouseEvent('click', { bubbles: true, cancelable: true });
  await act(async () => {
    link.dispatchEvent(normal);
  });
  expect(normal.defaultPrevented).toBe(true);
  expect(onItemClick).toHaveBeenCalledTimes(1);
});
it('announces a category toggle and removes collapsed children from keyboard navigation', async () => {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const navigate = vi.fn();
  cleanup = () => {
    act(() => root.unmount());
    host.remove();
  };
  await act(async () =>
    root.render(
      <DocSidebar
        items={[{ id: 'group', label: 'Chapter', children: [{ id: 'child', label: 'Child', href: '/child' }] }]}
        onItemClick={navigate}
      />
    )
  );
  const button = host.querySelector('button')!;
  expect(button.getAttribute('aria-expanded')).toBe('true');
  expect(button.getAttribute('aria-controls')).toBeTruthy();
  await act(async () => button.click());
  expect(button.getAttribute('aria-expanded')).toBe('false');
  await vi.waitFor(() => expect(host.querySelector('a')).toBeNull());
  expect(button.hasAttribute('aria-controls')).toBe(false);
  expect(navigate).not.toHaveBeenCalled();
});

it('keeps the chapter link independent of its disclosure and exposes a nested list', async () => {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const navigate = vi.fn();
  cleanup = () => {
    act(() => root.unmount());
    host.remove();
  };
  const chapter = {
    id: 'start',
    label: 'Getting started',
    href: '/start',
    children: [{ id: 'setup', label: 'Setup', href: '/start/setup' }],
  };
  await act(async () => root.render(<DocSidebar items={[chapter]} activeId="start" onItemClick={navigate} />));
  const link = host.querySelector<HTMLAnchorElement>('a[href="/start"]')!;
  expect(link.getAttribute('aria-current')).toBe('page');
  expect(link.hasAttribute('aria-expanded')).toBe(false);
  expect(host.querySelector('ul > :not(li)')).toBeNull();
  const button = host.querySelector<HTMLButtonElement>('button[aria-label="Getting started"]')!;
  expect(button.type).toBe('button');
  expect(document.getElementById(button.getAttribute('aria-controls')!)?.querySelector('a')?.textContent).toBe('Setup');
  await act(async () => link.click());
  expect(navigate).toHaveBeenCalledWith(chapter);
  expect(button.getAttribute('aria-expanded')).toBe('true');
  await act(async () => {
    button.focus();
    button.click();
  });
  await vi.waitFor(() => expect(host.querySelector('a[href="/start/setup"]')).toBeNull());
  expect(document.activeElement).toBe(button);
  expect(button.getAttribute('aria-expanded')).toBe('false');
  expect(button.hasAttribute('aria-controls')).toBe(false);
  expect(navigate).toHaveBeenCalledTimes(1);
  await act(async () => button.click());
  expect(button.getAttribute('aria-expanded')).toBe('true');
  expect(document.getElementById(button.getAttribute('aria-controls')!)?.querySelector('a')?.textContent).toBe('Setup');
});

it('compact navigation keeps destinations and active identity while retaining expanded tree state', async () => {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host),
    onItemClick = vi.fn();
  cleanup = () => {
    act(() => root.unmount());
    host.remove();
  };
  const items = [
    {
      id: 'group',
      label: 'Analysis',
      children: [
        { id: 'limit', label: 'Limits', shortLabel: 'Li', href: '/limits' },
        { id: 'series', label: 'Series', href: '/series' },
      ],
    },
  ];
  const draw = (compact: boolean) => (
    <DocSidebar items={items} activeId="limit" compact={compact} onItemClick={onItemClick} />
  );
  await act(async () => root.render(draw(false)));
  await act(async () => host.querySelector('button')!.click());
  await vi.waitFor(() => expect(host.querySelector('a')).toBeNull());
  await act(async () => root.render(draw(true)));
  const compactLink = host.querySelector<HTMLAnchorElement>('a[aria-label="Limits"]')!;
  expect(compactLink.parentElement?.tagName).toBe('LI');
  expect(compactLink.textContent).toBe('Li');
  expect(host.querySelector('a[aria-label="Series"]')!.textContent).toBe('02');
  expect(compactLink.getAttribute('href')).toBe('/limits');
  expect(compactLink.getAttribute('aria-current')).toBe('page');
  await act(async () => compactLink.click());
  expect(onItemClick).toHaveBeenLastCalledWith(items[0]!.children[0]);
  await act(async () => root.render(draw(false)));
  expect(host.querySelector('button')!.getAttribute('aria-expanded')).toBe('false');
});
