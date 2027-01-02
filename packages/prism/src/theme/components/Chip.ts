/**
 * Chip Component Overrides
 *
 * MUI Chip customization with custom variants: soft, dashed.
 * Follows MUI v7 best practices: chipClasses selectors, slot-based styleOverrides,
 * variants inside styleOverrides.root.
 *
 * @module theme/components/Chip
 */

import type { Components, Theme, ChipProps, ComponentsVariants } from '@mui/material';
import type { ComponentsConfig } from '../../types/theme.js';

import { chipClasses, getChipUtilityClass } from '@mui/material/Chip';

import { pxToRem } from '../../utils/font.js';
import { getDensityMultiplier } from './theme-utils.js';
import { semanticSurfaceStyles } from '../semantic-surface.js';

// =============================================================================
// MODULE AUGMENTATION
// =============================================================================

declare module '@mui/material/Chip' {
  interface ChipPropsVariantOverrides {
    /** Soft variant - subtle background with colored text */
    soft: true;
    /** Dashed variant - dashed border */
    dashed: true;
  }

  interface ChipPropsColorOverrides {
    /** Neutral color option */
    neutral: true;
  }

  interface ChipPropsSizeOverrides {
    /** Extra-small size */
    xSmall: true;
  }
}

// =============================================================================
// HELPERS
// =============================================================================

type PaletteColorKey = 'primary' | 'secondary' | 'info' | 'success' | 'warning' | 'error';
const chipColors: PaletteColorKey[] = ['primary', 'secondary', 'info', 'success', 'warning', 'error'];

type ChipVariants = ComponentsVariants<Theme>['MuiChip'];

const chipHeight = { xSmall: 20, small: 24, medium: 32 };

/** Let only the label wrap. Keep the native Chip controls and focus target. */
export function multilineChipSx(theme: Theme) {
  const density = theme.prism?.densityMultiplier ?? 1;
  return {
    minWidth: 0,
    maxWidth: '100%',
    height: 'auto',
    minHeight: pxToRem(chipHeight.medium * density),
    [`&.${chipClasses.sizeSmall}`]: { minHeight: pxToRem(chipHeight.small * density) },
    [`&.${getChipUtilityClass('sizeXSmall')}`]: { minHeight: pxToRem(chipHeight.xSmall) },
    [`& > .${chipClasses.label}`]: {
      minWidth: 0,
      whiteSpace: 'normal',
      overflowWrap: 'anywhere',
      overflow: 'visible',
      textOverflow: 'clip',
      py: 0.25,
    },
    [`& > .${chipClasses.icon}, & > .${chipClasses.avatar}, & > .${chipClasses.deleteIcon}`]: { flexShrink: 0 },
  } as const;
}

// =============================================================================
// SOFT VARIANT
// =============================================================================

const softVariants = [
  ...chipColors.map((color) => ({
    props: (props: ChipProps) => props.variant === 'soft' && props.color === color,
    style: ({ theme }: { theme: Theme }) => semanticSurfaceStyles(theme, color),
  })),
  // Neutral soft variant
  {
    props: (props: ChipProps) => props.variant === 'soft' && props.color === 'neutral',
    style: ({ theme }: { theme: Theme }) => ({
      backgroundColor: theme.vars?.palette.background.elevation2 || theme.palette.grey[100],
      color: theme.vars?.palette.text.primary || theme.palette.text.primary,
    }),
  },
  // Default soft variant (no color specified)
  {
    props: (props: ChipProps) => props.variant === 'soft' && !props.color,
    style: ({ theme }: { theme: Theme }) => ({
      backgroundColor: theme.vars?.palette.background.elevation2 || theme.palette.grey[100],
      color: theme.vars?.palette.text.primary || theme.palette.text.primary,
    }),
  },
] satisfies ChipVariants;

// =============================================================================
// DASHED VARIANT
// =============================================================================

const dashedVariants = [
  ...chipColors.map((color) => ({
    props: (props: ChipProps) => props.variant === 'dashed' && props.color === color,
    style: ({ theme }: { theme: Theme }) => ({
      border: `1px dashed ${theme.vars?.palette[color]?.main || theme.palette[color].main}`,
      backgroundColor: 'transparent',
      color: theme.vars?.palette[color]?.main || theme.palette[color].main,
    }),
  })),
  // Neutral dashed variant
  {
    props: (props: ChipProps) => props.variant === 'dashed' && props.color === 'neutral',
    style: ({ theme }: { theme: Theme }) => ({
      border: `1px dashed ${theme.vars?.palette.divider || theme.palette.divider}`,
      backgroundColor: 'transparent',
      color: theme.vars?.palette.text.primary || theme.palette.text.primary,
    }),
  },
] satisfies ChipVariants;

// =============================================================================
// OUTLINED NEUTRAL VARIANT
// =============================================================================

const outlinedNeutralVariant = [
  {
    props: (props: ChipProps) => props.variant === 'outlined' && props.color === 'neutral',
    style: ({ theme }: { theme: Theme }) => ({
      borderColor: theme.vars?.palette.divider || theme.palette.divider,
      color: theme.vars?.palette.text.primary || theme.palette.text.primary,
    }),
  },
] satisfies ChipVariants;

// =============================================================================
// FILLED NEUTRAL VARIANT
// =============================================================================

const filledNeutralVariant = [
  {
    props: (props: ChipProps) => props.variant === 'filled' && props.color === 'neutral',
    style: ({ theme }: { theme: Theme }) => ({
      backgroundColor: theme.vars?.palette.grey[300] || theme.palette.grey[300],
      color: theme.vars?.palette.text.primary || theme.palette.text.primary,
    }),
  },
] satisfies ChipVariants;

// =============================================================================
// DISABLED VARIANTS
// =============================================================================

const disabledVariants = [
  {
    props: {},
    style: ({ theme }: { theme: Theme }) => ({
      [`&.${chipClasses.disabled}`]: {
        opacity: 1,
        color: theme.vars?.palette.action.disabled || theme.palette.action.disabled,
        [`&:not(.${chipClasses.outlined})`]: {
          backgroundColor: theme.vars?.palette.action.disabledBackground || theme.palette.action.disabledBackground,
        },
        [`&.${chipClasses.outlined}`]: {
          borderColor: theme.vars?.palette.action.disabledBackground || theme.palette.action.disabledBackground,
        },
      },
    }),
  },
] satisfies ChipVariants;

// =============================================================================
// XSMALL SIZE VARIANT
// =============================================================================

const xSmallVariant = [
  {
    props: { size: 'xSmall' as const },
    style: {
      height: pxToRem(chipHeight.xSmall),
      fontSize: '0.6875rem',
      padding: '0 6px',
    },
  },
] satisfies ChipVariants;

// =============================================================================
// MAIN EXPORT
// =============================================================================

export function createChipOverrides(config: ComponentsConfig): Components<Theme>['MuiChip'] {
  const { borderRadius, density } = config;
  const densityMultiplier = getDensityMultiplier(density);

  return {
    styleOverrides: {
      root: {
        borderRadius,
        fontWeight: 500,
        // Compact density can be shorter than one native label line.
        // Preserve that line and both border edges without shrinking the type.
        minHeight: 'calc(1lh + 2px)',
        variants: [
          ...softVariants,
          ...dashedVariants,
          ...outlinedNeutralVariant,
          ...filledNeutralVariant,
          ...disabledVariants,
          ...xSmallVariant,
        ],
      },
      sizeSmall: {
        height: pxToRem(chipHeight.small * densityMultiplier),
      },
      sizeMedium: {
        height: pxToRem(chipHeight.medium * densityMultiplier),
      },
      label: {
        fontWeight: 500,
      },
      icon: {
        fontSize: pxToRem(18),
        color: 'currentColor',
      },
      deleteIcon: {
        fontSize: pxToRem(18),
        opacity: 0.48,
        color: 'currentColor',
        '&:hover': {
          opacity: 0.8,
          color: 'currentColor',
        },
      },
    },
  };
}
