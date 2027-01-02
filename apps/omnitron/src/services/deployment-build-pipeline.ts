import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { BuildIssuerObservation, DeploymentPipelineActivity, PipelineBuildIssuer, PipelineDef, PipelineStep } from '../shared/dto/pipelines.js';
import { isSshHostFingerprint } from './node-host-key.js';
import { isReleaseId } from '../shared/release-reading.js';
import { isGitOid } from '../shared/git-oid.js';
import { readableTestPlan } from '../release/origin.js';
import { validateTestSelection } from '../release/test-selection.js';
import type { SSHTarget } from '../execution/execution.service.js';
import type { INode } from '../shared/dto/nodes.js';

type Build = Extract<DeploymentPipelineActivity, { kind: 'build' }>;
type Inputs = Pick<Build, 'project' | 'stack' | 'nodeId' | 'projectCommit' | 'omniCommit' | 'tests' | 'testBase' | 'testScope' | 'captureFor'>;
const name = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
const sum = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);

function isName(value: unknown): value is string {
  return typeof value === 'string' && name.test(value);
}

export function assertBuildIssuer(target: PipelineBuildIssuer): void {
  if (!target || Object.keys(target).sort().join(',') !== 'fingerprint,host,issuer,omniCommit,port,project,projectCommit,stack' ||
      ![target.project, target.stack, target.issuer].every(isName) ||
      ![target.projectCommit, target.omniCommit].every(isGitOid) ||
      !['127.0.0.1', '::1'].includes(target.host) || !Number.isInteger(target.port) || target.port < 1 || target.port > 65535 ||
      !isSshHostFingerprint(target.fingerprint))
    throw Error('A build workflow requires two full Git revisions and a named issuer with a pinned loopback SSH endpoint');
}

export function buildWorkflowActivity(target: PipelineBuildIssuer): Extract<DeploymentPipelineActivity, { kind: 'build-workflow' }> {
  const { project, stack, issuer, projectCommit, omniCommit } = target;
  return { kind: 'build-workflow', nodeId: 'local', project, stack, issuer, projectCommit, omniCommit };
}

/** Leave project-specific build steps intact. The saved definition binds the check and its dependents together. */
export function bindBuildIssuer(definition: PipelineDef, target: PipelineBuildIssuer): PipelineDef {
  assertBuildIssuer(target);
  const check = 'check-build-issuer';
  return { ...definition, steps: [{ name: check, kind: 'build-issuer', target },
    ...definition.steps.map(step => step.dependsOn?.length ? step : { ...step, dependsOn: [check] })] };
}

export async function observeBuildIssuer(target: PipelineBuildIssuer, signal: AbortSignal): Promise<BuildIssuerObservation> {
  const { SSHClient } = await import('@xec-sh/ssh');
  let status: BuildIssuerObservation['status'];
  try {
    const observed = await SSHClient.probeHostKey({ host: target.host, port: target.port, timeoutMs: 5_000, signal });
    status = observed === target.fingerprint ? 'reachable' : 'identity-mismatch';
  } catch {
    signal.throwIfAborted();
    status = 'unavailable';
  }
  return { status, observedAt: new Date().toISOString() };
}

export function pipelineNodeDigest(node: INode, ssh: SSHTarget): string {
  if (node.isLocal || !node.createdAt || node.host !== ssh.host || node.sshPort !== ssh.port || node.sshUser !== ssh.username ||
      !isSshHostFingerprint(ssh.expectedHostFingerprint))
    throw Error('A release requires a registered node and its pinned SSH fingerprint');
  return createHash('sha256').update(JSON.stringify([node.id, node.createdAt, ssh.host, ssh.port, ssh.username, ssh.expectedHostFingerprint])).digest('hex');
}

function validRecipient(value: unknown): value is string {
  return isName(value) && value !== 'local';
}

export function deploymentBuildArgs({ project, stack, nodeId, projectCommit, omniCommit, tests, testBase, testScope, captureFor }: Inputs) {
  if (![project, stack, nodeId].every(value => typeof value === 'string' && name.test(value)) || nodeId === 'local' ||
      ![projectCommit, omniCommit].every(isGitOid))
    throw Error('A registered remote issuer, project, stack and two full Git revisions are required');
  validateTestSelection({ tests, testBase });
  if (tests === 'affected' && !testBase) throw Error('The issuer needs the pinned base commit for affected tests');
  if (testBase && testBase.length !== projectCommit.length)
    throw Error('The test base and project commit must use the same Git object format');
  if (captureFor !== undefined && !validRecipient(captureFor)) throw Error('Expected a remote recipient for declaration capture');
  if (tests || captureFor ? !sum(testScope) : testScope !== undefined) throw Error('A scoped issuer build requires the reviewed workspace digest');
  return ['--json', 'release', 'build', project, '--for', stack, '--project-commit', projectCommit, '--omni-commit', omniCommit,
    ...(tests ? ['--tests', tests] : []), ...(testBase ? ['--test-base', testBase] : []),
    ...(captureFor ? ['--capture-for', captureFor] : []), ...(testScope ? ['--test-scope', testScope] : []), '--journal'];
}

export function deploymentBuildDefinition(input: Inputs): PipelineDef {
  const { nodeId } = input;
  const run = ['omnitron', ...deploymentBuildArgs(input)].join(' ');
  return { name: 'release-build-' + createHash('sha256').update(JSON.stringify([nodeId, run])).digest('hex'),
    description: 'Build the pinned project and framework revisions on the registered issuer.', triggers: [{ type: 'manual', config: {} }],
    steps: [{ kind: 'shell', name: 'build-release', nodeId, retries: 0, timeout: 86_400_000, run }] };
}

/** Classify only the command generated by release plan-build. Arbitrary shell output has no release identity. */
export function deploymentBuildInput(step: PipelineStep): Build | undefined {
  if (step.name !== 'build-release' || step.kind !== 'shell' || !step.nodeId) return undefined;
  const match = /^omnitron --json release build ([\w.-]+) --for ([\w.-]+) --project-commit ([a-f0-9]+) --omni-commit ([a-f0-9]+)(?: --tests (all|none|affected --test-base ([a-f0-9]+)))?(?: --capture-for ([\w.-]+))?(?: --test-scope ([a-f0-9]{64}))? --journal$/.exec(step.run);
  if (!match) return undefined;
  if (match[7] && !validRecipient(match[7])) return undefined;
  if (Boolean(match[5] || match[7]) !== Boolean(match[8])) return undefined;
  const input: Inputs = { project: match[1]!, stack: match[2]!, projectCommit: match[3]!, omniCommit: match[4]!, nodeId: step.nodeId,
    ...(match[7] && { captureFor: match[7] }), ...(match[8] && { testScope: match[8] }),
    ...(match[6] ? { tests: 'affected', testBase: match[6] } : match[5] === 'all' ? { tests: 'all' } : match[5] ? { tests: 'none' } : {}) };
  if (![input.project, input.stack, input.nodeId].every(value => name.test(value)) || input.nodeId === 'local' ||
      !isGitOid(input.projectCommit) || !isGitOid(input.omniCommit) ||
      (input.testBase !== undefined && input.testBase.length !== input.projectCommit.length)) return undefined;
  return isDeepStrictEqual(deploymentBuildDefinition(input).steps[0], step) ? { kind: 'build', ...input } : undefined;
}

export function buildJournalReceipt(output: string | undefined, activity: Build) {
  if (!output) return undefined;
  try {
    const result = JSON.parse(output);
    const receipt = result?.data;
    if ((activity.captureFor || activity.tests) && receipt?.testPlan === undefined) return undefined;
    if (receipt?.testPlan !== undefined && !readableTestPlan(receipt.testPlan)) return undefined;
    if ((activity.tests || activity.captureFor || receipt?.checks !== undefined) && receipt?.checks?.exitCode !== 0) return undefined;
    if (receipt?.captureFor !== activity.captureFor ||
        (activity.captureFor ? !sum(receipt?.declarationsSha256) : receipt?.declarationsSha256 !== undefined)) return undefined;
    if ((receipt?.testPlan === undefined ? 'all' : receipt.testPlan?.mode) !== (activity.tests ?? 'all')) return undefined;
    if (receipt?.testPlan?.base !== activity.testBase || receipt?.testScope !== activity.testScope) return undefined;
    if (result.ok === true && receipt?.protocol === 1 && receipt.project === activity.project && receipt.stack === activity.stack &&
        receipt.projectCommit === activity.projectCommit && receipt.omniCommit === activity.omniCommit &&
        typeof receipt.releaseId === 'string' && isReleaseId(receipt.releaseId) &&
        sum(receipt.manifestSha256))
      return { releaseId: receipt.releaseId as string, manifestSha256: receipt.manifestSha256 as string,
        ...(activity.captureFor && { captureFor: activity.captureFor, declarationsSha256: receipt.declarationsSha256 as string }) };
  } catch { /* Missing or incomplete output cannot identify a produced manifest. */ }
  return undefined;
}

/** Project just the contract fields. An unknown or malformed historic observation has no authority. */
export function readActivity(value: unknown, receipt?: unknown): DeploymentPipelineActivity | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const data = value as Record<string, unknown>;
  const { project, stack, nodeId, kind, releaseId, manifestSha256, recoveryReleaseId, recoveryManifestSha256, projectCommit, omniCommit } = data;
  if (typeof project !== 'string' || !name.test(project) || typeof stack !== 'string' || !name.test(stack) ||
      typeof nodeId !== 'string' || !name.test(nodeId)) return undefined;
  if (kind === 'rehearsal') {
    const { probeCommit } = data;
    if (typeof releaseId !== 'string' || !isReleaseId(releaseId) || !sum(manifestSha256) ||
        typeof recoveryReleaseId !== 'string' || !isReleaseId(recoveryReleaseId) || !sum(recoveryManifestSha256) ||
        !isGitOid(probeCommit)) return undefined;
    return { kind, project, stack, nodeId, releaseId, manifestSha256, recoveryReleaseId, recoveryManifestSha256, probeCommit };
  }
  if (!isGitOid(projectCommit) || !isGitOid(omniCommit))
    return undefined;
  if (kind === 'build-workflow' && nodeId === 'local' && isName(data['issuer']))
    return { kind, project, stack, nodeId, issuer: data['issuer'], projectCommit, omniCommit };
  if (kind !== 'build') return undefined;
  const { tests, testBase, testScope, captureFor } = data;
  if (tests !== undefined && tests !== 'none' && tests !== 'affected' && tests !== 'all') return undefined;
  if (captureFor !== undefined && !validRecipient(captureFor)) return undefined;
  if (tests || captureFor ? !sum(testScope) : testScope !== undefined) return undefined;
  if (tests === 'affected' ? !isGitOid(testBase) || testBase.length !== projectCommit.length : testBase !== undefined)
    return undefined;
  const bound = receipt && typeof receipt === 'object' ? receipt as Record<string, unknown> : undefined;
  return { kind, project, stack, nodeId, projectCommit, omniCommit,
    ...(tests && { tests }), ...(typeof testBase === 'string' && { testBase }), ...(typeof testScope === 'string' && { testScope }),
    ...(captureFor && { captureFor }),
    ...(bound && bound['captureFor'] === captureFor && (captureFor ? sum(bound['declarationsSha256']) : bound['declarationsSha256'] === undefined) &&
      typeof bound['releaseId'] === 'string' && isReleaseId(bound['releaseId']) && sum(bound['manifestSha256']) &&
      { releaseId: bound['releaseId'], manifestSha256: bound['manifestSha256'],
        ...(captureFor && { declarationsSha256: bound['declarationsSha256'] as string }) }) };
}
