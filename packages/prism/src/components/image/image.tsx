'use client';

/**
 * Image Component
 *
 * Enhanced image component with lazy loading, aspect ratio, and fallback support.
 *
 * @module components/image
 */

import type { ReactNode, ImgHTMLAttributes, Ref } from 'react';
import { useState, useRef } from 'react';
import Box from '@mui/material/Box';
import { styled, alpha } from '@mui/material/styles';
import type { SxProps, Theme, Breakpoint } from '@mui/material/styles';

// =============================================================================
// TYPES
// =============================================================================

export type AspectRatio = '2/3' | '3/2' | '4/3' | '3/4' | '16/9' | '9/16' | '21/9' | '1/1' | `${number}/${number}`;

export interface ImageProps extends Omit<ImgHTMLAttributes<HTMLImageElement>, 'onError'> {
  /** Image source URL */
  src: string;
  /** Alt text */
  alt: string;
  /** Aspect ratio (auto-sizes based on width) */
  ratio?: AspectRatio | Partial<Record<Breakpoint, AspectRatio>>;
  /** Fallback content on error */
  fallback?: ReactNode;
  /** Fallback image URL */
  fallbackSrc?: string;
  /** Disable lazy loading */
  disableLazy?: boolean;
  /** Object fit style */
  objectFit?: 'cover' | 'contain' | 'fill' | 'none' | 'scale-down';
  /** Show loading placeholder */
  placeholder?: boolean;
  /** Overlay content, optionally derived from the current image request. */
  overlay?: ReactNode | ((loaded: boolean) => ReactNode);
  /** Additional styles */
  sx?: SxProps<Theme>;
  /** Image styles */
  imgSx?: SxProps<Theme>;
  /** Called when image loads */
  onLoad?: () => void;
  /** Called when image fails to load */
  onError?: () => void;
}

// =============================================================================
// STYLED COMPONENTS
// =============================================================================

interface ImageRootProps {
  ownerState: {
    ratio?: AspectRatio | Partial<Record<Breakpoint, AspectRatio>>;
    hasError: boolean;
  };
}

const ImageRoot = styled(Box, {
  shouldForwardProp: (prop) => prop !== 'ownerState',
})<ImageRootProps>(({ theme, ownerState }) => {
  const { ratio, hasError } = ownerState;

  const getRatioStyles = () => {
    if (!ratio) return {};

    if (typeof ratio === 'string') {
      return {
        width: '100%',
        aspectRatio: ratio,
      };
    }

    // Responsive ratio
    const breakpointStyles: Record<string, string | Record<string, string>> = { width: '100%' };
    for (const [bp, r] of Object.entries(ratio)) {
      if (bp === 'xs') {
        breakpointStyles.aspectRatio = r;
      } else {
        breakpointStyles[theme.breakpoints.up(bp as Breakpoint)] = {
          aspectRatio: r,
        };
      }
    }
    return breakpointStyles;
  };

  return {
    position: 'relative',
    display: 'block',
    overflow: 'hidden',
    borderRadius: 'inherit',
    ...getRatioStyles(),
    ...(hasError && {
      backgroundColor: alpha(theme.palette.grey[500], 0.08),
    }),
  };
});
const StyledImg = styled('img')(() => ({
  width: '100%',
  height: '100%',
  objectFit: 'cover',
  display: 'block',
}));

const PlaceholderBox = styled(Box)(({ theme }) => ({
  position: 'absolute',
  top: 0,
  left: 0,
  width: '100%',
  height: '100%',
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  backgroundColor: alpha(theme.palette.grey[500], 0.08),
  '&::after': {
    content: '""',
    width: 32,
    height: 32,
    borderRadius: '50%',
    border: '3px solid',
    borderColor: alpha(theme.palette.grey[500], 0.16),
    borderTopColor: theme.palette.primary.main,
    animation: 'spin 1s linear infinite',
    '@keyframes spin': {
      from: { transform: 'rotate(0deg)' },
      to: { transform: 'rotate(360deg)' },
    },
  },
}));

const OverlayBox = styled(Box)(() => ({
  position: 'absolute',
  borderRadius: 'inherit',
  top: 0,
  left: 0,
  width: '100%',
  height: '100%',
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
}));

const FallbackBox = styled(Box)(({ theme }) => ({
  width: '100%',
  height: '100%',
  minHeight: 100,
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  color: theme.palette.text.disabled,
}));

// =============================================================================
// COMPONENT
// =============================================================================

interface ImageRequest extends Pick<ImageProps, 'src' | 'srcSet' | 'sizes' | 'crossOrigin' | 'referrerPolicy'> {
  generation: number;
  backup?: string;
  status: 'loading' | 'loaded' | 'failed';
}

/**
 * Image - Enhanced image component with lazy loading and fallback.
 *
 * @example
 * ```tsx
 * <Image
 *   src="/avatar.jpg"
 *   alt="User avatar"
 *   ratio="1/1"
 *   sx={{ width: 100, borderRadius: 1 }}
 * />
 * ```
 *
 * @example
 * ```tsx
 * // With aspect ratio
 * <Image
 *   src="/banner.jpg"
 *   alt="Banner"
 *   ratio="16/9"
 * />
 * ```
 *
 * @example
 * ```tsx
 * // With fallback
 * <Image
 *   src="/product.jpg"
 *   alt="Product"
 *   fallback={<ProductPlaceholder />}
 * />
 * ```
 */
export function Image({
  src,
  srcSet,
  sizes,
  alt,
  ratio,
  fallback,
  fallbackSrc,
  disableLazy = false,
  objectFit = 'cover',
  placeholder = true,
  overlay,
  sx,
  imgSx,
  onLoad,
  onError,
  ref,
  ...imgProps
}: ImageProps & { ref?: Ref<HTMLDivElement> }) {
  const image = useRef<HTMLImageElement>(null);
  const { crossOrigin, referrerPolicy } = imgProps;
  const source = { src, srcSet, sizes, crossOrigin, referrerPolicy };
  const [request, setRequest] = useState<ImageRequest>({ ...source, generation: 0, status: 'loading' });
  const sameSource = request.src === src && request.srcSet === srcSet && request.sizes === sizes
    && request.crossOrigin === crossOrigin && request.referrerPolicy === referrerPolicy;
  const fallbackUrl = fallbackSrc && (srcSet || fallbackSrc !== src) ? fallbackSrc : undefined;
  const primaryFailed = sameSource && (request.status === 'failed' || !!request.backup);
  const backup = primaryFailed ? fallbackUrl : undefined;

  // Reset before React commits children. An effect would briefly pair the
  // new description with old pixels, even on a quick A -> B -> A change.
  if (!sameSource || request.backup !== backup) {
    setRequest({
      ...source,
      generation: request.generation + 1,
      backup,
      status: primaryFailed && !backup ? 'failed' : 'loading',
    });
  }

  const hasError = request.status === 'failed';
  const isLoaded = request.status === 'loaded';

  const ownerState = {
    ratio,
    hasError,
  };

  const showFallback = Boolean(fallback) && (hasError || (!src && !srcSet));

  return (
    <ImageRoot ref={ref} ownerState={ownerState} sx={sx}>
      {/* Loading placeholder */}
      {placeholder && !showFallback && !isLoaded && !hasError && <PlaceholderBox />}

      {/* Main image */}
      {showFallback ? (
        <FallbackBox sx={overlay ? { minHeight: 0, height: '100%' } : undefined}>{fallback}</FallbackBox>
      ) : (src || srcSet) && (
        <StyledImg
          key={request.generation}
          ref={image}
          src={hasError ? undefined : backup ?? src}
          srcSet={backup || hasError ? undefined : srcSet}
          sizes={backup || hasError ? undefined : sizes}
          alt={alt}
          loading={disableLazy ? 'eager' : 'lazy'}
          onLoad={(event) => {
            if (event.currentTarget !== image.current || hasError) return;
            setRequest({ ...request, status: 'loaded' });
            onLoad?.();
          }}
          onError={(event) => {
            if (event.currentTarget !== image.current || hasError) return;
            setRequest(
              backup || !fallbackUrl
                ? { ...request, status: 'failed' }
                : { ...request, generation: request.generation + 1, backup: fallbackUrl, status: 'loading' },
            );
            onError?.();
          }}
          sx={[
            {
              objectFit,
              opacity: isLoaded ? 1 : 0,
              transition: 'opacity 300ms ease-in-out',
            },
            ...(Array.isArray(imgSx) ? imgSx : [imgSx]),
          ]}
          {...imgProps}
        />
      )}

      {/* Overlay */}
      {overlay && <OverlayBox>{typeof overlay === 'function' ? overlay(isLoaded) : overlay}</OverlayBox>}
    </ImageRoot>
  );
}

// =============================================================================
// DEFAULT FALLBACK
// =============================================================================

function DefaultImageIcon() {
  return (
    <Box component="svg" viewBox="0 0 24 24" sx={{ width: 48, height: 48, opacity: 0.5 }}>
      <path
        fill="currentColor"
        d="M21 19V5c0-1.1-.9-2-2-2H5c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h14c1.1 0 2-.9 2-2zM8.5 13.5l2.5 3.01L14.5 12l4.5 6H5l3.5-4.5z"
      />
    </Box>
  );
}

/**
 * ImageWithDefault - Image with default fallback icon.
 */
export function ImageWithDefault(props: ImageProps): ReactNode {
  return <Image fallback={<DefaultImageIcon />} {...props} />;
}
