/**
 * `omnitron release build|list|show|status|prune` — the terminal's view of releases.
 *
 * A deployment compiles whatever the deploying machine's disk holds. A
 * release is built from a named commit of BOTH repositories — the project,
 * and omni, whose packages are vendored into every artifact — in clean
 * clones, with the selected gates run against those clones, and the artifacts packed
 * from them. Nothing of the developer's working tree takes part: not their
 * uncommitted edits, not their `dist`, not their omni.
 *
 * The work itself is in `release/build-run.ts` and the disk is read by
 * `release/store.ts`, because the console asks for exactly the same things
 * through `services/release.rpc-service.ts`. This file is what a terminal
 * adds and a browser does not: lines as they happen, a table, an exit code.
 *
 * The disk says what was built; it does not say what RUNS. Which release a
 * stack last took is in the daemon's audit trail, served as `deployments()`,
 * so `list`, `show` and `prune` ask the daemon for that one fact — and say
 * so when it cannot be asked, rather than printing a disk-only answer that
 * reads as «deployed nowhere».
 */

import fs from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';

import { log, table } from '@xec-sh/kit';

import { createDaemonClient, LONG_REQUEST_TIMEOUT } from '../daemon/daemon-client.js';
import { describeAbsence } from './daemon-required.js';
import { emitError, emitJson, isJsonMode } from './output.js';
import { runReleaseBuild, type ReleaseBuildOptions } from '../release/build-run.js';
import { selectRegistryBundle } from '../release/registry-bundle.js';
import { requestedTests, selectedTestBase, validateTestSelection } from '../release/test-selection.js';
import { isGitOid } from '../shared/git-oid.js';
import type { ReleaseArtifact, ReleaseManifest } from '../release/manifest.js';
import {
  listReleases,
  listReleaseIds,
  projectOfId,
  pruneReleases,
  readReleaseDetail,
  readArtifactSources,
  readReleaseManifest,
  releasesRoot,
  type ReleaseDetail,
} from '../release/store.js';
import type { IOmnitronAuditService, IOmnitronReleaseService, IProjectRpcService, ReleaseDeploymentDto } from '../shared/dto/services.js';
import {
  deploymentsAnswer,
  noGateRan,
  pruneBlindness,
  readGates,
  readBuildChecks,
  frameworkSourceLabel, releaseTargetLabel, readSourcePublication,
  readReleaseDeploymentState,
  runningReleaseLabel,
  stacksByRelease,
  unnamedStacks,
  type DeploymentsAnswer,
} from '../shared/release-reading.js';

export type { ReleaseBuildOptions };

function elapsed(ms: number) {
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return seconds ? seconds + 's' : '<1s';
  return Math.floor(seconds / 60) + 'm ' + (seconds % 60) + 's';
}

/** Compatibility hint for older services; current services return one latest record per stack. */
const DEPLOYMENT_ROWS = 200;

/**
 * A size, in the unit that shows it.
 *
 * Every size here was printed in MB to one decimal, and the logs of a build
 * that did not finish are kilobytes: sample-202609221632's six logs weigh 481 B
 * to 41 054 B, and each one read «0.0 MB» — six files that looked empty, in
 * the place an operator opens to find out why the build stopped.
 */
function size(bytes: number): string {
  return bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

// ---------------------------------------------------------------------------
// Deployment history — separate from observed execution
// ---------------------------------------------------------------------------

/**
 * `known: false` is not «nothing is deployed», and nothing here may read it
 * as that. Two daemons leave the question open: one that does not answer,
 * and one whose database did not come up — it runs with no audit trail and
 * serves `deployments()` as `[]`, the same shape as «no stack has taken a
 * release». A prune that took either for an empty answer would delete the
 * release a stack is running.
 */
async function readDeployments(existing?: ReturnType<typeof createDaemonClient>): Promise<DeploymentsAnswer> {
  const client = existing ?? createDaemonClient();
  try {
    const absence = await client.whyUnreachable();
    if (absence) return { known: false, why: describeAbsence(absence) };
    // The trail first. A daemon without one does not expose `OmnitronAudit`
    // at all, and one whose database went away says `available: false`;
    // either way its `deployments()` would answer `[]`.
    let trail = false;
    try {
      const audit = await client.service<IOmnitronAuditService>('OmnitronAudit');
      trail = (await audit.available())?.available === true;
    } catch {
      trail = false;
    }
    if (!trail) {
      return deploymentsAnswer(false, []);
    }
    const releases = await client.service<IOmnitronReleaseService>('OmnitronRelease');
    return deploymentsAnswer(true, (await releases.deployments({ limit: DEPLOYMENT_ROWS })) ?? []);
  } catch (err) {
    return { known: false, why: `deployment history could not be read: ${(err as Error)?.message ?? String(err)}` };
  } finally {
    if (!existing) await client.disconnect();
  }
}

async function readPruneProtection() {
  const client = createDaemonClient();
  try {
    const answer = await readDeployments(client);
    const blind = pruneBlindness(answer);
    if (!answer.known) return { answer, blind, building: [] as string[] };
    try {
      const service = await client.service<IOmnitronReleaseService>('OmnitronRelease');
      const builds = await service.builds();
      const building = builds.flatMap(build => build.state === 'running' && build.releaseId ? [build.releaseId] : []);
      return { answer, blind, building };
    } catch (error) {
      return { answer, blind: blind ?? `active release builds could not be read: ${(error as Error).message}`, building: [] };
    }
  } finally {
    await client.disconnect();
  }
}

export async function releaseStatusCommand(project: string, options: { inspectInstalled?: boolean } = {}): Promise<void> {
  const client = createDaemonClient(undefined, options.inspectInstalled ? 90_000 : undefined);
  try {
    const state = await readReleaseDeploymentState(project, {
      stacks: async () => (await client.service<IProjectRpcService>('OmnitronProject')).listStacks({ project }),
      deployments: () => readDeployments(client),
    });
    if (!state.inventory.known || !state.history.known || state.stacks.some(stack => !stack.history.known || !['not-running', 'confirmed'].includes(stack.runningRelease))) process.exitCode = 2;
    const installed: Array<{ stack: string; report?: import('../shared/dto/installed-release.js').InstalledReleaseInspection; error?: string }> = [];
    if (options.inspectInstalled) {
      const service = await client.service<IProjectRpcService>('OmnitronProject');
      for (const stack of state.stacks) {
        try { installed.push({ stack: stack.stack, report: await service.inspectInstalledArtifacts({ project, stack: stack.stack }) }); }
        catch { installed.push({ stack: stack.stack, error: 'Installed-file inspection unavailable; backend may need an update' }); process.exitCode = 2; }
      }
      if (installed.some(item => item.report && (!item.report.catalogComplete || item.report.nodes.length || item.report.apps.some(app => app.state !== 'observed' || app.candidates.length !== 1 || app.candidates[0]!.state !== 'entry-matches')))) process.exitCode = 2;
    }
    if (emitJson(options.inspectInstalled ? { ...state, installed } : state)) return;
    log.info(`${project} — stack observation ${state.observedAt}`);
    if (!state.inventory.known) log.warn(state.inventory.why);
    if (!state.history.known) log.warn(state.history.why);
    for (const stack of state.stacks) {
      const placement = stack.type === 'local' ? 'controller node'
        : stack.nodes.map(node => `${node.label ? `${node.label} · ` : ''}${node.endpoint} (${node.connected ? 'reachable' : 'unreachable'})`).join(', ') || 'no nodes reported';
      log.info(`${stack.stack}: ${stack.status}; apps ${stack.apps.online}/${stack.apps.total}${stack.apps.unknown ? ` (${stack.apps.unknown} unknown)` : ''}; ${placement}`);
      log.info(`  current release: ${runningReleaseLabel(stack)}`);
      for (const release of stack.releaseEvidence.releases) log.info(`    ${release.releaseId} · manifest ${release.manifestSha256}`);
      if (stack.releaseEvidence.total > 0) log.info(`    ${stack.releaseEvidence.verified}/${stack.releaseEvidence.total} launch identities verified`);
      for (const observation of stack.releaseEvidence.observations) {
        log.info(`    ${observation.node ? `${observation.node} / ` : ''}${observation.app}: ${observation.state}${observation.releaseId ? ` · ${observation.releaseId}` : ''}${observation.reason ? ` — ${observation.reason}` : ''}`);
        if (observation.consumer && observation.consumer.releaseId !== observation.releaseId)
          log.info(`      producer: ${observation.releaseId}; selected consumer: ${observation.consumer.releaseId} · manifest ${observation.consumer.manifestSha256}`);
      }
      const history = stack.history;
      log.info(`  last recorded deployment: ${!history.known ? `unknown — ${history.why}` : !history.last ? 'none recorded'
        : `${history.last.release ?? (history.last.releaseUnnamed ? 'release name not recorded' : 'working tree')} at ${history.last.at}`}`);
      const inspection = installed.find(item => item.stack === stack.stack);
      if (inspection?.error) log.warn(`  ${inspection.error}`);
      if (inspection?.report) {
        const report = inspection.report;
        log.info(`  installed files observed ${report.observedAt} (not launch evidence)`);
        for (const reason of report.catalogReasons) log.warn(`    ${reason}`);
        for (const node of report.nodes) log.warn(`    ${node.node}: ${node.error}`);
        for (const app of report.apps) {
          log.info(`    ${app.node} / ${app.app}: ${app.state}; PID ${app.pid ?? 'none'}`);
          for (const reason of app.reasons) log.warn(`      ${reason}`);
          if (!app.candidates.length) log.warn('      No matching retained archive in the release catalog');
          if (app.candidates.length > 1) log.warn(`      Ambiguous base: ${app.candidates.length} catalog releases match`);
          for (const candidate of app.candidates) {
            log.info(`      retained archive matches ${candidate.releaseId}: ${candidate.state}`);
            for (const reason of candidate.reasons) log.warn(`        ${reason}`);
          }
        }
        for (const limitation of report.limitations) log.info(`    ${limitation}`);
      }
    }
    log.info('Verified launch receipts identify the admitted release, not continuous in-memory code integrity. Deployment history is a separate record.');
  } catch (error) { emitError((error as Error).message); process.exitCode = 1; }
  finally { await client.disconnect(); }
}

// ---------------------------------------------------------------------------
// build
// ---------------------------------------------------------------------------

type TestOptions = Pick<ReleaseBuildOptions, 'tests' | 'testBase' | 'skipGates' | 'projectCommit'>;

async function localBuildTarget(project: string, stack?: string) {
  const { ProjectRegistry } = await import('../project/registry.js');
  const registry = ProjectRegistry.open();
  const target = stack ? registry.resolveStack({ project, stack }) : { project, stack };
  const registered = registry.get(target.project);
  if (!registered) throw Error(`Unknown project '${project}'. See omnitron project list.`);
  return { ...target, path: registered.path };
}

/** Resolve the baseline before submitting a plan so retries compare the exact same revisions. */
export async function pinnedBuildTests(project: string, stack: string | undefined, options: TestOptions) {
  validateTestSelection(options);
  const mode = requestedTests(options);
  if (!mode) return {};
  if (mode !== 'affected') return { tests: mode };
  if (options.testBase) return { tests: 'affected' as const, testBase: options.testBase };
  if (!stack) throw Error('Affected tests require a stack or --test-base with the full project SHA');
  const client = createDaemonClient();
  try {
    const projects = await client.service<IProjectRpcService>('OmnitronProject');
    const info = await projects.getStack({ project, stack });
    const selection = info.selectedRelease;
    const service = await client.service<IOmnitronReleaseService>('OmnitronRelease');
    // A prepared remote deployment may retain its only manifest in another store.
    // The controller can open that exact receipt without disclosing its path.
    if (info.type === 'remote' && selection && (await service.preflight()).testPreview === 1) {
      const preview = await service.previewTests({ project, forStack: stack, tests: 'affected',
        ...(options.projectCommit && { projectCommit: options.projectCommit }) });
      if (preview.baseRelease !== undefined) {
        const base = preview.testPlan?.base;
        if (preview.baseRelease?.id !== selection.id || preview.baseRelease.manifestSha256 !== selection.manifestSha256 ||
            typeof selection.manifestSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(selection.manifestSha256) ||
            !isGitOid(preview.projectCommit) || preview.testPlan?.mode !== 'affected' ||
            !isGitOid(base) || base.length !== preview.projectCommit.length ||
            (options.projectCommit !== undefined && options.projectCommit !== preview.projectCommit))
          throw Error('The controller preview does not match the selected release. Retry or use --test-base with a verified full Git commit');
        return { tests: 'affected' as const, testBase: base };
      }
      // Controllers predating the selection receipt can still verify a local manifest below.
    }
    const testBase = await selectedTestBase(selection, id => service.get({ id }), (await localBuildTarget(project, stack)).path);
    return { tests: 'affected' as const, testBase };
  } finally { await client.disconnect(); }
}

export async function issuerBuildTests(project: string, stack: string, options: TestOptions & { projectCommit?: string; captureFor?: string }) {
  const tests = await pinnedBuildTests(project, stack, options);
  if (!tests.tests && options.captureFor === undefined) return tests;
  if (!isGitOid(options.projectCommit))
    throw Error('A scoped issuer build requires a full project commit');
  if (tests.testBase && tests.testBase.length !== options.projectCommit.length)
    throw Error('The test base and project commit must use the same Git object format');
  const target = await localBuildTarget(project, stack);
  const { releaseLocation, releaseTestScope, releaseWorkspaceDirectory } = await import('../release/workspace-source.js');
  const { root, configuration } = await releaseLocation(target.path);
  const workspace = await releaseWorkspaceDirectory(root, options.projectCommit, configuration);
  return { ...tests, testScope: releaseTestScope(configuration, workspace),
    ...(options.captureFor !== undefined && { captureFor: options.captureFor }) };
}

function showTestPlan(plan: ReleaseManifest['testPlan']): void {
  if (!plan) return;
  log.info(`  Tests ${plan.mode}${plan.base ? ' since ' + plan.base.slice(0, 12) : ''} · ${plan.selected.length} checks selected · ${plan.omitted.length} omitted`);
  if (plan.changedPackages?.length) log.info('  Changed ' + plan.changedPackages.map(path => path === '.' ? 'workspace root' : path).join(', '));
  log.info('  Selected ' + plan.selected.join(', '));
  if (plan.omitted.length) log.info('  Omitted ' + plan.omitted.join(', '));
}

export async function previewTestsCommand(projectName: string, options: ReleaseBuildOptions): Promise<void> {
  const tests = await pinnedBuildTests(projectName, options.forStack, options);
  const project = await localBuildTarget(projectName, options.forStack);
  const { previewReleaseTests } = await import('../release/test-preview.js');
  const preview = await previewReleaseTests(project.path, { ...tests,
    ...(project.stack && { forStack: project.stack }), ...(options.projectCommit && { projectCommit: options.projectCommit }) });
  if (emitJson({ project: projectName, ...(options.forStack && { stack: options.forStack }), ...preview })) return;
  log.info(`Test preview · ${projectName}${options.forStack ? '/' + options.forStack : ''} · ${preview.projectCommit}`);
  showTestPlan(preview.testPlan);
  if (preview.requiredProducerGates)
    log.info('  Required from the original producer · ' + preview.requiredProducerGates.join(', ') + ' (verified at import)');
  if (preview.stackPolicy === 'deferred') log.warn('The build will read the stack configuration and may require additional checks or producer evidence.');
  if (preview.shallow) log.warn('This checkout has limited history. Check the same range on the issuer.');
}

export async function releaseBuildCommand(projectName: string, options: ReleaseBuildOptions & { publish?: boolean; journal?: boolean } = {}, detach = false): Promise<void> {
  selectRegistryBundle(options, detach);
  const tests = await pinnedBuildTests(projectName, options.forStack, options);
  if (options.journal && (!isJsonMode() || detach || options.publish || !options.forStack || options.skipGates))
    throw Error('--journal requires a foreground --json build with a stack and mandatory gates');
  if (options.testScope !== undefined && (!options.journal || (!tests.tests && !options.captureFor) || !/^[a-f0-9]{64}$/.test(options.testScope)))
    throw Error('The test scope belongs to a journaled issuer build');
  if (detach || options.publish) {
    const client = createDaemonClient();
    try {
      const service = await client.service<IOmnitronReleaseService>('OmnitronRelease');
      if (options.publish || options.frameworkSource || tests.tests) {
        const support = await service.preflight();
        if (tests.tests && tests.tests !== 'all' && support.testSelection !== 1) throw Error('This controller cannot select tests. Update the controller or use --tests all.');
        if (options.publish && support.publish !== 1) throw new Error('This controller cannot publish builds. Configure its release store and check its version.');
        if (options.frameworkSource && support.frameworkSource !== 1) throw new Error('This controller cannot bind an explicit SDK source. Update the controller before submitting this build.');
      }
      const record = await service.build({
        project: projectName,
        ...tests,
        ...(options.projectCommit && { projectCommit: options.projectCommit }),
        ...(options.omniCommit && { omniCommit: options.omniCommit }),
        ...(options.frameworkSource && { frameworkSource: options.frameworkSource }),
        ...(options.forStack && { forStack: options.forStack }),
        ...(options.keepSource && { keepSource: true }),
        ...(options.skipGates && { skipGates: true }),
        ...(options.publish && { publish: true }),
      });
      if (detach) {
        if (!emitJson(record)) log.info(`${record.buildId}  ${record.request.project}  ${record.state} · ${record.phase}`);
      } else {
        if (!isJsonMode()) log.info(`Build ${record.buildId} · ${record.request.project}`);
        await releaseJobsCommand('show', record.buildId, true);
      }
    } catch (error) { emitError((error as Error).message); process.exitCode = 1; }
    finally { await client.disconnect(); }
    return;
  }
  const started = Date.now();
  let releaseRoot: string | null = null;
  // Ctrl-C or a `kill` stops the build the way a build stops — its steps'
  // process groups ended, its build root removed on the way out — instead of
  // the way a killed process does, which leaves 2 GB of clones behind (six
  // of them, 12 GB, on 2026-09-25). A second signal does not wait.
  const stop = new AbortController();
  let signalled: NodeJS.Signals | null = null;
  const onSignal = (sig: NodeJS.Signals): void => {
    if (signalled) process.exit(sig === 'SIGINT' ? 130 : 143);
    signalled = sig;
    if (!isJsonMode()) log.warn(`${sig} — stopping the build; its build root goes on the way out (a second ${sig} does not wait)`);
    stop.abort();
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
  try {
    if (!isJsonMode() && tests.tests)
      log.info(`Application tests · ${tests.tests}${tests.testBase ? ' since ' + tests.testBase.slice(0, 12) : ''} · required checks stay enabled`);
    const target = options.forStack ? await localBuildTarget(projectName, options.forStack) : undefined;
    if (options.journal && target && (target.project !== projectName || target.stack !== options.forStack))
      throw Error('The issuer build must use the registered project and stack identities');
    const outcome = await runReleaseBuild(target?.project ?? projectName, { ...options, ...tests,
      ...(target?.stack && { forStack: target.stack }), signal: options.signal ?? stop.signal }, (p) => {
      if (options.journal) process.stderr.write(JSON.stringify({ at: p.at, phase: p.phase, percent: p.percent,
        ...(p.releaseId && { releaseId: p.releaseId }) }) + '\n');
      if (isJsonMode()) return;
      if (p.releaseId && !releaseRoot) {
        releaseRoot = `${releasesRoot()}/${p.releaseId}`;
        log.info(`Release ${p.releaseId}`);
        log.info(`  ${releaseRoot}`);
      }
      log.info(`  ${p.at.slice(11, 19)}  ${String(p.percent).padStart(3)}%  ${p.phase}`);
    });
    const m = outcome.manifest;
    const failedGates = m.gates.filter((g) => g.status !== 'passed');
    const bytes = m.artifacts.reduce((sum, a) => sum + a.bytes, 0);
    const checks = readBuildChecks(m);
    if (checks.exitCode) process.exitCode = checks.exitCode;
    if (options.journal) {
      emitJson({ protocol: 1, project: projectName, stack: options.forStack, releaseId: m.id,
        projectCommit: m.project.commit, omniCommit: m.omni.commit, manifestSha256: outcome.manifestSha256, checks,
        ...(outcome.registryBundleSha256 && { registryBundleSha256: outcome.registryBundleSha256 }),
        ...(outcome.declarationsSha256 && { captureFor: options.captureFor, declarationsSha256: outcome.declarationsSha256 }),
        ...(m.testPlan && { testPlan: m.testPlan }), ...(options.testScope && { testScope: options.testScope }) });
      return;
    }
    if (emitJson({ ...outcome, checks })) return;
    const summary = `Release ${outcome.id} · ${elapsed(outcome.durationMs)}`;
    showTestPlan(m.testPlan);
    if (checks.exitCode === 0) log.success(summary);
    else {
      log.warn(`${summary} — checks did not pass; retained for diagnosis`);
      log.warn(`  ${checks.reason}`);
    }
    log.info(
      `  gates: ${m.gates.length - failedGates.length} of ${m.gates.length} passed` +
        (failedGates.length ? ` — ${failedGates.map((g) => `${g.name} ${g.status}`).join(', ')}` : ''),
    );
    log.info(
      `  artifacts: ${m.artifacts.length} (${size(bytes)})` +
        ((m.artifactFailures ?? []).length ? ` — did not build: ${(m.artifactFailures ?? []).map((f) => f.app).join(', ')}` : ''),
    );
    const publication = readSourcePublication({ project: m.project.onRemote ?? null, omni: m.omni.onRemote ?? null }, projectName);
    if (publication.state !== 'recorded') log.warn(`  ${publication.label}: ${publication.detail}`);
    log.info(`  manifest: ${outcome.manifestPath}`);
    if (outcome.declarationsSha256)
      log.info(`  declarations for ${options.captureFor}: .remote-sources/${outcome.declarationsSha256}.json`);
    if (outcome.registryBundleSha256) log.info('  registry bundle SHA-256: ' + outcome.registryBundleSha256);
  } catch (err) {
    const message = `Release build failed after ${elapsed(Date.now() - started)}. ${(err as Error).message}`;
    if (isJsonMode()) emitError(message, { project: projectName });
    else log.error(message);
    if (releaseRoot) {
      log.info(`  its logs: ${releaseRoot}/logs${options.keepSource ? ` · its build root: ${releaseRoot}/src` : ''}`);
    }
    process.exitCode = signalled ? (signalled === 'SIGINT' ? 130 : 143) : 1;
  } finally {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
  }
}

export async function releaseJobsCommand(action: 'preflight' | 'list' | 'show' | 'stop', id?: string, follow = false): Promise<void> {
  const client = createDaemonClient();
  try {
    const service = await client.service<IOmnitronReleaseService>('OmnitronRelease');
    if (action === 'preflight') {
      const result = await service.preflight();
      if (!emitJson(result)) {
        if (result.buildSlots) log.info(`Build slots: ${result.buildSlots.running}/${result.buildSlots.limit} · ${result.buildSlots.queued} queued`);
        else log.info('Controller uses the legacy exclusive builder');
        log.info('Artifact store publication: ' + (result.publish === 1 ? 'available' : 'unavailable'));
        if (result.store) log.info('Configured destination: ' +
          (result.store.state === 'configured' ? result.store.location : result.store.state));
        log.info('Release catalog: ' + result.root);
        log.info('Application tests · ' + (result.testSelection === 1 ? 'all, affected, none (required checks stay enabled)' : 'all'));
        if (!result.canBuild) log.error('Missing build tools: ' + result.missingTools.join(', '));
      }
      if (!result.canBuild) process.exitCode = 1;
      return;
    }
    if (action === 'list') {
      const jobs = (await service.builds()).filter(job => !id || job.request.project === id);
      if (!emitJson(jobs)) {
        if (jobs.length === 0) log.info('No build jobs');
        for (const job of jobs) log.info(`${job.buildId}  ${job.request.project}  ${job.state}  ${job.percent}%  ${job.phase}${job.request.tests ? ' · tests ' + job.request.tests : ''}`);
      }
      return;
    }
    if (!id) throw Error('A build ID is required');
    let job = action === 'stop' ? await service.stopBuild({ buildId: id }) : await service.getBuild({ buildId: id });
    let previous = '';
    while (follow && job && (job.state === 'running' || job.state === 'queued')) {
      const reading = `${job.state}  ${job.percent}%  ${job.phase}`;
      if (reading !== previous && !isJsonMode()) log.info(reading);
      previous = reading;
      await delay(1000);
      job = await service.getBuild({ buildId: id });
    }
    if (!job) throw Error('Unknown build ID: ' + id);
    if (!emitJson(job)) {
      log.info(`${job.buildId}  ${job.request.project}  ${job.state}  ${job.percent}%  ${job.phase}`);
      if (job.releaseId) log.info('Release ' + job.releaseId);
      if (job.testPlan) showTestPlan(job.testPlan);
      else if (job.request.tests) log.info('Application tests · ' + job.request.tests + (job.request.testBase ? ' since ' + job.request.testBase.slice(0, 12) : ''));
      if (typeof job.durationMs === 'number') log.info('Elapsed · ' + elapsed(job.durationMs));
      if (job.publication) log.info(`Published to ${job.publication.location} · index sha256 ${job.publication.indexSha256}`);
      for (const gate of job.gates) log.info(`  ${gate.name}  ${gate.status}`);
      if (job.error) log.error(job.error);
    }
    if (job.state === 'failed' || job.state === 'interrupted' || (follow && job.state === 'stopped')) process.exitCode = 1;
  } catch (error) { emitError((error as Error).message); process.exitCode = 1; }
  finally { await client.disconnect(); }
}

// ---------------------------------------------------------------------------
// list
// ---------------------------------------------------------------------------

/** Artifacts on the controller, with audit history and recorded attestations. */
export async function releaseListCommand(): Promise<void> {
  const root = releasesRoot();
  const releases = listReleases(root);
  const answer = await readDeployments();
  const byRelease = answer.known ? stacksByRelease(answer.deployments) : null;
  const unnamed = answer.known ? unnamedStacks(answer.deployments) : [];
  if (
    emitJson({
      releases: releases.map((r) => ({
        ...r,
        // `null`: the daemon could not be asked — not «on no stack».
        deployedOn: byRelease
          ? (byRelease.get(r.id) ?? []).map((d) => ({ stack: d.stack, at: d.at, source: d.source }))
          : null,
      })),
      root,
      deploymentEvidence: 'audit-history',
      deployments: answer.known ? answer.deployments : null,
      ...(answer.known ? {} : { deploymentsUnknown: answer.why }),
    })
  )
    return;
  if (releases.length === 0) {
    const why = fs.existsSync(root) ? '' : ` — ${root} does not exist`;
    log.info(`No releases on this machine${why}. \`omnitron release build <project>\` makes one.`);
    return;
  }
  const rows = releases.map((r) => ({
    id: r.id,
    built: r.builtAt ? r.builtAt.slice(0, 16).replace('T', ' ') : '—',
    // A build that failed leaves its logs and no manifest. Listed as such
    // rather than hidden: it is taking up the disk either way.
    gates: readGates(r).text,
    artifacts: r.complete ? String(r.artifacts.count) : '—',
    statics: r.statics ? r.statics.stack : '—',
    // `?` when the daemon could not be asked, said under the table.
    deployed: byRelease ? (byRelease.get(r.id) ?? []).map((d) => d.stack).join(', ') || '—' : '?',
    attested: r.verified.map((v) => `${v.stack}: ${v.passed}/${v.total}`).join(', ') || '—',
    size: size(r.bytes),
  }));
  table({
    width: 'auto',
    data: rows,
    columns: [
      { key: 'id', header: 'Release', width: 46 },
      { key: 'built', header: 'Built (UTC)', width: 17 },
      { key: 'gates', header: 'Gates', width: 11 },
      { key: 'artifacts', header: 'Apps', width: 5 },
      { key: 'statics', header: 'Statics', width: 8 },
      { key: 'deployed', header: 'Last deployed', width: 14 },
      { key: 'attested', header: 'Attested', width: 13 },
      { key: 'size', header: 'Size', width: 9 },
    ],
  });
  if (!answer.known) log.warn(`Deployment history: unknown — ${answer.why}.`);
  log.info('Last deployed is audit history, not current execution. Use `omnitron release status <project>` for stack state and placement.');
  if (unnamed.length > 0) {
    log.warn(`${unnamed.join(', ')} last took a release whose name the trail did not record — it is on none of these rows.`);
  }
}

// ---------------------------------------------------------------------------
// show
// ---------------------------------------------------------------------------

/** What a deployment compares for an app: `inputs`, or the sha256 where a manifest predates it. */
function inputsOf(a: ReleaseArtifact): string {
  return a.inputs ?? a.sha256;
}

/**
 * This release's apps against what another stack of its project runs.
 *
 * By `inputs` — the hash a deployment hands `decideRedeploy` — and not the
 * tarball's sha256, which moves with every build. Measured between
 * sample-202609230652 and -0810: the sha256 differs for all six tarballs,
 * `inputs` for `main` alone, and deploying 0810 over 0652 on test restarted
 * main and left the other five running («Left running» ×5, 08:38:35Z). The
 * sha256 said six, and only `inputs` said one.
 */
interface InputsAgainst {
  readonly stack: string;
  /** The release that stack runs. */
  readonly release: string;
  /** When it took it. */
  readonly at: string;
  /** `null` when that release is not on this disk to compare with. */
  readonly apps: ReadonlyArray<{ app: string; inputs: string; there: string | null; differs: boolean }> | null;
}

function inputsAgainst(m: ReleaseManifest, deployments: readonly ReleaseDeploymentDto[]): InputsAgainst[] {
  const project = projectOfId(m.id);
  const out: InputsAgainst[] = [];
  for (const d of deployments) {
    if (d.project !== project || !d.release || d.release === m.id) continue;
    const other = readReleaseManifest(d.release);
    const theirs = new Map((other?.artifacts ?? []).map((a) => [a.app, inputsOf(a)]));
    out.push({
      stack: d.stack,
      release: d.release,
      at: d.at,
      apps: other
        ? m.artifacts.map((a) => {
            const there = theirs.get(a.app) ?? null;
            return { app: a.app, inputs: inputsOf(a), there, differs: there !== inputsOf(a) };
          })
        : null,
    });
  }
  return out;
}

/**
 * Why a release cannot be shown — said once, and in the mode asked for.
 *
 * A directory with no manifest was reported twice over and against itself:
 * «No release 'X' on this machine — …/manifest.json does not exist», then
 * «X exists (0.1 MB) and holds no manifest» (measured on
 * sample-202609221632). And the error went through `log.error`, so under
 * `--json` nothing machine-readable was written and the JSON guard added
 * «`release show` does not support --json» on stderr — about a command that
 * does.
 */
function cannotShow(id: string, err: unknown): void {
  process.exitCode = 1;
  let detail: ReleaseDetail | null = null;
  try {
    detail = readReleaseDetail(id);
  } catch {
    // Not there at all, or not an id: the loader's own words say which.
  }
  if (detail && !detail.complete) {
    const said = emitError(
      detail.manifestError
        ? `Release ${id} cannot be read: ${detail.manifestError}`
        : `Release ${id} has no manifest — its build did not finish, or has not yet: ${detail.root} holds only what the build left (${size(detail.bytes)})`,
      { root: detail.root, bytes: detail.bytes, logs: detail.logs },
    );
    if (!said) for (const l of detail.logs) log.info(`    logs/${l.name} — ${size(l.bytes)}`);
    return;
  }
  emitError((err as Error)?.message ?? String(err));
}

/** One release, in full: what it was built from, what it says, what it carries, where it runs. */
export async function captureRemoteSourceCommand(project: string, stack: string, id: string, source: string, store: string): Promise<void> {
  const { captureRemoteSource } = await import('../release/source-capture.js');
  const receipt = await captureRemoteSource(project, stack, id, source, store);
  if (!emitJson(receipt)) log.success(receipt.file + ' (' + receipt.declarationsSha256 + ')');
}

export async function releaseShowCommand(id: string): Promise<void> {
  const { loadRelease } = await import('../release/load.js');
  let release: Awaited<ReturnType<typeof loadRelease>>;
  try {
    // The checked read: every artifact's size and sha256 against the
    // manifest, exactly as a deployment would take it.
    release = await loadRelease(id);
  } catch (err) {
    cannotShow(id, err);
    return;
  }
  const m = release.manifest;
  const artifactSources = readArtifactSources(m);
  // Everything read BEFORE anything is emitted. `--json` used to emit the
  // manifest and return here, so what the text printed after it was in no
  // JSON: measured on sample-202609230810, the text said «6 artifact file(s)
  // on this disk match the manifest» and «attested on test: 31 of 31», and
  // the JSON held neither.
  const { loadAttestations } = await import('../release/attest.js');
  const attestations = loadAttestations(m.id);
  const answer = await readDeployments();
  const runsIt = answer.known ? answer.deployments.filter((d) => d.release === m.id) : null;
  const against = answer.known ? inputsAgainst(m, answer.deployments) : null;
  if (
    emitJson({
      ...m,
      manifestSha256: release.manifestSha256,
      verifiedFiles: release.files,
      artifactSources,
      attestations,
      deploymentEvidence: 'audit-history',
      deployedOn: runsIt ? runsIt.map((d) => ({ stack: d.stack, at: d.at, source: d.source })) : null,
      inputsAgainst: against,
      ...(answer.known ? {} : { deploymentsUnknown: answer.why }),
    })
  )
    return;
  log.info(`Release ${m.id}`);
  log.info(`  manifest SHA-256: ${release.manifestSha256}`);
  log.info(`  built ${m.builtAt} by ${m.builtBy} with omnitron ${m.builtWith.omnitron}`);
  log.info(`  ${releaseTargetLabel(m.builtWith?.target)}`);
  log.info(`  ${frameworkSourceLabel(m)}`);
  for (const [what, source] of [['project', m.project], ['omni', m.omni]] as const) {
    const publication = readSourcePublication({ project: source.onRemote ?? null, omni: true }, what);
    log.info(`  ${what}: ${source.commit.slice(0, 12)} ${source.repo} — ${publication.label} (build-time snapshot)`);
    if (source.ref) log.info(`    required source ref: ${source.ref}`);
  }
  showTestPlan(m.testPlan);
  const none = noGateRan(m.gates);
  const failed = m.gates.filter((g) => g.status !== 'passed');
  log.info(none ? '  gates: none ran' : `  gates: ${m.gates.length - failed.length} of ${m.gates.length} passed`);
  for (const gate of m.gates) {
    const mark = gate.status === 'passed' ? 'pass' : gate.status;
    log.info(`    ${mark.padEnd(9)} ${gate.name}${gate.detail ? ` — ${gate.detail}` : ''}`);
  }
  for (const a of m.artifacts) {
    // `inputs` beside the sha256: the sha256 names the file, `inputs` is
    // what a deployment compares to decide whether the app is restarted.
    const inputs = a.inputs ? a.inputs.slice(0, 12) : '(none recorded — a deployment compares the sha256)';
    const marks = (against ?? []).flatMap((c) => {
      const mine = c.apps?.find((x) => x.app === a.app);
      if (!mine) return [];
      if (!mine.differs) return [`same as ${c.stack}'s`];
      return [mine.there ? `differs from ${c.stack}'s ${mine.there.slice(0, 12)}` : `not in what ${c.stack} took`];
    });
    log.info(
      `  ${a.app}@${a.version}  ${size(a.bytes)}  sha256 ${a.sha256.slice(0, 12) || '(none)'}  inputs ${inputs}` +
        (marks.length > 0 ? ` (${marks.join('; ')})` : ''),
    );
    const source = artifactSources.find(item => item.app === a.app);
    if (source?.state === 'recorded') {
      if (source.via.length) log.info(`    imported from ${source.releaseId}/${source.producerApp}`);
      log.info(`    source ${source.project.commit.slice(0, 12)} · SDK ${source.framework.commit.slice(0, 12)} · ${releaseTargetLabel(source.target)}`);
      for (const hop of source.via) log.info(`    ${hop.release}/${hop.app} · manifest ${hop.manifestSha256}`);
    } else if (source) log.warn(`    source unavailable: ${source.reason}`);
  }
  for (const f of m.artifactFailures ?? []) log.warn(`  ${f.app} did not build — ${f.error.split('\n')[0]}`);
  if (m.statics) log.info(`  statics for ${m.statics.stack}: ${m.statics.files} files, ${size(m.statics.bytes)} from ${m.statics.dir}`);
  log.info(`  ${release.files.length} artifact file(s) on this disk match the manifest`);
  // What stacks measured about it since — with each probe that did not
  // pass in its own words, the tail it printed included: a finding on a
  // node is read here or nowhere.
  for (const a of attestations) {
    const passed = a.gates.filter((g) => g.status === 'passed').length;
    const where = a.onNode.hosts.length > 0 ? ` on ${a.onNode.hosts.join(', ')}` : '';
    log.info(`  attested on ${a.stack}: ${passed} of ${a.gates.length} probes passed, measured ${a.at}${where}`);
    for (const g of a.gates.filter((x) => x.status !== 'passed')) {
      log.info(`    ${g.status.padEnd(9)} ${g.name}${g.detail ? ` — ${g.detail}` : ''}`);
      for (const line of (g.output ?? '').split('\n').filter(Boolean)) log.info(`        ${line}`);
    }
  }
  if (!answer.known) {
    log.warn(`  deployment history: unknown — ${answer.why}`);
    return;
  }
  for (const d of runsIt ?? []) log.info(`  last recorded deployment: ${d.project}/${d.stack} at ${d.at}${d.source ? ` (${d.source})` : ''}`);
  if ((runsIt ?? []).length === 0) log.info("  no stack's latest deployment record names this release");
  log.info('  Current execution is separate: `omnitron release status <project>`.');
  // Against what each other stack of the project last took, by the trail —
  // what the master's disk can say about a node without reading the node.
  for (const c of against ?? []) {
    if (!c.apps) {
      log.info(`  against ${c.stack}: it last took ${c.release}, which is not on this disk — nothing to compare the inputs with`);
      continue;
    }
    const differ = c.apps.filter((x) => x.differs).map((x) => x.app);
    log.info(
      `  against ${c.stack}, which last took ${c.release} at ${c.at}: ` +
        (differ.length === 0
          ? 'every app carries the same inputs — a deployment restarts none unless one is down or its configuration changed'
          : `${differ.length} of ${c.apps.length} app(s) carry other inputs — ${differ.join(', ')}. A deployment ships ` +
            `${differ.length === 1 ? 'that one' : 'those'} and leaves the rest running unless one is down or its configuration changed`),
    );
  }
}

// ---------------------------------------------------------------------------
// attest
// ---------------------------------------------------------------------------

/**
 * `omnitron release attest <id> --stack test --from <file|->`
 *
 * Takes what a stack's probes measured about this release and stores it
 * beside the manifest. Through the DAEMON rather than the disk, for one
 * reason: the freshness refusal — «this attestation finished before the
 * deployment it claims to be about» — needs the audit trail, and the trail
 * is the daemon's. A command that wrote the file itself would keep an
 * attestation about a system that had since been replaced.
 */
/**
 * What an attestation said beyond its probes: what the run took away after
 * itself, what it left and why, and whether it could read the legal texts.
 * The producer measured all of it on the node; a tally of probes alone says
 * nothing about the accounts and organisations a run made on the stand.
 */
function sayWhatTheRunLeft(answer: import('../shared/dto/services.js').AttestStored): void {
  const c = answer.cleanup;
  if (c) {
    if (c.run === null) log.warn(`  cleanup: not run — ${c.notRun ?? 'the run had no name to remove by'}`);
    else {
      const taken = Object.entries(c.removed ?? {})
        .filter(([, n]) => n > 0)
        .map(([kind, n]) => `${n} ${kind}`);
      const said = `  cleanup: run ${c.run} removed ${taken.length ? taken.join(', ') : 'nothing — it had made nothing to remove'}`;
      if (c.failed) log.warn(`${said} — FAILED: ${c.failed}`);
      else log.info(said);
      const retired = Object.entries(c.retired ?? {})
        .filter(([, n]) => n > 0)
        .map(([kind, n]) => `${n} ${kind}`);
      if (retired.length) log.info(`  retired: ${retired.join(', ')} — blocked in place, their real-chain addresses still watched`);
    }
    for (const l of c.leftBehind ?? []) log.warn(`  left behind: ${l.what} — ${l.why.join('; ') || 'no reason given'}`);
  }
  if (answer.legalTextsUnread) log.warn(`  legal texts: could not be read — ${answer.legalTextsUnread}`);
}

export async function releaseAttestCommand(
  id: string,
  options: { stack?: string; from?: string; onNode?: boolean } = {},
): Promise<void> {
  if (!options.stack) {
    log.error('Which stack measured it? `omnitron release attest <id> --stack test --on-node`, or `--from <file|->`');
    process.exitCode = 1;
    return;
  }
  if (options.onNode && options.from) {
    log.error('Either the daemon runs the probes on the node (--on-node) or you hand over what they printed (--from) — not both');
    process.exitCode = 1;
    return;
  }
  if (options.onNode) {
    const client = createDaemonClient(undefined, LONG_REQUEST_TIMEOUT);
    try {
      log.info(`Running ${id}'s probes on ${options.stack}'s node — upload, then the suite, under the node's deploy lease…`);
      const svc = await client.service<import('../shared/dto/services.js').IOmnitronReleaseService>('OmnitronRelease');
      const answer = await svc.attestOnNode({ release: id, stack: options.stack });
      const failed = answer.gates - answer.passed;
      const line = `${answer.passed} of ${answer.gates} probes passed on ${answer.node}`;
      if (failed === 0) log.success(`Attested ${id} on ${options.stack}: ${line}`);
      else log.warn(`Attested ${id} on ${options.stack}: ${line}, ${failed} did not`);
      log.info(`  probes from ${answer.scriptsFrom === 'release' ? 'the release itself' : "the release's commit (git archive)"}`);
      // An older daemon does not report it; say nothing rather than «0».
      if (typeof answer.sourceFiles === 'number') {
        log.info(
          answer.sourceFiles > 0
            ? `  with ${answer.sourceFiles} application source files from the release's commit, removed from the node after the run`
            : "  with no application sources — the release's commit has no apps/*/src or packages/*/src; probes that read code say NOT RUN",
        );
      }
      if (answer.accounts === 'provisioned') log.info('  accounts: created by the run and removed at its end (--provision)');
      else if (answer.accounts === 'not-declared')
        log.info(`  accounts: none provisioned — ${options.stack} does not declare release.attest.provision; probes that sign in say NOT RUN`);
      else if (answer.accounts === 'producer-cannot')
        log.warn("  accounts: none provisioned — the stack allows it, but this release's producer predates --provision");
      sayWhatTheRunLeft(answer);
      log.info(`  ${answer.path}`);
    } catch (err) {
      log.error((err as Error).message);
      process.exitCode = 1;
    } finally {
      await client.disconnect();
    }
    return;
  }
  let stdout: string;
  try {
    stdout = options.from && options.from !== '-' ? fs.readFileSync(options.from, 'utf8') : fs.readFileSync(0, 'utf8');
  } catch (err) {
    log.error(`Could not read the attestation: ${(err as Error).message}`);
    process.exitCode = 1;
    return;
  }
  const client = createDaemonClient();
  try {
    const svc = await client.service<import('../shared/dto/services.js').IOmnitronReleaseService>('OmnitronRelease');
    const answer = await svc.attest({ release: id, stack: options.stack, stdout });
    const failed = answer.gates - answer.passed;
    if (failed === 0) log.success(`Attested ${id} on ${options.stack}: ${answer.passed} of ${answer.gates} probes passed`);
    else log.warn(`Attested ${id} on ${options.stack}: ${answer.passed} of ${answer.gates} probes passed, ${failed} did not`);
    sayWhatTheRunLeft(answer);
    log.info(`  ${answer.path}`);
  } catch (err) {
    log.error((err as Error).message);
    process.exitCode = 1;
  } finally {
    await client.disconnect();
  }
}

// ---------------------------------------------------------------------------
// prune
// ---------------------------------------------------------------------------

/**
 * Remove all but the newest `keep` releases — never one a stack runs.
 *
 * `--yes` is required before anything is deleted. The console passed the
 * releases its stacks run as `protect`; this command passed nothing, and on
 * 2026-09-23 seven releases were built and five deployed — five more builds
 * without a deployment and the release test runs was past `--keep 5`, where
 * `--yes` deleted it. So the daemon is asked. When it cannot answer — down,
 * with no trail to read, or with a stack whose last release has no name —
 * `--yes` refuses, unless `--allow-unprotected` says the operator accepts
 * removing without knowing: the same shape as `--allow-dirty`.
 */
export async function releasePruneCommand(
  options: { project?: string; protect?: readonly string[]; keep?: number; yes?: boolean; allowUnprotected?: boolean } = {},
): Promise<void> {
  try {
    const keep = options.keep ?? 5;
    const reviewedIds = new Set(listReleaseIds(undefined, options.project));
    for (const id of options.protect ?? []) {
      if (!reviewedIds.has(id)) throw Error(`Retained release was not found in the selected scope: ${id}`);
    }
    const { answer, building, blind } = await readPruneProtection();
    const byRelease = answer.known ? stacksByRelease(answer.deployments) : new Map<string, ReleaseDeploymentDto[]>();
    const refused = options.yes === true && blind !== null && options.allowUnprotected !== true;
    const apply = options.yes === true && !refused;
    const result = pruneReleases({
      keep, apply, reviewedIds, ...(options.project !== undefined && { project: options.project }),
      protect: [...byRelease.keys(), ...building, ...(options.protect ?? [])],
    });
    for (const id of result.spared) {
      const where = (byRelease.get(id) ?? []).map((d) => `${d.project}/${d.stack}`).join(', ');
      let reason = building.includes(id) ? 'build in progress' : 'retained by request';
      if (where) reason = `protected by deployment history for ${where}`;
      log.info(`  keeping ${id} — ${reason}`);
    }
    if (result.doomed.length === 0) {
      log.info(`${result.kept} release(s), keeping ${keep} — nothing to remove.`);
      return;
    }
    for (const d of result.doomed) {
      log.info(`  ${apply ? 'removing' : 'would remove'} ${d.id} (${size(d.bytes)}${d.keptSource ? ' + a build root, not measured' : ''})`);
    }
    // A build root is two clones with their `node_modules` — gigabytes, and
    // not in the size above, which counts what a release carries. Without
    // this line, removing 14 GB read as «2001.9 MB freed» (2026-09-25).
    const roots = result.doomed.filter((d) => d.keptSource).length;
    const rootsNote = roots > 0 ? `, plus ${roots} build root(s) of builds that did not finish — not in that size` : '';
    if (refused) {
      log.error(
        `Nothing was removed: ${blind} — so which of these a stack is running cannot be told. ` +
          'Start the daemon (`omnitron up`) and the ones deployed are kept, or pass --allow-unprotected to remove them without knowing.',
      );
      process.exitCode = 1;
      return;
    }
    if (!options.yes) {
      if (blind) log.warn(`Which of these a stack is running is unknown: ${blind}. --yes refuses without --allow-unprotected.`);
      log.warn(`${result.doomed.length} release(s), ${size(result.freedBytes)}${rootsNote}. Nothing was removed — pass --yes to remove them.`);
      return;
    }
    if (blind) log.warn(`Removed without knowing which releases stacks run (--allow-unprotected): ${blind}.`);
    log.success(`Removed ${result.removed.length} release(s) with ${size(result.freedBytes)} of release files${rootsNote}. Kept ${result.kept}.`);
  } catch (err) {
    log.error((err as Error).message);
    process.exitCode = 1;
  }
}
