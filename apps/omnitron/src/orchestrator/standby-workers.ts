import { createHash, randomBytes } from 'node:crypto';
import type { IWorkerHandle } from '@omnitron-dev/titan-pm';
import type { StandbyPermit } from './standby-topology.js';

export interface WorkerActivation {
  process: string;
  group: 'provider' | 'background' | 'listener';
  call: () => Promise<unknown>;
}

interface Member { id: string; worker: IWorkerHandle }

/** A lost channel alone cannot establish exit. PID reuse and permission
 * errors conservatively prevent another group from acquiring the work. */
export function assertExited(pid: number, role: string) {
  if (!Number.isSafeInteger(pid) || pid < 1) throw Error(role + ' exit unconfirmed');
  try { process.kill(pid, 0); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ESRCH') return; }
  throw Error(role + ' process still present');
}

/** PM can replace children without changing the application generation.
 * Pin identities and native pids independently, including across RPC retries. */
export function captureMembers(members: readonly Member[]) {
  if (!members.length) throw Error('Missing native standby membership');
  const pinned = members.map(({ id, worker }) => {
    if (!worker.pid || !Number.isSafeInteger(worker.pid) || worker.pid < 1 || !worker.isAlive())
      throw Error('Missing native standby process');
    return { id, worker, pid: worker.pid };
  });
  return (current: readonly Member[]) => {
    if (current.length !== pinned.length || pinned.some(({ id, worker, pid }, i) =>
      current[i]?.id !== id || current[i]?.worker !== worker || worker.pid !== pid || !worker.isAlive()))
      throw Error('Standby process membership changed');
  };
}

/** Child dependencies may enter the worker environment. They receive only
 * a verifier. Grants stay in the owner until the private RPC invocation. */
export function workerGrant() {
  const capability = randomBytes(32).toString('hex');
  return { capability, capabilitySha256: createHash('sha256').update(capability).digest('hex') };
}

export class StandbyWorkers {
  readonly #grants = new Map<string, ReturnType<typeof workerGrant>>();
  readonly #previous: ReadonlyArray<{ worker: IWorkerHandle; pid: number | undefined }>;

  constructor(permit: StandbyPermit, previous: readonly IWorkerHandle[]) {
    if (!previous.length) throw Error('Empty predecessor inventory');
    this.#previous = previous.map(worker => ({ worker, pid: worker.pid }));
    for (const proc of permit.processes) {
      if (proc.sideEffects !== 'deferred') continue;
      if (proc.instances !== 1 || this.#grants.has(proc.name))
        throw Error('Deferred startup requires one identified process');
      this.#grants.set(proc.name, workerGrant());
    }
  }

  dependency(name: string): { capabilitySha256?: string } {
    const grant = this.#grants.get(name);
    return grant ? { capabilitySha256: grant.capabilitySha256 } : {};
  }

  assertRetired(): void {
    for (const { worker, pid } of this.#previous) {
      if (worker.isAlive() || !pid || worker.pid !== pid) throw Error('Predecessor exit unconfirmed');
      assertExited(pid, 'Predecessor');
    }
  }

  activation(name: string, group: WorkerActivation['group'], proxy: unknown): WorkerActivation {
    const capability = this.#grants.get(name)?.capability;
    if (!capability || !proxy || typeof (proxy as { __activateStandby?: unknown }).__activateStandby !== 'function')
      throw Error('Missing private standby activation channel');
    const service = proxy as { __activateStandby(grant: string): Promise<unknown> };
    return { process: name, group, call: () => service.__activateStandby(capability) };
  }
}

/** One writer at a time. A rejected or uncertain response must leave the
 * old stack fenced. Repeating a grant joins the child's original attempt. */
export async function startStandbyWorkers(work: readonly WorkerActivation[], check: () => void) {
  check();
  for (const group of ['provider', 'background', 'listener'] as const) {
    for (const task of work) {
      if (task.group !== group) continue;
      check();
      const reply = await task.call();
      check();
      if (!reply || typeof reply !== 'object' || !('state' in reply) || reply.state !== 'active' ||
          !('process' in reply) || reply.process !== task.process)
        throw Error('Unconfirmed standby activation');
    }
  }
  check();
}
