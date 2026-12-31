import { isDeepStrictEqual } from 'node:util';
import { runningMembers } from './running-members.js';
import { assertExecutionCapabilities, REQUIRED_OWNER_CAPABILITIES } from '../daemon/execution-capabilities.js';
import type { AppExecutionView, OrchestratorControl } from '../orchestrator/execution-contract.js';
import { assertResidentApplicationRuntime } from '../services/host-upgrade.js';
import { executionScopeKey, stackExecutionKey, type StackExecutionScope } from '../shared/dto/stack-execution.js';
import { stackDefinitionFingerprint } from './node-stack-stop.js';

type Execution = Pick<OrchestratorControl, 'getExecutionOwnerRuntime' | 'getExecutionOwnerPid' | 'getExecutionCapabilities'
  | 'inspectStackExecution' | 'refreshObservation' | 'getApp' | 'getWatchedApps' | 'getHealth' | 'getWorkerHandle'> & {
    getHandle(name: string): Pick<AppExecutionView, 'topologyPools'> | undefined;
  };

/** A cold owner may have no app handles. Its durable, positive revision
 * must be bound to the original local stop by the caller. */
export async function stoppedGatewayExecution(execution: Execution & Pick<OrchestratorControl, 'list'>,
  scope: StackExecutionScope, applications: readonly string[]) {
  const key = stackExecutionKey(scope);
  const expected = new Set(applications.map(application => executionScopeKey({ ...scope, application })));
  if (!expected.size || expected.size !== applications.length) throw Error('Gateway review requires distinct declared applications');
  const owner = await execution.getExecutionOwnerRuntime?.();
  assertResidentApplicationRuntime(owner);
  const resident = owner.execution;
  if (!resident?.lifetime || !execution.refreshObservation) throw Error('Gateway review requires fresh resident owner evidence');
  assertExecutionCapabilities(execution.getExecutionCapabilities(), REQUIRED_OWNER_CAPABILITIES, 'Gateway review');
  const plan = await execution.inspectStackExecution(scope);
  await execution.refreshObservation();
  const apps = execution.list().filter(item => item.name.startsWith(key + '/'));
  if (plan.phase !== 'stopped' || stackExecutionKey(plan) !== key || !Number.isSafeInteger(plan.revision) || plan.revision <= 0 ||
      execution.getExecutionOwnerPid?.() !== resident.pid || execution.getWatchedApps().some(w => w.name.startsWith(key + '/')) ||
      new Set(plan.apps.map(app => app.name)).size !== plan.apps.length || apps.length !== plan.apps.length ||
      plan.apps.some(({ name, generation }) => {
        const matches = apps.filter(item => item.name === name);
        const app = matches[0];
        return !expected.has(name) || typeof generation !== 'string' || !generation.trim() || matches.length !== 1 ||
          !app || app.generation !== generation || app.status !== 'stopped' || app.pid !== null ||
          app.processes?.some(child => child.pid !== null || child.status !== 'stopped') || execution.getHandle(name)?.topologyPools.size;
      }) || !isDeepStrictEqual(plan, await execution.inspectStackExecution(scope)) ||
      !isDeepStrictEqual(owner, await execution.getExecutionOwnerRuntime?.()))
    throw Error('The retained gateway requires an unchanged application stop with no live processes or watches');
  return { revision: plan.revision, digest: stackDefinitionFingerprint(['omnitron/stopped-gateway-execution/v1', key, owner, plan]) };
}

/** A source watch or a process supervisor can replace a generation independently
 * of the backend's stack reservation. Bracket only this stack's live probes. */
export async function gatewayExecution(execution: Execution, scope: StackExecutionScope, applications: readonly string[]): Promise<string> {
  const key = stackExecutionKey(scope);
  const expected = applications.map(application => executionScopeKey({ ...scope, application })).sort();
  if (!expected.length || new Set(expected).size !== expected.length)
    throw Error('Gateway review requires distinct declared applications');
  const owner = await execution.getExecutionOwnerRuntime?.();
  assertResidentApplicationRuntime(owner);
  const resident = owner.execution, refresh = execution.refreshObservation?.bind(execution);
  if (!resident?.lifetime || !refresh)
    throw Error('Gateway review requires fresh resident owner evidence');
  assertExecutionCapabilities(execution.getExecutionCapabilities(), REQUIRED_OWNER_CAPABILITIES, 'Gateway review');

  const observe = async () => {
    const plan = await execution.inspectStackExecution(scope);
    await refresh();
    if (execution.getExecutionOwnerPid?.() !== resident.pid)
      throw Error('Gateway execution owner changed');
    return runningMembers(execution, key, expected, plan);
  };
  const before = await observe();
  for (const { name, generation } of before.apps) {
    const answer = (await execution.getHealth(name))[name];
    if (answer?.status !== 'healthy' || answer.generation !== generation || answer.checks.some(check => check.status !== 'pass'))
      throw Error('Gateway application health is not confirmed for this generation');
  }
  if (!isDeepStrictEqual(before, await observe())) throw Error('Gateway execution changed during health checks');
  return stackDefinitionFingerprint(['omnitron/gateway-execution/v1', key, owner, before]);
}
