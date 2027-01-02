import type { PipelineCatalogPage, PipelineCatalogQuery, PipelineDef, PipelineRun, PipelineRunReview, PreparePipelineRun, RegisteredDeploymentTarget } from './dto/pipelines.js';

const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const label = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const commit = /^[a-f0-9]{40}$/;
const digest = /^[a-f0-9]{64}$/;
const fields = ['project', 'stack', 'nodeId', 'operator', 'revision', 'artifact'] as const;

export function validDeploymentScope(value: unknown): value is { project: string; stack: string; nodeId?: string } {
  if (typeof value !== 'object' || !value || Array.isArray(value)) return false;
  const { project, stack, nodeId } = value as Record<string, unknown>;
  return typeof project === 'string' && label.test(project) && typeof stack === 'string' && label.test(stack) &&
    (nodeId === undefined || (typeof nodeId === 'string' && uuid.test(nodeId)));
}

function parseTarget(input: unknown): RegisteredDeploymentTarget | undefined {
  if (!validDeploymentScope(input) || !input.nodeId || Object.keys(input).length !== fields.length) return undefined;
  const value = input as RegisteredDeploymentTarget;
  if (!fields.every(field => Object.hasOwn(value, field) && typeof value[field] === 'string') ||
      !commit.test(value.revision) || !commit.test(value.operator) || !digest.test(value.artifact)) return undefined;
  return value;
}

/** Explicit routing metadata, never an authority claim or an owner observation. */
export function registeredDeploymentTarget(definition: Pick<PipelineDef, 'steps'>): RegisteredDeploymentTarget | undefined {
  const [step] = definition.steps;
  if (definition.steps.length !== 1 || step?.kind !== 'xec' || step.condition !== undefined ||
      step.retries || step.dependsOn?.length) return undefined;
  const raw = step.env?.['OMNITRON_DEPLOYMENT_TARGET'];
  if (!raw || raw.length > 1024) return undefined;
  try {
    const target = parseTarget(JSON.parse(raw));
    return target && step.nodeId === target.nodeId ? target : undefined;
  } catch { return undefined; }
}

type DeploymentScope = NonNullable<PipelineCatalogQuery['deployment']>;

export function matchesDeploymentScope(input: unknown, scope: DeploymentScope): input is RegisteredDeploymentTarget {
  const target = parseTarget(input);
  return !!target && target.project === scope.project && target.stack === scope.stack &&
    (scope.nodeId === undefined || scope.nodeId === target.nodeId);
}

/** Discovery requests the first two matches. Older controllers may ignore the
 * predicate. Never advertise unrelated catalog entries as a choice of nodes. */
export function checkedDeploymentCatalog(page: PipelineCatalogPage, scope: DeploymentScope): PipelineCatalogPage {
  if (!Array.isArray(page?.items) || !Number.isSafeInteger(page.total) || page.total < 0 ||
      page.items.length !== Math.min(page.total, 2) || page.items.some(item => !matchesDeploymentScope(item?.deployment, scope)))
    throw Error('The controller did not return a scoped deployment catalog. Update the controller and retry the preview.');
  return page;
}

export function sameDeploymentTarget(input: unknown, expected: RegisteredDeploymentTarget): boolean {
  const target = parseTarget(input);
  return !!target && fields.every(field => target[field] === expected[field]);
}

export function matchesDeploymentRequest(run: PipelineRun | null, request: PreparePipelineRun,
  target: RegisteredDeploymentTarget, expectedDigest?: string): run is PipelineRun & { review: PipelineRunReview } {
  return !!run && run.id === request.runId && run.pipelineId === request.id && run.review?.protocol === 1 &&
    run.review.definitionRevision === request.expectedRevision && digest.test(run.review.digest) &&
    (expectedDigest === undefined || run.review.digest === expectedDigest) && run.review.parameterNames.length === 0 &&
    Object.keys(run.params ?? {}).length === 0 && !Object.keys(request.params ?? {}).length &&
    sameDeploymentTarget(run.deployment, target);
}

/** Only the last complete stdout record may attest an application deployment.
 * Stage, restore and other parameterized executions have no deployment claim. */
export function deploymentConfirmed(run: PipelineRun, target: RegisteredDeploymentTarget): boolean {
  const [step] = run.steps;
  if (run.status !== 'success' || !sameDeploymentTarget(run.deployment, target) ||
      run.review?.protocol !== 1 || run.review.parameterNames.length || Object.keys(run.params ?? {}).length ||
      run.steps.length !== 1 || step?.status !== 'success' || step.kind !== 'xec' || step.nodeId !== target.nodeId ||
      step.remoteOutcome === 'unconfirmed' || step.exitCode !== 0 || !step.output) return false;
  const stdout = step.output.trimEnd();
  try {
    const receipt = JSON.parse(stdout.slice(stdout.lastIndexOf('\n') + 1));
    return receipt?.status === 'confirmed' && Object.keys(receipt).length === 2 && sameDeploymentTarget(receipt.deployment, target);
  } catch { return false; }
}
