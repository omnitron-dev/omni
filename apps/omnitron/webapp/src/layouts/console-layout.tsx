import { lazy, Suspense, useEffect, useId, useMemo, useRef, useState } from 'react';
import { Outlet, useLocation } from 'react-router-dom';
import Box from '@mui/material/Box';
import ButtonBase from '@mui/material/ButtonBase';
import Divider from '@mui/material/Divider';
import ListItemIcon from '@mui/material/ListItemIcon';
import ListItemText from '@mui/material/ListItemText';
import ListSubheader from '@mui/material/ListSubheader';
import Menu from '@mui/material/Menu';
import MenuItem from '@mui/material/MenuItem';
import Typography from '@mui/material/Typography';
import IconButton from '@mui/material/IconButton';
import Tooltip from '@mui/material/Tooltip';
import Stack from '@mui/material/Stack';
import { ErrorBoundary } from '@omnitron-dev/prism/components/error-boundary';
import { DashboardLayout, useLayoutConfig } from '@omnitron-dev/prism/layouts';
import { OmnitronBrand, OmnitronMark, OmnitronSplash } from '@omnitron-dev/prism/identity';
import { usePrismContext } from '@omnitron-dev/prism/core';
import { usePopover } from '@omnitron-dev/prism/components/popover';
import { CheckIcon, KeyboardIcon, ThemeModeIcon } from '@omnitron-dev/prism/icons';
import { consoleNavigation } from 'src/routes/navigation';
import { ApplicationTrailProvider } from 'src/components/application-trail';
import { StatusBar } from 'src/components/status-bar';
import { DaemonOfflineBanner } from 'src/components/daemon-offline-banner';
import { ConsoleUpdateBanner } from 'src/components/console-update-banner';
import { isVisible } from 'src/components/keyboard-model';
import { ConsoleKeyboard, useConsoleKeyboard } from 'src/components/console-keyboard';

import { LogoutIcon, SearchIcon, UserIcon } from 'src/assets/icons';

import { useAuthStore } from 'src/auth/store';
import { useAccess, PageAccess, AccessBoundary } from 'src/auth/access';
import { ProjectSwitcher } from 'src/components/project-switcher';
import { StackSelector } from 'src/components/stack-selector';
import { useWorkspace } from 'src/routes/workspace';
import { reportCrash } from 'src/utils/report-crash';
import { ConsoleNotifications } from 'src/components/console-notifications';
import { useAlertNotifications } from 'src/hooks/use-alert-notifications';

const TerminalPage = lazy(() => import('src/pages/terminal'));
const FilesPage = lazy(() => import('src/pages/files'));

// =============================================================================
// Logo
// =============================================================================

function ConsoleLogo() {
  const { sidenavCollapsed, sidenavVariant } = useLayoutConfig();
  const showText = !sidenavCollapsed && sidenavVariant !== 'mini';

  return showText ? <OmnitronBrand size={36} /> : <OmnitronMark size={36} />;
}

// =============================================================================
// Header
// =============================================================================

const themes = ['light', 'dark', 'system'] as const;

function HeaderRight({ alerts }: { alerts: ReturnType<typeof useAlertNotifications> }) {
  const { openCommands, openHelp } = useConsoleKeyboard();
  const signOut = useAuthStore((s) => s.signOut);
  const user = useAuthStore((s) => s.user);
  const { snapshot, can } = useAccess();
  const { settings: { mode }, setMode } = usePrismContext();
  const { anchorEl, open, onClose, onOpen } = usePopover();
  const menuId = useId();
  const showHelp = useRef(false);

  return (
    <Stack direction="row" spacing={0.5} sx={{ alignItems: 'center' }}>
      <Tooltip title="Commands · Ctrl / ⌘ K">
        <ButtonBase
          aria-label="Open Console commands"
          aria-keyshortcuts="Control+k Meta+k"
          onClick={openCommands}
          sx={{
            minHeight: 36, minWidth: 36, gap: 1, px: { md: 1.25 }, borderRadius: 1.5,
            color: 'text.secondary', typography: 'body2',
            bgcolor: { md: 'action.hover' },
            '&:hover': { bgcolor: 'action.selected' },
            '&.Mui-focusVisible': { outline: '2px solid', outlineColor: 'primary.main' },
          }}
        >
          <SearchIcon sx={{ fontSize: 20 }} />
          <Box component="span" sx={{ display: { xs: 'none', md: 'inline' } }}>Commands</Box>
          <Typography component="kbd" variant="caption" sx={{
            display: { xs: 'none', lg: 'inline' }, border: 1, borderColor: 'divider', px: 0.75, borderRadius: 0.75,
          }}>
            Ctrl / ⌘ K
          </Typography>
        </ButtonBase>
      </Tooltip>
      {snapshot && (can('OmnitronAlerts.getActiveAlerts') || can('OmnitronFlows.notifications')) && (
        <ConsoleNotifications key={snapshot.userId} alerts={alerts} />
      )}
      <Tooltip title={open ? '' : 'Account and appearance'}>
        <IconButton
          id={menuId + '-trigger'}
          aria-label="Account menu"
          aria-haspopup="menu"
          aria-expanded={open}
          aria-controls={open ? menuId : undefined}
          onClick={onOpen}
          sx={{ p: 0.75, color: open ? 'primary.main' : 'text.secondary' }}
        >
          <UserIcon />
        </IconButton>
      </Tooltip>
      <Menu
        id={menuId}
        open={open}
        anchorEl={anchorEl}
        onClose={onClose}
        variant="menu"
        anchorOrigin={{ vertical: 'bottom', horizontal: 'right' }}
        transformOrigin={{ vertical: 'top', horizontal: 'right' }}
        slotProps={{
          paper: { sx: { mt: 0.5, width: 264, maxWidth: 'calc(100vw - 24px)' } },
          list: { 'aria-labelledby': menuId + '-trigger' },
          // Let the menu restore focus to its trigger before the dialog acquires it.
          transition: { onExited: () => {
            if (showHelp.current) {
              showHelp.current = false;
              openHelp();
            }
          } },
        }}
      >
        <ListSubheader disableSticky role="presentation" sx={{ py: 1, overflowWrap: 'anywhere', lineHeight: 1.5 }}>
          <Typography variant="subtitle2" color="text.primary">{user?.displayName || user?.username || 'Account'}</Typography>
          {snapshot && <Typography variant="caption" color="text.secondary">{snapshot.role}</Typography>}
        </ListSubheader>
        <Divider />
        <ListSubheader disableSticky role="presentation" sx={{ typography: 'overline' }}>
          Appearance
        </ListSubheader>
        {themes.map(theme => (
          <MenuItem
            key={theme}
            role="menuitemradio"
            aria-checked={mode === theme}
            selected={mode === theme}
            onClick={() => { setMode(theme); onClose(); }}
          >
            <ListItemIcon><ThemeModeIcon mode={theme} fontSize="small" /></ListItemIcon>
            <ListItemText>{theme === 'system' ? 'Use system theme' : theme === 'dark' ? 'Dark' : 'Light'}</ListItemText>
            {mode === theme && <CheckIcon fontSize="small" color="primary" />}
          </MenuItem>
        ))}
        <Divider />
        <MenuItem onClick={() => { showHelp.current = true; onClose(); }}>
          <ListItemIcon><KeyboardIcon fontSize="small" /></ListItemIcon>
          Keyboard shortcuts
        </MenuItem>
        <MenuItem onClick={() => { onClose(); void signOut(); }}>
          <ListItemIcon><LogoutIcon fontSize="small" /></ListItemIcon>
          Sign out
        </MenuItem>
      </Menu>
    </Stack>
  );
}

// =============================================================================
// Layout
// =============================================================================

// The expanded desktop rail insets its logo by three spacing units.
const workspaceGutter = { xs: 1, sm: 2, lg: 3 };

export function ConsoleLayout() {
  const { project, stack, pagePath } = useWorkspace();
  const { can, snapshot } = useAccess();
  const location = useLocation();
  const navData = useMemo(
    () => consoleNavigation({ project, stack }, can, location.pathname, location.search),
    [project, stack, can, location.pathname, location.search]
  );
  const terminalVisible = !project && pagePath === '/terminal';
  const filesVisible = !project && pagePath === '/files';
  const [filesVisited, setFilesVisited] = useState(filesVisible);
  useEffect(() => {
    if (filesVisible) setFilesVisited(true);
  }, [filesVisible]);
  useEffect(() => {
    const main = document.getElementById('main-content');
    if (!location.hash) main?.scrollTo({ top: 0 });
    // A retained page can hide the focused terminal/file row on navigation.
    if (main && (!document.activeElement || !isVisible(document.activeElement as HTMLElement)))
      main.focus({ preventScroll: true });
  }, [location.pathname, location.hash]);
  const [terminalVisited, setTerminalVisited] = useState(terminalVisible);
  useEffect(() => {
    if (terminalVisible) setTerminalVisited(true);
  }, [terminalVisible]);
  // Every page of the console, so an alert that fires is heard wherever the
  // operator is — and only while someone is signed in to hear it.
  const alerts = useAlertNotifications(
    can('OmnitronAlerts.getActiveAlerts') ? snapshot?.userId ?? null : null,
    can('OmnitronAlerts.markNotificationsRead'),
  );

  return (
    <ConsoleKeyboard navigation={navData}>
      <DashboardLayout
        contentMode="workspace"
        footer={<StatusBar docked />}
        logo={<ConsoleLogo />}
        navData={navData}
        persistKey="console"
        initialConfig={{
          navigationMenuType: 'sidenav',
          sidenavVariant: 'default',
          navColor: 'default',
        }}
        headerSlots={{
          leftArea: (
            <Box data-keyboard-region="Workspace" tabIndex={-1} sx={{ display: 'flex', alignItems: 'center', gap: { xs: 0.5, sm: 1 }, minWidth: 0, '@media (max-width: 411px)': { flexDirection: 'column', alignItems: 'flex-start', gap: 0 } }}>
              <ProjectSwitcher />
              <StackSelector />
            </Box>
          ),
          rightArea: <HeaderRight alerts={alerts} />,
          // Notices take space inside Prism's bounded workspace, so the footer
          // and terminal stay inside the viewport when a notice appears.
          bottomArea: (
            <>
              <DaemonOfflineBanner />
              <ConsoleUpdateBanner />
            </>
          ),
        }}
        slotProps={{
          header: {
            slotProps: { toolbar: { px: workspaceGutter } },
          },
          main: {
            sx:
              terminalVisible || filesVisible || pagePath === '/topology'
                ? { px: workspaceGutter, py: { xs: 1, sm: 1.5, md: 2 }, minHeight: 0 }
                : { minWidth: 0, minHeight: 0, overflowY: 'auto', px: workspaceGutter, py: { xs: 1.5, sm: 2, md: 2.5 } },
          },
        }}
      >
        {/* A failed route import must leave retained drafts and SSH sessions mounted. */}
        <ErrorBoundary resetKeys={[location.key]} showDetails onError={reportCrash}>
          <Suspense fallback={<OmnitronSplash message="Loading…" />}>
            {!terminalVisible && !filesVisible && (
              <PageAccess>
                <ApplicationTrailProvider>
                  <Outlet />
                </ApplicationTrailProvider>
              </PageAccess>
            )}
          </Suspense>
        </ErrorBoundary>
        {filesVisited && (
          <Box
            sx={{
              display: filesVisible ? 'flex' : 'none',
              flexDirection: 'column',
              flex: 1,
              minHeight: 0,
              minWidth: 0,
            }}
          >
            <ErrorBoundary showDetails onError={reportCrash}>
              <Suspense fallback={<OmnitronSplash message="Loading files…" />}>
                <AccessBoundary permission="OmnitronFiles.roots">
                  <FilesPage visible={filesVisible} />
                </AccessBoundary>
              </Suspense>
            </ErrorBoundary>
          </Box>
        )}
        {terminalVisited && (
          <Box
            sx={{
              display: terminalVisible ? 'flex' : 'none',
              flexDirection: 'column',
              flex: 1,
              minHeight: 0,
              minWidth: 0,
            }}
          >
            <ErrorBoundary showDetails onError={reportCrash}>
              <Suspense fallback={<OmnitronSplash message="Loading SSH workspace…" />}>
                <AccessBoundary permission="OmnitronTerminal.open">
                  <TerminalPage visible={terminalVisible} />
                </AccessBoundary>
              </Suspense>
            </ErrorBoundary>
          </Box>
        )}
      </DashboardLayout>
    </ConsoleKeyboard>
  );
}
