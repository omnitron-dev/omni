import { isDeepStrictEqual } from 'node:util';
import type { SubProcessInfoDto } from '../config/types.js';
import type { AppExecutionView, OrchestratorControl } from '../orchestrator/execution-contract.js';
import { stackExecutionKey, type StackExecutionPlan } from '../shared/dto/stack-execution.js';

type Execution = Pick<OrchestratorControl, 'getApp' | 'getWatchedApps' | 'getWorkerHandle'> & {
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

export function runningMembers(execution: Execution, key: string, expected: string[], plan: StackExecutionPlan) {
  if (plan.phase !== 'running' || stackExecutionKey(plan) !== key || !Number.isSafeInteger(plan.revision) || plan.revision < 0 ||
      !isDeepStrictEqual(plan.apps.map(app => app.name), expected))
    throw Error('Gateway review requires the complete running stack');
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
}
