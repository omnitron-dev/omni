'use client';

import { useCallback, useEffect, useRef, type RefObject } from 'react';
import useEnhancedEffect from '@mui/utils/useEnhancedEffect';

type FocusRef = RefObject<HTMLElement | null>;

export interface OverlayFocusReturnOptions {
  /** Explicit opener, including pointer triggers that did not receive focus. */
  returnFocusRef?: FocusRef;
  /** A visible alternative or a list in priority order, resolved at exit. */
  fallbackFocusRef?: FocusRef | readonly FocusRef[];
  /** Pass the returned callback to the transition's onExited after the modal releases its siblings. */
  waitForExit?: boolean;
}

function alternatives(refs: OverlayFocusReturnOptions['fallbackFocusRef'] = []): readonly FocusRef[] {
  return 'current' in refs ? [refs] : refs;
}

function available(node: HTMLElement) {
  if (!node.isConnected || node.closest('[hidden], [inert], [aria-hidden="true"], :disabled, [aria-disabled="true"]')) return false;
  if (node.checkVisibility) return node.checkVisibility({ visibilityProperty: true, opacityProperty: true });
  for (let el: HTMLElement | null = node; el; el = el.parentElement) {
    const style = node.ownerDocument.defaultView?.getComputedStyle(el);
    if (style?.display === 'none' || style?.opacity === '0' || style?.visibility === 'hidden') return false;
  }
  return true;
}

const clips = /^(auto|scroll|hidden|clip|overlay)$/;

function visible(node: HTMLElement, exiting?: HTMLElement) {
  const doc = node.ownerDocument;
  const view = doc.defaultView;
  if (!view) return false;
  const viewport = view.visualViewport;
  const rect = node.getBoundingClientRect();
  const x = viewport?.offsetLeft ?? 0;
  const y = viewport?.offsetTop ?? 0;
  let left = Math.max(x, rect.left);
  let right = Math.min(x + (viewport?.width ?? view.innerWidth), rect.right);
  let top = Math.max(y, rect.top);
  let bottom = Math.min(y + (viewport?.height ?? view.innerHeight), rect.bottom);
  for (let parent = node.parentElement; parent && parent !== doc.body; parent = parent.parentElement) {
    const style = view.getComputedStyle(parent);
    const clipX = clips.test(style.overflowX || style.overflow);
    const clipY = clips.test(style.overflowY || style.overflow);
    if (!clipX && !clipY) continue;
    const box = parent.getBoundingClientRect();
    if (clipX) {
      const start = box.left + parent.clientLeft;
      left = Math.max(left, start);
      right = Math.min(right, start + parent.clientWidth);
    }
    if (clipY) {
      const start = box.top + parent.clientTop;
      top = Math.max(top, start);
      bottom = Math.min(bottom, start + parent.clientHeight);
    }
  }
  if (right <= left || bottom <= top) return false;
  // A sticky sibling can cover a control even inside the scrollport. The
  // exiting modal's own backdrop can still be mounted during onExited.
  const modal = exiting?.closest('.MuiModal-root') ?? exiting;
  const hit = doc.elementsFromPoint?.((left + right) / 2, (top + bottom) / 2)
    .find(element => !modal?.contains(element));
  return !hit || node.contains(hit);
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
  const origin = useRef<({ doc: Document; previous: HTMLElement | null } & OverlayFocusReturnOptions) | null>(null);
  const active = useRef(false);
  useEnhancedEffect(() => {
    active.current = open;
    if (open && !origin.current) {
      const doc = returnFocusRef?.current?.ownerDocument
        ?? alternatives(fallbackFocusRef).find(ref => ref.current)?.current?.ownerDocument
        ?? document;
      const node = doc.activeElement;
      const previous = node !== doc.body && node instanceof (doc.defaultView?.HTMLElement ?? HTMLElement) ? node : null;
      origin.current = { doc, previous, returnFocusRef, fallbackFocusRef };
    } else if (origin.current) {
      // Reopening or Strict Mode replay invalidates queued cleanup, even if a
      // second close happens before the next microtask. Keep the original opener.
      if (open) origin.current = { ...origin.current };
      origin.current.fallbackFocusRef = fallbackFocusRef;
    }
  }, [open, returnFocusRef, fallbackFocusRef]);

  const restore = useCallback((exiting?: HTMLElement) => {
    const saved = origin.current;
    if (!saved) return;
    queueMicrotask(() => {
      if (active.current || origin.current !== saved) return;
      origin.current = null;
      const { doc, previous } = saved;
      const focused = doc.activeElement;
      if (focused && focused !== doc.body && !exiting?.contains(focused)) return;
      const explicit = saved.returnFocusRef?.current;
      const candidates = new Set([explicit, previous, ...alternatives(saved.fallbackFocusRef).map(ref => ref.current)]);
      const offscreen: HTMLElement[] = [];
      for (const target of candidates) {
        if (!target || target.ownerDocument !== doc || exiting?.contains(target) || !available(target)) continue;
        if (!visible(target, exiting)) {
          // Preserve native opener restoration when there is no visible alternative.
          if (target === explicit || target === previous) offscreen.push(target);
          continue;
        }
        target.focus({ preventScroll: true });
        if (doc.activeElement !== focused) return;
      }
      for (const target of offscreen) {
        target.focus({ preventScroll: true });
        if (doc.activeElement !== focused) return;
      }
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
