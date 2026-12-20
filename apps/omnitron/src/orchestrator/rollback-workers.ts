import { isDeepStrictEqual } from 'node:util';
import type { IWorkerHandle } from '@omnitron-dev/titan-pm';
import { validRollbackQuery, type RollbackInspection, type RollbackProbe } from '../runtime/rollback.js';
import { executionScopeKey } from '../shared/dto/stack-execution.js';
import { captureMembers } from './standby-workers.js';

type Member = { id: string; worker: IWorkerHandle };
interface Channel {
  __processId: string;
  __inspectRollback(request: RollbackProbe): Promise<unknown>;
}

const timeoutMs = 3000;
const failure = () => Error('Unconfirmed rollback facts');

function exact(value: unknown, keys: readonly string[]) {
  return !!value && typeof value === 'object' && Reflect.ownKeys(value).length === keys.length &&
    keys.every(key => Object.hasOwn(value, key));
}

function channel(value: unknown, id: string): value is Channel {
  return !!value && typeof value === 'object' && '__processId' in value && value.__processId === id &&
    '__inspectRollback' in value && typeof value.__inspectRollback === 'function';
}

/** Use the private PM channel for each physical replica, never a pool proxy.
 * The caller fences the owning generation and re-reads the current PM cohort. */
export async function verifyRollbackWorkers(input: RollbackInspection, workers: readonly Member[],
  confirm: () => void): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const expected = structuredClone(input);
    const { generation, challenge, manifestSha256, requiredFacts } = expected;
    const [project, stack, app] = expected.app.split('/');
    if (!project || stack !== 'deployed' || !app || executionScopeKey({ project, stack, application: app }) !== expected.app ||
        !exact(input, ['app', 'generation', 'manifestSha256', 'challenge', 'requiredFacts', 'workers']) ||
        typeof generation !== 'string' || !generation.trim() || !validRollbackQuery(expected) ||
        !Array.isArray(expected.workers) || expected.workers.length !== workers.length ||
        input.workers.some(member => !exact(member, ['id', 'pid'])) ||
        new Set(expected.workers.map(member => member.pid)).size !== workers.length)
      throw failure();
    const remaining = new Map(expected.workers.map(member => [member.id, member.pid]));
    const checkMembers = captureMembers(workers);
    const replicas = Array.from(workers, ({ id, worker }) => {
      const pid = remaining.get(id);
      const proxy: unknown = worker.proxy;
      if (typeof id !== 'string' || !id.trim() || worker.id !== id || !pid || pid !== worker.pid ||
          !remaining.delete(id) || !channel(proxy, id)) throw failure();
      return { id, worker, pid, proxy };
    });
    const check = () => {
      confirm();
      checkMembers(workers);
      if (performance.now() >= deadline || !isDeepStrictEqual(input, expected) ||
          replicas.some(({ id, worker, proxy }) => worker.id !== id || worker.proxy !== proxy || proxy.__processId !== id))
        throw failure();
    };
    check();
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(failure()), Math.ceil(deadline - performance.now()));
    });
    const probes = replicas.map(async ({ pid, proxy }) => {
      const reply = await proxy.__inspectRollback({ app, challenge, manifestSha256, pid, requiredFacts: [...requiredFacts] });
      if (!exact(reply, ['app', 'challenge', 'manifestSha256', 'pid', 'facts']) ||
          !isDeepStrictEqual(reply, { app, challenge, manifestSha256, pid, facts: requiredFacts })) throw failure();
    });
    await Promise.race([Promise.all(probes), timeout]);
    check();
  } catch {
    // Worker and configuration errors must never cross the owner boundary.
    throw failure();
  } finally {
    clearTimeout(timer);
  }
}
