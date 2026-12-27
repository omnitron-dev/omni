'use client';

import { useId, type ReactNode } from 'react';
import Dialog, { type DialogProps } from '@mui/material/Dialog';
import DialogActions from '@mui/material/DialogActions';
import DialogContent from '@mui/material/DialogContent';
import DialogTitle from '@mui/material/DialogTitle';
import { useOverlayFocusReturn } from '../../core/hooks/use-overlay-focus-return.js';

export interface ReviewDialogProps {
  open: boolean;
  title: ReactNode;
  children: ReactNode;
  actions: ReactNode;
  /** Omit while the host cannot safely dismiss this review. */
  onClose?: (() => void) | undefined;
  contentBusy?: boolean;
  maxWidth?: DialogProps['maxWidth'];
}

/**
 * Keep the decision and the heading in view while scrolling a review.
 * The host provides the actions, their permissions and the safe initial
 * focus. Keep long resource identifiers in the body with the evidence.
 */
export function ReviewDialog({
  open,
  title,
  children,
  actions,
  onClose,
  contentBusy,
  maxWidth = 'sm',
}: ReviewDialogProps) {
  const titleId = useId();
  const restore = useOverlayFocusReturn(open, { waitForExit: true });
  return (
    <Dialog
      open={open}
      fullWidth
      maxWidth={maxWidth}
      scroll="paper"
      aria-labelledby={titleId}
      onClose={onClose}
      disableRestoreFocus
      slotProps={{
        transition: { onExited: restore },
        paper: {
          sx: {
            m: { xs: 1, sm: 3 },
            width: { xs: 'calc(100% - 16px)', sm: 'calc(100% - 48px)' },
            maxHeight: 'min(calc(100% - 16px), calc(100dvh - 16px - env(keyboard-inset-height, 0px)))',
            overflowWrap: 'anywhere',
            '& .MuiButton-root': { whiteSpace: 'normal', textTransform: 'none', maxWidth: '100%' },
          },
        },
      }}
    >
      <DialogTitle
        id={titleId}
        sx={{
          px: { xs: 1.5, sm: 3 },
          py: { xs: 1.25, sm: 1.75 },
          lineHeight: 1.35,
        }}
      >
        {title}
      </DialogTitle>
      <DialogContent
        dividers
        role="region"
        aria-labelledby={titleId}
        aria-busy={contentBusy}
        tabIndex={0}
        sx={{
          px: { xs: 1.5, sm: 3 },
          py: { xs: 1.5, sm: 2 },
          minWidth: 0,
          minHeight: 48,
          overscrollBehavior: 'contain',
          '&:focus-visible': { outline: '2px solid', outlineColor: 'primary.main', outlineOffset: -2 },
        }}
      >
        {children}
      </DialogContent>
      <DialogActions
        disableSpacing
        sx={{
          flexWrap: 'wrap',
          gap: { xs: 0.5, sm: 1 },
          px: { xs: 1, sm: 2 },
          py: 1,
          '& > *': { minWidth: 0, maxWidth: '100%', overflowWrap: 'anywhere' },
          '& > .MuiButton-root': { flex: { xs: '1 0 auto', sm: '0 0 auto' }, minHeight: 40 },
        }}
      >
        {actions}
      </DialogActions>
    </Dialog>
  );
}
