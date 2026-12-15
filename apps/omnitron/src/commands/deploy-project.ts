import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { stripVTControlCharacters } from 'node:util';
import { confirm } from '@xec-sh/kit';
import type { PipelineRun, RegisteredDeploymentTarget } from '../shared/dto/pipelines.js';
import type { IProjectRpcService, IOmnitronPipelinesService } from '../shared/dto/services.js';
import { reviewedDeploymentRecovery } from '../shared/release-reading.js';
import { checkedDeploymentCatalog, deploymentConfirmed, matchesDeploymentRequest, registeredDeploymentTarget, sameDeploymentTarget, validDeploymentScope } from '../shared/deployment-target.js';
import { emitError, emitInfo, emitJson, emitSuccess, isJsonMode } from './output.js';
import { unacknowledged, withPipelines } from './pipeline.js';

interface Options {
  stack?: string;
  nodeId?: string;
  dryRun?: boolean;
  prepare?: boolean;
  review?: string;
  runId?: string;
  release?: string;
  buildRun?: string;
  source?: string;
  releaseRoot?: string;
  fileTransfer?: string;
  recoveryRelease?: string;
  recoveryProbe?: string;
  recoveryRun?: string;
  waitHealthy?: string;
  logs?: boolean;
}

const sha256 = /^[0-9a-f]{64}$/;

async function resolveWorkflow(scope: { project: string; stack: string; nodeId?: string }) {
  return withPipelines(async svc => {
    const page = checkedDeploymentCatalog(await svc.listPipelines({ deployment: scope, limit: 2 }), scope);
    if (page.total === 0) throw Error('No registered workflow for this exact target. Register one or select an immutable --release.');
    if (page.total > 1) {
      if (page.items[0]?.deployment?.nodeId !== page.items[1]?.deployment?.nodeId)
        throw Error('Multiple recipients for this stack. Select the intended one with --node-id.');
      throw Error('Multiple workflows for the same stack and node. Review the matching registrations in Pipelines → Automations.');
    }
    const item = page.items[0]!;
    const target = item.deployment;
    if (!target || !sha256.test(item.revision)) throw Error('Invalid deployment revision. Refresh the registered workflow.');
    const definition = await svc.getPipeline({ id: item.id });
    if (!definition || definition.id !== item.id || definition.revision !== item.revision ||
        !sameDeploymentTarget(registeredDeploymentTarget(definition), target))
      throw Error('The registered definition changed. Review the workflow again.');
    return { id: item.id, name: item.name, definitionRevision: item.revision, target, timeout: definition.steps[0]!.timeout ?? 300_000 };
  });
}

function reviewedRun(run: PipelineRun | null, request: { id: string; expectedRevision: string; runId: string },
  target: RegisteredDeploymentTarget, digest?: string) {
  if (!matchesDeploymentRequest(run, request, target, digest))
    throw Error('Missing or inconsistent deployment admission. Inspect the original run.');
  return run;
}

async function followWorkflow(plan: Awaited<ReturnType<typeof resolveWorkflow>>, runId: string, options: Options) {
  const request = { id: plan.id, expectedRevision: plan.definitionRevision, runId };
  const read = () => withPipelines(svc => svc.getRunStatus({ runId }));
  const prepare = () => withPipelines(svc => svc.prepareRun(request));
  const run = reviewedRun(options.review ? await read() : await prepare().catch(async error => {
    if (!await unacknowledged(error)) throw error;
    return prepare(); // Same actor, definition and UUID. No worker has been requested here.
  }), request, plan.target, options.review);
  const expectedDigest = run.review.digest;
  if (options.prepare) {
    if (run.status !== 'awaiting-review') throw Error('This request was already submitted.');
    if (!emitJson({ ...plan, runId, review: expectedDigest, status: run.status }))
      emitInfo('Approve this request with --run-id ' + runId + ' --review ' + expectedDigest);
    return;
  }
  if (run.status === 'awaiting-review' && !options.review) {
    const approved = await confirm({ message: 'Deploy this revision to the selected node?', initialValue: false,
      input: process.stdin, output: process.stderr });
    if (approved !== true) {
      process.exitCode = typeof approved === 'symbol' ? 130 : 1;
      emitInfo('No deployment started.');
      return;
    }
  }
  let current = run;
  const deadline = performance.now() + plan.timeout + 60_000;
  if (current.status === 'awaiting-review') {
    const reply = await withPipelines(svc => svc.startRun({ runId, expectedDigest })).catch(async error => {
      if (!await unacknowledged(error)) throw error;
      return read(); // Never retry a start on a missed acknowledgement.
    });
    current = reviewedRun(reply, request, plan.target, expectedDigest);
  }
  const observing = () => ['pending', 'running', 'cancelling'].includes(current.status);
  const streams = { output: '', stderr: '' };
  let previous = '';
  function render() {
    const step = current.steps[0];
    const progress = [step?.name, current.status, step?.startedAt].filter(Boolean).join(' · ');
    if (progress !== previous) emitInfo(progress);
    previous = progress;
    if (!step || !options.logs) return;
    for (const key of ['output', 'stderr'] as const) {
      const text = step[key];
      if (!text) continue;
      // The server withholds partial secrets while the stream is open. Print
      // only complete lines. Once a bounded tail rolls, mark any lost context.
      const end = observing() ? text.lastIndexOf('\n') + 1 : text.length;
      const snapshot = text.slice(0, end);
      if (!snapshot || snapshot === streams[key]) continue;
      const before = streams[key];
      let offset = before.length;
      if (!snapshot.startsWith(before)) {
        const first = snapshot.indexOf('\n') + 1;
        // Only drop a proven overlap of complete lines. A repeated last
        // message alone could hide unrelated output between two samples.
        const suffix = first ? before.lastIndexOf('\n' + snapshot.slice(first, first + 64)) : -1;
        offset = suffix >= 0 && snapshot.startsWith(before.slice(suffix + 1), first) ? first + before.length - suffix - 1 : 0;
        if (!offset) emitInfo('Journal window changed. Showing the retained tail.');
      }
      const visible = stripVTControlCharacters(snapshot.slice(offset)).replace(/[^\P{Cc}\n\t]/gu, '').trimEnd();
      if (visible) emitInfo(visible);
      streams[key] = snapshot;
    }
  }
  render();
  let lost = 0;
  while (observing()) {
    try {
      // Hold one Netron connection for the watch. Only reconnect for observation.
      await withPipelines(async svc => {
        while (observing()) {
          if (performance.now() >= deadline) throw Error('Observation timed out. Execution may still be active.');
          await delay(1000);
          current = reviewedRun(await svc.getRunStatus({ runId }), request, plan.target, expectedDigest);
          lost = 0;
          render();
        }
      });
    } catch (error) {
      if (!await unacknowledged(error) || ++lost > 3) throw error;
    }
  }
  if (!deploymentConfirmed(current, plan.target))
    throw Error('Deployment ' + current.status + '. The requested release has no matching confirmation.');
  if (!emitJson({ ...plan, runId, status: 'confirmed', startedAt: current.startedAt, completedAt: current.completedAt }))
    emitSuccess('Confirmed ' + plan.target.revision + ' · ' + runId);
}

async function nativeDeployment(project: string, stack: string, options: Options) {
  const { buildRun, source, releaseRoot, fileTransfer, release, review, waitHealthy } = options;
  const { prepareCapturedRelease, printReplacementSummary, recoverySelection, stackStartCommand } = await import('./stack.js');
  if (options.runId !== undefined || options.nodeId !== undefined || release !== undefined && !release.trim() ||
      (waitHealthy !== undefined && !review))
    throw Error('A native release uses its own recipient and operation. Use --wait-healthy only with --review.');
  if (buildRun !== undefined && (!options.prepare || !buildRun || !source || !releaseRoot))
    throw Error('Use --build-run with --prepare, --source and --release-root.');
  const recovery = recoverySelection(options);
  const qualified = recovery ? { recoveryRelease: recovery.release, recoveryRun: recovery.runId, recoveryProbe: recovery.probeCommit } : {};
  const start = (id: string, digest: string) => stackStartCommand(project, stack, {
    release: id, deploymentReview: digest, waitHealthy: waitHealthy ?? '120', ...qualified });
  if (release && review) {
    await start(release, review);
    return;
  }
  if (release && options.dryRun) {
    await stackStartCommand(project, stack, { release, dryRun: true, ...qualified });
    return;
  }
  const { createDaemonClient, LONG_REQUEST_TIMEOUT } = await import('../daemon/daemon-client.js');
  const client = createDaemonClient(undefined, LONG_REQUEST_TIMEOUT);
  const inspect = async () => {
    const service = await client.service<IProjectRpcService>('OmnitronProject');
    const staged = buildRun ? await prepareCapturedRelease(service,
      await client.service<IOmnitronPipelinesService>('OmnitronPipelines'), { project, stack, ...(release && { release }) },
      { buildRun, source: source!, releaseRoot: releaseRoot!, ...(fileTransfer !== undefined && { fileTransfer }) }) : undefined;
    const candidate = staged?.release ?? release!;
    const admission = await service.checkRelease({ project, stack, release: candidate, ...(recovery && { recovery }) });
    reviewedDeploymentRecovery(admission, recovery);
    const plan = admission.deployment;
    if (!admission.ok || !plan) throw Error('Replacement unavailable. ' + admission.because);
    if (plan.project !== project || plan.stack !== stack || plan.release !== candidate || !sha256.test(plan.digest) ||
        !plan.rollback?.release || !plan.nodeId || !sha256.test(plan.prepared) ||
        (staged && (plan.nodeId !== staged.nodeId || plan.prepared !== staged.digest)))
      throw Error('Replacement review differs from the selected release, prepared input or recipient.');
    return { plan, staged };
  };
  const { plan, staged } = await inspect().finally(() => client.disconnect());
  printReplacementSummary(project, stack, plan);
  if (staged) {
    if (!emitJson({ status: 'prepared', release: staged.release, commit: staged.commit, manifestSha256: staged.manifestSha256,
      buildRun, review: plan.digest, deployment: plan }))
      emitInfo('Ready for --release ' + staged.release + ' --review ' + plan.digest);
    return;
  }
  const approved = await confirm({ message: 'Apply this replacement and stop the listed resources?', initialValue: false,
    input: process.stdin, output: process.stderr });
  if (approved === true) {
    await start(plan.release, plan.digest);
    return;
  }
  process.exitCode = typeof approved === 'symbol' ? 130 : 1;
  emitInfo('No deployment started.');
}

export async function deployProjectCommand(project: string | undefined, options: Options): Promise<void> {
  let runId: string | undefined;
  try {
    const { stack, release, review, dryRun, nodeId, waitHealthy, recoveryRelease, recoveryRun, recoveryProbe, buildRun } = options;
    const scope = { project, stack, ...(nodeId !== undefined && { nodeId }) };
    if (!validDeploymentScope(scope)) throw Error('Use deploy <project> --stack <stack> and an optional registered --node-id.');
    if (options.logs && (dryRun || options.prepare || release !== undefined || isJsonMode()))
      throw Error('Use --logs in terminal mode while running a registered deployment.');
    if (review !== undefined && (dryRun || options.prepare || !sha256.test(review))) throw Error('Use the exact review digest without --dry-run or --prepare.');
    if (options.prepare && (dryRun || (release !== undefined && buildRun === undefined)))
      throw Error('Use --prepare for a registered workflow or a captured --build-run without --dry-run.');
    if (buildRun === undefined && [options.source, options.releaseRoot, options.fileTransfer].some(option => option !== undefined))
      throw Error('Source locations and transfers require --build-run.');
    if (!review && !dryRun && !options.prepare && (!process.stdin.isTTY || isJsonMode()))
      throw Error('For non-interactive deployment use --dry-run, --prepare or a pinned --review.');
    if (release !== undefined || buildRun !== undefined) {
      await nativeDeployment(scope.project, scope.stack, options);
      return;
    }
    if ([recoveryRelease, recoveryProbe, recoveryRun, waitHealthy].some(option => option !== undefined))
      throw Error('Recovery and health options require an immutable --release.');
    if (options.runId !== undefined && (dryRun || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(options.runId)))
      throw Error('Use --run-id with a UUID v4 for execution only.');
    if (review && !options.runId) throw Error('Supply the --run-id from --prepare for this review.');
    const plan = await resolveWorkflow(scope);
    const { target } = plan;
    emitInfo(target.project + '/' + target.stack + ' · ' + plan.name + ' · ' + target.nodeId);
    emitInfo('Source ' + target.revision + '\nOperator ' + target.operator + '\nArtifact ' + target.artifact + '\nDefinition ' + plan.definitionRevision);
    if (dryRun) {
      if (!emitJson({ ...plan, status: 'preview' })) emitInfo('Use --prepare to bind a run to the current recipient.');
      return;
    }
    runId = options.runId ?? randomUUID();
    emitInfo('Run ' + runId + ' · omnitron pipeline status ' + runId);
    await followWorkflow(plan, runId, options);
  } catch (error) {
    const hint = runId ? ' Inspect omnitron pipeline status ' + runId + ' before retrying.' : '';
    emitError((error as Error).message + hint, runId ? { runId, outcome: 'unconfirmed' }
      : options.buildRun !== undefined ? { buildRun: options.buildRun, outcome: 'preparation-unconfirmed' }
        : { outcome: 'not-started' });
    process.exitCode = 1;
  }
}
