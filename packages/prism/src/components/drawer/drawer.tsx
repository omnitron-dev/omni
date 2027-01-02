'use client';

/**
 * Drawer Component
 *
 * Enhanced drawer/side panel with custom styling.
 *
 * @module components/drawer
 */

import { useId, type ReactNode } from 'react';
import { useOverlayFocusReturn, type OverlayFocusReturnOptions } from '../../core/hooks/use-overlay-focus-return.js';
import MuiDrawer from '@mui/material/Drawer';
import useMediaQuery from '@mui/material/useMediaQuery';
import Box from '@mui/material/Box';
import IconButton from '@mui/material/IconButton';
import Typography from '@mui/material/Typography';
import Divider from '@mui/material/Divider';
import type { PaperProps } from '@mui/material/Paper';
import type { SxProps, Theme } from '@mui/material/styles';

/**
 * Drawer anchor positions.
 */
export type DrawerAnchor = 'left' | 'right' | 'top' | 'bottom';

/**
 * Props for Drawer component.
 */
export interface DrawerProps {
  /** Whether the drawer is open */
  open?: boolean;
  /** Drawer anchor position */
  anchor?: DrawerAnchor;
  /** Drawer title */
  title?: ReactNode;
  /** Drawer width (for left/right anchors) */
  width?: number | string;
  /** Drawer height (for top/bottom anchors) */
  height?: number | string;
  /** Show close button */
  showCloseButton?: boolean;
  /** Close button icon */
  closeIcon?: ReactNode;
  /** Localized accessible name for the close button. */
  closeLabel?: string;
  /** Header actions */
  headerActions?: ReactNode;
  /** Footer content */
  footer?: ReactNode;
  /** Drawer content */
  children?: ReactNode;
  /** On close handler */
  onClose?: () => void;
  /** Explicit opener for temporary drawers on platforms that do not focus a tapped button. */
  returnFocusRef?: OverlayFocusReturnOptions['returnFocusRef'];
  /** One alternative or an ordered list. The first visible, focusable control wins. */
  fallbackFocusRef?: OverlayFocusReturnOptions['fallbackFocusRef'];
  /** Variant: permanent, persistent, or temporary */
  variant?: 'permanent' | 'persistent' | 'temporary';
  /** Props for the Paper component */
  PaperProps?: Partial<PaperProps>;
  /** Custom sx props */
  sx?: SxProps<Theme>;
}

/**
 * Default close icon.
 */
function DefaultCloseIcon(): ReactNode {
  return (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor">
      <path d="M19 6.41L17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z" />
    </svg>
  );
}

/**
 * Drawer - Enhanced drawer/side panel.
 *
 * @example
 * ```tsx
 * <Drawer
 *   open={isOpen}
 *   onClose={() => setIsOpen(false)}
 *   title="Edit Profile"
 *   anchor="right"
 *   width={400}
 * >
 *   <ProfileForm />
 * </Drawer>
 * ```
 */
export function Drawer({
  open,
  anchor = 'right',
  title,
  width = 320,
  height = 'auto',
  showCloseButton = true,
  closeIcon,
  closeLabel = 'Close drawer',
  headerActions,
  footer,
  children,
  onClose,
  returnFocusRef,
  fallbackFocusRef,
  variant = 'temporary',
  PaperProps,
  sx,
}: DrawerProps): ReactNode {
  const isHorizontal = anchor === 'left' || anchor === 'right';
  const drawerSize = isHorizontal ? { width } : { height };
  const temporary = variant === 'temporary';
  const titleId = useId();
  const labelByTitle = temporary && title && !PaperProps?.['aria-label'] && !PaperProps?.['aria-labelledby'];
  const reducedMotion = useMediaQuery('(prefers-reduced-motion: reduce)');
  const onExited = useOverlayFocusReturn(temporary && !!open, { returnFocusRef, fallbackFocusRef, waitForExit: true });

  return (
    <MuiDrawer
      open={open}
      anchor={anchor}
      variant={variant}
      onClose={open ? onClose : undefined}
      ModalProps={temporary ? {
        disableRestoreFocus: true,
        // MUI releases the trap before Slide finishes. Never tab into the
        // still aria-hidden page in between, or activate a departing control.
        onKeyDownCapture: open ? undefined : (event) => {
          if (event.key === 'Tab' || event.key === 'Enter' || event.key === ' ') event.preventDefault();
        },
      } : undefined}
      transitionDuration={reducedMotion ? 0 : { enter: 300, exit: 250 }}
      sx={sx}
      slotProps={{
        backdrop: { sx: { backdropFilter: 'blur(2px)' } },
        transition: temporary ? { onExited } : undefined,
        paper: {
          ...(labelByTitle && { 'aria-labelledby': titleId }),
          sx: {
            ...drawerSize,
            maxWidth: '100%',
            boxSizing: 'border-box',
            display: 'flex',
            flexDirection: 'column',
            pointerEvents: temporary && !open ? 'none' : undefined,
          },
          ...PaperProps,
        }
      }}>
      {/* Header */}
      {(title || showCloseButton || headerActions) && (
        <>
          <Box
            sx={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              flexShrink: 0,
              gap: 1,
              p: 2,
              minHeight: 64,
            }}
          >
            {title && (
              <Typography id={titleId} variant="h6" component="div" sx={{ minWidth: 0, overflowWrap: 'anywhere' }}>
                {title}
              </Typography>
            )}
            <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, marginInlineStart: 'auto', flexShrink: 0 }}>
              {headerActions}
              {showCloseButton && onClose && (
                <IconButton onClick={onClose} size="small" aria-label={closeLabel} sx={{ minWidth: 44, minHeight: 44 }}>
                  {closeIcon ?? <DefaultCloseIcon />}
                </IconButton>
              )}
            </Box>
          </Box>
          <Divider />
        </>
      )}
      {/* Content */}
      <Box
        sx={{
          flex: 1,
          overflow: 'auto',
          overscrollBehavior: 'contain',
          p: 2,
        }}
      >
        {children}
      </Box>
      {/* Footer */}
      {footer && (
        <>
          <Divider />
          <Box sx={{ p: 2 }}>{footer}</Box>
        </>
      )}
    </MuiDrawer>
  );
}
