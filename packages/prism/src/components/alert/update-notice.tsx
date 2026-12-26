'use client';

import { useId, type ReactNode } from 'react';
import Box from '@mui/material/Box';
import CircularProgress from '@mui/material/CircularProgress';
import Modal from '@mui/material/Modal';
import Paper from '@mui/material/Paper';
import Typography from '@mui/material/Typography';
import { useOverlayFocusReturn } from '../../core/hooks/use-overlay-focus-return.js';
import { Alert } from './alert.js';

export type UpdateNoticeProps = {
  children: ReactNode;
  action?: ReactNode;
} & (
  | { kind: 'scheduled' | 'available' | 'load-error'; title?: ReactNode }
  | { kind: 'holding' | 'unconfirmed'; title: ReactNode }
);

const actions = {
  display: 'flex',
  flexWrap: 'wrap',
  alignItems: 'center',
  gap: 1,
  minWidth: 0,
  maxWidth: '100%',
  '& > *': { minWidth: 0, maxWidth: '100%', whiteSpace: 'normal', overflowWrap: 'anywhere' },
} as const;

/** The host supplies the wording and decides when the page is safe to use again. */
export function UpdateNotice({ kind, title, children, action }: UpdateNoticeProps): ReactNode {
  const titleId = useId();
  const bodyId = useId();
  const blocking = kind === 'holding' || kind === 'unconfirmed';
  useOverlayFocusReturn(blocking);

  if (!blocking) {
    return (
      <Alert
        role="status"
        severity={kind === 'available' ? 'info' : 'warning'}
        variant="soft"
        title={title}
        action={action}
        sx={{
          minWidth: 0,
          borderRadius: 0,
          alignItems: 'center',
          flexWrap: 'wrap',
          overflowWrap: 'anywhere',
          columnGap: 1,
          py: 0.75,
          '& .MuiAlert-icon': { m: 0, py: 0.5, alignSelf: 'flex-start' },
          '& .MuiAlert-message': { flex: '1 1 12rem', py: 0.5 },
          '& .MuiAlert-action': {
            ...actions,
            m: 0,
            p: 0,
            marginInlineStart: 'auto',
            justifyContent: 'flex-end',
          },
        }}
      >
        {children}
      </Alert>
    );
  }

  // Modal traps focus and locks the background. Escape and backdrop clicks
  // cannot dismiss this notice while the host still requires it.
  return (
    <Modal
      open
      disableRestoreFocus
      slotProps={{ backdrop: { transitionDuration: 0 } }}
      sx={{
        zIndex: (theme) => Math.max(theme.zIndex.tooltip, theme.zIndex.modal, theme.zIndex.snackbar) + 1,
        height: 'calc(100dvh - env(keyboard-inset-height, 0px))',
        maxHeight: '100%',
      }}
    >
      <Paper
        role="alertdialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={bodyId}
        aria-live="polite"
        tabIndex={-1}
        elevation={16}
        sx={{
          position: 'absolute',
          top: '50%',
          left: '50%',
          transform: 'translate(-50%, -50%)',
          boxSizing: 'border-box',
          width: 'min(480px, calc(100% - 32px))',
          maxHeight: 'calc(100% - 32px)',
          overflowY: 'auto',
          overscrollBehavior: 'contain',
          overflowWrap: 'anywhere',
          textAlign: 'center',
          p: { xs: 2, sm: 3 },
          borderRadius: 2,
          '&:focus-visible': { outline: '2px solid', outlineColor: 'primary.main', outlineOffset: 2 },
        }}
      >
        {kind === 'holding' && (
          <CircularProgress
            aria-hidden="true"
            size={28}
            sx={{ mb: 1.5, '@media (prefers-reduced-motion: reduce)': { display: 'none' } }}
          />
        )}
        <Typography component="h2" variant="h6" id={titleId}>
          {title}
        </Typography>
        <Typography
          component="div"
          variant="body2"
          id={bodyId}
          sx={{ mt: 1, color: 'text.secondary', whiteSpace: 'pre-line' }}
        >
          {children}
        </Typography>
        {action != null && typeof action !== 'boolean' && (
          <Box sx={{ ...actions, mt: 2, justifyContent: 'center' }}>{action}</Box>
        )}
      </Paper>
    </Modal>
  );
}
