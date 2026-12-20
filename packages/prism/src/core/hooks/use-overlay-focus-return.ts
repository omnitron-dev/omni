'use client';

import { useCallback, useEffect, useRef, type RefObject } from 'react';
import useEnhancedEffect from '@mui/utils/useEnhancedEffect';

export interface OverlayFocusReturnOptions {
  /** Explicit opener, including pointer triggers that did not receive focus. */
  returnFocusRef?: RefObject<HTMLElement | null>;
  /** Prefer this visible target if the previous focus is unavailable or outside the viewport. */
  fallbackFocusRef?: RefObject<HTMLElement | null>;
  /** Pass the returned callback to the transition's onExited after the modal releases its siblings. */
  waitForExit?: boolean;
}

function available(node: HTMLElement | null | undefined): node is HTMLElement {
  if (!node?.isConnected || node.closest('[hidden], [inert], [aria-hidden="true"], :disabled, [aria-disabled="true"]')) return false;
  return node.checkVisibility?.({ visibilityProperty: true }) ?? true;
}

function visible(node: HTMLElement) {
  const view = node.ownerDocument.defaultView;
  const rect = node.getBoundingClientRect();
  return view && rect.top < view.innerHeight && rect.left < view.innerWidth && rect.bottom > 0 && rect.right > 0;
}

/**
 * Pair with disableRestoreFocus on a portalled modal. Capture focus in the
 * opening commit before the portal mounts its auto-focused controls. Restore
 * after modal cleanup, unless focus already belongs to a different control.
 */
export function useOverlayFocusReturn(
  open: boolean,
  { returnFocusRef, fallbackFocusRef, waitForExit = false }: OverlayFocusReturnOptions = {}
) {
  const origin = useRef<({ previous: HTMLElement | null } & OverlayFocusReturnOptions) | null>(null);
  const active = useRef(false);
  useEnhancedEffect(() => {
    active.current = open;
    if (open && !origin.current) {
      const doc = returnFocusRef?.current?.ownerDocument ?? fallbackFocusRef?.current?.ownerDocument ?? document;
      const node = doc.activeElement;
      origin.current = { previous: node !== doc.body && node instanceof HTMLElement ? node : null, returnFocusRef, fallbackFocusRef };
    }
  }, [open, returnFocusRef, fallbackFocusRef]);

  const restore = useCallback((exiting?: HTMLElement) => {
    const saved = origin.current;
    if (!saved) return;
    queueMicrotask(() => {
      if (active.current || origin.current !== saved) return;
      origin.current = null;
      const explicit = saved.returnFocusRef?.current;
      const fallback = saved.fallbackFocusRef?.current;
      const previous = saved.previous;
      const target = available(explicit) ? explicit
        : available(fallback) && visible(fallback) && (!available(previous) || !visible(previous)) ? fallback
        : previous;
      if (!available(target)) return;
      const doc = target.ownerDocument;
      const focused = doc.activeElement;
      if (focused && focused !== doc.body && !exiting?.contains(focused)) return;
      target.focus({ preventScroll: true });
    });
  }, []);

  useEffect(() => {
    if (!open && !waitForExit) restore();
  }, [open, waitForExit, restore]);

  // Unmount can bypass onExited. A synchronous reopen or Strict Mode effect
  // replay must invalidate this cleanup before it moves focus.
  useEffect(() => () => {
    active.current = false;
    restore();
  }, [restore]);
  return restore;
}
