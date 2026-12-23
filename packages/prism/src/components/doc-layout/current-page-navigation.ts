import type { MouseEvent as ReactMouseEvent } from 'react';

export interface CurrentPageNavigationOptions {
  /** Treat /docs and /docs/ as the same document only on sites that support both URLs. */
  trailingSlash?: 'ignore' | 'exact';
}

/**
 * Attach to the anchor's own click handler. Leave the native href intact for
 * SSR, modified clicks and distinct destinations. A bare link to this page
 * keeps the reader's current query, fragment, scroll position and focus.
 */
export function preventCurrentPageNavigation(
  event: MouseEvent | ReactMouseEvent<HTMLElement>,
  options: CurrentPageNavigationOptions = {}
): boolean {
  const native = 'nativeEvent' in event ? event.nativeEvent : event;
  if (
    event.type !== 'click' || event.defaultPrevented || native.defaultPrevented || !native.cancelable ||
    event.button !== 0 || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey
  ) return false;

  const link = event.currentTarget;
  const view = (link as Element | null)?.ownerDocument?.defaultView;
  if (!view || !(link instanceof view.HTMLAnchorElement)) return false;
  const href = link.getAttribute('href')?.trim();
  const target = link.getAttribute('target') ?? link.ownerDocument.querySelector('base[target]')?.getAttribute('target');
  if (
    link.getAttribute('aria-current') !== 'page' || link.getAttribute('aria-disabled') === 'true' ||
    !href || /[?#]/.test(href) || link.hasAttribute('download') ||
    (target && target.toLowerCase() !== '_self') || /(?:^|\s)external(?:\s|$)/i.test(link.rel)
  ) return false;

  let destination: URL;
  try {
    destination = new URL(href, link.baseURI);
  } catch {
    return false;
  }
  const page = view.location;
  if (
    (destination.protocol !== 'https:' && destination.protocol !== 'http:') ||
    destination.origin !== page.origin || destination.username || destination.password
  ) return false;
  const path = (value: string) => options.trailingSlash === 'ignore' ? value.replace(/\/$/, '') : value;
  if (path(destination.pathname) !== path(page.pathname)) return false;

  event.preventDefault();
  return native.defaultPrevented;
}
