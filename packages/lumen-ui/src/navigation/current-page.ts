import { preventCurrentPageNavigation } from '@omnitron-dev/prism/components/doc-layout';

export { preventCurrentPageNavigation };

export interface StaticPageLinkOptions {
  /** Opt in to a single trailing slash alias only for hosts that serve both paths identically. */
  readonly trailingSlash?: 'exact' | 'ignore';
  /** Label mode is for static markup outside a React root. */
  readonly fallback?: 'link' | 'label';
}

/** Spread onto a static anchor. With Prism Button, specify component="a"
 * even when the fallback label has no href. Location indicates a section,
 * so a link to that section's index must still navigate. */
export function staticPageLinkProps(
  href: string, current: 'page' | 'location' | undefined, options: StaticPageLinkOptions = {},
) {
  const native = { href, 'aria-current': current };
  if (current !== 'page' || !href.trim() || /[?#]/.test(href)) return native;
  const marker = { 'aria-current': current, 'data-lumen-current-page': options.trailingSlash ?? 'exact' };
  if (options.fallback === 'label') return {
    ...marker, 'data-lumen-href': href, role: 'link' as const, 'aria-disabled': true, tabIndex: -1,
  };
  return { ...marker, href };
}

const selector = 'a[data-lumen-current-page][aria-current="page"]';

/** Bind only opted-in anchors, including static siblings of the client root.
 * Each subscription owns its listener. Multiple shells may share an anchor. */
const bindings = new WeakMap<HTMLAnchorElement, { users: number; dispose: () => void }>();

function attach(link: HTMLAnchorElement) {
  const previous = bindings.get(link);
  if (previous) {
    previous.users++;
    return;
  }
  const href = link.getAttribute('data-lumen-href');
  const label = href && !link.hasAttribute('href') && link.getAttribute('role') === 'link' &&
    link.getAttribute('aria-disabled') === 'true' && link.getAttribute('tabindex') === '-1';
  if (label) {
    // A data attribute is not a navigable URL until it passes this check.
    let url: URL;
    try { url = new URL(href, link.ownerDocument.baseURI); } catch { return; }
    if (!/^https?:$/.test(url.protocol) || url.origin !== link.ownerDocument.location?.origin ||
        url.username || url.password) return;
  }
  function onClick(event: MouseEvent) {
    if (!link.matches(selector)) return;
    const mode = link.getAttribute('data-lumen-current-page');
    if (mode === 'ignore' || mode === 'exact') preventCurrentPageNavigation(event, { trailingSlash: mode });
  }
  link.addEventListener('click', onClick);
  if (label) {
    link.setAttribute('href', href);
    link.removeAttribute('role');
    link.removeAttribute('aria-disabled');
    link.removeAttribute('tabindex');
  }
  bindings.set(link, { users: 1, dispose() {
    if (label && link.matches(selector) && link.getAttribute('href') === href &&
        link.getAttribute('data-lumen-href') === href) {
      link.removeAttribute('href');
      link.setAttribute('role', 'link');
      link.setAttribute('aria-disabled', 'true');
      link.setAttribute('tabindex', '-1');
    }
    link.removeEventListener('click', onClick);
  } });
}

/** Enhance a static render once and return an idempotent cleanup. */
export function enhanceCurrentPageLinks(root: ParentNode) {
  const active: HTMLAnchorElement[] = [];
  for (const link of root.querySelectorAll<HTMLAnchorElement>(selector)) {
    if (link.namespaceURI !== 'http://www.w3.org/1999/xhtml') continue;
    attach(link);
    if (bindings.has(link)) active.push(link);
  }
  return () => {
    for (const link of active.splice(0)) {
      const binding = bindings.get(link);
      if (binding && --binding.users === 0) {
        binding.dispose();
        bindings.delete(link);
      }
    }
  };
}
