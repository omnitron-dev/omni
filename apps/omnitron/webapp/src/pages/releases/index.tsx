import { releaseHref } from 'src/routes/workspace';
import { Can, useAccess } from 'src/auth/access';
/** Release artifacts, build progress and current stack observations.
 * Audit records describe deployment history; they never identify live code.
 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link as RouterLink } from 'react-router-dom';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Chip from '@mui/material/Chip';
import IconButton from '@mui/material/IconButton';
import Stack from '@mui/material/Stack';
import Tooltip from '@mui/material/Tooltip';
import Typography from '@mui/material/Typography';
import { Alert } from '@omnitron-dev/prism/components/alert';
import { AdminDataTable, type ColumnDef } from '@omnitron-dev/prism/components/admin-filters';
import { Breadcrumbs } from 'src/components/page-breadcrumbs';

import type { ReleaseDeploymentDto, ReleaseSummary } from '@omnitron-dev/omnitron/dto/services';
import { stacksByRelease, type DeploymentsAnswer } from '@omnitron-dev/omnitron/release-reading';
import { DeleteIcon, DeployIcon, PlusIcon, RefreshIcon } from 'src/assets/icons';
import { DeployReleaseDialog, ReviewBuiltRelease, type BuiltRelease } from 'src/components/deploy-release-dialog';
import { ReleaseBuildPanel } from 'src/components/release-build-panel';
import { ReleaseDeploymentState, useCanReadDeploymentHistory } from 'src/components/release-deployment-state';
import { CommitPair, GateCount, GateStrip, bytes, loadWords, ranLoaded, when } from 'src/components/release-bits';
import { usePolledResource } from 'src/hooks/use-polled-resource';
import { useReleaseBuilds } from 'src/hooks/use-release-builds';
import { releases as releaseRpc } from 'src/netron/client';
import { releaseApi } from 'src/netron/release-wire';
import { useStackContext } from 'src/hooks/use-stack-context';

import BuildReleaseDialog from './build-release-dialog';
import { ReleaseTestPlan } from 'src/components/release-test-plan';
import PruneReleasesDialog from './prune-releases-dialog';

interface PageData {
  releases: ReleaseSummary[];
  root: string;
  /** Recorded deployment history, or why it is unavailable. */
  deployments: DeploymentsAnswer;
  /** What could not be read, when the rest could. */
  partial: string | null;
}

/**
 * Keep the release list visible even if history or preflight cannot be read.
 * Build status has a separate schedule while jobs run.
 */
async function loadPage(mayHistory: boolean): Promise<PageData> {
  const [list, deployments] = await Promise.allSettled([
    releaseApi.list(),
    mayHistory ? releaseApi.deployments(200) : { known: false as const, why: 'Deployment history is unavailable with your permissions.' },
  ]);
  const failures: string[] = [];
  if (list.status === 'rejected') failures.push(`releases: ${(list.reason as Error)?.message ?? 'unavailable'}`);
  if (deployments.status === 'rejected') failures.push(`deployments: ${(deployments.reason as Error)?.message ?? 'unavailable'}`);
  if (list.status === 'rejected') throw list.reason;
  return {
    releases: list.value.releases,
    root: list.value.root,
    deployments:
      deployments.status === 'fulfilled'
        ? deployments.value
        : { known: false, why: 'Deployment history could not be read' },
    partial: failures.length > 0 ? failures.join(' · ') : null,
  };
}

export default function ReleasesPage() {
  const { can } = useAccess();
  const { activeProject, activeStack, visibleStackName } = useStackContext();
  const [buildOpen, setBuildOpen] = useState(false);
  const [pruneOpen, setPruneOpen] = useState(false);
  const [deployTarget, setDeployTarget] = useState<ReleaseSummary | null>(null);
  const [review, setReview] = useState<BuiltRelease | null>(null);
  useEffect(() => { setReview(null); setDeployTarget(null); }, [activeProject, activeStack]);
  const [actionError, setActionError] = useState<string | null>(null);
  const [page, setPage] = useState(0);
  const [pageSize, setPageSize] = useState(25);

  const mayBuilds = can('OmnitronRelease.builds');
  const mayPreflight = can('OmnitronRelease.preflight');
  const mayHistory = useCanReadDeploymentHistory();
  const { data, loading, error, refresh } = usePolledResource(() => loadPage(mayHistory),
    { intervalMs: 20_000, resourceKey: JSON.stringify([mayHistory]) });
  const availability = usePolledResource(() => releaseApi.preflight(),
    { enabled: mayPreflight, intervalMs: 20_000, resourceKey: Number(mayPreflight) });
  const preflight = availability.data;
  const live = useReleaseBuilds(mayBuilds);
  const builds = live.records;

  // Same reason as the stacks list in the build dialog: `?? []` is a new
  // array each render, and the filter below is keyed on it.
  const all = useMemo(() => data?.releases ?? [], [data?.releases]);
  const rows = useMemo(
    () => (activeProject ? all.filter((r) => r.project === activeProject) : all),
    [all, activeProject],
  );

  /** Which stacks last deployed each release — «test», «prod» on the row. */
  const deployedBy = useMemo(
    () => (data?.deployments.known ? stacksByRelease(data.deployments.deployments) : new Map<string, ReleaseDeploymentDto[]>()),
    [data?.deployments],
  );

  const handleStop = useCallback(
    async (buildId: string) => {
      try {
        await releaseRpc.stopBuild({ buildId });
        await live.refresh();
      } catch (err) {
        setActionError((err as Error).message);
      }
    },
    [live],
  );

  // Keep deployment history beside each artifact without implying live execution.
  const columns: ColumnDef<ReleaseSummary>[] = [
    {
      key: 'id',
      header: 'Release',
      render: (r) => {
        const targets = (deployedBy.get(r.id) ?? []).flatMap(record => {
          const name = visibleStackName(record.project, record.stack);
          return name === null ? [] : [{ record, name }];
        });
        return (
          <Stack spacing={0.5}>
            <Typography
              component={can('OmnitronRelease.get') ? RouterLink : 'span'}
              {...(can('OmnitronRelease.get') && { to: releaseHref(r.project, r.id, activeProject === r.project ? activeStack : null) })}
              variant="body2"
              sx={{ fontFamily: 'monospace', fontWeight: 600, textDecoration: 'none', color: 'text.primary', wordBreak: 'break-all', '&:hover': { color: 'primary.main' } }}
            >
              {r.id}
            </Typography>
            <Stack direction="row" spacing={1} sx={{ alignItems: 'center', flexWrap: 'wrap' }}>
              <CommitPair projectCommit={r.projectCommit} omniCommit={r.omniCommit} onRemote={r.onRemote} project={r.project} />
              {!r.complete && (
                <Tooltip title={r.manifestError ?? 'This directory holds no manifest: the build did not finish. Its logs are still there.'} arrow>
                  <Chip label={r.manifestError ? 'invalid manifest' : 'unfinished'} size="small" color={r.manifestError ? 'error' : 'warning'} variant="outlined" sx={{ height: 18, fontSize: 10 }} />
                </Tooltip>
              )}
              {targets.map(({ record: t, name }) => (
                <Tooltip
                  key={`${t.project}/${t.stack}`}
                  title={`Last recorded deployment to ${t.project}/${t.stack}: ${when(t.at)} · ${t.source ?? 'unknown'}. Current runtime identity is not verified by this record.`}
                  arrow
                >
                  <Chip label={`History: ${name}`} size="small" variant="outlined" />
                </Tooltip>
              ))}
            </Stack>
          </Stack>
        );
      },
    },
    {
      key: 'built',
      header: 'Built',
      render: (r) => (
        <Stack spacing={0.25} sx={{ maxWidth: 170 }}>
          <Typography variant="body2" sx={{ whiteSpace: 'nowrap' }}>
            {when(r.builtAt)}
          </Typography>
          <Tooltip title={r.builtBy ?? ''} arrow>
            <Typography variant="caption" noWrap sx={{ color: 'text.secondary', display: 'block' }}>
              {r.builtBy ?? '—'}
            </Typography>
          </Tooltip>
        </Stack>
      ),
    },
    {
      key: 'gates',
      header: 'Gates',
      render: (r) => (
        <Stack spacing={0.5}>
          <Stack direction="row" spacing={0.75} sx={{ alignItems: 'center', flexWrap: 'wrap' }}>
            <GateCount release={r} />
            {r.machine && ranLoaded(r.machine) && (
              <Tooltip
                title={`Recorded during this build: the host's five-minute load average exceeded its core count when gates finished — ${loadWords(r.machine)}. Gate outcomes are shown separately.`}
                arrow
              >
                <Chip label="High host load" size="small" color="warning" variant="outlined" sx={{ height: 18, fontSize: 10 }} />
              </Tooltip>
            )}
          </Stack>
          <GateStrip gates={r.gateList} size={8} columns={7} />
          <ReleaseTestPlan plan={r.testPlan} compact />
          {r.verified.filter(v => !activeStack || v.stack === activeStack).map((v) => (
            <Tooltip key={v.stack} title={`Recorded probe result on ${v.stack} at ${when(v.at)}. This is historical evidence, not current process identity.`} arrow>
              <Typography
                variant="caption"
                sx={{ color: v.passed === v.total ? 'text.secondary' : 'warning.main', fontFamily: 'monospace', whiteSpace: 'nowrap' }}
              >
                Probed {v.stack}: {v.passed}/{v.total}
              </Typography>
            </Tooltip>
          ))}
        </Stack>
      ),
    },
    {
      key: 'carries',
      header: 'Carries',
      render: (r) => (
        <Stack spacing={0.5} sx={{ alignItems: 'flex-start' }}>
          <Tooltip title={r.artifacts.apps.join(', ') || 'none'} arrow>
            <Typography variant="body2" sx={{ whiteSpace: 'nowrap', color: r.complete ? 'text.primary' : 'text.disabled' }}>
              {/* An unfinished build packed nothing because it did not get
                  that far — «0 apps» would read as a build that produced none. */}
              {r.complete ? `${r.artifacts.count} app${r.artifacts.count === 1 ? '' : 's'}` : '—'}
              {r.artifacts.failed.length > 0 && (
                <Typography component="span" variant="caption" sx={{ color: 'error.main', ml: 0.75 }}>
                  {r.artifacts.failed.length} did not build
                </Typography>
              )}
            </Typography>
          </Tooltip>
          {r.statics && (
            <Tooltip title={`Static bundle built with ${r.statics.stack}'s environment — ${r.statics.files} files, ${bytes(r.statics.bytes)}`} arrow>
              <Chip label={`statics: ${r.statics.stack}`} size="small" variant="outlined" sx={{ height: 18, fontSize: 10 }} />
            </Tooltip>
          )}
          <Typography variant="caption" sx={{ color: 'text.secondary', fontFamily: 'monospace', whiteSpace: 'nowrap' }}>
            {bytes(r.bytes)}
            {r.keptSource && (
              <Tooltip title="The build's two clones are still on disk — kept on purpose, or left by a build that failed. They are not counted in this size." arrow>
                <Box component="span" sx={{ color: 'warning.main', ml: 0.75 }}>
                  + clones
                </Box>
              </Tooltip>
            )}
          </Typography>
        </Stack>
      ),
    },
    {
      key: 'actions',
      header: '',
      render: (r) => (
        <Stack direction="row" sx={{ justifyContent: 'flex-end' }}>
          <Can permission="OmnitronProject.startStack"><Button
            size="small"
            variant="outlined"
            startIcon={<DeployIcon />}
            disabled={!r.complete || Boolean(review)}
            onClick={() => setDeployTarget(r)}
            sx={{ whiteSpace: 'nowrap' }}
          >
            Deploy…
          </Button></Can>
        </Stack>
      ),
    },
  ];

  const visiblePage = Math.min(page, Math.max(0, Math.ceil(rows.length / pageSize) - 1));
  const pageRows = rows.slice(visiblePage * pageSize, visiblePage * pageSize + pageSize);
  const projectBuilds = builds.filter(({ request }) => !activeProject || request.project === activeProject ||
    (request.forStack && visibleStackName(request.project, request.forStack)));
  const visibleBuilds = [
    ...projectBuilds.filter(record => record.state === 'running' || record.state === 'queued'),
    ...projectBuilds.filter(record => record.state !== 'running' && record.state !== 'queued').slice(0, 3),
  ];
  const canBuild = !mayPreflight || Boolean(preflight?.canBuild && !availability.error);
  const totalBytes = rows.reduce((sum, r) => sum + r.bytes, 0);

  return (
    <Stack spacing={3}>
      <Breadcrumbs
        links={[{ name: 'Releases' }]}
        action={
          <Stack direction="row" spacing={1} sx={{ alignItems: 'center', flexWrap: 'wrap' }}>
            <IconButton data-console-command="refresh" size="small" onClick={() => {
              void refresh();
              if (mayPreflight) void availability.refresh();
              if (mayBuilds) void live.refresh();
            }} title="Refresh">
              <RefreshIcon />
            </IconButton>
              <Can permission="OmnitronRelease.prune"><Button size="small" startIcon={<DeleteIcon />} onClick={() => setPruneOpen(true)}>
                Prune…
              </Button></Can>
            <Tooltip title={canBuild ? '' : 'This master cannot run a build — see the banner'} arrow>
              <span>
                <Can permission="OmnitronRelease.build"><Button variant="contained" size="small" startIcon={<PlusIcon />} disabled={!canBuild} onClick={() => setBuildOpen(true)}>
                  Build
                </Button></Can>
              </span>
            </Tooltip>
          </Stack>
        }
      />

      {availability.error && !buildOpen && <Alert severity="warning" action={<Button onClick={availability.refresh}>Retry checks</Button>}>
        Build preflight unavailable · {availability.error}
      </Alert>}
      {preflight && !preflight.canBuild && (
        <Alert severity="error" variant="outlined">
          This master cannot run a release build: <strong>{preflight.missingTools.join(', ')}</strong>{' '}
          {preflight.missingTools.length === 1 ? 'is' : 'are'} not on the daemon&apos;s PATH. A daemon started by
          launchd has the system PATH, not a shell&apos;s. It looked in: {preflight.path.slice(0, 6).join(', ')}
          {preflight.path.length > 6 ? ', …' : ''}
        </Alert>
      )}

      {actionError && (
        <Alert closable severity="warning" variant="outlined" onClose={() => setActionError(null)}>
          {actionError}
        </Alert>
      )}

      {live.error && <Alert severity="warning" variant="outlined">Build observations unavailable · {live.error}</Alert>}
      {data?.partial && (
        <Alert severity="warning" variant="outlined">
          Part of this page could not be read — {data.partial}
        </Alert>
      )}

      {data && !data.deployments.known && (
        <Alert severity="warning" variant="outlined">
          Deployment history is unavailable — {data.deployments.why}. Pruning is refused while deployment protection cannot be determined.
        </Alert>
      )}

      {review && can('OmnitronRelease.get') && can('OmnitronProject.startStack') &&
        <ReviewBuiltRelease target={review} project={activeProject ?? review.project} stack={activeStack ?? undefined}
          onClose={() => setReview(null)} />}

      {visibleBuilds.length > 0 && (
        <Stack spacing={1.5}>
          {visibleBuilds.map((record) => (
            <ReleaseBuildPanel
              key={record.buildId}
              record={record}
              onStop={handleStop}
              onDeploy={review ? undefined : (releaseId) => {
                if (record.manifestSha256 && can('OmnitronRelease.get')) {
                  setReview({ id: releaseId, digest: record.manifestSha256, project: record.request.project });
                  return;
                }
                const summary = all.find(r => r.id === releaseId && r.project === record.request.project);
                if (summary?.complete) setDeployTarget(summary);
                else setActionError('The release is not available in this catalog yet. Refresh and check its status.');
              }}
            />
          ))}
        </Stack>
      )}

      {activeProject && <ReleaseDeploymentState key={activeProject} project={activeProject} {...(activeStack && { stack: activeStack })} />}

      <Stack direction="row" spacing={1.5} sx={{ alignItems: 'center', flexWrap: 'wrap' }}>
        <Typography variant="caption" sx={{ color: 'text.secondary', fontFamily: 'monospace', overflowWrap: 'anywhere' }}>
          {data?.root ?? ''}
        </Typography>
        <Typography variant="caption" sx={{ color: 'text.secondary' }}>
          {rows.length} release{rows.length === 1 ? '' : 's'} · {bytes(totalBytes)} · controller storage
        </Typography>
        <Box sx={{ flex: 1 }} />
      </Stack>

      <AdminDataTable<ReleaseSummary>
        minWidth={640}
        scrollLabel="Releases"
        columns={columns}
        data={pageRows}
        total={rows.length}
        loading={loading}
        loadError={error ?? null}
        emptyMessage={activeProject ? `No release artifacts for ${activeProject} on this controller` : 'No release artifacts on this controller'}
        rowKey={(r) => r.id}
        page={visiblePage}
        pageSize={pageSize}
        onPageChange={setPage}
        onPageSizeChange={(size) => {
          setPageSize(size);
          setPage(0);
        }}
        dense
      />

      <Can permission="OmnitronRelease.build"><BuildReleaseDialog
        open={buildOpen}
        onClose={() => setBuildOpen(false)}
        defaultProject={activeProject}
        defaultStack={activeStack}
        activeBuilds={builds}
        preflight={preflight}
        availability={availability}
        onStarted={live.started}
      /></Can>

      <Can permission="OmnitronRelease.prune"><PruneReleasesDialog
        open={pruneOpen}
        onClose={() => setPruneOpen(false)}
        onPruned={() => void refresh()}
      /></Can>

      <Can permission="OmnitronProject.startStack"><DeployReleaseDialog
        open={deployTarget !== null}
        onClose={() => setDeployTarget(null)}
        project={deployTarget?.project ?? activeProject ?? ''}
        release={deployTarget}
        {...(activeStack && deployTarget?.project === activeProject && { stack: activeStack })}
      /></Can>
    </Stack>
  );
}
