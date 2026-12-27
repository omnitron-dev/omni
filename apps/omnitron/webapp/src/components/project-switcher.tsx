/**
 * ProjectSwitcher — Header bar project/context selector
 *
 * The list always starts with "Omnitron" — the system-level context.
 * When Omnitron is selected (activeProject = null), the drawer shows
 * system sections: Dashboard, Settings, System Info.
 *
 * When a registered project is selected, the drawer shows
 * project-scoped sections: Apps, Stacks, Logs, Metrics, etc.
 */

import { useEffect, useId } from 'react';
import { Link as RouterLink } from 'react-router-dom';
import Box from '@mui/material/Box';
import Divider from '@mui/material/Divider';
import Menu from '@mui/material/Menu';
import MenuItem from '@mui/material/MenuItem';
import Typography from '@mui/material/Typography';
import ButtonBase from '@mui/material/ButtonBase';
import Tooltip from '@mui/material/Tooltip';
import type { SxProps, Theme } from '@mui/material/styles';

import { usePopover } from '@omnitron-dev/prism/components/popover';
import { Label } from '@omnitron-dev/prism/components/label';
import { PlusIcon, ChipIcon, FolderIcon, SearchIcon } from '../assets/icons';
import { useProjectStore, workspaceBookmark } from '../stores/project.store';
import { useWorkspace } from '../routes/workspace';
import { useAccess } from '../auth/access';
import { stackCounts } from '../utils/stack-inventory';

export function ProjectSwitcher() {
  const { open, anchorEl, onClose, onOpen } = usePopover();
  const menuId = useId();
  const { can, snapshot } = useAccess();
  const canList = can('OmnitronProject.listProjects');
  const canAdd = canList && can('OmnitronProject.addProject');
  const canCreate = canList && can('OmnitronProject.reviewProjectCreation') && can('OmnitronProject.createProject');
  const { project: activeProject, stack: activeStack } = useWorkspace();
  const inventory = useProjectStore((s) => s.projects);
  const routes = useProjectStore((s) => s.workspaceRoutes);
  const stacks = useProjectStore((s) => s.stacksByProject);
  const system = workspaceBookmark(routes, null, can);
  const projects = canList ? inventory : [];
  const fetchProjects = useProjectStore((s) => s.fetchProjects);
  const stale = useProjectStore(s => s.hasProjectSnapshot === false && s.projects.length > 0);

  useEffect(() => {
    if (canList) void fetchProjects();
  }, [fetchProjects, canList, snapshot?.userId]);

  const activeInfo = projects.find((p) => p.name === activeProject);
  const isOmnitron = !activeProject;
  const stackReadError = useProjectStore(s => activeProject ? s.stackReadErrors?.[activeProject] : null);
  const observed = activeProject ? stacks?.[activeProject] : undefined;
  const activeCounts = observed ? stackCounts(observed) : activeInfo;
  const observedStatus = stackReadError ? ' · stale' : observed?.some(stack => stack.status === 'unknown') ? ' · unknown' : '';

  const buttonBg: SxProps<Theme> = {
    height: 1,
    zIndex: -1,
    opacity: 0,
    content: "''",
    borderRadius: 1,
    position: 'absolute',
    visibility: 'hidden',
    bgcolor: 'action.hover',
    width: 'calc(100% + 8px)',
    transition: (theme) =>
      theme.transitions.create(['opacity', 'visibility'], {
        easing: theme.transitions.easing.sharp,
        duration: theme.transitions.duration.shorter,
      }),
    ...(open && { opacity: 1, visibility: 'visible' }),
  };

  // Icon style for menu items — consistent 24x24 box
  const menuIconSx = { fontSize: 22, color: 'text.secondary' } as const;
  const menuIconActiveSx = { fontSize: 22, color: 'primary.main' } as const;

  return (
    <>
      {/* Trigger button */}
      <ButtonBase
        id={`${menuId}-trigger`}
        aria-label={`Switch workspace: ${isOmnitron ? 'Omnitron' : (activeInfo?.displayName ?? activeProject)}`}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        disableRipple
        onClick={onOpen}
        sx={{ minWidth: 0, maxWidth: '100%', py: 0.5, gap: { xs: 0.5, sm: 1 }, '&::before': buttonBg }}
      >
        <Box sx={{ width: 24, height: 24, flexShrink: 0, display: { xs: isOmnitron ? 'flex' : 'none', sm: 'flex' }, alignItems: 'center', justifyContent: 'center' }}>
          {isOmnitron ? <ChipIcon sx={{ fontSize: 20 }} /> : <FolderIcon sx={{ fontSize: 20 }} />}
        </Box>

        <Box
          component="span"
          sx={{
            typography: 'subtitle2',
            display: 'block',
            minWidth: 0,
            maxWidth: { xs: 'min(32vw, 140px)', sm: 180, md: 240 },
            whiteSpace: 'nowrap',
            overflow: 'hidden',
            textOverflow: 'ellipsis',
          }}
        >
          {isOmnitron ? 'Omnitron' : (activeInfo?.displayName ?? activeProject)}
        </Box>

        {activeInfo && activeCounts && !activeStack && (
          <Box component="span" title="Running / configured stacks in the whole workspace" sx={{ display: { xs: 'none', sm: 'inline-flex' } }}>
            <Label color={activeCounts.runningStacks > 0 ? 'success' : 'default'} sx={{ height: 22, cursor: 'inherit' }}>
              {activeCounts.runningStacks}/{activeCounts.totalStacks} {activeCounts.totalStacks === 1 ? 'stack' : 'stacks'}{observedStatus}
            </Label>
          </Box>
        )}

        <Box component="svg" viewBox="0 0 16 16" sx={{ width: 16, height: 16, color: 'text.disabled', flexShrink: 0 }}>
          <path fill="currentColor" d="M11.2 5.6L8 2.4 4.8 5.6m0 4.8L8 13.6l3.2-3.2" />
        </Box>
      </ButtonBase>

      {/* Popover menu */}
      <Menu
        id={menuId}
        open={open}
        anchorEl={anchorEl}
        onClose={onClose}
        anchorOrigin={{ vertical: 'bottom', horizontal: 'left' }}
        transformOrigin={{ vertical: 'top', horizontal: 'left' }}
        slotProps={{
          paper: { sx: { width: 300, maxWidth: 'calc(100vw - 32px)', maxHeight: 'min(640px, calc(100dvh - 96px))' } },
          list: { 'aria-labelledby': `${menuId}-trigger` },
        }}
      >
        {/* Omnitron — always first, system-level context */}
        {system && <MenuItem component={RouterLink} to={system} selected={isOmnitron} onClick={onClose} sx={{ height: 48, gap: 1.5 }}>
          <ChipIcon sx={isOmnitron ? menuIconActiveSx : menuIconSx} />

          <Box sx={{ flexGrow: 1, minWidth: 0 }}>
            <Typography noWrap variant="body2" sx={{ fontWeight: 'fontWeightMedium' }}>
              Omnitron
            </Typography>
            <Typography noWrap variant="caption" color="text.disabled">
              System
            </Typography>
          </Box>
        </MenuItem>}

        {canList && <MenuItem component={RouterLink} to="/projects" state={{ focusProjectSearch: true }}
          onClick={onClose} sx={{ minHeight: 44, gap: 1.5 }}>
          <SearchIcon sx={menuIconSx} /> Find a project
        </MenuItem>}
        {projects.length > 0 && <Divider />}

        {/* Registered projects */}
        {projects.map((p) => {
          const href = stale ? null : workspaceBookmark(routes, p.name, can, stacks?.[p.name]);
          const title = p.displayName?.trim() || p.name;
          if (!href) return <MenuItem key={p.name} disabled sx={{ gap: 1 }}>
            <Typography noWrap variant="body2">{title}</Typography>
            <Typography variant="caption">{stale ? 'Refresh Projects' : 'No accessible pages'}</Typography>
          </MenuItem>;
          const isActive = p.name === activeProject;
          const counts = isActive && activeCounts ? activeCounts : p;

          return (
            <MenuItem
              key={p.name}
              selected={isActive}
              component={RouterLink} to={href} onClick={onClose}
              sx={{ height: 48, gap: 1.5 }}
            >
              <FolderIcon sx={isActive ? menuIconActiveSx : menuIconSx} />

              <Tooltip describeChild title={p.path} placement="right" arrow enterDelay={500}>
                <Box sx={{ flexGrow: 1, minWidth: 0 }}>
                  <Typography noWrap variant="body2" sx={{ fontWeight: 'fontWeightMedium' }}>
                    {title}
                  </Typography>
                  {title.toLowerCase() !== p.name.toLowerCase() &&
                    <Typography noWrap component="div" variant="caption" color="text.secondary">{p.name}</Typography>}
                </Box>
              </Tooltip>

              <Label color={isActive && counts.runningStacks > 0 ? 'success' : 'default'}>
                {isActive ? `${counts.runningStacks}/${counts.totalStacks}` : counts.totalStacks} {counts.totalStacks === 1 ? 'stack' : 'stacks'}{isActive && observedStatus}
              </Label>
            </MenuItem>
          );
        })}
        {(canAdd || canCreate) && <Divider />}
        {canAdd && <MenuItem component={RouterLink} to="/projects?add=1" onClick={onClose} sx={{ minHeight: 44, gap: 1.5 }}>
          <PlusIcon sx={{ fontSize: 22 }} /> Add existing project
        </MenuItem>}
        {canCreate && (
          <MenuItem
            component={RouterLink} to="/projects?create=1" onClick={onClose}
            sx={{ minHeight: { xs: 44, sm: 44 }, gap: 1.5, color: 'primary.main' }}
          >
            <PlusIcon sx={{ fontSize: 22 }} />
            Create project
          </MenuItem>
        )}
      </Menu>
    </>
  );
}
