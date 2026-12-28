'use client';

/**
 * MapMarker Component
 *
 * Decorative marker pinned at `[longitude, latitude]` on the
 * parent `<Map>`. Renders a HugeIcons-styled pin by default;
 * pass `children` for a fully custom marker DOM. Optional
 * `popup` opens a Popup on click.
 *
 * @module components/map
 */

import { useState } from 'react';
import type { ReactNode } from 'react';
import { Marker, Popup, type MarkerInstance } from 'react-map-gl/maplibre';
import { useTheme } from '@mui/material/styles';

export interface MapMarkerProps {
  longitude: number;
  latitude: number;
  /** Marker fill colour. Defaults to theme primary. */
  color?: string;
  /** Custom DOM (overrides the default pin icon). */
  children?: ReactNode;
  /** Popup body shown on click. */
  popup?: ReactNode;
  /** Anchor side. Defaults to bottom (pin tip at coordinate). */
  anchor?: 'center' | 'top' | 'bottom' | 'left' | 'right';
  /** Set false for a decorative label. Passes pointer input through and excludes the subtree from focus. */
  interactive?: boolean;
  /** Click-through handler. */
  onClick?: () => void;
}

// react-map-gl portals the children into its own host. Disable that host
// as well as descendants that explicitly set pointer-events: auto.
function decorativeMarker(marker: MarkerInstance | null) {
  if (!marker) return undefined;
  const host = marker.getElement();
  const previous = host.style.pointerEvents;
  const inert = host.hasAttribute('inert');
  host.style.pointerEvents = 'none';
  host.setAttribute('inert', '');
  return () => {
    host.style.pointerEvents = previous;
    host.toggleAttribute('inert', inert);
  };
}

export function MapMarker({
  longitude,
  latitude,
  color,
  children,
  popup,
  anchor = 'bottom',
  interactive = true,
  onClick,
}: MapMarkerProps) {
  const theme = useTheme();
  const [open, setOpen] = useState(false);
  if (!interactive && open) setOpen(false);
  const fill = color ?? theme.palette.primary.main;

  const handleClick = (e: { originalEvent?: { stopPropagation?: () => void } }) => {
    e.originalEvent?.stopPropagation?.();
    if (popup) setOpen((v) => !v);
    onClick?.();
  };

  return (
    <>
      <Marker
        ref={interactive ? undefined : decorativeMarker}
        longitude={longitude}
        latitude={latitude}
        anchor={anchor}
        onClick={interactive ? handleClick : undefined}
      >
        {children ?? (
          <svg width="24" height="32" viewBox="0 0 24 32" aria-hidden style={{ display: 'block' }}>
            <path d="M12 0C5.4 0 0 5.4 0 12c0 9 12 20 12 20s12-11 12-20C24 5.4 18.6 0 12 0z" fill={fill} />
            <circle cx="12" cy="12" r="4" fill="#fff" />
          </svg>
        )}
      </Marker>
      {interactive && popup && open && (
        <Popup
          longitude={longitude}
          latitude={latitude}
          anchor="top"
          offset={[0, -32]}
          closeOnClick={false}
          onClose={() => setOpen(false)}
        >
          {popup}
        </Popup>
      )}
    </>
  );
}
