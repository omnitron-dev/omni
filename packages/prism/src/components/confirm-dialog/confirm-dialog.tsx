'use client';

/**
 * Confirm Dialog Component
 *
 * Reusable confirmation dialog with customizable actions.
 * Implements WCAG 2.1 accessibility with proper ARIA attributes.
 *
 * @module components/confirm-dialog
 */

import { useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import Dialog from '@mui/material/Dialog';
import DialogTitle from '@mui/material/DialogTitle';
import DialogContent from '@mui/material/DialogContent';
import DialogContentText from '@mui/material/DialogContentText';
import DialogActions from '@mui/material/DialogActions';
import Button from '@mui/material/Button';
import type { SxProps, Theme } from '@mui/material/styles';
import { mobileDialogSheetSx } from '../../theme/components/Dialog.js';

// =============================================================================
// TYPES
// =============================================================================

export interface ConfirmDialogProps {
  /** Whether the dialog is open */
  open: boolean;
  /** Called when dialog should close */
  onClose: () => void;
  /** Called when user confirms */
  onConfirm: () => void | Promise<void>;
  /** Dialog title */
  title?: string;
  /** Dialog content/message */
  content?: ReactNode;
  /** Confirm button text */
  confirmLabel?: string;
  /** Cancel button text */
  cancelLabel?: string;
  /** Confirm button color */
  confirmColor?: 'primary' | 'secondary' | 'error' | 'warning' | 'info' | 'success';
  /** Loading state for async confirm */
  loading?: boolean;
  /** Disable confirm button */
  disabled?: boolean;
  /** Maximum width of dialog */
  maxWidth?: 'xs' | 'sm' | 'md' | 'lg' | 'xl' | false;
  /** Fit the content in a bottom sheet below the theme's sm breakpoint. */
  mobileSheet?: boolean;
  /** Additional styles for dialog */
  sx?: SxProps<Theme>;
}

// =============================================================================
// COMPONENT
// =============================================================================

/**
 * ConfirmDialog - Reusable confirmation dialog.
 *
 * @example
 * ```tsx
 * const [open, setOpen] = useState(false);
 *
 * <ConfirmDialog
 *   open={open}
 *   onClose={() => setOpen(false)}
 *   onConfirm={handleDelete}
 *   title="Delete item?"
 *   content="This action cannot be undone."
 *   confirmColor="error"
 *   confirmLabel="Delete"
 * />
 * ```
 *
 * @example
 * ```tsx
 * // With async confirm
 * <ConfirmDialog
 *   open={open}
 *   onClose={() => setOpen(false)}
 *   onConfirm={async () => {
 *     await deleteItem();
 *     setOpen(false);
 *   }}
 *   loading={isDeleting}
 *   title="Confirm deletion"
 * />
 * ```
 */
export function ConfirmDialog({
  open,
  onClose,
  onConfirm,
  title = 'Confirm',
  content,
  confirmLabel = 'Confirm',
  cancelLabel = 'Cancel',
  confirmColor = 'primary',
  loading = false,
  disabled = false,
  maxWidth = 'xs',
  mobileSheet = false,
  sx,
}: ConfirmDialogProps): ReactNode {
  const titleId = useId();
  const descriptionId = useId();

  // A second event can arrive before React commits the disabled buttons,
  // including a click dispatched inside the first callback.
  const acting = useRef(false);
  const [confirming, setConfirming] = useState(false);
  const busy = loading || confirming;
  const actions = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    // Disabling the focused button can send focus to the document body.
    // This also happens when permission is revoked before confirmation.
    // Leave Cancel focused if only the confirmation became unavailable.
    const bar = actions.current;
    const active = bar?.ownerDocument.activeElement;
    if (open && active && bar?.contains(active) && (busy || (disabled && active.matches(':disabled')))) {
      bar.closest<HTMLElement>('[role="dialog"]')?.focus({ preventScroll: true });
    }
  }, [open, busy, disabled]);

  const handleAction = (confirm: boolean) => {
    if (!open || busy || acting.current || (confirm && disabled)) return;
    acting.current = true;
    let result: void | Promise<void> = undefined;
    try {
      if (confirm) result = onConfirm();
      else onClose();
    } finally {
      // Keep synchronous actions guarded for this turn, including throws.
      // A pending confirmation stays guarded until its own promise settles.
      if (result) setConfirming(true);
      const release = () => {
        acting.current = false;
        if (result) setConfirming(false);
      };
      // The caller owns error reporting. Synchronous errors still propagate.
      void Promise.resolve(result).then(release, release);
    }
  };
  const handleClose = () => handleAction(false);

  return (
    <Dialog
      open={open}
      onClose={busy ? undefined : handleClose}
      maxWidth={maxWidth}
      fullWidth
      aria-labelledby={titleId}
      aria-describedby={content ? descriptionId : undefined}
      sx={mobileSheet ? [mobileDialogSheetSx, ...(Array.isArray(sx) ? sx : [sx ?? {}])] : sx}
    >
      <DialogTitle id={titleId}>{title}</DialogTitle>

      {content && (
        <DialogContent>
          {typeof content === 'string' ? (
            <DialogContentText id={descriptionId}>{content}</DialogContentText>
          ) : (
            <div id={descriptionId}>{content}</div>
          )}
        </DialogContent>
      )}

      <DialogActions
        ref={actions}
        sx={{ px: 3, pb: 2 }}
        onKeyDown={(event) => {
          // Holding Enter can generate new native clicks after a synchronous action has settled.
          if (event.key === 'Enter' && event.repeat) event.preventDefault();
        }}
      >
        <Button onClick={handleClose} color="inherit" disabled={busy} variant="outlined">
          {cancelLabel}
        </Button>

        <Button onClick={() => handleAction(true)} color={confirmColor} variant="contained" loading={busy} disabled={disabled}>
          {confirmLabel}
        </Button>
      </DialogActions>
    </Dialog>
  );
}

// =============================================================================
// DELETE DIALOG
// =============================================================================

export interface DeleteDialogProps extends Omit<ConfirmDialogProps, 'confirmColor'> {
  /** Name of the item being deleted */
  itemName?: string;
}

/**
 * DeleteDialog - Specialized confirmation for delete actions.
 *
 * @example
 * ```tsx
 * <DeleteDialog
 *   open={open}
 *   onClose={() => setOpen(false)}
 *   onConfirm={handleDelete}
 *   itemName="Project Alpha"
 * />
 * ```
 */
export function DeleteDialog({ itemName, title, content, confirmLabel, ...props }: DeleteDialogProps): ReactNode {
  return (
    <ConfirmDialog
      {...props}
      title={title ?? (itemName ? `Delete "${itemName}"?` : 'Delete item?')}
      content={content ?? 'This action cannot be undone. Are you sure you want to proceed?'}
      confirmLabel={confirmLabel ?? 'Delete'}
      confirmColor="error"
    />
  );
}
