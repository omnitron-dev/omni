'use client';

import Box from '@mui/material/Box';
import Link from '@mui/material/Link';
import Typography from '@mui/material/Typography';
import useEnhancedEffect from '@mui/utils/useEnhancedEffect';
import { useRef } from 'react';
import { semanticTextColor } from '../../theme/semantic-surface.js';
import { useScrollSpy } from '../scroll-spy/index.js';

export interface DocHeading {
  id: string;
  text: string;
  level: number;
}

export interface DocSectionNavProps {
  headings: DocHeading[];
  /** Omit the visible title when the surrounding layout already supplies one. */
  title?: string | null;
  ariaLabel?: string;
  /** Leave undefined to follow ScrollSpy; null explicitly clears the selection. */
  activeId?: string | null;
  /** Opt-in stable heading key shared by a server and client rendering host. */
  focusKeyAttribute?: `data-${string}`;
  className?: string;
}

// Only the outline owns this movement. scrollIntoView would also move the
// article, including after native fragment navigation and scroll restoration.
function sectionRail(nav: HTMLElement) {
  if (nav.closest('dialog, [role="dialog"], [aria-modal="true"]')) return null;
  const rail = nav.parentElement?.closest<HTMLElement>('aside, nav, [data-prism-section-rail], [role="complementary"], [role="navigation"]');
  const scrollable = (node: HTMLElement) => ['auto', 'scroll', 'overlay'].includes(getComputedStyle(node).overflowY);
  if (scrollable(nav)) return nav;
  return rail && scrollable(rail) ? rail : null;
}

function revealSection(rail: HTMLElement, link: HTMLElement) {
  if (!rail.clientHeight || rail.scrollHeight <= rail.clientHeight) return;
  const focused = rail.ownerDocument.activeElement;
  if (focused && focused !== link && rail.contains(focused) && focused.matches(':focus-visible')) return;
  const top = rail.getBoundingClientRect().top + rail.clientTop;
  const bottom = top + rail.clientHeight;
  const row = link.getBoundingClientRect();
  if (!row.height || (row.top >= top && row.bottom <= bottom) || (row.top <= top && row.bottom >= bottom)) return;
  // Leave a little context on the leading edge, even for wrapped headings.
  const gap = Math.max(0, Math.min(32, (rail.clientHeight - row.height) / 2));
  const delta = row.top < top ? Math.floor(row.top - top - gap) : Math.ceil(row.bottom - bottom + gap);
  rail.scrollBy({ top: delta, behavior: 'instant' });
}

/**
 * Right-side table of contents connected to ScrollSpy.
 * Native document anchors with a current-section indicator.
 */
export function DocSectionNav({ headings, title = 'On this page', ariaLabel, activeId, focusKeyAttribute, className }: DocSectionNavProps) {
  const { activeId: observedId } = useScrollSpy();
  const current = activeId === undefined ? observedId : activeId;
  const navRef = useRef<HTMLElement>(null);
  const activeIndex = headings.findIndex(heading => heading.id === current);

  useEnhancedEffect(() => {
    const nav = navRef.current;
    const link = nav?.querySelector<HTMLElement>('a[aria-current="location"]');
    if (!nav || !link) return undefined;
    const rail = sectionRail(nav);
    if (!rail) return undefined;
    // The initial resize notification can arrive after the reader manually
    // scrolls the rail. Compare sizes with the layout already revealed, even
    // on the first notification, so a real resize before delivery still wins.
    const measure = () => {
      const { width, height } = nav.getBoundingClientRect();
      return [rail.clientWidth, rail.clientHeight, rail.scrollHeight, width, height];
    };
    let dimensions = measure();
    revealSection(rail, link);
    const observer = new ResizeObserver(() => {
      const next = measure();
      if (next.every((size, index) => size === dimensions[index])) return;
      dimensions = next;
      revealSection(rail, link);
    });
    observer.observe(rail);
    if (nav !== rail) observer.observe(nav);
    return () => observer.disconnect();
  }, [current, activeIndex]);

  if (headings.length === 0) return null;

  return (
    <Box ref={navRef} component="nav" className={className} aria-label={ariaLabel ?? title ?? 'Table of contents'}>
      {title && <Typography
        variant="overline"
        sx={{
          display: 'block',
          mb: 2,
          color: 'text.secondary',
          fontSize: '0.6875rem',
          fontWeight: 700,
          letterSpacing: '0.08em',
        }}
      >
        {title}
      </Typography>}

      <Box
        component="ul"
        sx={{
          m: 0,
          p: 0,
          listStyle: 'none',
          position: 'relative',
          borderInlineStart: '1px solid',
          borderColor: 'divider',
        }}
      >
        {headings.map((heading, index) => {
          const isActive = index === activeIndex;
          const indent = Math.max(0, Math.min(4, heading.level - 2));
          return (
            <Box key={heading.id} component="li" sx={{ m: 0, p: 0 }}>
              <Link
                href={`#${encodeURIComponent(heading.id)}`}
                {...(focusKeyAttribute?.startsWith('data-') && { [focusKeyAttribute]: heading.id })}
                aria-current={isActive ? 'location' : undefined}
                underline="none"
                sx={(theme) => ({
                  display: 'block',
                  minHeight: 32,
                  boxSizing: 'border-box',
                  py: 0.75,
                  paddingInlineStart: indent + 2,
                  paddingInlineEnd: 1,
                  marginInlineStart: '-1px',
                  fontSize: '0.8125rem',
                  lineHeight: 1.5,
                  overflowWrap: 'anywhere',
                  color: isActive ? semanticTextColor(theme, 'primary', 'light', 0) : 'text.secondary',
                  ...(isActive && theme.applyStyles('dark', {
                    color: semanticTextColor(theme, 'primary', 'dark', 0),
                  })),
                  fontWeight: isActive ? 600 : 400,
                  borderInlineStart: '2px solid',
                  borderColor: isActive ? 'primary.main' : 'transparent',
                  transition: 'color 120ms ease, border-color 120ms ease, background-color 120ms ease',
                  '&:hover': {
                    ...(!isActive && { color: 'text.primary' }),
                    bgcolor: 'action.hover',
                  },
                  '&:focus-visible': {
                    outline: '2px solid currentColor',
                    outlineOffset: 2,
                  },
                  '@media (prefers-reduced-motion: reduce)': { transition: 'none' },
                  '@media (forced-colors: active)': {
                    borderColor: isActive ? 'Highlight' : 'transparent',
                    '&:focus-visible': { outlineColor: 'Highlight' },
                  },
                })}
              >
                {heading.text}
              </Link>
            </Box>
          );
        })}
      </Box>
    </Box>
  );
}
