export const ISLAND_SELECTOR = '.lumen-portal-island, [data-lumen-island], [data-widget]';

/** Track press sequences even while a lazy component is suspended. The native
 * click (or summary toggle) must finish on the old element, exactly once. */
export class IslandGestures {
  private readonly presses = new Map<string, Element>();
  private readonly pending = new Set<() => void>();

  active(host: HTMLElement) {
    // Before the client script loads a held pointer activates the full
    // ancestor chain, but holding Space may activate only the summary.
    const focused = host.ownerDocument.activeElement;
    if (host.matches(':active') || (focused && host.contains(focused) && focused.matches(':active'))) return true;
    for (const target of this.presses.values()) if (host.contains(target)) return true;
    return false;
  }

  afterRelease(callback: () => void) {
    this.pending.add(callback);
    return () => { this.pending.delete(callback); };
  }

  listen(doc: Document) {
    const releases = new Set<string>();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const start = (key: string, target: EventTarget | null) => {
      if (!(target instanceof Element) || !target.closest(ISLAND_SELECTOR)) return;
      releases.delete(key);
      this.presses.set(key, target);
    };
    const release = (key?: string) => {
      if (!this.presses.size && !this.pending.size) return;
      if (key) releases.add(key);
      else for (const held of this.presses.keys()) releases.add(held);
      if (timer !== undefined) return;
      // A microtask can run between pointerup and click, or before the
      // default action of Space on a summary. Wait for the next task.
      timer = setTimeout(() => {
        timer = undefined;
        for (const held of releases) this.presses.delete(held);
        releases.clear();
        for (const retry of this.pending) retry();
      }, 0);
    };
    const down = (event: PointerEvent) => start('pointer:' + event.pointerId, event.target);
    const up = (event: PointerEvent) => release('pointer:' + event.pointerId);
    const keydown = (event: KeyboardEvent) => {
      if (event.key === 'Enter' || event.key === ' ') start(event.key, event.target);
    };
    const keyup = (event: KeyboardEvent) => release(event.key);
    const blur = () => release();
    doc.addEventListener('pointerdown', down, true);
    doc.addEventListener('pointerup', up, true);
    doc.addEventListener('pointercancel', up, true);
    doc.addEventListener('keydown', keydown, true);
    doc.addEventListener('keyup', keyup, true);
    doc.defaultView?.addEventListener('blur', blur);
    return () => {
      doc.removeEventListener('pointerdown', down, true);
      doc.removeEventListener('pointerup', up, true);
      doc.removeEventListener('pointercancel', up, true);
      doc.removeEventListener('keydown', keydown, true);
      doc.removeEventListener('keyup', keyup, true);
      doc.defaultView?.removeEventListener('blur', blur);
      clearTimeout(timer);
      this.presses.clear();
    };
  }
}

/** Only unique, nonempty keys within this island may carry state across the
 * commit. Never infer an identity from labels, DOM order, or a shared URL. */
function index(host: HTMLElement, roots: readonly Node[]) {
  const focus = new Map<string, HTMLElement | null>();
  const scroll = new Map<string, HTMLElement | null>();
  const disclosure = new Map<string, HTMLDetailsElement | null>();
  const selector = '[data-lumen-focus], [data-lumen-scroll], details[data-lumen-disclosure]';
  function add<T extends HTMLElement>(map: Map<string, T | null>, key: string | undefined, element: T) {
    if (key?.trim()) map.set(key, map.has(key) ? null : element);
  }
  function visit(element: Element) {
    if (!(element instanceof HTMLElement) || element.closest(ISLAND_SELECTOR) !== host) return;
    add(focus, element.dataset.lumenFocus, element);
    add(scroll, element.dataset.lumenScroll, element);
    if (element instanceof HTMLDetailsElement) add(disclosure, element.dataset.lumenDisclosure, element);
  }
  for (const root of roots) {
    if (!(root instanceof Element)) continue;
    if (root.matches(selector)) visit(root);
    root.querySelectorAll(selector).forEach(visit);
  }
  return { focus, scroll, disclosure };
}

// aria-hidden can leave a control focusable but absent from the accessibility
// tree. A descendant with aria-hidden="false" cannot undo a hidden ancestor.
function unavailableForFocus(target: HTMLElement): boolean {
  if (target.matches(':disabled')) return true;
  for (let node: Element | null = target; node; node = node.parentElement) {
    if (node.hasAttribute('hidden') || node.hasAttribute('inert') ||
        node.getAttribute('aria-hidden')?.toLowerCase() === 'true') return true;
  }
  return false;
}

export function replacePreview(host: HTMLElement, previous: readonly Node[]): boolean {
  const old = new Set(previous);
  const before = index(host, previous);
  const after = index(host, Array.from(host.childNodes).filter(node => !old.has(node)));
  const focused = host.ownerDocument.activeElement;
  let nextFocus: HTMLElement | undefined;
  for (const [key, disclosure] of before.disclosure) {
    const replacement = after.disclosure.get(key);
    if (!disclosure || !replacement) continue;
    replacement.open = disclosure.open;
    if (focused && focused === disclosure.querySelector(':scope > summary')) {
      nextFocus = replacement.querySelector<HTMLElement>(':scope > summary') ?? undefined;
    }
  }
  if (focused && previous.some(node => node.contains(focused))) {
    const key = focused.getAttribute('data-lumen-focus');
    if (key !== null) nextFocus = before.focus.get(key) === focused ? after.focus.get(key) ?? undefined : undefined;
    if (!nextFocus || unavailableForFocus(nextFocus)) return false;
    // Transfer while the original is still present. If the replacement
    // cannot take focus, leave the reader on the native control.
    nextFocus.focus({ preventScroll: true });
    if (host.ownerDocument.activeElement === focused) return false;
  }
  // Detached elements can report zero offsets. Restore after the layout
  // contains only the live tree so its scroll bounds are final.
  const offsets: { replacement: HTMLElement; left: number; top: number }[] = [];
  for (const [key, container] of before.scroll) {
    const replacement = after.scroll.get(key);
    if (!container || !replacement) continue;
    offsets.push({ replacement, left: container.scrollLeft, top: container.scrollTop });
  }
  for (const node of previous) if (node.parentNode === host) host.removeChild(node);
  for (const { replacement, left, top } of offsets) {
    replacement.scrollLeft = left;
    replacement.scrollTop = top;
  }
  return true;
}
