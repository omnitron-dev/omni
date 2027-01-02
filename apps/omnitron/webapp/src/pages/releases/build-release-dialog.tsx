/**
 * Asking for a release.
 *
 * Project configuration supplies the SDK source; an explicit override belongs
 * only to this build. Source commits, the stack's static bundle and gate results
 * remain visible in the resulting release.
 *
 * The daemon returns a build ID so the current workspace can follow it.
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import { Alert } from '@omnitron-dev/prism/components/alert';
import Accordion from '@mui/material/Accordion';
import AccordionDetails from '@mui/material/AccordionDetails';
import AccordionSummary from '@mui/material/AccordionSummary';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Chip from '@mui/material/Chip';
import CircularProgress from '@mui/material/CircularProgress';
import Dialog from '@mui/material/Dialog';
import DialogActions from '@mui/material/DialogActions';
import DialogContent from '@mui/material/DialogContent';
import DialogTitle from '@mui/material/DialogTitle';
import FormControlLabel from '@mui/material/FormControlLabel';
import MenuItem from '@mui/material/MenuItem';
import Stack from '@mui/material/Stack';
import Switch from '@mui/material/Switch';
import TextField from '@mui/material/TextField';
import Typography from '@mui/material/Typography';

import type { BuildRecord, IStackInfo } from '@omnitron-dev/omnitron/dto/services';
import { isGitOid } from '@omnitron-dev/omnitron/release-reading';
import { parseFrameworkSource } from '@omnitron-dev/omnitron/release-source';
import { releaseApi, type ReleasePreflightView, type TestPreviewRequest } from 'src/netron/release-wire';
import { type PolledResource, usePolledResource } from 'src/hooks/use-polled-resource';
import { releases as releaseRpc } from 'src/netron/client';
import { useProjectStore } from 'src/stores/project.store';
import { ChevronRightIcon } from 'src/assets/icons';
import { useAccess } from 'src/auth/access';
import { ReleaseTestPlan, TEST_MODES } from 'src/components/release-test-plan';

/**
 * `NAME=value` per line, as the operator types it.
 *
 * Parsed here only far enough to build the object; the daemon is what
 * refuses a name it will not take, and it refuses rather than dropping —
 * a gate that needed a variable and silently did not get it fails fifteen
 * minutes later with something that looks like a different bug.
 */
export function parseEnv(text: string): { env: Record<string, string>; bad: string[] } {
  const env: Record<string, string> = {};
  const bad: string[] = [];
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) {
      bad.push(line);
      continue;
    }
    const name = line.slice(0, eq).trim();
    if (!/^[A-Z][A-Z0-9_]*$/.test(name)) {
      bad.push(line);
      continue;
    }
    env[name] = line.slice(eq + 1);
  }
  return { env, bad };
}

export interface BuildReleaseDialogProps {
  open: boolean;
  onClose: () => void;
  defaultProject: string | null;
  defaultStack?: string | null;
  /** Deployments pins the request to the workspace that will display its live activity. */
  pinned?: boolean;
  activeBuilds?: readonly BuildRecord[];
  onStarted: (record: BuildRecord) => void;
  /** The machine as the daemon reads it now — the load the gates would run under. */
  preflight?: ReleasePreflightView | null;
  /** Failed reads retain the last capabilities for editing, never for submission. */
  availability?: Pick<PolledResource<ReleasePreflightView>, 'error' | 'refresh'>;
}

export default function BuildReleaseDialog({ open, onClose, defaultProject, defaultStack, pinned, onStarted, preflight, availability, activeBuilds = [] }: BuildReleaseDialogProps) {
  const { snapshot, can } = useAccess();
  const projects = useProjectStore((s) => s.projects);
  const stacksByProject = useProjectStore((s) => s.stacksByProject);
  const fetchStacks = useProjectStore((s) => s.fetchStacks);

  const [project, setProject] = useState(defaultProject ?? '');
  const inFlight = (name: string) => activeBuilds.find(job =>
    (pinned || job.request.project === name || !preflight?.buildSlots) && (job.state === 'running' || job.state === 'queued'));
  const existing = inFlight(project);
  const [pickedStack, setPickedStack] = useState<string | null>(null);
  const [projectCommit, setProjectCommit] = useState('');
  const [omniCommit, setOmniCommit] = useState('');
  const [frameworkRepository, setFrameworkRepository] = useState('');
  const [frameworkRef, setFrameworkRef] = useState('');
  const [envText, setEnvText] = useState('');
  const [tests, setTests] = useState<keyof typeof TEST_MODES | 'diagnostic'>('none');
  const [testBase, setTestBase] = useState('');
  const [requestedPreview, setRequestedPreview] = useState<{
    key: string;
    retired?: boolean;
    pins?: { projectCommit: string; testBase?: string };
  } | null>(null);
  const [previewAttempt, setPreviewAttempt] = useState(0);
  const [checking, setChecking] = useState(false);
  const [keepSource, setKeepSource] = useState(false);
  const [publish, setPublish] = useState(false);
  const [starting, setStarting] = useState(false);
  const session = useRef(0);
  const [failure, setFailure] = useState<string | null>(null);

  // Memoised because an effect below depends on it: `?? []` makes a new
  // array on every render, and an effect keyed on that runs on every render.
  const stacks: IStackInfo[] = useMemo(() => stacksByProject[project] ?? [], [stacksByProject, project]);

  useEffect(() => {
    const generation = session.current;
    setStarting(false);
    if (open) {
      setProject(defaultProject ?? '');
      setFailure(null);
      setFrameworkRepository('');
      setFrameworkRef('');
      setEnvText('');
      setPickedStack(defaultStack ?? null);
      setPublish(false);
      setTests('none');
      setTestBase('');
      setKeepSource(false);
      setProjectCommit('');
      setOmniCommit('');
    }
    return () => { session.current = generation + 1; };
  }, [open, defaultProject, defaultStack]);

  useEffect(() => {
    if (open && project && !stacksByProject[project]) void fetchStacks(project);
  }, [open, project, stacksByProject, fetchStacks]);

  // The stack a release is nearly always for: the one that takes releases
  // only. Chosen rather than left empty because a release without the static
  // bundle is refused by exactly that stack, at the end, after the build.
  const forStack = pinned ? defaultStack ?? '' : pickedStack ?? stacks.find(s => s.config?.release?.mode === 'required')?.name ?? '';
  const stackError = useProjectStore(s => forStack ? s.stackReadErrors?.[project] : null);
  const unavailable = availability?.error || stackError;
  const retryChecks = async () => {
    setChecking(true);
    try {
      await Promise.all([availability?.error && availability.refresh(), stackError && fetchStacks(project)]);
    } finally { setChecking(false); }
  };
  const supportsTests = preflight?.testSelection === 1;
  const skipGates = tests === 'diagnostic';
  const base = testBase.trim();
  const needsBase = tests === 'affected' && !forStack;
  const mixedFormats = isGitOid(projectCommit.trim()) && isGitOid(base) && base.length !== projectCommit.trim().length;
  const invalidBase = tests === 'affected' && (base ? !isGitOid(base) || mixedFormats : needsBase);
  const missingCapability = !supportsTests && (tests === 'affected' || tests === 'none');
  // Only source selectors go to the read-only RPC. Build environment, SDK overrides
  // and publication settings stay local until the explicit Build action.
  const selection: TestPreviewRequest = {
    project,
    ...(forStack && { forStack }),
    ...(projectCommit.trim() && { projectCommit: projectCommit.trim() }),
    ...(supportsTests && !skipGates && { tests }),
    ...(tests === 'affected' && base && { testBase: base }),
  };
  const canPreview = supportsTests && preflight.testPreview === 1 && !skipGates && can('OmnitronRelease.previewTests');
  const previewKey = JSON.stringify([open, snapshot?.userId, project, forStack, projectCommit.trim(), tests, base]);
  const request = requestedPreview?.key === previewKey ? requestedPreview : null;
  const requested = !!request;
  useEffect(() => { setRequestedPreview(null); }, [previewKey]);
  // Retire the reader on access loss. Restoring access must not resolve HEAD
  // again or show a late reply. Only the validated build inputs survive.
  const preview = usePolledResource(() => releaseApi.previewTests(selection), {
    enabled: canPreview && requested && !request.retired, paused: true, intervalMs: 0, resourceKey: requested ? previewKey + previewAttempt : null,
  });
  const reviewed = canPreview && requested ? preview.data : null;
  useEffect(() => {
    if (!request || request.retired) return;
    if (!canPreview) setRequestedPreview({ ...request, retired: true });
    else if (reviewed && !request.pins) {
      const testBaseCommit = reviewed.testPlan.base;
      setRequestedPreview({ ...request, pins: {
        projectCommit: reviewed.projectCommit,
        ...(testBaseCommit && { testBase: testBaseCommit }),
      } });
    }
  }, [request, canPreview, reviewed]);
  const restored = canPreview && request?.retired ? request.pins : undefined;
  const waiting = requested && (!canPreview || (request.retired ? !restored : preview.loading || (tests !== 'all' && !reviewed)));
  const invalidPreviewCommit = !!selection.projectCommit && !isGitOid(selection.projectCommit);
  const buildBlocked = !project || Boolean(existing) || starting || Boolean(unavailable) || checking || preflight?.canBuild === false || invalidBase ||
    waiting || missingCapability || (publish && (preflight?.publish !== 1 || skipGates)) || (pinned && (!forStack || project !== defaultProject));

  const { env, bad } = useMemo(() => parseEnv(envText), [envText]);
  const supportsSourceOverride = preflight?.frameworkSource === 1;
  const canOverrideBuild = snapshot?.role === 'admin';
  const canOverrideSource = supportsSourceOverride && canOverrideBuild;
  const hasEnvOverride = Object.keys(env).length > 0;
  const framework = useMemo(() => {
    if (!frameworkRepository.trim() && !frameworkRef.trim()) return { source: undefined, error: null };
    try {
      return { source: parseFrameworkSource({ repository: frameworkRepository.trim(), ...(frameworkRef.trim() ? { ref: frameworkRef.trim() } : {}) }), error: null };
    } catch (error) {
      return { source: undefined, error: (error as Error).message };
    }
  }, [frameworkRepository, frameworkRef]);

  const handleBuild = async () => {
    if (buildBlocked || bad.length > 0) return;
    if (framework.error) {
      setFailure(framework.error);
      return;
    }
    if (framework.source && !canOverrideSource) {
      setFailure(supportsSourceOverride
        ? 'An administrator must select an SDK source override. Build with project defaults or sign in with administrator access.'
        : 'This controller does not support SDK source overrides. Update it before using an override.');
      return;
    }
    if (hasEnvOverride && !canOverrideBuild) {
      setFailure('Environment overrides require administrator access. Reopen the dialog to build with project defaults.');
      return;
    }
    setStarting(true);
    const submitted = session.current;
    setFailure(null);
    try {
      const record = await releaseRpc.build({
        ...selection,
        ...restored,
        ...(reviewed && { projectCommit: reviewed.projectCommit }),
        ...(reviewed?.testPlan.base && { testBase: reviewed.testPlan.base }),
        ...(omniCommit.trim() ? { omniCommit: omniCommit.trim() } : {}),
        ...(framework.source ? { frameworkSource: framework.source } : {}),
        ...(skipGates ? { skipGates: true } : {}),
        ...(keepSource ? { keepSource: true } : {}),
        ...(publish && { publish: true }),
        ...(Object.keys(env).length ? { env } : {}),
      });
      if (session.current !== submitted) return;
      onStarted(record);
      onClose();
    } catch (err) {
      if (session.current === submitted) setFailure((err as Error).message);
    } finally {
      if (session.current === submitted) setStarting(false);
    }
  };

  return (
    <Dialog open={open} onClose={starting ? undefined : onClose} maxWidth="sm" fullWidth>
      <DialogTitle>Build a release</DialogTitle>
      <DialogContent>
        <Stack spacing={2} sx={{ mt: 1 }}>
          <Typography variant="body2" sx={{ color: 'text.secondary' }}>
            {pinned && <strong>{project} / {forStack} · </strong>}
            The controller builds the release. Review it before deploying.
          </Typography>
          {unavailable && <Alert severity="warning" sx={{ overflowWrap: 'anywhere' }}
            action={<Button size="small" color="inherit" disabled={starting || checking} onClick={retryChecks}>
              {checking ? 'Checking…' : 'Retry checks'}
            </Button>}>
            {availability?.error ? 'Build preflight unavailable' : 'Stack unavailable'} · {unavailable}
          </Alert>}
          {preflight?.canBuild === false && <Alert severity="error">The controller cannot build. Missing tools · {preflight.missingTools.join(', ')}</Alert>}
          {pinned && existing && <Alert severity="info">Build {existing.buildId} · {existing.phase}</Alert>}
          {preflight?.load && preflight.cpus !== null && preflight.load[0] > preflight.cpus && (
            <Alert severity="warning">
              High controller load · {preflight.load[0].toFixed(1)} on {preflight.cpus} cores. Tests may time out.
            </Alert>
          )}

          {!pinned && <TextField
            select
            label="Project"
            value={project}
            helperText={existing ? `${existing.request.project} · ${existing.buildId} · ${existing.phase}` :
              preflight?.buildSlots ? `${preflight.buildSlots.running}/${preflight.buildSlots.limit} build slots in use · ${preflight.buildSlots.queued} queued` : undefined}
            onChange={(e) => {
              setProject(e.target.value);
              setPickedStack(null);
              setTests('none');
              setTestBase('');
              setEnvText('');
              setProjectCommit('');
              setOmniCommit('');
              setFrameworkRepository('');
              setFrameworkRef('');
            }}
            size="small"
            fullWidth
            disabled={starting}
          >
            {projects.length === 0 && (
              <MenuItem disabled value="">
                No projects registered
              </MenuItem>
            )}
            {projects.map((p) => (
              <MenuItem key={p.name} value={p.name} disabled={Boolean(inFlight(p.name))}>
                {p.name}
              </MenuItem>
            ))}
          </TextField>}

          {!pinned && <TextField
            select
            label="Static bundle for"
            value={forStack}
            onChange={(e) => { setPickedStack(e.target.value); setTestBase(''); }}
            size="small"
            fullWidth
            disabled={starting}
            helperText="Choose the target stack for its frontend configuration."
          >
            <MenuItem value="">
              <em>none — backends only</em>
            </MenuItem>
            {stacks.map((s) => (
              <MenuItem key={s.name} value={s.name}>
                <Stack direction="row" spacing={1} sx={{ alignItems: 'center' }}>
                  <Typography variant="body2">{s.name}</Typography>
                  {s.config?.release?.mode === 'required' && (
                    <Chip label="releases only" size="small" color="info" variant="outlined" sx={{ height: 18, fontSize: 10 }} />
                  )}
                </Stack>
              </MenuItem>
            ))}
          </TextField>}

          <Stack direction={{ xs: 'column', sm: 'row' }} spacing={1.5}>
            <TextField
              label="Project commit"
              placeholder={reviewed?.projectCommit ?? restored?.projectCommit ?? 'HEAD'}
              helperText={canPreview && invalidPreviewCommit ? 'Preview needs a full lowercase Git commit or a blank field for HEAD.' : undefined}
              value={projectCommit}
              onChange={(e) => setProjectCommit(e.target.value)}
              size="small"
              fullWidth
              disabled={starting}
            />
            <TextField
              label="Framework commit"
              placeholder="Full Git commit for vendored archives"
              value={omniCommit}
              onChange={(e) => setOmniCommit(e.target.value)}
              size="small"
              fullWidth
              disabled={starting}
            />
          </Stack>

          {(supportsTests || !skipGates) && <TextField
            select fullWidth size="small" label="Application tests" value={tests} disabled={starting}
            onChange={e => setTests(e.target.value as typeof tests)}
            error={missingCapability}
            helperText={missingCapability ? 'This controller cannot select tests. Choose All tests to continue.'
              : tests === 'none' ? 'Skip optional tests. Required checks still run.'
              : tests === 'affected' ? 'Run tests for affected packages and all required checks.'
              : tests === 'all' ? 'Run every test declared by the project.' : undefined}>
            {Object.entries(TEST_MODES).map(([mode, label]) => <MenuItem key={mode} value={mode} disabled={!supportsTests && mode !== 'all'}>{label}</MenuItem>)}
            <MenuItem value="diagnostic" disabled={publish || !supportsTests}>Diagnostic build · skip all gates</MenuItem>
          </TextField>}
          {(tests === 'affected' || tests === 'none') && !missingCapability &&
            <Typography variant="caption" color="text.secondary">The project must declare <code>omnitron.release.testSelection</code> in package.json.</Typography>}
          {tests === 'affected' && <TextField
            label="Compare with" size="small" fullWidth disabled={starting || missingCapability}
            required={needsBase} value={testBase} onChange={e => setTestBase(e.target.value)}
            placeholder={reviewed?.testPlan.base ?? restored?.testBase ?? (forStack ? 'Selected release on ' + forStack : 'Full Git commit')}
            error={invalidBase}
            helperText={mixedFormats ? 'Use the same Git object format as the project commit.' :
              invalidBase ? 'Enter a full lowercase Git commit (40 or 64 characters).' :
              reviewed || restored ? 'The next build will use the reviewed base.' :
              forStack ? 'Leave blank to use the selected release, or enter a full Git commit.' : undefined}
          />}
          {(canPreview || requested) && <Box sx={{ overflowWrap: 'anywhere' }}>
            <Button size="small" disabled={starting || (!requested && (!project || invalidBase || invalidPreviewCommit || Boolean(unavailable) || checking))}
              onClick={() => setRequestedPreview(requested ? null : { key: previewKey })}>
              {requested ? 'Clear preview' : 'Preview tests'}
            </Button>
            {requested && (!canPreview || (request.retired && !restored)
              ? <Alert severity="warning">Preview access changed. Clear the preview to continue.</Alert>
              : restored ? <Box component="section" aria-label="Test preview" aria-live="polite">
                  <Typography variant="body2">Next build · <code>{restored.projectCommit}</code></Typography>
                  {restored.testBase && <Typography variant="body2">Compared with <code>{restored.testBase}</code></Typography>}
                </Box>
              : preview.loading ? <Typography variant="body2" role="status">Reading test selection…</Typography>
              : preview.error ? <Alert severity="warning">
                  Test preview unavailable · {preview.error}
                  <Typography variant="body2">{tests === 'all'
                    ? 'Build will run all tests without a preview.'
                    : 'Retry or clear the preview to build with the current inputs.'}</Typography>
                  <Button size="small" color="inherit" disabled={starting || Boolean(unavailable) || checking}
                    onClick={() => setPreviewAttempt(attempt => attempt + 1)}>Retry preview</Button>
                </Alert>
              : reviewed && <Box component="section" aria-label="Test preview" aria-live="polite">
                <Typography variant="body2">Next build · <code>{reviewed.projectCommit}</code></Typography>
                {reviewed.workspace && <Typography variant="caption">Workspace · {reviewed.workspace}</Typography>}
                <ReleaseTestPlan plan={reviewed.testPlan} expanded />
                {reviewed.requiredProducerGates && <Box component="section" aria-label="Required producer checks" sx={{ my: 1 }}>
                  <Typography variant="body2">Required from the original producer · {reviewed.requiredProducerGates.length}</Typography>
                  <Typography variant="body2" component="code">{reviewed.requiredProducerGates.join(', ')}</Typography>
                  <Typography variant="body2" color="text.secondary">Import will check the original manifest. Changing local tests keeps these requirements.</Typography>
                </Box>}
                {reviewed.stackPolicy === 'deferred' && <Alert severity="info">The stack may require additional checks or producer evidence when the build reads its configuration.</Alert>}
                {reviewed.shallow && <Alert severity="warning">Git history is limited. Verify the same range on the builder.</Alert>}
              </Box>)}
          </Box>}
          {skipGates && (
            <Alert severity="warning">
              A diagnostic build skips every gate and blocks publication. Stacks with required checks will refuse this release.
            </Alert>
          )}

          <Accordion disableGutters variant="outlined" disabled={starting}>
            <AccordionSummary expandIcon={<ChevronRightIcon sx={{ transform: 'rotate(90deg)' }} />} aria-controls="release-source-options" id="release-source-toggle">
              <Typography variant="body2">SDK source and build options{framework.source || hasEnvOverride || keepSource ? ' · customized' : ''}</Typography>
            </AccordionSummary>
            <AccordionDetails id="release-source-options">
              <Stack spacing={1.5}>
                <Typography variant="caption" sx={{ color: 'text.secondary' }}>
                  {!supportsSourceOverride
                    ? 'This controller has not reported support for SDK source configuration. Update it to use committed omnitron.framework settings or a build override. Ordinary builds use its existing source selection.'
                    : canOverrideSource
                      ? 'Project settings and package metadata choose the source. An override runs code from another SDK repository and requires administrator access.'
                      : 'Builds use project settings and package metadata. Selecting another SDK source requires administrator access.'}
                </Typography>
                <TextField label="SDK repository" value={frameworkRepository} onChange={(event) => setFrameworkRepository(event.target.value)}
                  placeholder="https://git.example.org/platform/omni.git" size="small" fullWidth disabled={starting || !canOverrideSource}
                  helperText="HTTPS, SSH or a local path on the build controller. Keep credentials in its Git configuration." />
                <TextField label="Required source ref (optional)" value={frameworkRef} onChange={(event) => setFrameworkRef(event.target.value)}
                  placeholder="refs/heads/stable or refs/tags/v1.0.0" size="small" fullWidth disabled={starting || !canOverrideSource}
                  helperText="The exact framework commit must belong to this branch or match this tag." />
                {framework.error && <Alert severity="error">{framework.error}</Alert>}
                <TextField
                  label="Environment for the gates"
                  placeholder="TEST_DATABASE__PORT=5432"
                  value={envText}
                  onChange={(e) => setEnvText(e.target.value)}
                  size="small" fullWidth multiline minRows={2}
                  disabled={starting || !canOverrideBuild}
                  helperText={!canOverrideBuild ? 'Environment overrides require administrator access.'
                    : bad.length > 0 ? 'Check each entry. Expected NAME=value.' : 'One NAME=value per line.'}
                  error={bad.length > 0}
                />
                <FormControlLabel
                  control={<Switch checked={keepSource} onChange={(e) => setKeepSource(e.target.checked)} size="small" disabled={starting} />}
                  label={<Typography variant="body2">Keep source checkouts after the build</Typography>}
                />
              </Stack>
            </AccordionDetails>
          </Accordion>
          <Box>
            {preflight?.publish === 1 && <FormControlLabel
              control={<Switch checked={publish} onChange={e => setPublish(e.target.checked)} size="small" disabled={starting || skipGates} />}
              label={<Typography variant="body2">Publish verified build to shared store</Typography>}
            />}
            {!supportsTests && <FormControlLabel
              control={<Switch checked={skipGates} onChange={(e) => setTests(e.target.checked ? 'diagnostic' : 'none')} size="small" disabled={starting || publish} />}
              label={<Typography variant="body2">Skip the gates</Typography>}
            />}
            {preflight?.store && <Typography variant="caption" component="p" color="text.secondary" sx={{ overflowWrap: 'anywhere' }}>
              {preflight.store.state === 'configured' ? preflight.store.location
                : preflight.store.state === 'invalid' ? 'Release store configuration is invalid.' : 'Release store is not configured.'}
            </Typography>}
            {publish && preflight?.publish !== 1 && <Alert severity="warning">Publication is unavailable. Reopen the dialog to build locally.</Alert>}
          </Box>

          {failure && (
            <Alert severity="error">
              <Typography variant="body2" sx={{ whiteSpace: 'pre-wrap' }}>
                {failure}
              </Typography>
            </Alert>
          )}
        </Stack>
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose} size="small" disabled={starting}>
          Cancel
        </Button>
        <Button
          variant="contained"
          size="small"
          disabled={buildBlocked || bad.length > 0 || framework.error !== null || (!!framework.source && !canOverrideSource) || (hasEnvOverride && !canOverrideBuild)}
          startIcon={starting ? <CircularProgress size={14} color="inherit" /> : undefined}
          onClick={handleBuild}
        >
          {starting ? 'Starting…' : 'Build'}
        </Button>
      </DialogActions>
    </Dialog>
  );
}
