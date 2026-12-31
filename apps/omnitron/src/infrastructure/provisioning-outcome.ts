/**
 * Whether provisioning actually provisioned anything.
 *
 * `provision()` set `state.ready = true` and logged "Infrastructure
 * provisioned and healthy" as the last two statements of its `try`,
 * unconditionally. Every service reconciles inside a `Promise.all` whose
 * per-service `catch` records `status: 'exited'` and continues, so a run in
 * which every container failed ended exactly like a run in which all of them
 * came up.
 *
 * `omnitron infra up` then printed
 *
 *     Infrastructure ready:
 *
 * as a heading, before looking at anything, and listed whatever
 * `state.services` happened to hold. An empty object printed the heading and
 * nothing else — and an empty enumeration of problems reads as "no
 * problems". Observed three times in one shift on a host under memory
 * pressure, with `sample-dev-postgres` and `sample-dev-redis` absent from
 * `docker ps -a` entirely at the moment it said so.
 *
 * The cost is separate from the cause. A control plane that reports health
 * when the database is gone sends whoever reads it to look at their own
 * change: one colleague reverted a correct fix after reading
 * `Module "TitanRedisModule" failed to initialize`, because the line above it
 * said the infrastructure was fine. The full error said
 * `Redis client "default" connection timed out`.
 *
 * Three states have to be distinguishable, and two of them looked identical
 * because both produced an empty list of complaints:
 *
 *   - declared, present, running;
 *   - declared, present, not running — an error to show;
 *   - declared and MISSING — nothing even tried, which is the one that
 *     looks like success.
 */

import type { ContainerState, ContainerStatus } from './types.js';
import type { IStackInfraStatus } from '../shared/dto/project.js';
import { LONG_REQUEST_TIMEOUT, type IOmnitronInfraService, type ProvisioningServiceFailure } from '../shared/dto/services.js';
import type { StackExecutionScope } from '../shared/dto/stack-execution.js';

import { DEFAULT_STARTUP_MS, MAX_STARTUP_MS } from './container-lifecycle.js';
import { currentInstanceProbe } from '../shared/native-probe.js';

/** A recipient may return while a background container is still running its first native probe. */
export async function waitForProvisionedContainers(
  report: { ready?: boolean; failed?: unknown[]; missing?: string[] } | undefined, scope: StackExecutionScope,
  inspect: () => Promise<readonly ContainerState[]>,
  progress?: (message: string) => void,
): Promise<boolean> {
  if (report?.ready !== false || !Array.isArray(report.missing) || report.missing.length ||
      !Array.isArray(report.failed) || !report.failed.length) return false;
  const pending = new Map<string, {
    id: string | undefined; startedAt: string | undefined; firstProbe: boolean; deadline: number; ready: boolean;
  }>();
  const now = performance.now();
  let nextUpdate = now;
  let previousState = '';
  for (const failure of report.failed) {
    const row = failure as Partial<ProvisioningServiceFailure> | null;
    if (!row || typeof row.name !== 'string' || !row.name || pending.has(row.name) || row.status !== 'running') return false;
    if (row.containerId !== undefined && (typeof row.containerId !== 'string' || !/^[a-f0-9]{64}$/.test(row.containerId))) return false;
    const startedAt = row.createdContainerStartedAt;
    if (startedAt !== undefined && (!row.containerId || typeof startedAt !== 'string' || !Number.isFinite(Date.parse(startedAt)))) return false;
    if (row.error !== 'container health probe is starting' && !(startedAt && row.error === 'container health probe is unhealthy')) return false;
    const remaining = row.startupRemainingMs;
    if (remaining !== undefined && (!startedAt || !Number.isSafeInteger(remaining) || remaining <= 0 || remaining > MAX_STARTUP_MS)) return false;
    pending.set(row.name, { id: row.containerId, startedAt, firstProbe: !!startedAt,
      deadline: now + (remaining ?? DEFAULT_STARTUP_MS), ready: false });
  }
  for (;;) {
    const containers = (await inspect()).filter(row => pending.has(row.name));
    if (containers.length !== pending.size || new Set(containers.map(row => row.name)).size !== pending.size) return false;
    let remaining = Infinity;
    for (const row of containers) {
      const observed = pending.get(row.name)!;
      if (!row.containerId || row.project !== scope.project || row.stack !== scope.stack || (observed.id && row.containerId !== observed.id) ||
          (observed.startedAt && row.startedAt !== observed.startedAt) || row.status !== 'running' ||
          (row.health !== 'healthy' && row.health !== 'starting' && !(observed.firstProbe && row.health === 'unhealthy'))) return false;
      observed.id = row.containerId;
      observed.startedAt ??= row.startedAt;
      if (observed.ready) {
        if (row.health !== 'healthy') return false;
        continue;
      }
      const left = observed.deadline - performance.now();
      if (left <= 0) return false;
      if (row.health === 'healthy') observed.ready = true;
      else remaining = Math.min(remaining, left);
    }
    if (remaining === Infinity) return true;
    const waiting = containers.filter(row => row.health !== 'healthy').map(row => `${row.name} (${row.health})`).sort().join(', ');
    if (progress && (previousState !== waiting || performance.now() >= nextUpdate)) {
      progress(`Waiting for ${waiting}. Next deadline in ${Math.ceil(remaining / 1000)}s.`);
      previousState = waiting;
      nextUpdate = performance.now() + 15_000;
    }
    await new Promise(resolve => setTimeout(resolve, Math.min(remaining, 2_000)));
    if ([...pending.values()].some(item => !item.ready && performance.now() >= item.deadline)) return false;
  }
}

/** Follow accepted systemd jobs with read-only requests on the original peer. */
export async function waitForHostStartup(
  units: string[], inspect: IOmnitronInfraService['observeHostStartup'], progress?: (message: string) => void,
): Promise<void> {
  if (!Array.isArray(units) || !units.length || units.length > 32 || new Set(units).size !== units.length)
    throw Error('Invalid pending host units');
  const deadline = performance.now() + LONG_REQUEST_TIMEOUT;
  const active = new Set<string>();
  let nextUpdate = 0;
  while (performance.now() < deadline) {
    const rows = await inspect({ units: [...units] });
    if (!Array.isArray(rows) || rows.length !== units.length || rows.some((row, i) => row?.unit !== units[i]))
      throw Error('Host startup response did not match the requested units');
    for (const { unit, state } of rows) {
      if (state === 'active') active.add(unit);
      else if (state !== 'pending' || active.has(unit)) throw Error('Host service failed to stay active: ' + unit);
    }
    const left = deadline - performance.now();
    if (left <= 0) break;
    if (active.size === units.length) return;
    if (progress && performance.now() >= nextUpdate) {
      progress('Waiting for systemd: ' + units.filter(name => !active.has(name)).join(', '));
      nextUpdate = performance.now() + 15_000;
    }
    await new Promise(resolve => setTimeout(resolve, Math.min(left, 2000)));
  }
  throw Error('Host startup deadline expired for ' + units.join(', '));
}

export interface ServiceOutcome {
  name: string;
  containerId?: string;
  image: string | undefined;
  status: ContainerStatus | 'missing';
  error: string | undefined;
}

export interface ProvisioningOutcome {
  /** True only when everything declared is present and running. */
  ready: boolean;
  /** Nothing was declared — not the same as everything being fine. */
  empty: boolean;
  running: ServiceOutcome[];
  /** Present and not running, or running and reporting unhealthy. */
  failed: ServiceOutcome[];
  /** Declared, and absent from the state entirely. */
  missing: ServiceOutcome[];
}

/**
 * A container that is running is not necessarily working.
 *
 * Native health and declared service setup must both be ready. A container
 * still in its first probe window is not ready yet either.
 */
function isUp(state: ContainerState): boolean {
  return state.status === 'running' && state.health !== 'unhealthy' && state.health !== 'starting' && !state.error &&
    (state.provisioning === undefined || state.provisioning === 'ready');
}

/** Native polling cannot prove a preset's setup succeeded or erase its failure. */
export function retainProvisioningObservation(actual: ContainerState, previous: ContainerState | undefined, required?: boolean): ContainerState {
  const same = actual.containerId && actual.startedAt && actual.containerId === previous?.containerId &&
    actual.startedAt === previous.startedAt && actual.specHash === previous.specHash;
  if (same && previous.provisioning && required !== false) return {
    ...actual, provisioning: previous.provisioning,
    ...(previous.provisioning !== 'ready' && { error: [...new Set([actual.error, previous.error ?? 'Declared service setup is not verified'].filter(Boolean))].join('; ') }),
  };
  return required ? { ...actual, provisioning: 'pending', error: [actual.error, 'Declared service setup is not verified for this container generation'].filter(Boolean).join('; ') } : actual;
}

/** Join native inventory to the reconciler's generation-bound setup observation. */
export function observeProvisioning(actual: readonly ContainerState[], observations: readonly ContainerState[]): ContainerState[] {
  const previous = new Map(observations.map(service => [service.name, service]));
  return actual.map(service => {
    const setup = previous.get(service.name);
    return retainProvisioningObservation(service, setup, setup?.provisioning ? true : undefined);
  });
}

/** Local and remote stack views use the same readiness and evidence. */
export function stackServiceObservation(state: ContainerState): IStackInfraStatus['services'][string] {
  const healthCheck = currentInstanceProbe(state);
  return {
    status: state.error || state.provisioning === 'failed' ? 'error' : state.status === 'running' ? 'running' : 'stopped',
    nativeStatus: state.status,
    containerName: state.name, port: Object.values(state.ports ?? {})[0] ?? null,
    ...(state.service !== undefined && { service: state.service }),
    ...(state.containerId !== undefined && { containerId: state.containerId }),
    image: state.image,
    ...(state.ports !== undefined && { ports: state.ports }),
    ...(state.app !== undefined && { app: state.app }),
    health: state.status === 'running' ? state.health ?? 'none' : 'none',
    // Stack readers accept only this pair. Richer evidence belongs to the container inventory.
    ...(healthCheck && state.startedAt && { startedAt: state.startedAt,
      healthCheck: { completedAt: healthCheck.completedAt, exitCode: healthCheck.exitCode } }),
    ...(state.provisioning !== undefined && { provisioning: state.provisioning }),
    ...(state.error !== undefined && { error: state.error }),
  };
}

export function summariseProvisioning(
  desired: readonly { name: string; image?: string | undefined }[],
  services: Readonly<Record<string, ContainerState>>,
): ProvisioningOutcome {
  const running: ServiceOutcome[] = [];
  const failed: ServiceOutcome[] = [];
  const missing: ServiceOutcome[] = [];

  const seen = new Set<string>();

  for (const want of desired) {
    seen.add(want.name);
    const state = services[want.name];
    if (!state) {
      // The state that reads as success. Nothing tried, so nothing failed,
      // so there is nothing in any list of problems.
      missing.push({ name: want.name, image: want.image, status: 'missing', error: undefined });
      continue;
    }
    (isUp(state) ? running : failed).push({
      name: state.name,
      ...(state.containerId && { containerId: state.containerId }),
      image: state.image,
      status: state.status,
      error: state.error ?? (state.health === 'unhealthy' || state.health === 'starting' ? `container health probe is ${state.health}` : undefined),
    });
  }

  // Services provisioned outside the declared set — omnitron's own Postgres
  // is one — count against readiness when they are down. They were left out
  // of this decision entirely, and a master with no control-plane database
  // is not a healthy master.
  for (const [name, state] of Object.entries(services)) {
    if (seen.has(name)) continue;
    (isUp(state) ? running : failed).push({
      name: state.name ?? name,
      ...(state.containerId && { containerId: state.containerId }),
      image: state.image,
      status: state.status,
      error: state.error ?? (state.health === 'unhealthy' || state.health === 'starting' ? `container health probe is ${state.health}` : undefined),
    });
  }

  const empty = desired.length === 0 && Object.keys(services).length === 0;

  return {
    ready: !empty && failed.length === 0 && missing.length === 0,
    empty,
    running,
    failed,
    missing,
  };
}

/** One line saying what happened, for a log that has to be readable alone. */
export function describeProvisioning(outcome: ProvisioningOutcome): string {
  if (outcome.empty) return 'Infrastructure: nothing is declared, so nothing was provisioned';
  if (outcome.ready) return `Infrastructure provisioned and healthy (${outcome.running.length} services)`;

  const parts: string[] = [];
  if (outcome.missing.length > 0) parts.push(`${outcome.missing.length} missing (${outcome.missing.map((s) => s.name).join(', ')})`);
  if (outcome.failed.length > 0) parts.push(`${outcome.failed.length} not ready (${outcome.failed.map((s) => s.name).join(', ')})`);
  return `Infrastructure is NOT ready — ${parts.join('; ')}`;
}

/** What the node did about services that are not containers (`reconcileHostServices`). */
export interface HostServicesOutcome {
  settled: readonly string[];
  /** Successful job submissions whose native running state has not been observed. */
  awaitingObservation?: readonly string[];
  /** Refused by the plan, or failed while it was carried out. */
  failed: ReadonlyArray<{ name: string; status: string; error: string | null }>;
}

/**
 * The node's verdict on everything it was asked to bring up.
 *
 * Readiness counted the containers and the host services' REFUSALS, and not a
 * host service that failed while its plan was carried out. Measured on the
 * test node, 2026-09-23: bitcoind's start failed — `could not start bitcoind: `
 * — and the node answered `ready: true` with «Infrastructure provisioned and
 * healthy (5 services)», the failure sitting in `failed` beside it; the master
 * logged that sentence and the deployment reported `6/6 apps online`.
 */
export function provisioningVerdict(
  outcome: ProvisioningOutcome,
  hosted: HostServicesOutcome,
): { ready: boolean; detail: string } {
  if (hosted.failed.length === 0) {
    if (hosted.awaitingObservation?.length) {
      const containers = outcome.ready || outcome.empty ? '' : describeProvisioning(outcome) + '; ';
      return { ready: false, detail: containers + 'Awaiting host service start (' + hosted.awaitingObservation.join(', ') + ')' };
    }
    if (outcome.empty && hosted.settled.length) {
      return { ready: true, detail: `Host services ready (${hosted.settled.join(', ')})` };
    }
    return { ready: outcome.ready, detail: describeProvisioning(outcome) };
  }
  const notUp = hosted.failed.map((f) => `${f.name} ${f.status}: ${f.error?.replace(/:\s*$/, '').trim() || 'no reason given'}`);
  const containers = outcome.ready || outcome.empty ? '' : `${describeProvisioning(outcome)}; `;
  return { ready: false, detail: `${containers}host services NOT up — ${notUp.join('; ')}` };
}

