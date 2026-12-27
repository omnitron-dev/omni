'use client';

import type { ReactNode, RefObject } from 'react';
import { Button, IconButton, Stack } from '@mui/material';
import { CloseIcon } from '../../icons/controls.js';

interface PanelProps {
  panel: RefObject<HTMLElement | null>;
  id: string;
  label: string;
  closeLabel: string;
  close: () => void;
  header: ReactNode;
  children: ReactNode;
}

/** Both panels keep the document mounted, including on narrow article pages. */
export function ReviewPanel({ panel, id, label, closeLabel, close, header, children }: PanelProps) {
  return (
    <Stack
      component="aside"
      id={id}
      aria-label={label}
      className="prism-discussions__panel"
      ref={panel}
      spacing={1.5}
      onKeyDown={(event) => {
        if (event.key === 'Escape' && !event.nativeEvent.isComposing) {
          event.stopPropagation();
          close();
        }
      }}
      sx={{
        border: 1,
        borderColor: 'divider',
        borderRadius: 1,
        p: 1.5,
        bgcolor: 'background.paper',
        scrollPaddingBlockStart: '4rem',
        '& .MuiButton-root': { textTransform: 'none', fontWeight: 550 },
      }}
    >
      <Stack
        direction="row"
        useFlexGap
        sx={{
          flexWrap: 'wrap',
          alignItems: 'center',
          gap: 0.5,
          position: 'sticky',
          top: 0,
          bgcolor: 'background.paper',
          zIndex: 1,
        }}
      >
        {header}
        <IconButton sx={{ marginInlineStart: 'auto' }} size="small" aria-label={closeLabel} onClick={close}>
          <CloseIcon fontSize="small" />
        </IconButton>
      </Stack>
      {children}
    </Stack>
  );
}

export interface ReviewActionLabels {
  writeDiscussionError: string;
  retryDiscussion: string;
  dismissDiscussion: string;
}

export function DeliveryError({
  labels,
  disabled,
  retry,
  dismiss,
}: {
  labels: ReviewActionLabels;
  disabled: boolean;
  retry: () => void;
  dismiss: () => void;
}) {
  return (
    <div role="alert">
      {labels.writeDiscussionError}
      <Button disabled={disabled} onClick={retry}>
        {labels.retryDiscussion}
      </Button>
      <Button disabled={disabled} onClick={dismiss}>
        {labels.dismissDiscussion}
      </Button>
    </div>
  );
}
