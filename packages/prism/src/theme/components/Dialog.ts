/**
 * Dialog Component Overrides
 *
 * MuiDialog + MuiDialogTitle + MuiDialogContent + MuiDialogActions
 * as one cohesive module. The visible inset is shared (24/16/20px
 * combinations) so co-locating the four keeps the spacing scale
 * obvious at a glance.
 *
 * @module theme/components/Dialog
 */

import type { Theme, Components } from '@mui/material/styles';
import type { ComponentsConfig } from '../../types/theme.js';
import { getDensityMultiplier, getGreyChannel } from './theme-utils.js';

/**
 * Opt in on the Dialog root with sx={mobileDialogSheetSx}. Target only its
 * own scroll="paper" surface, including when a child dialog disables portals.
 */
export function mobileDialogSheetSx(theme: Theme) {
  return {
    [theme.breakpoints.down('sm')]: {
      '& > .MuiDialog-scrollPaper > .MuiDialog-paper:not(.MuiDialog-paperFullScreen)': {
        alignSelf: 'flex-end',
        boxSizing: 'border-box',
        margin: 0,
        marginBottom: 'env(keyboard-inset-height, 0px)',
        width: '100%',
        maxWidth: 'none',
        height: 'auto',
        maxHeight: 'min(90dvh, calc(min(100%, 100dvh) - max(16px, env(safe-area-inset-top, 0px)) - env(keyboard-inset-height, 0px)))',
        borderRadius: 0,
        borderTopLeftRadius: 2,
        borderTopRightRadius: 2,
        paddingBottom: 'env(safe-area-inset-bottom, 0px)',
        paddingInline: 'max(env(safe-area-inset-left, 0px), env(safe-area-inset-right, 0px))',
        '& > .MuiDialogContent-root': {
          minHeight: 0,
          overflowY: 'auto',
          overscrollBehavior: 'contain',
        },
        '& > .MuiDialogActions-root': {
          flexShrink: 0,
          flexWrap: 'wrap',
          '& > *': { minWidth: 0, maxWidth: '100%', overflowWrap: 'anywhere' },
        },
      },
    },
  } as const;
}

/**
 * Bundle of dialog-family component overrides. Spread into the
 * top-level `Components<Theme>` map.
 */
export function createDialogOverrides(config: ComponentsConfig): {
  MuiDialog: Components<Theme>['MuiDialog'];
  MuiDialogTitle: Components<Theme>['MuiDialogTitle'];
  MuiDialogContent: Components<Theme>['MuiDialogContent'];
  MuiDialogActions: Components<Theme>['MuiDialogActions'];
} {
  const { density, borderRadius } = config;
  const dm = getDensityMultiplier(density);

  return {
    MuiDialog: {
      styleOverrides: {
        paper: ({ theme }) => ({
          boxShadow: `0 24px 48px -12px rgba(${getGreyChannel(theme, '900')} / 0.24)`,
          variants: [
            // Mobile-first: any dialog (non-fullScreen included) goes
            // edge-to-edge on < sm. MUI's `maxWidth`/`fullWidth` props
            // attach their own paper-sizing rules at the same
            // specificity tier — encoding the rule as a `variants`
            // entry lets MUI's styled engine compose it without the
            // !important pile that the old descendant override used.
            {
              props: () => true,
              style: {
                [theme.breakpoints.down('sm')]: {
                  margin: 0,
                  width: '100%',
                  maxWidth: 'none',
                  maxHeight: '100dvh',
                  height: '100dvh',
                  borderRadius: 0,
                },
              },
            },
            {
              props: (props: Record<string, unknown>) => !props.fullScreen,
              style: {
                borderRadius: borderRadius * 2,
                [theme.breakpoints.down('sm')]: { borderRadius: 0 },
                [theme.breakpoints.up('sm')]: {
                  margin: theme.spacing(2),
                },
              },
            },
          ],
        }),
      },
    },
    MuiDialogTitle: {
      styleOverrides: {
        root: ({ theme }) => ({
          padding: `${20 * dm}px ${24 * dm}px`,
          fontSize: theme.typography.pxToRem(18),
          fontWeight: 600,
          lineHeight: 28 / 18,
          overflowWrap: 'anywhere',
        }),
      },
    },
    MuiDialogContent: {
      styleOverrides: {
        root: {
          padding: `${16 * dm}px ${24 * dm}px`,
          minWidth: 0,
          overflowWrap: 'anywhere',
          '.MuiDialogTitle-root + &': { paddingTop: 16 * dm },
        },
      },
    },
    MuiDialogActions: {
      styleOverrides: {
        root: {
          padding: `${16 * dm}px ${24 * dm}px`,
          gap: 8,
          flexWrap: 'wrap',
          '& > :not(style) ~ :not(style)': { marginLeft: 0 },
        },
      },
    },
  };
}
