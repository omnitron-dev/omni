import React, { act } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { createRoot } from 'react-dom/client';
import { Button } from '@omnitron-dev/prism/ui';
import { LumenShell } from '../src/hydration/index.js';
import { enhanceCurrentPageLinks, staticPageLinkProps } from '../src/navigation/index.js';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => {
  document.body.replaceChildren();
  window.history.replaceState(null, '', '/');
  vi.restoreAllMocks();
});

function staticHeader() {
  const header = document.createElement('header');
  header.innerHTML = renderToStaticMarkup(<>
    <Button component="a" {...staticPageLinkProps('/base/ru/blog', 'page', { fallback: 'label', trailingSlash: 'ignore' })}>
      <span>Blog</span>
    </Button>
    <a {...staticPageLinkProps('/base/ru', 'location', { fallback: 'label' })}>Parent</a>
    <a href="/base/ru/blog/" aria-current="page">Unmarked</a>
  </>);
  document.body.append(header);
  return header;
}

it('starts as a non-tabbable Prism label and only restores a link after installing its listener', async () => {
  window.history.replaceState({ point: 3 }, '', '/base/ru/blog/?q=1#entry');
  const header = staticHeader();
  const label = header.querySelector('a')!;
  expect(label.outerHTML).toContain('aria-current="page"');
  expect(label.getAttribute('role')).toBe('link');
  expect(label.tabIndex).toBe(-1);
  expect(label.hasAttribute('href')).toBe(false);
  expect(label.getAttribute('aria-disabled')).toBe('true');
  expect(header.querySelector('a[aria-current="location"]')!.getAttribute('href')).toBe('/base/ru');
  const listener = vi.spyOn(label, 'addEventListener');
  const set = vi.spyOn(label, 'setAttribute');
  const mount = document.createElement('div');
  document.body.append(mount);
  const root = createRoot(mount);
  try {
    await act(async () => root.render(<LumenShell disablePrismProvider />));
    expect(listener).toHaveBeenCalledWith('click', expect.any(Function));
    expect(listener.mock.invocationCallOrder[0]).toBeLessThan(set.mock.invocationCallOrder[0]!);
    expect(label.getAttribute('href')).toBe('/base/ru/blog');
    expect(label.hasAttribute('tabindex')).toBe(false);
    expect(label.hasAttribute('role')).toBe(false);
    expect(label.hasAttribute('aria-disabled')).toBe(false);
    const click = new MouseEvent('click', { bubbles: true, cancelable: true });
    label.querySelector('span')!.dispatchEvent(click);
    expect(click.defaultPrevented).toBe(true);
    expect(location.pathname + location.search + location.hash).toBe('/base/ru/blog/?q=1#entry');
    expect(history.state).toEqual({ point: 3 });
  } finally {
    await act(async () => root.unmount());
  }
  expect(label.hasAttribute('href')).toBe(false);
  expect(label.tabIndex).toBe(-1);
  expect(label.getAttribute('aria-disabled')).toBe('true');
});

it('leaves explicit destinations native and tears down only its own listeners', () => {
  for (const href of ['/base/ru/blog?', '/base/ru/blog#', '/base/ru/blog?q=1', '#entry']) {
    expect(staticPageLinkProps(href, 'page', { fallback: 'label' })).toEqual({ href, 'aria-current': 'page' });
  }
  expect(staticPageLinkProps('/', 'page')).toMatchObject({ href: '/', 'data-lumen-current-page': 'exact' });
  const header = staticHeader();
  const [label, other, unmarked] = header.querySelectorAll('a');
  const foreign = vi.spyOn(unmarked!, 'addEventListener');
  const parent = vi.spyOn(other!, 'addEventListener');
  const first = enhanceCurrentPageLinks(header);
  const second = enhanceCurrentPageLinks(header);
  first();
  first();
  expect(label!.hasAttribute('href')).toBe(true);
  expect(foreign).not.toHaveBeenCalled();
  expect(parent).not.toHaveBeenCalled();
  second();
  expect(label!.hasAttribute('href')).toBe(false);
});

it('never promotes a foreign or executable data attribute to a link', () => {
  const header = staticHeader();
  const label = header.querySelector('a')!;
  for (const value of ['javascript:void(0)', '//example.invalid/path', 'file:///a']) {
    label.setAttribute('data-lumen-href', value);
    const dispose = enhanceCurrentPageLinks(header);
    expect(label.hasAttribute('href')).toBe(false);
    dispose();
  }
});
