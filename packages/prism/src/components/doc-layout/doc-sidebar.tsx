'use client';

import { ChevronDownIcon, ChevronRightIcon } from '../../icons/controls.js';

import { useEffect, useId, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import Box from '@mui/material/Box';
import IconButton from '@mui/material/IconButton';
import List from '@mui/material/List';
import ListItemButton from '@mui/material/ListItemButton';
import Collapse from '@mui/material/Collapse';
import Tooltip from '@mui/material/Tooltip';
import Typography from '@mui/material/Typography';
import { alpha } from '@mui/material/styles';
import { preventCurrentPageNavigation } from './current-page-navigation.js';

export interface DocSidebarItem {
  id: string;
  label: string;
  href?: string;
  /** Short identity displayed in a collapsed navigation rail. */
  shortLabel?: string;
  children?: DocSidebarItem[];
}

export interface DocSidebarProps {
  items: DocSidebarItem[];
  activeId?: string;
  onItemClick?: (item: DocSidebarItem) => void;
  /** Called after cancelling a redundant native link, e.g. to close a mobile drawer. onItemClick takes precedence. */
  onCurrentPageClick?: (item: DocSidebarItem) => void;
  title?: string;
  compact?: boolean;
}

const MAX_LABEL_LINES = 2;

function navigateToItem(
  event: React.MouseEvent<HTMLElement>,
  item: DocSidebarItem,
  onItemClick: DocSidebarProps['onItemClick'],
  onCurrentPageClick: DocSidebarProps['onCurrentPageClick']
) {
  if (!onItemClick) {
    if (item.href && preventCurrentPageNavigation(event, { trailingSlash: 'ignore' })) onCurrentPageClick?.(item);
    return;
  }
  if (item.href) {
    // Let the browser handle modified clicks and opening a link in a new tab.
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
    event.preventDefault();
  }
  onItemClick(item);
}

// useLayoutEffect logs a warning during SSR; pick the right hook so
// consumers rendering the sidebar in a server bundle aren't noisy.
const useIsoLayoutEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect;

function scrollableNavigation(root: HTMLElement) {
  if (root.closest('dialog, [role="dialog"], [aria-modal="true"]')) return null;
  const landmarks = 'nav, aside, [role="navigation"], [role="complementary"]';
  let candidate: HTMLElement | null = null;
  for (let node = root.parentElement; node && node !== document.body; node = node.parentElement) {
    if (!node.matches(landmarks) || !['auto', 'scroll', 'overlay'].includes(getComputedStyle(node).overflowY)) continue;
    if (node.scrollHeight > node.clientHeight) return node;
    candidate ??= node;
  }
  return candidate;
}

function revealCurrentRow(root: HTMLElement, owner: HTMLElement, savedPosition?: number) {
  const railTop = owner.getBoundingClientRect().top + owner.clientTop;
  const railBottom = railTop + owner.clientHeight;
  const top = Math.max(0, railTop);
  const bottom = Math.min(document.documentElement.clientHeight, railBottom);
  if (bottom <= top) return;
  // A header above a sticky rail can leave its lower edge outside the viewport.
  // Keep the last document reachable by scrolling this rail alone.
  root.style.paddingBottom = railBottom > bottom ? `${railBottom - bottom}px` : '';
  if (savedPosition !== undefined) owner.scrollTop = savedPosition;
  let nearest = Infinity;
  for (const row of root.querySelectorAll<HTMLElement>('[aria-current="page"]')) {
    const rect = row.getBoundingClientRect();
    if (!rect.width || !rect.height) continue;
    if ((rect.top >= top && rect.bottom <= bottom) || (rect.top <= top && rect.bottom >= bottom)) return;
    const distance = rect.top < top ? rect.top - top : rect.bottom - bottom;
    if (Math.abs(distance) < Math.abs(nearest)) nearest = distance;
  }
  // Some engines quantize scrollTop even when row coordinates are fractional.
  if (Number.isFinite(nearest)) owner.scrollTop += nearest < 0 ? Math.floor(nearest) : Math.ceil(nearest);
}

export interface DocSidebarScrollOptions {
  title?: string;
  firstItem?: string;
  activeId?: string;
  enabled?: boolean;
}

/** Restore a documentation rail without replacing its native links or disclosures.
 * The ref owns the current-page links; its nearest scrollable navigation landmark
 * owns the scroll position. An open drawer is always a separate reading surface.
 */
export function useDocSidebarScroll(rootRef: RefObject<HTMLElement | null>, options: DocSidebarScrollOptions) {
  useSidebarScroll(rootRef, options);
}

function useSidebarScroll(
  rootRef: RefObject<HTMLElement | null>,
  { title, firstItem, activeId, enabled = true }: DocSidebarScrollOptions,
  compact = false,
  hasActivePage = true
) {
  const restoredOwner = useRef<HTMLElement | null>(null);
  const scheduleReveal = useRef<(() => void) | undefined>(undefined);
  const [hasScrollOwner, setHasScrollOwner] = useState(false);
  useIsoLayoutEffect(() => {
    const root = enabled ? rootRef.current : null;
    const landmark = root && scrollableNavigation(root);
    setHasScrollOwner(!!landmark);
    if (!root || !landmark) return undefined;

    const scope = 'prism:doc-sidebar:' + JSON.stringify([document.documentElement.lang, title, firstItem]);
    const pageKey = scope + ':' + location.pathname + location.search;
    let frame = 0;
    let observer: ResizeObserver | undefined;
    const update = () => {
      const owner = scrollableNavigation(root);
      if (!owner?.clientHeight) return;
      observer?.disconnect();
      let savedPosition: number | undefined;
      if (restoredOwner.current !== owner) {
        restoredOwner.current = owner;
        // The static rail may be usable long before the module loads. A
        // reader's position or keyboard focus wins over stored history.
        if (owner.scrollTop !== 0 || root.contains(root.ownerDocument.activeElement)) return;
        try {
          const navigation = performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined;
          const key = navigation?.type === 'reload' || navigation?.type === 'back_forward' ? pageKey : scope;
          const saved = sessionStorage.getItem(key);
          if (saved !== null && Number.isFinite(Number(saved))) savedPosition = Number(saved);
        } catch {
          // The current row is still revealed when tab storage is unavailable.
        }
      }
      revealCurrentRow(root, owner, savedPosition);
    };
    const schedule = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(update);
    };
    const save = () => {
      const owner = restoredOwner.current;
      if (!owner?.clientHeight || !owner.contains(root)) return;
      try {
        const position = String(owner.scrollTop);
        sessionStorage.setItem(scope, position);
        sessionStorage.setItem(pageKey, position);
      } catch {
        // A blocked or full storage area must not interrupt navigation.
      }
    };
    // Portal hydration replaces the server tree in a parent layout effect.
    // Measure after that handoff, or when a responsive rail first becomes visible.
    if (!landmark.clientHeight && typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(schedule);
      observer.observe(landmark);
    }
    scheduleReveal.current = schedule;
    schedule();
    window.addEventListener('pagehide', save);
    return () => {
      cancelAnimationFrame(frame);
      observer?.disconnect();
      window.removeEventListener('pagehide', save);
      scheduleReveal.current = undefined;
    };
  }, [activeId, compact, enabled, firstItem, hasActivePage, rootRef, title]);

  return hasScrollOwner ? () => scheduleReveal.current?.() : undefined;
}

export function DocSidebar({ items, activeId, onItemClick, onCurrentPageClick, title, compact = false }: DocSidebarProps) {
  const rootRef = useRef<HTMLDivElement>(null);
  const hasActivePage = activeId !== undefined && containsPage(items, activeId);
  const revealAfterExpansion = useSidebarScroll(rootRef, { activeId, title, firstItem: items[0]?.id }, compact, hasActivePage);
  const compactIndex = () => {
    const leaves = (nodes: DocSidebarItem[], path: string[] = []): { item: DocSidebarItem; path: string }[] =>
      nodes.flatMap((item) => [
        ...(item.href || !item.children?.length ? [{ item, path: [...path, item.label].join(' / ') }] : []),
        ...leaves(item.children ?? [], [...path, item.label]),
      ]);
    return (
      <List dense disablePadding aria-label={title}>
        {leaves(items).map(({ item, path }, index) => (
          <li key={item.id}>
            <Tooltip title={path} placement="right" disableInteractive>
              <ListItemButton
                component={item.href ? 'a' : 'button'}
                href={item.href}
                type={item.href ? undefined : 'button'}
                aria-label={item.label}
                aria-current={activeId === item.id ? 'page' : undefined}
                selected={activeId === item.id}
                onClick={(event: React.MouseEvent<HTMLElement>) => navigateToItem(event, item, onItemClick, onCurrentPageClick)}
                sx={{
                  minHeight: 40,
                  width: '100%',
                  px: 0.5,
                  mb: 0.5,
                  borderRadius: 1,
                  justifyContent: 'center',
                  textDecoration: 'none',
                }}
              >
                <Typography component="span" variant="caption" aria-hidden="true" sx={{ fontWeight: 600 }}>
                  {item.shortLabel ?? String(index + 1).padStart(2, '0')}
                </Typography>
              </ListItemButton>
            </Tooltip>
          </li>
        ))}
      </List>
    );
  };
  return (
    <Box ref={rootRef}>
      {compact && compactIndex()}
      <Box hidden={compact}>
        {title && (
          <Typography
            variant="subtitle2"
            sx={{
              px: 1.5,
              pt: 0.5,
              pb: 2,
              fontWeight: 700,
              fontSize: '0.8125rem',
              color: 'text.secondary',
              letterSpacing: '0.01em',
            }}
          >
            {title}
          </Typography>
        )}
        <List dense disablePadding>
          {items.map((item) => (
            <SidebarNode
              key={item.id}
              item={item}
              activeId={activeId}
              onItemClick={onItemClick}
              onCurrentPageClick={onCurrentPageClick}
              onReveal={revealAfterExpansion}
              depth={0}
            />
          ))}
        </List>
      </Box>
    </Box>
  );
}

function containsPage(items: DocSidebarItem[], activeId: string): boolean {
  return items.some((item) => item.id === activeId || (item.children && containsPage(item.children, activeId)));
}

function SidebarNode({
  item,
  activeId,
  onItemClick,
  onCurrentPageClick,
  onReveal,
  depth,
}: {
  item: DocSidebarItem;
  activeId?: string;
  onItemClick?: (item: DocSidebarItem) => void;
  onCurrentPageClick?: DocSidebarProps['onCurrentPageClick'];
  onReveal?: () => void;
  depth: number;
}) {
  const hasChildren = !!item.children?.length;
  const childrenId = useId();
  const isActive = activeId === item.id;
  const [collapsedAt, setCollapsedAt] = useState<{ activeId?: string } | null>(null);
  const revealChild = !!(
    onReveal &&
    collapsedAt &&
    activeId &&
    collapsedAt.activeId !== activeId &&
    item.children &&
    containsPage(item.children, activeId)
  );
  const open = !collapsedAt || revealChild;
  const isCategory = hasChildren && !item.href;
  const linkedGroup = hasChildren && !!item.href;
  const toggle = () => setCollapsedAt(open ? { activeId } : null);
  const disclosure = {
    'aria-expanded': open,
    'aria-controls': open ? childrenId : undefined,
  };
  const chevron = open ? <ChevronDownIcon sx={{ fontSize: 18 }} /> : <ChevronRightIcon sx={{ fontSize: 18 }} />;

  return (
    <li>
      <Box sx={{ display: 'flex', alignItems: 'center', mx: 0.5, mb: 0.25 }}>
        <ListItemButton
          component={item.href ? 'a' : 'button'}
          href={item.href}
          type={item.href ? undefined : 'button'}
          aria-current={isActive ? 'page' : undefined}
          {...(isCategory && disclosure)}
          selected={isActive}
          onClick={
            isCategory ? toggle : (event: React.MouseEvent<HTMLElement>) => navigateToItem(event, item, onItemClick, onCurrentPageClick)
          }
          sx={{
            pl: 1.5 + depth * 1.5,
            pr: 1,
            py: isCategory ? 0.75 : 0.5,
            borderRadius: 1,
            minHeight: 32,
            minWidth: 0,
            flex: 1,
            alignItems: 'center',
            textAlign: 'left',
            textDecoration: 'none',
            ...(isCategory && {
              mt: depth === 0 ? 1 : 0.5,
            }),
            ...(isActive && {
              bgcolor: (theme) => alpha(theme.palette.primary.main, 0.08),
              color: 'primary.main',
            }),
          }}
        >
          {isCategory && (
            <Box
              component="span"
              aria-hidden="true"
              sx={{
                width: 20,
                height: 20,
                flexShrink: 0,
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                lineHeight: 1,
              }}
            >
              {chevron}
            </Box>
          )}
          <SidebarLabel
            label={item.label}
            sx={{
              fontWeight: isCategory ? 600 : isActive ? 600 : 400,
              fontSize: '0.8125rem',
              ...(isCategory && { color: 'text.primary' }),
            }}
          />
        </ListItemButton>
        {linkedGroup && (
          <IconButton
            type="button"
            size="small"
            aria-label={item.label}
            {...disclosure}
            onClick={toggle}
            sx={{ width: 32, height: 32 }}
          >
            {chevron}
          </IconButton>
        )}
      </Box>
      {hasChildren && (
        <Collapse in={open} id={childrenId} unmountOnExit onEntered={revealChild ? onReveal : undefined}>
          <List dense disablePadding>
            {item.children!.map((child) => (
              <SidebarNode
                key={child.id}
                item={child}
                activeId={activeId}
                onItemClick={onItemClick}
                onCurrentPageClick={onCurrentPageClick}
                onReveal={onReveal}
                depth={depth + 1}
              />
            ))}
          </List>
        </Collapse>
      )}
    </li>
  );
}

/**
 * Label cell with industry-standard "wrap up to N lines, then
 * ellipsis, then tooltip only when actually overflowing"
 * behaviour.
 *
 * Why this pattern wins:
 *   - Short labels render with NO truncation and NO tooltip —
 *     hovering them never spawns a tooltip the reader doesn't need.
 *   - Mid-length labels wrap to 2 lines and stay fully visible —
 *     much better than premature ellipsis.
 *   - Only TRULY oversized labels get the ellipsis, and only those
 *     spawn a tooltip on hover so the full text is recoverable.
 *
 * Implementation:
 *   - CSS `-webkit-line-clamp` is the cross-browser line-clamp
 *     standard (still vendor-prefixed in spec but supported by
 *     every modern engine).
 *   - Overflow detection compares scrollHeight to clientHeight via
 *     a ResizeObserver, so the truncation flag updates when the
 *     sidebar resizes (mobile drawer width changes, font scaling,
 *     etc.). Skipping `useLayoutEffect` during SSR is the
 *     `useIsoLayoutEffect` indirection above.
 *
 *  The Tooltip is rendered with `disableInteractive` so hover-out
 *  is immediate and the tooltip doesn't block the underlying
 *  click area.
 */
function SidebarLabel({ label, sx }: { label: string; sx?: object }) {
  const ref = useRef<HTMLSpanElement | null>(null);
  const [isOverflowing, setIsOverflowing] = useState(false);

  useIsoLayoutEffect(() => {
    const el = ref.current;
    if (!el) return undefined;
    const check = () => {
      // +1 px slack for sub-pixel rounding in some engines so we
      // don't flag a perfectly-fitting label as overflowing.
      setIsOverflowing(el.scrollHeight > el.clientHeight + 1);
    };
    check();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const ro = new ResizeObserver(check);
    ro.observe(el);
    return () => ro.disconnect();
  }, [label]);

  const text = (
    <Typography
      ref={ref as unknown as React.Ref<HTMLSpanElement>}
      component="span"
      variant="body2"
      sx={{
        display: '-webkit-box',
        WebkitBoxOrient: 'vertical',
        WebkitLineClamp: MAX_LABEL_LINES,
        overflow: 'hidden',
        wordBreak: 'break-word',
        lineHeight: 1.35,
        // The flex parent (ListItemButton) needs `minWidth: 0`
        // on the child for the ellipsis to take effect; do it
        // here so the consumer doesn't have to reach in.
        minWidth: 0,
        flex: 1,
        ...sx,
      }}
    >
      {label}
    </Typography>
  );

  if (!isOverflowing) return text;

  return (
    <Tooltip title={label} placement="right" arrow enterDelay={300} enterNextDelay={150} disableInteractive>
      {text}
    </Tooltip>
  );
}
