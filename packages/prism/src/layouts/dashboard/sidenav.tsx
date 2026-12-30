import { ChevronDownIcon, ChevronUpIcon, CloseIcon } from '../../icons/controls.js';
/**
 * Dashboard Sidenav
 *
 * Sidebar navigation for dashboard layouts.
 * Supports multiple variants: default, mini, and stacked.
 * Implements WCAG 2.1 accessibility with proper ARIA attributes.
 *
 * @module layouts/dashboard/sidenav
 */

import { Fragment, useEffect, useId, type ReactNode } from 'react';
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
import { navItemCurrent, useLayoutContext } from '../core/context.js';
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
          <NavSections navData={navData} renderNavItem={renderNavItem} showText={showText} />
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
        <NavSections navData={navData} renderNavItem={renderNavItem} showText />
      </Box>

      {/* Footer */}
      {footer && <Box sx={{ p: 2 }}>{footer}</Box>}
    </Drawer>
  );
}

// =============================================================================
// SECTION DISCLOSURES
// =============================================================================

type SectionsProps = Pick<SidenavProps, 'navData' | 'renderNavItem'> & { showText: boolean };

/** The rail and drawer share open groups. A compact rail always has all icons. */
function NavSections({ navData, renderNavItem, showText }: SectionsProps) {
  return navData?.map((section, index) => {
    const grouped = showText && section.collapsible && section.subheader && section.items.length > 1;
    const links = section.items.map((item) => renderNavItem ? renderNavItem(item, 0) : (
      <li key={item.id}><DefaultNavItem item={item} showText={showText} /></li>
    ));
    if (grouped) return <NavGroup key={section.id} section={section}>{links}</NavGroup>;

    return (
      <Fragment key={section.id}>
        {!showText && index > 0 && <Divider sx={{ mx: 1.5 }} />}
        <List
          aria-label={section.subheader}
          subheader={showText && section.subheader && !section.collapsible ? (
            <ListSubheader
              disableSticky
              sx={{ px: 2.5, py: 1.5, typography: 'overline', color: 'text.secondary', bgcolor: 'transparent' }}
            >
              {section.subheader}
            </ListSubheader>
          ) : null}
          sx={{ px: showText ? 1 : 0.5 }}
        >
          {links}
        </List>
      </Fragment>
    );
  });
}

function NavGroup({ section, children }: { section: LayoutNavData[number]; children: ReactNode }) {
  const id = useId();
  const { pathname } = useLocation();
  const { isItemOpen, toggleItem, isNestedItemActive } = useLayoutContext();
  const key = 'section:' + section.id;
  const current = isNestedItemActive(section.items, pathname);
  const expanded = current || isItemOpen(key);
  return (
    <Box sx={{ px: 1 }}>
      {current ? (
        <ListSubheader component="div" disableSticky sx={{
          display: 'flex', alignItems: 'center', minHeight: 44, typography: 'overline', color: 'text.secondary', bgcolor: 'transparent',
        }}>
          {section.subheader}
        </ListSubheader>
      ) : (
        <ListItemButton
          component="button"
          type="button"
          aria-expanded={expanded}
          aria-controls={id}
          onClick={() => toggleItem(key)}
          sx={{
            width: '100%', minHeight: 44, borderRadius: 1, justifyContent: 'space-between',
            typography: 'overline', color: 'text.secondary',
            '&:focus-visible': { outline: '2px solid currentColor', outlineOffset: -2 },
          }}
        >
          {section.subheader}
          {expanded ? <ChevronUpIcon fontSize="small" /> : <ChevronDownIcon fontSize="small" />}
        </ListItemButton>
      )}
      <List id={id} disablePadding aria-label={section.subheader} hidden={!expanded}>
        {expanded && children}
      </List>
    </Box>
  );
}

// =============================================================================
// DEFAULT NAV ITEM — smart routing + active state
// =============================================================================

interface DefaultNavItemProps {
  item: LayoutNavData[number]['items'][number];
  showText: boolean;
}

/**
 * Default nav item with react-router Link and active state detection.
 * Supports collapsed (icon-only) mode with tooltip.
 */
function DefaultNavItem({ item, showText }: DefaultNavItemProps): ReactNode {
  const current = navItemCurrent(item, useLocation().pathname);
  const active = !!current;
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
        '&:focus-visible': { outline: '2px solid currentColor', outlineOffset: -2 },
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
