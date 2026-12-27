import { CloseIcon } from '../../icons/controls.js';
/**
 * Dashboard Sidenav
 *
 * Sidebar navigation for dashboard layouts.
 * Supports multiple variants: default, mini, and stacked.
 * Implements WCAG 2.1 accessibility with proper ARIA attributes.
 *
 * @module layouts/dashboard/sidenav
 */

import { Fragment, useEffect, type ReactNode } from 'react';
import { styled, alpha, useTheme } from '@mui/material/styles';
import Drawer from '@mui/material/Drawer';
import useMediaQuery from '@mui/material/useMediaQuery';
import { Scrollbar } from '../../components/scrollbar/scrollbar.js';
import { SidebarToggle } from '../sidebar-toggle.js';
import Box from '@mui/material/Box';
import List from '@mui/material/List';
import ListSubheader from '@mui/material/ListSubheader';
import ListItemButton from '@mui/material/ListItemButton';
import ListItemIcon from '@mui/material/ListItemIcon';
import ListItemText from '@mui/material/ListItemText';
import IconButton from '@mui/material/IconButton';
import Divider from '@mui/material/Divider';
import Tooltip from '@mui/material/Tooltip';
import type { SxProps, Theme, Breakpoint } from '@mui/material';
import { Link as RouterLink, useLocation } from 'react-router-dom';
import { useLayoutContext, useNavActive } from '../core/context.js';
import { dashboardLabels, type DashboardLabels } from './labels.js';
import { ARIA_LABELS } from '../../core/accessibility/index.js';
import { DRAWER_WIDTHS, HEADER_HEIGHTS, LAYOUT_CSS_VARS, type LayoutNavData } from '../types.js';

// =============================================================================
// STYLED COMPONENTS
// =============================================================================

const NavRoot = styled(Box, {
  shouldForwardProp: (prop) => prop !== 'railWidth',
})<{ railWidth: number }>(({ theme, railWidth }) => ({
  position: 'fixed',
  top: 0,
  insetInlineStart: 0,
  height: '100%',
  width: railWidth,
  flexShrink: 0,
  display: 'flex',
  flexDirection: 'column',
  zIndex: theme.zIndex.drawer,
  backgroundColor: `var(${LAYOUT_CSS_VARS.navBg}, ${theme.palette.background.paper})`,
  borderInlineEnd: `1px solid ${theme.palette.divider}`,
  // Match the content inset immediately when the rail changes width.
}));

const NavContent = styled(Box)({
  display: 'flex',
  flexDirection: 'column',
  flex: 1,
  overflow: 'hidden',
});

const NavScrollArea = styled(Scrollbar)({ flex: 1 });

// =============================================================================
// COMPONENTS
// =============================================================================

export interface SidenavProps {
  /** Logo component */
  logo?: ReactNode;
  /** Logo for collapsed and mini desktop rails. Omission falls back to logo. */
  compactLogo?: ReactNode;
  /** Navigation data */
  navData?: LayoutNavData;
  /** Navigation item renderer */
  renderNavItem?: (item: LayoutNavData[number]['items'][number], depth: number) => ReactNode;
  /** Footer content (above collapse button) */
  footer?: ReactNode;
  /** Show collapse toggle button */
  showCollapseButton?: boolean;
  /** Layout breakpoint (hides on mobile) */
  layoutQuery?: Breakpoint;
  /** Accessible label for the navigation */
  'aria-label'?: string;
  labels?: Partial<DashboardLabels>;
  /** MUI sx prop */
  sx?: SxProps<Theme>;
}

/**
 * Dashboard Sidenav - Sidebar navigation component.
 *
 * Supports three variants:
 * - `default`: Full-width sidebar with text labels
 * - `mini`: Icon-only collapsed sidebar
 * - `stacked`: Two-panel design with icon nav + content panel
 *
 * @example
 * ```tsx
 * <Sidenav
 *   logo={<Logo />}
 *   navData={navigationConfig}
 *   showCollapseButton
 * />
 * ```
 */
export function Sidenav({
  logo,
  compactLogo,
  navData,
  renderNavItem,
  footer,
  showCollapseButton = true,
  layoutQuery = 'md',
  'aria-label': ariaLabel = ARIA_LABELS.mainNav,
  labels: customLabels,
  sx,
}: SidenavProps): ReactNode {
  const labels = { ...dashboardLabels, ...customLabels };
  const { config, toggleSidenavCollapse } = useLayoutContext();
  const { sidenavVariant, sidenavCollapsed } = config;

  const showText = !sidenavCollapsed && sidenavVariant !== 'mini';

  return (
    <NavRoot
      as="nav"
      role="navigation"
      aria-label={ariaLabel}
      railWidth={config.drawerWidth}
      sx={[
        (theme) => ({
          display: { xs: 'none', [layoutQuery]: 'flex' },
        }),
        ...(Array.isArray(sx) ? sx : [sx]),
      ]}
    >
      {/* Header area with logo — height matches HeaderSection */}
      <Box
        sx={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: showText ? 'flex-start' : 'center',
          height: { xs: HEADER_HEIGHTS.mobile, md: HEADER_HEIGHTS.desktop },
          px: showText ? 3 : 1,
          flexShrink: 0,
        }}
      >
        {showText || compactLogo === undefined ? logo : compactLogo}
      </Box>

      <Divider />

      {/* Navigation content */}
      <NavContent>
        <NavScrollArea>
          {navData?.map((section, idx) => (
            <Fragment key={section.id}>
              {/* Collapsed-mode section separator. Lives as a sibling
                  of the two surrounding `<List>`s rather than inside
                  the next list's `subheader` slot — `<List>` adds a
                  symmetric 8px padding top + bottom, and a subheader
                  divider would have that 8px above it but nothing
                  below, leaving the divider line ~3× closer to the
                  next icon than to the previous one. As a sibling
                  both surrounding paddings contribute equally to
                  top and bottom, so the divider sits visually
                  centred between the two icon clusters. */}
              {!showText && idx > 0 && <Divider sx={{ mx: 1.5 }} />}
              <List
                subheader={
                  showText && section.subheader ? (
                    <ListSubheader
                      disableSticky
                      sx={{
                        px: 2.5,
                        py: 1.5,
                        typography: 'overline',
                        color: 'text.secondary',
                        bgcolor: 'transparent',
                      }}
                    >
                      {section.subheader}
                    </ListSubheader>
                  ) : null
                }
                sx={{ px: showText ? 1 : 0.5 }}
              >
                {section.items.map((item) =>
                  renderNavItem ? (
                    renderNavItem(item, 0)
                  ) : (
                    <NavItemWithActive key={item.id} item={item} showText={showText} depth={0} />
                  )
                )}
              </List>
            </Fragment>
          ))}
        </NavScrollArea>

        {/* Footer area */}
        {footer && <Box sx={{ flexShrink: 0, p: 2 }}>{footer}</Box>}
      </NavContent>

      {/* Collapse toggle button */}
      {showCollapseButton && sidenavVariant !== 'mini' && (
        <SidebarToggle
          collapsed={sidenavCollapsed}
          onClick={toggleSidenavCollapse}
          labels={{ expand: labels.expandSidebar, collapse: labels.collapseSidebar }}
        />
      )}
    </NavRoot>
  );
}

// =============================================================================
// MOBILE SIDENAV (DRAWER)
// =============================================================================

export interface MobileSidenavProps extends Omit<SidenavProps, 'showCollapseButton' | 'layoutQuery' | 'compactLogo'> {
  /** Layout breakpoint (shows only below this) */
  layoutQuery?: Breakpoint;
}

/**
 * Mobile Sidenav - Drawer-based navigation for mobile.
 * Implements WCAG 2.1 accessibility with proper ARIA attributes.
 */
export function MobileSidenav({
  logo,
  navData,
  renderNavItem,
  footer,
  layoutQuery = 'md',
  'aria-label': ariaLabel = ARIA_LABELS.mainNav,
  labels: customLabels,
  sx,
}: MobileSidenavProps): ReactNode {
  const labels = { ...dashboardLabels, ...customLabels };
  const { config, setConfig } = useLayoutContext();
  const location = useLocation();
  const { breakpoints } = useTheme();
  const desktop = useMediaQuery(breakpoints.up(layoutQuery));
  const reducedMotion = useMediaQuery('(prefers-reduced-motion: reduce)');
  const close = () => setConfig({ drawerOpen: false });
  useEffect(() => {
    setConfig({ drawerOpen: false });
  }, [location.key, setConfig]);
  useEffect(() => {
    // Release the modal's focus trap and scroll lock on desktop. On return,
    // CSS may already expose the trigger before React sees the mobile width.
    // A close at that point would cancel the user's first click or Enter.
    if (desktop) setConfig({ drawerOpen: false });
  }, [desktop, setConfig]);
  const { drawerOpen } = config;

  return (
    <Drawer
      open={drawerOpen && !desktop}
      onClose={close}
      transitionDuration={desktop || reducedMotion ? 0 : undefined}
      slotProps={{ paper: { role: 'dialog', 'aria-modal': true, 'aria-label': ariaLabel } }}
      aria-label={ariaLabel}
      sx={[
        (theme) => ({
          display: { xs: 'block', [layoutQuery]: 'none' },
          '& .MuiDrawer-paper': {
            width: DRAWER_WIDTHS.mobile,
            backgroundColor: `var(${LAYOUT_CSS_VARS.navBg}, ${theme.palette.background.paper})`,
          },
        }),
        ...(Array.isArray(sx) ? sx : [sx]),
      ]}
    >
      {/* Header with logo — height matches HeaderSection */}
      <Box
        sx={{
          display: 'flex',
          alignItems: 'center',
          height: { xs: HEADER_HEIGHTS.mobile, md: HEADER_HEIGHTS.desktop },
          px: 2.5,
        }}
      >
        <Box sx={{ flex: 1 }}>{logo}</Box>
        <IconButton aria-label={labels.closeMenu} onClick={close}>
          <CloseIcon fontSize="small" />
        </IconButton>
      </Box>

      <Divider />

      {/* Navigation */}
      <Box component="nav" role="navigation" aria-label={ariaLabel} sx={{ flex: 1, overflow: 'auto' }}>
        {navData?.map((section) => (
          <List
            key={section.id}
            subheader={
              section.subheader ? (
                <ListSubheader
                  disableSticky
                  sx={{
                    px: 2.5,
                    py: 1.5,
                    typography: 'overline',
                    color: 'text.secondary',
                    bgcolor: 'transparent',
                  }}
                >
                  {section.subheader}
                </ListSubheader>
              ) : null
            }
            sx={{ px: 1 }}
          >
            {section.items.map((item) =>
              renderNavItem ? (
                renderNavItem(item, 0)
              ) : (
                <NavItemWithActive key={item.id} item={item} showText depth={0} />
              )
            )}
          </List>
        ))}
      </Box>

      {/* Footer */}
      {footer && <Box sx={{ p: 2 }}>{footer}</Box>}
    </Drawer>
  );
}

// =============================================================================
// DEFAULT NAV ITEM — smart routing + active state
// =============================================================================

interface DefaultNavItemProps {
  item: LayoutNavData[number]['items'][number];
  showText: boolean;
  depth: number;
  active?: boolean;
  current?: 'page' | 'location';
}

/**
 * Default nav item with react-router Link and active state detection.
 * Supports collapsed (icon-only) mode with tooltip.
 */
function DefaultNavItem({ item, showText, depth, active, current }: DefaultNavItemProps): ReactNode {
  const button = (
    <ListItemButton
      component={item.path ? RouterLink : 'div'}
      {...(item.path ? { to: item.path } : {})}
      disabled={item.disabled}
      selected={active}
      aria-current={current}
      aria-label={item.title}
      title={item.caption}
      sx={(theme) => ({
        minHeight: 44,
        borderRadius: 1,
        pl: showText ? depth * 2 + 2 : undefined,
        // Collapsed mode: center icon
        ...(!showText && {
          justifyContent: 'center',
          px: 1,
          mx: 0.5,
        }),
        // Active state
        ...(active && {
          color: 'primary.main',
          bgcolor: alpha(theme.palette.primary.main, 0.08),
          '&:hover': {
            bgcolor: alpha(theme.palette.primary.main, 0.16),
          },
        }),
      })}
    >
      {item.icon && (
        <ListItemIcon
          sx={{
            minWidth: showText ? 36 : 'unset',
            color: active ? 'primary.main' : 'text.secondary',
            ...(!showText && { mr: 0, justifyContent: 'center' }),
          }}
        >
          <Box
            component="span"
            sx={{ display: 'flex', alignItems: 'center', justifyContent: 'center', width: 24, height: 24 }}
          >
            {item.icon}
          </Box>
        </ListItemIcon>
      )}
      {showText && (
        <ListItemText
          primary={item.title}
          slotProps={{
            primary: {
              variant: 'body2',
              noWrap: true,
              sx: { fontWeight: active ? 600 : 500 },
            },
          }}
        />
      )}
      {showText && item.info}
    </ListItemButton>
  );

  if (!showText) {
    return (
      <Tooltip title={item.title} placement="right" arrow key={item.id}>
        {button}
      </Tooltip>
    );
  }

  return button;
}

/**
 * Wrapper that resolves active state for DefaultNavItem.
 * Separated to avoid re-creating hooks for custom renderNavItem.
 */
function NavItemWithActive({ item, showText, depth }: Omit<DefaultNavItemProps, 'active'>): ReactNode {
  const { pathname } = useLocation();
  const { isItemActive } = useNavActive(pathname);
  const active = isItemActive(item);
  return (
    <DefaultNavItem
      key={item.id}
      item={item}
      showText={showText}
      depth={depth}
      active={active}
      current={
        active ? (pathname.replace(/\/$/, '') === item.path?.replace(/\/$/, '') ? 'page' : 'location') : undefined
      }
    />
  );
}
