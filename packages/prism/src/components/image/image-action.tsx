'use client';

import type { AriaAttributes, MouseEventHandler, ReactNode, Ref } from 'react';
import Box from '@mui/material/Box';
import ButtonBase from '@mui/material/ButtonBase';
import type { SxProps, Theme } from '@mui/material/styles';
import { CameraIcon } from '../../icons/camera.js';
import { Image } from './image.js';

export interface ImageActionProps extends Pick<AriaAttributes, 'aria-controls' | 'aria-describedby' | 'aria-haspopup'> {
  variant: 'avatar' | 'banner';
  src?: string | null;
  /** Describe the image independently of the button. Empty for decorative previews. */
  alt?: string;
  /** Non-interactive content, such as initials, when the source is absent or fails. */
  fallback?: ReactNode;
  /** Give an empty field the same resting camera opacity as a loaded preview. */
  dimEmpty?: boolean;
  /** Accessible name of the action, e.g. “Change profile photo”. */
  label: string;
  onClick: MouseEventHandler<HTMLButtonElement>;
  disabled?: boolean;
  /** Supply only when this button controls a popup. */
  open?: boolean;
  /** Let a drop target underneath receive pointer events during an external drag. */
  dragging?: boolean;
  id?: string;
  ref?: Ref<HTMLButtonElement>;
  /** Styles for the frame, including responsive dimensions. */
  sx?: SxProps<Theme>;
}

/** Swapping the preview leaves the focused control in place. */
export function ImageAction({
  variant, src, alt = '', fallback, dimEmpty = false, label, onClick, disabled, open, dragging, sx, ref, ...button
}: ImageActionProps) {
  const avatar = variant === 'avatar';
  const source = src?.trim() ?? '';
  return (
    <Image
      src={source}
      alt={alt}
      fallback={fallback != null && (
        <Box component="span" role={alt ? 'img' : undefined} aria-label={alt || undefined} aria-hidden={!alt}
          sx={{ display: 'grid', placeItems: 'center', width: '100%', height: '100%', typography: 'h2' }}>
          {fallback}
        </Box>
      )}
      placeholder={false}
      sx={[
        {
          bgcolor: 'action.hover', minWidth: 44, minHeight: 44, width: avatar ? 96 : '100%',
          aspectRatio: avatar ? '1' : '3 / 1', borderRadius: avatar ? '50%' : 1,
          pointerEvents: dragging ? 'none' : undefined,
        },
        ...(Array.isArray(sx) ? sx : [sx]),
      ]}
      imgSx={{ '@media (prefers-reduced-motion: reduce)': { transition: 'none' } }}
      overlay={loaded => (
        <ButtonBase
          {...button}
          ref={ref}
          type="button"
          disableRipple
          aria-label={label}
          aria-expanded={open}
          disabled={disabled}
          onClick={onClick}
          sx={{
            width: '100%', height: '100%', borderRadius: 'inherit',
            display: 'flex', alignItems: 'center', justifyContent: 'center',
            '&:focus-visible, &.Mui-focusVisible': {
              outline: '2px solid white', outlineOffset: -4, boxShadow: 'inset 0 0 0 5px black',
            },
            // Touch has the same resting affordance. Avoid sticky :hover after a tap.
            '&:active svg, &:focus-visible svg, &.Mui-focusVisible svg': { opacity: 1 },
            '@media (hover: hover)': { '&:hover svg': { opacity: 1 } },
            '@media (prefers-contrast: more), (forced-colors: active)': { '& svg': { opacity: 1 } },
            '@media (forced-colors: active)': {
              '& > span': { color: 'ButtonText', bgcolor: 'ButtonFace', outline: '1px solid ButtonText' },
              '&:focus-visible, &.Mui-focusVisible': { outlineColor: 'Highlight' },
            },
          }}
        >
          <Box component="span" aria-hidden sx={{
            display: 'grid', placeItems: 'center', width: 36, height: 36, borderRadius: '50%',
            color: 'common.white', bgcolor: 'rgba(0,0,0,0.8)',
          }}>
            <CameraIcon sx={{ opacity: !open && (loaded || (dimEmpty && !source)) ? 0.55 : 1 }} />
          </Box>
        </ButtonBase>
      )}
    />
  );
}
