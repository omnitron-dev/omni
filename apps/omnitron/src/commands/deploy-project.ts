import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { confirm } from '@xec-sh/kit';
import type { PipelineRun, RegisteredDeploymentTarget } from '../shared/dto/pipelines.js';
import { deploymentConfirmed, matchesDeploymentRequest, registeredDeploymentTarget, sameDeploymentTarget, validDeploymentScope } from '../shared/deployment-target.js';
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
  recoveryRelease?: string;
  recoveryProbe?: string;
  recoveryRun?: string;
  waitHealthy?: string;
}

const sha256 = /^[0-9a-f]{64}$/;

async function resolveWorkflow(scope: { project: string; stack: string; nodeId?: string }) {
  return withPipelines(async svc => {
    const page = await svc.listPipelines({ deployment: scope, limit: 2 });
    if (page.total === 0) throw Error('No registered workflow for this exact target. Register one or select an immutable --release.');
    if (page.total !== 1 || page.items.length !== 1)
      throw Error('No unique deployment. Check the controller version and select one registered target with --node-id.');
    const item = page.items[0]!;
    const target = item.deployment;
    if (!target || !sha256.test(item.revision) || target.project !== scope.project || target.stack !== scope.stack ||
        (scope.nodeId && target.nodeId !== scope.nodeId))
      throw Error('Controller did not return the requested deployment scope. Check the workflow and controller version.');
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
  let previous = '';
  let lost = 0;
  while (['pending', 'running', 'cancelling'].includes(current.status)) {
    const step = current.steps[0];
    const progress = [step?.name, current.status, step?.startedAt].filter(Boolean).join(' · ');
    if (progress !== previous) emitInfo(progress);
    previous = progress;
    if (performance.now() >= deadline) throw Error('Observation timed out. Execution may still be active.');
    await delay(1000);
    try {
      current = reviewedRun(await read(), request, plan.target, expectedDigest);
      lost = 0;
    } catch (error) {
      if (!await unacknowledged(error) || ++lost > 3) throw error;
    }
  }
  if (!deploymentConfirmed(current, plan.target))
    throw Error('Deployment ' + current.status + '. The requested release has no matching confirmation.');
  if (!emitJson({ ...plan, runId, status: 'confirmed', startedAt: current.startedAt, completedAt: current.completedAt }))
    emitSuccess('Confirmed ' + plan.target.revision + ' · ' + runId);
}

export async function deployProjectCommand(project: string | undefined, options: Options): Promise<void> {
  let runId: string | undefined;
  try {
    const { stack, release, review, dryRun, nodeId, waitHealthy, recoveryRelease, recoveryRun, recoveryProbe } = options;
    const scope = { project, stack, ...(nodeId !== undefined && { nodeId }) };
    if (!validDeploymentScope(scope)) throw Error('Use deploy <project> --stack <stack> and an optional registered --node-id.');
    if (review !== undefined && (dryRun || options.prepare || !sha256.test(review))) throw Error('Use the exact review digest without --dry-run or --prepare.');
    if (options.prepare && (release !== undefined || dryRun)) throw Error('Use --prepare for a registered workflow only, without --dry-run.');
    if (release !== undefined) {
      if (!release.trim() || nodeId !== undefined || options.runId !== undefined || (waitHealthy !== undefined && !review))
        throw Error('A native release uses its own recipient and operation. Use --wait-healthy only with --review.');
      const { stackStartCommand } = await import('./stack.js');
      await stackStartCommand(scope.project, scope.stack, { release,
        ...(recoveryRelease !== undefined && { recoveryRelease }), ...(recoveryRun !== undefined && { recoveryRun }),
        ...(recoveryProbe !== undefined && { recoveryProbe }),
        ...(review ? { deploymentReview: review, waitHealthy: waitHealthy ?? '120' } : { dryRun: true }),
      });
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
    if (dryRun || (!review && !options.prepare && (!process.stdin.isTTY || isJsonMode()))) {
      if (!emitJson({ ...plan, status: 'preview' })) emitInfo('Use --prepare to bind a run to the current recipient.');
      return;
    }
    runId = options.runId ?? randomUUID();
    emitInfo('Run ' + runId + ' · omnitron pipeline status ' + runId);
    await followWorkflow(plan, runId, options);
  } catch (error) {
    const hint = runId ? ' Inspect omnitron pipeline status ' + runId + ' before retrying.' : '';
    emitError((error as Error).message + hint, runId ? { runId, outcome: 'unconfirmed' } : { outcome: 'not-started' });
    process.exitCode = 1;
  }
}
