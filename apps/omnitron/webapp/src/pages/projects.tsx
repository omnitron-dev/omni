import { useState, useEffect, useCallback } from 'react';
import { useSearchParams } from 'react-router-dom';
import Box from '@mui/material/Box';
import Grid from '@mui/material/Grid';
import Typography from '@mui/material/Typography';
import Button from '@mui/material/Button';
import Tooltip from '@mui/material/Tooltip';
import Stack from '@mui/material/Stack';
import Dialog from '@mui/material/Dialog';
import DialogTitle from '@mui/material/DialogTitle';
import DialogContent from '@mui/material/DialogContent';
import DialogActions from '@mui/material/DialogActions';
import TextField from '@mui/material/TextField';

import { Alert } from '@omnitron-dev/prism/components/alert';
import { ReviewDialog } from '@omnitron-dev/prism/components/confirm-dialog';
import { ProjectDirectory } from 'src/components/project-directory';
import { reviewBlocker } from 'src/utils/project-directory';
import { Can, useAccess } from 'src/auth/access';
import { Breadcrumbs } from 'src/components/page-breadcrumbs';
import { EmptyContent } from '@omnitron-dev/prism/components/empty-content';
import { Skeleton } from '@omnitron-dev/prism/components/skeleton';
import { useSnackbar } from '@omnitron-dev/prism/components/snackbar';
import { project as projectRpc } from 'src/netron/client';
import { ImportStacksDialog } from 'src/components/import-stacks-dialog';
import { CreateProjectDialog } from 'src/components/create-project-dialog';
import { useProjectStore } from 'src/stores/project.store';
import type { IProjectInfo } from '@omnitron-dev/omnitron/dto/services';
import { usePollingEffect } from 'src/hooks/use-polled-resource';
import { PlusIcon, RefreshIcon } from 'src/assets/icons';

// =============================================================================
// Edit Project Dialog
// =============================================================================

function EditProjectDialog({
  open,
  onClose,
  project,
  onSave,
  loading,
  blocked,
}: {
  open: boolean;
  onClose: () => void;
  project: IProjectInfo | null;
  onSave: (name: string, data: { path: string }) => void;
  loading: boolean;
  blocked: string | null;
}) {
  const [path, setPath] = useState('');

  useEffect(() => {
    if (open && project) {
      setPath(project.path);
    }
  }, [open, project]);

  if (!project) return null;

  const changed = path.trim() !== project.path;
  const canSubmit = path.trim().length > 0 && changed && !blocked;

  return (
    <ReviewDialog open={open} onClose={loading ? undefined : onClose} maxWidth="sm"
      title={'Project settings · ' + project.displayName} contentBusy={loading}
      actions={<>
        <Button onClick={onClose} color="inherit" disabled={loading}>Cancel</Button>
        <Can permission="OmnitronProject.updateProject">
          <Button variant="contained" onClick={() => onSave(project.name, { path: path.trim() })}
            disabled={!canSubmit || loading}>Save</Button>
        </Can>
      </>}>
        {blocked && <Alert severity="warning">{blocked}</Alert>}
        <Stack
          spacing={2.5}
          sx={{
            mt: 1,
          }}
        >
          <TextField
            label="Project Name"
            value={project.displayName}
            disabled
            fullWidth
            helperText="Derived from omnitron.config.ts — change it there to rename."
          />
          <TextField label="Registry Name" value={project.name} disabled fullWidth size="small" />
          <TextField
            label="Project Path"
            disabled={loading || !!blocked}
            value={path}
            onChange={(e) => setPath(e.target.value)}
            fullWidth
            placeholder="/absolute/path/to/project"
            helperText="Absolute path to the monorepo root containing omnitron.config.ts"
            slotProps={{
              input: {
                sx: { fontFamily: 'monospace', fontSize: 14 },
              },
            }}
          />
          {(project.configurations?.length ?? 0) > 1 && (
            <Stack spacing={1}>
              <Typography variant="subtitle2">Stack configurations</Typography>
              {project.configurations?.map(source => (
                <Box key={source.runtimeProject} sx={{ minWidth: 0 }}>
                  <Typography variant="body2" sx={{ overflowWrap: 'anywhere' }}>{source.name} · {Object.values(source.stacks).join(', ') || 'Default stacks'}</Typography>
                  <Typography variant="caption" sx={{ color: 'text.secondary', overflowWrap: 'anywhere' }}>{source.path}</Typography>
                </Box>
              ))}
            </Stack>
          )}
          <TextField
            label="Registered"
            value={new Date(project.registeredAt).toLocaleString()}
            disabled
            fullWidth
            size="small"
          />
        </Stack>
    </ReviewDialog>
  );
}

// =============================================================================
// Add Project Dialog
// =============================================================================

function AddProjectDialog({
  open,
  onClose,
  onAdd,
  loading,
}: {
  open: boolean;
  onClose: () => void;
  onAdd: (name: string, path: string) => void;
  loading: boolean;
}) {
  const [name, setName] = useState('');
  const [path, setPath] = useState('');

  useEffect(() => {
    if (open) {
      setName('');
      setPath('');
    }
  }, [open]);

  const canSubmit = name.trim().length > 0 && path.trim().length > 0;

  return (
    <Dialog open={open} onClose={onClose} maxWidth="sm" fullWidth>
      <DialogTitle>Add existing project</DialogTitle>
      <DialogContent>
        <Stack
          spacing={2.5}
          sx={{
            mt: 1,
          }}
        >
          <TextField
            label="Project Name"
            value={name}
            onChange={(e) => setName(e.target.value)}
            fullWidth
            autoFocus
            placeholder="my-project"
            helperText="Unique identifier for the project registry"
          />
          <Typography variant="body2">
            For an existing Xec or Kysera project, run <code>omnitron init --existing --check</code> in its
            directory to preview the configuration, then <code>omnitron init --existing</code> to create it.
          </Typography>
          <TextField
            label="Project Path"
            value={path}
            onChange={(e) => setPath(e.target.value)}
            fullWidth
            placeholder="/absolute/path/to/project"
            helperText="Absolute path to the project directory containing its Omnitron configuration"
            slotProps={{
              input: {
                sx: { fontFamily: 'monospace', fontSize: 14 },
              },
            }}
          />
        </Stack>
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose} color="inherit">
          Cancel
        </Button>
        <Can permission="OmnitronProject.addProject">
          <Button variant="contained" onClick={() => onAdd(name.trim(), path.trim())} disabled={!canSubmit || loading}>
            Add existing project
          </Button>
        </Can>
      </DialogActions>
    </Dialog>
  );
}

// =============================================================================
// Page
// =============================================================================

export default function ProjectsPage() {
  const { snapshot } = useAccess();
  return <Projects key={snapshot?.userId} />;
}

function Projects() {
  const projects = useProjectStore((s) => s.projects);
  const hasProjectSnapshot = useProjectStore((s) => s.hasProjectSnapshot);
  const loading = useProjectStore((s) => s.loading);
  const error = useProjectStore((s) => s.error);
  const fetchProjects = useProjectStore((s) => s.fetchProjects);
  const addProject = useProjectStore((s) => s.addProject);
  const updateProject = useProjectStore((s) => s.updateProject);
  const removeProject = useProjectStore((s) => s.removeProject);
  const snackbar = useSnackbar();
  const { can } = useAccess();
  const [searchParams, setSearchParams] = useSearchParams();

  const [editProject, setEditProject] = useState<IProjectInfo | null>(null);
  const [importProject, setImportProject] = useState<IProjectInfo | null>(null);
  const addOpen = searchParams.get('add') === '1' && can('OmnitronProject.addProject');
  const createOpen = searchParams.get('create') === '1' && can('OmnitronProject.reviewProjectCreation') && can('OmnitronProject.createProject');
  const setProjectForm = useCallback(
    (action: 'add' | 'create', open: boolean) => {
      setSearchParams(
        (previous) => {
          const next = new URLSearchParams(previous);
          next.delete('add');
          next.delete('create');
          if (open) next.set(action, '1');
          return next;
        },
        { replace: true }
      );
    },
    [setSearchParams]
  );
  const setAddOpen = useCallback((open: boolean) => setProjectForm('add', open), [setProjectForm]);
  const setCreateOpen = (open: boolean) => setProjectForm('create', open);
  const [confirmRemove, setConfirmRemove] = useState<IProjectInfo | null>(null);
  const [submitting, setSubmitting] = useState(false);

  // State lives in the project store; this takes the schedule only — and with
  // it the pause on a hidden tab.
  const canList = can('OmnitronProject.listProjects');
  usePollingEffect(() => void fetchProjects(), { enabled: canList, intervalMs: 15_000 });
  const stale = hasProjectSnapshot === false || !!error;
  const blocked = (project: IProjectInfo | null) => !project ? null : stale
    ? 'The project catalogue is unavailable. Refresh Projects before making changes.'
    : reviewBlocker(project, projects.find(item => item.name === project.name));
  const editBlock = blocked(editProject);
  const removeBlock = blocked(confirmRemove);
  const canEdit = can('OmnitronProject.updateProject');
  const canRemove = can('OmnitronProject.removeProject');
  const canImport = can('OmnitronProject.importConfiguration');
  useEffect(() => {
    if (!canEdit) setEditProject(null);
    if (!canRemove) setConfirmRemove(null);
    if (!canImport) setImportProject(null);
  }, [canEdit, canRemove, canImport]);


  const handleAdd = useCallback(
    async (name: string, path: string) => {
      setSubmitting(true);
      try {
        await addProject(name, path);
        setAddOpen(false);
        snackbar.success(`Project "${name}" added`);
      } catch (err: any) {
        snackbar.error(err?.message ?? 'Failed to add project');
      } finally {
        setSubmitting(false);
      }
    },
    [addProject, snackbar, setAddOpen]
  );

  const handleSave = useCallback(
    async (name: string, data: { path: string }) => {
      if (!canEdit || editBlock || !editProject?.catalogRevision || submitting) return;
      setSubmitting(true);
      try {
        await updateProject(name, { ...data, expectedRevision: editProject.catalogRevision });
        setEditProject(null);
        snackbar.success(`Project "${name}" updated`);
      } catch (err: any) {
        snackbar.error(err?.message ?? 'Failed to update project');
      } finally {
        setSubmitting(false);
      }
    },
    [canEdit, editBlock, editProject, submitting, updateProject, snackbar]
  );

  const handleRemove = useCallback(async () => {
    if (!canRemove || removeBlock || !confirmRemove?.catalogRevision || submitting) return;
    setSubmitting(true);
    try {
      await removeProject(confirmRemove.name, confirmRemove.catalogRevision);
      snackbar.success(`Registration removed for "${confirmRemove.name}"`);
    } catch (err: any) {
      snackbar.error(err?.message ?? 'Failed to remove project');
    } finally {
      setConfirmRemove(null);
      setSubmitting(false);
    }
  }, [canRemove, removeBlock, confirmRemove, submitting, removeProject, snackbar]);

  if (!canList) return null;

  return (
    <Stack spacing={2} sx={{ minWidth: 0 }}>
      <Breadcrumbs
        links={[{ name: 'Projects' }]}
        action={
          <Stack direction="row" useFlexGap sx={{
            flexWrap: 'wrap', gap: { xs: 0.75, sm: 1 },
            '& .MuiButton-root': { minHeight: { xs: 38, sm: 32 }, px: { xs: 0.75, sm: 1.25 } },
          }}>
            <Tooltip title="Refresh">
              <span>
                <Button
                  data-console-command="refresh"
                  variant="outlined"
                  size="small"
                  aria-label="Refresh"
                  onClick={() => fetchProjects()}
                  disabled={loading}
                  sx={{ minWidth: { xs: 38, sm: 64 }, gap: 0.75 }}
                >
                  <RefreshIcon sx={{ fontSize: 18 }} />
                  <Box component="span" sx={{ display: { xs: 'none', sm: 'inline' } }}>Refresh</Box>
                </Button>
              </span>
            </Tooltip>
            <Can permission="OmnitronProject.addProject">
              <Button
                variant="outlined"
                size="small"
                onClick={() => setAddOpen(true)}
              >
                Add existing project
              </Button>
            </Can>
            {can('OmnitronProject.reviewProjectCreation') && can('OmnitronProject.createProject') &&
              <Button variant="contained" size="small" startIcon={<PlusIcon sx={{ fontSize: 18 }} />}
                sx={{ '& .MuiButton-startIcon': { display: { xs: 'none', sm: 'inherit' } } }}
                onClick={() => setCreateOpen(true)}>Create project</Button>}
          </Stack>
        }
      />

      {error && (
        <Alert severity="error" sx={{ overflowWrap: 'anywhere' }}>
          {projects.length > 0 && 'Showing the last project list. Refresh before opening or changing a registration. '}{error}
        </Alert>
      )}

      {projects.length === 0 && error ? null : projects.length === 0 && !hasProjectSnapshot ? (
        <Grid container spacing={3}>
          {[1, 2, 3].map((i) => (
            <Grid key={i} size={{ xs: 12, sm: 6, md: 4 }}>
              <Skeleton variant="rounded" height={260} />
            </Grid>
          ))}
        </Grid>
      ) : projects.length === 0 ? (
        <Box sx={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center', minHeight: 300 }}>
          <EmptyContent
            title="No projects"
            description={can('OmnitronProject.addProject') || can('OmnitronProject.createProject')
              ? 'Create a runnable starter or register an existing project directory.' : 'No project directories are registered.'}
          />
        </Box>
      ) : (
        <ProjectDirectory projects={projects} stale={stale} onEdit={setEditProject}
          onRemove={setConfirmRemove} onImport={setImportProject} />
      )}

      {canImport && importProject && <ImportStacksDialog project={importProject} onClose={() => setImportProject(null)}
        onImport={async input => {
          if (stale || !projects.some(item => item.name === input.project && item.catalogRevision === input.expectedRevision))
            throw Error('The project catalogue changed. Close this dialog and refresh Projects.');
          await projectRpc.importConfiguration(input);
          await fetchProjects(true);
        }} />}
      {/* Edit dialog */}
      <EditProjectDialog
        open={canEdit && !!editProject}
        blocked={editBlock}
        onClose={() => setEditProject(null)}
        project={editProject}
        onSave={handleSave}
        loading={submitting}
      />

      {/* Add dialog */}
      {createOpen && <CreateProjectDialog query={searchParams} onClose={() => setCreateOpen(false)} onCreated={name => {
        setCreateOpen(false);
        void fetchProjects(true);
        snackbar.success(`Project "${name}" created`);
      }} />}
      <AddProjectDialog open={addOpen} onClose={() => setAddOpen(false)} onAdd={handleAdd} loading={submitting} />

      {confirmRemove && canRemove && <ReviewDialog open title="Remove registration"
        onClose={submitting ? undefined : () => setConfirmRemove(null)} contentBusy={submitting} maxWidth="sm"
        actions={<>
          <Button onClick={() => setConfirmRemove(null)} color="inherit" disabled={submitting}>Cancel</Button>
          <Button onClick={handleRemove} color="error" variant="contained" disabled={submitting || !!removeBlock}>
            Remove registration
          </Button>
        </>}>
        <Stack spacing={1} sx={{ overflowWrap: 'anywhere' }}>
          <Typography variant="subtitle1">{confirmRemove.name}</Typography>
          <Typography variant="caption" color="text.secondary" sx={{ fontFamily: 'monospace' }}>{confirmRemove.path}</Typography>
          {removeBlock && <Alert severity="warning">{removeBlock}</Alert>}
          <Typography variant="body2">Omnitron will forget this project and its enabled stack selection.</Typography>
          {!!confirmRemove.enabledStacks?.length &&
            <Typography variant="body2" color="text.secondary">Enabled stacks · {confirmRemove.enabledStacks.join(', ')}</Typography>}
          <Typography variant="body2">The source directory, releases, volumes and backups stay in place.
            Review any remaining routes and infrastructure before removing the registration.</Typography>
        </Stack>
      </ReviewDialog>}
    </Stack>
  );
}
