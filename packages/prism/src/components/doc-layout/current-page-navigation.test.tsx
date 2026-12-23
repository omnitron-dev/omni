import { fireEvent, render } from '@testing-library/react';
import { renderToString } from 'react-dom/server';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DocSidebar, preventCurrentPageNavigation, type CurrentPageNavigationOptions } from './index.js';

const page = '/en/docs/';
beforeEach(() => history.replaceState(null, '', page));
afterEach(() => history.replaceState(null, '', '/'));

function anchor(href = page) {
  const link = document.createElement('a');
  link.setAttribute('aria-current', 'page');
  link.setAttribute('href', href);
  return link;
}

// Observe the real cancellation before shielding the test document from navigation.
function click(link: HTMLElement, init: MouseEventInit = {}, options?: CurrentPageNavigationOptions) {
  let result: boolean | undefined;
  let cancelled = false;
  link.addEventListener('click', event => {
    result = preventCurrentPageNavigation(event, options);
    cancelled = event.defaultPrevented;
    event.preventDefault();
  }, { once: true });
  link.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, ...init }));
  expect(result).toBe(cancelled);
  return result;
}

it('retains the SSR href and keyboard focus after hydration, preserving the live query and fragment', () => {
  const tree = <a href={page} aria-current="page" onClick={preventCurrentPageNavigation}><span>Docs</span></a>;
  const host = document.createElement('div');
  document.body.append(host);
  host.innerHTML = renderToString(tree);
  const link = host.querySelector('a')!;
  expect(link.getAttribute('href')).toBe(page);
  render(tree, { container: host, hydrate: true });
  history.replaceState({ position: 2 }, '', page + '?q=types#intro');
  link.focus();
  expect(fireEvent.click(link, { detail: 0 })).toBe(false);
  // happy-dom opens a bubbled anchor before React's delegated event handler.
  // The Chromium fixture exercises activation through a nested span.
  expect(fireEvent.click(link, { detail: 1 })).toBe(false);
  expect(document.activeElement).toBe(link);
  expect(location.pathname + location.search + location.hash).toBe(page + '?q=types#intro');
  expect(history.state).toEqual({ position: 2 });
});

it('requires an exact path unless ignoring one trailing slash, in either direction', () => {
  const ignore = { trailingSlash: 'ignore' } as const;
  expect(click(anchor(location.href))).toBe(true);
  expect(click(anchor('/en/docs'))).toBe(false);
  expect(click(anchor('/en/docs'), {}, ignore)).toBe(true);
  expect(click(anchor('/en/docs//'), {}, ignore)).toBe(false);
  history.replaceState(null, '', '/en/docs');
  expect(click(anchor(page), {}, ignore)).toBe(true);
  expect(click(anchor(page), {}, { trailingSlash: 'exact' })).toBe(false);
});

it('resolves a relative link against the current base URL and respects the effective target', () => {
  const base = document.createElement('base');
  base.href = location.origin + '/en/';
  document.head.append(base);
  try {
    const link = anchor('docs/');
    expect(click(link)).toBe(true);
    base.target = '_blank';
    expect(click(link)).toBe(false);
    link.target = '_SELF';
    expect(click(link)).toBe(true);
    base.href = location.origin + '/fr/';
    expect(click(link)).toBe(false);
  } finally {
    base.remove();
  }
});

it('leaves links with distinct destinations or explicit search and fragment intent native', () => {
  history.replaceState(null, '', page + '?q=a#b');
  for (const href of ['', '/fr/docs/', '/en/', '/en/docs/more/', page + '?', page + '#', page + '?q=a#b',
    '?q=a', '#b', 'https://other.invalid/en/docs/', 'mailto:user@example.org', 'http://[']) {
    expect(click(anchor(href)), href).toBe(false);
  }
});

it('respects native modifiers, non-primary buttons, disabled links and explicit external actions', () => {
  for (const init of [{ metaKey: true }, { ctrlKey: true }, { altKey: true }, { shiftKey: true }, { button: 1 }, { button: 2 }])
    expect(click(anchor(), init)).toBe(false);
  for (const [attr, value] of Object.entries({
    'aria-current': 'location', 'aria-disabled': 'true', download: '', rel: 'noopener EXTERNAL', target: 'another',
  })) {
    const link = anchor();
    link.setAttribute(attr, value);
    expect(click(link), attr).toBe(false);
  }
  const link = anchor();
  link.removeAttribute('aria-current');
  expect(click(link)).toBe(false);
  expect(click(document.createElement('button'))).toBe(false);
});

it('returns true only for a cancellation it performed itself', () => {
  const link = anchor();
  for (const cancelable of [false, true]) {
    const event = new MouseEvent('click', { cancelable });
    Object.defineProperty(event, 'currentTarget', { value: link });
    if (cancelable) event.preventDefault();
    const cancel = vi.spyOn(event, 'preventDefault');
    expect(preventCurrentPageNavigation(event)).toBe(false);
    expect(cancel).not.toHaveBeenCalled();
  }
});

it.each([false, true])('notifies the panel only on a cancelled native repeat (compact=%s)', compact => {
  const doc = { id: 'doc', label: 'Docs', href: '/en/docs' };
  const props = { items: [{ id: 'root', label: 'Category', children: [doc] }], activeId: doc.id, compact };
  const close = vi.fn(), route = vi.fn();
  const { getByRole, rerender } = render(<DocSidebar {...props} onCurrentPageClick={close} />);
  const link = getByRole('link', { name: doc.label });
  expect(fireEvent.click(link)).toBe(false);
  expect(close).toHaveBeenCalledExactlyOnceWith(doc);
  rerender(<DocSidebar {...props} onItemClick={route} onCurrentPageClick={close} />);
  expect(fireEvent.click(link)).toBe(false);
  expect(route).toHaveBeenCalledExactlyOnceWith(doc);
  expect(close).toHaveBeenCalledTimes(1);
});
