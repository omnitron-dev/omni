import { isDeepStrictEqual } from 'node:util';
import type { SubProcessInfoDto } from '../config/types.js';
import { assertExecutionCapabilities, REQUIRED_OWNER_CAPABILITIES } from '../daemon/execution-capabilities.js';
import type { AppExecutionView, OrchestratorControl } from '../orchestrator/execution-contract.js';
import { assertResidentApplicationRuntime } from '../services/host-upgrade.js';
import { executionScopeKey, stackExecutionKey, type StackExecutionScope } from '../shared/dto/stack-execution.js';
import { stackDefinitionFingerprint } from './node-stack-stop.js';

type Execution = Pick<OrchestratorControl, 'getExecutionOwnerRuntime' | 'getExecutionOwnerPid' | 'getExecutionCapabilities'
  | 'inspectStackExecution' | 'refreshObservation' | 'getApp' | 'getWatchedApps' | 'getHealth' | 'getWorkerHandle'> & {
    getHandle(name: string): Pick<AppExecutionView, 'topologyPools'> | undefined;
  };

/** The process row carries only one representative PID, even for a pool. */
function childIdentity(execution: Execution, app: string, child: SubProcessInfoDto) {
  const { name, pid, restarts, instances, declaredInstances } = child;
  if (child.status !== 'online' || !Number.isSafeInteger(instances) || instances < 1 || instances !== declaredInstances ||
      !pid || !Number.isSafeInteger(pid) || pid < 1) throw Error('Gateway application membership is not confirmed online');
  if (instances === 1) return { name, pid, restarts };
  const ids = execution.getHandle(app)?.topologyPools.get(name)?.getWorkerIds();
  if (!ids || ids.length !== instances || new Set(ids).size !== instances) throw Error('Incomplete gateway application pool');
  const workers = [...ids].sort().map(id => ({ id, pid: execution.getWorkerHandle(id)?.pid }));
  if (!workers.some(worker => worker.pid === pid) || new Set(workers.map(worker => worker.pid)).size !== instances ||
      workers.some(worker => !worker.id || !worker.pid || !Number.isSafeInteger(worker.pid) || worker.pid < 1))
    throw Error('Unconfirmed gateway application workers');
  return { name, pid, restarts, workers };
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
    if (plan.phase !== 'running' || stackExecutionKey(plan) !== key || !Number.isSafeInteger(plan.revision) || plan.revision < 0 ||
        !isDeepStrictEqual(plan.apps.map(app => app.name), expected))
      throw Error('Gateway review requires the complete running stack');
    await refresh();
    if (execution.getExecutionOwnerPid?.() !== resident.pid)
      throw Error('Gateway execution owner changed');
    const watches = execution.getWatchedApps().filter(watch => watch.name.startsWith(key + '/'));
    if (new Set(watches.map(watch => watch.name)).size !== watches.length ||
        watches.some(watch => !plan.apps.some(app => app.name === watch.name && app.generation === watch.generation)))
      throw Error('Gateway source watch does not match the running generation');
    const apps = plan.apps.map(({ name, generation }) => {
      const app = execution.getApp(name);
      if (typeof generation !== 'string' || !generation.trim() || app?.name !== name || app.status !== 'online' ||
          app.generation !== generation)
        throw Error('Gateway application membership is not confirmed online');
      const children = app.processes?.map(child => childIdentity(execution, name, child));
      const watch = watches.find(item => item.name === name);
      return { name, generation, pid: app.pid, restarts: app.restarts, instances: app.instances, children,
        watch: watch && [watch.directory, watch.definitionRevision] };
    });
    return { revision: plan.revision, apps };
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
