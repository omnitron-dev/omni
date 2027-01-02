/**
 * Container Runtime — Docker operations via @xec-sh/core DockerAdapter
 *
 * Uses xec's DockerAdapter for all container lifecycle management.
 * The adapter uses child_process.spawn with array-based arguments (no shell),
 * which correctly handles arguments with spaces (e.g., health check commands).
 *
 * All Omnitron-managed containers are labeled with `omnitron.managed=true`.
 */

import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { readFile } from 'node:fs/promises';
import { MINIO_IMAGE, MINIO_RECIPE_SHA256 } from './presets/minio.js';
import type { ContainerVolumeReading } from '../shared/dto/storage.js';
import { LONG_REQUEST_TIMEOUT } from '../shared/dto/services.js';
import { CONFIG_ROOT_PREFIX } from './shipped-config.js';
import { nativeHealthCheck, type NativeProbeSchedule } from './health-recovery.js';
import { stopGrace } from './container-lifecycle.js';
import { mountSourceMatches, ownedContainerId } from './owned-container.js';
import { assertOrdinaryNetwork, internalLabels, internalProcessPin, observedInternalOwner, probeInternalPort, readInternalBridge,
  validateInternalNetwork, verifyInternalEndpoint, verifyInternalProcess, type InternalBridge, type InternalProcessPin } from './internal-network.js';
import { prepareInternalVolumes, verifyInternalVolumes } from './internal-volumes.js';
import { HostIngressService } from './host-ingress.service.js';
import type { CredentialVolumeState } from './service-credentials.js';
import { DEFAULT_PORT_BIND_HOST } from './types.js';
import type { ContainerState, ContainerStatus, ContainerSpecHashMigration, ReconcileAction, ResolvedContainer } from './types.js';

type NativeResources = NonNullable<ContainerState['resources']>;

// Docker RAMInBytes units are binary, case insensitive, with optional b/ib.
// Normalize once so argv, desired identity and native inspection agree.
function memoryBytes(value: unknown, field: string): number {
  if (typeof value !== 'string') throw new Error(`${field} must be a Docker memory size`);
  const match = /^(\d+(?:\.\d*)?|\.\d+) ?(b|[kmgtp](?:i?b)?)?$/i.exec(value);
  if (!match) throw new Error(`${field} must be a non-negative Docker memory size`);
  const unit = match[2]?.[0]?.toLowerCase();
  const power = unit && unit !== 'b' ? 'kmgtp'.indexOf(unit) + 1 : 0;
  const bytes = Math.trunc(Number(match[1]) * (power > 0 ? 1024 ** power : 1));
  if (!Number.isSafeInteger(bytes) || bytes < 0) throw new Error(`${field} exceeds exact byte representation`);
  return bytes;
}

/** Pure validation: called before network, volume, image or container mutations. */
export function containerResources(config: Pick<ResolvedContainer, 'resources' | 'shmSize'>): Partial<NativeResources> {
  const limits = config.resources;
  if (limits !== undefined && (limits === null || typeof limits !== 'object' || Array.isArray(limits)))
    throw new Error('resources must be an object');
  const out: Partial<NativeResources> = {};
  if (limits?.memory !== undefined) out.memoryBytes = memoryBytes(limits.memory, 'resources.memory');
  if (limits?.memoryReservation !== undefined) out.memoryReservationBytes = memoryBytes(limits.memoryReservation, 'resources.memoryReservation');
  if (limits?.cpus !== undefined) {
    if (typeof limits.cpus !== 'number' || !Number.isFinite(limits.cpus) || limits.cpus < 0)
      throw new Error('resources.cpus must be finite and non-negative');
    // Docker parses the decimal spelling as an exact rational, not float * 1e9.
    const [coefficient, exponent = '0'] = String(limits.cpus).toLowerCase().split('e');
    const [whole, fraction = ''] = coefficient!.split('.');
    const digits = BigInt(whole! + fraction), scale = 9 + Number(exponent) - fraction.length;
    const divisor = scale < 0 ? 10n ** BigInt(-scale) : 1n;
    const nano = scale < 0 ? digits / divisor : digits * 10n ** BigInt(scale);
    if (digits % divisor !== 0n || nano > BigInt(Number.MAX_SAFE_INTEGER))
      throw new Error('resources.cpus must be exactly representable in nano CPUs');
    out.nanoCpus = Number(nano);
  }
  // Validate both declarations, preserving the existing top-level override.
  const nested = limits?.shmSize === undefined ? undefined : memoryBytes(limits.shmSize, 'resources.shmSize');
  const shm = config.shmSize === undefined ? nested : memoryBytes(config.shmSize, 'shmSize');
  if (shm !== undefined) {
    out.shmBytes = shm;
  }
  for (const value of [out.memoryBytes, out.memoryReservationBytes]) {
    if (value !== undefined && value > 0 && value < 6 * 1024 ** 2) throw new Error('Positive memory limits require at least 6 MiB');
  }
  if (out.memoryBytes && out.memoryReservationBytes !== undefined && out.memoryReservationBytes > out.memoryBytes)
    throw new Error('resources.memoryReservation cannot exceed resources.memory');
  return out;
}

function resourceArgs(resources: Partial<NativeResources>): string[] {
  const args: string[] = [];
  if (resources.memoryBytes !== undefined) args.push('--memory', String(resources.memoryBytes));
  if (resources.memoryReservationBytes !== undefined) args.push('--memory-reservation', String(resources.memoryReservationBytes));
  if (resources.nanoCpus !== undefined) {
    const nano = BigInt(resources.nanoCpus);
    args.push('--cpus', `${nano / 1_000_000_000n}.${String(nano % 1_000_000_000n).padStart(9, '0')}`);
  }
  if (resources.shmBytes !== undefined) args.push('--shm-size', String(resources.shmBytes));
  return args;
}

function observedResources(info: { HostConfig?: Record<string, unknown> }): NativeResources | undefined {
  const h = info.HostConfig;
  if (!h || ![h['Memory'], h['MemoryReservation'], h['NanoCpus'], h['ShmSize'], h['CpuPeriod']].every(n => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0) ||
      typeof h['CpuQuota'] !== 'number' || !Number.isSafeInteger(h['CpuQuota'])) return undefined;
  return { memoryBytes: h['Memory'] as number, memoryReservationBytes: h['MemoryReservation'] as number,
    nanoCpus: h['NanoCpus'] as number, shmBytes: h['ShmSize'] as number, cpuQuota: h['CpuQuota'], cpuPeriod: h['CpuPeriod'] as number };
}

/** Labels record intent; Docker HostConfig records the actual enforced limits. */
export function containerResourcesMatch(config: Pick<ResolvedContainer, 'resources' | 'shmSize'>, actual: ContainerState): boolean {
  return Object.entries(containerResources(config)).every(([key, value]) => {
    // Zero shm asks Docker for its daemon-configurable default, not a zero-byte mount.
    if (key === 'shmBytes' && value === 0) return actual.resources !== undefined;
    if (key === 'nanoCpus' && (actual.resources?.cpuQuota === undefined || actual.resources.cpuQuota > 0)) return false;
    return actual.resources?.[key as keyof NativeResources] === value;
  });
}

/** Label carrying the desired-spec fingerprint, used for config-drift detection. */
export const SPEC_HASH_LABEL = 'omnitron.spec-hash';
export const SPEC_HASH_SCHEMA_LABEL = 'omnitron.spec-hash-schema';

/**
 * Stable fingerprint of a container's *desired* spec. Covers the fields that a
 * config edit can change and that require a recreate to apply (image, env,
 * ports, volumes, command/entrypoint, extraHosts). Deliberately EXCLUDES
 * labels — the spec-hash label is derived from this, and docker-compose adds
 * label noise — so the hash is stable across recreations of an unchanged spec.
 *
 * Stamped as a label at create time and compared on reconcile so that an env
 * change (e.g. the Tor hidden-service target) triggers a recreate instead of
 * being silently ignored because the image is unchanged.
 */
export function containerSpecHash(config: ResolvedContainer): string {
  return specificationHash(config, 2);
}

/** Read-only comparison with a historical creation receipt. New containers always use the current schema. */
export function legacyContainerSpecHash(config: ResolvedContainer): string {
  return specificationHash(config, 1);
}

/** Schema 1 omitted enforced resources. */
function specificationHash(config: ResolvedContainer, schema: 1 | 2): string {
  validateInternalNetwork(config);
  const resources = containerResources(config);
  const sortedEnv = Object.keys(config.environment)
    .sort()
    .map((k) => [k, config.environment[k]]);
  const normalized = JSON.stringify({
    image: config.image,
    env: sortedEnv,
    // `bindHost` is part of what a port IS. Without it, changing a container
    // from every-interface to loopback leaves the hash identical and the
    // container published exactly as before.
    ports: [...config.ports]
      .map((p) => ({ h: p.host, c: p.container, b: p.bindHost ?? null }))
      .sort((a, b) => a.h - b.h || a.c - b.c),
    volumes: [...config.volumes]
      .map((v) => ({ s: v.source, t: v.target, ro: !!v.readonly }))
      .sort((a, b) => (a.t < b.t ? -1 : a.t > b.t ? 1 : 0)),
    command: config.command ?? null,
    entrypoint: config.entrypoint ?? null,
    extraHosts: [...(config.extraHosts ?? [])].sort(),
    // A health check is baked into the container at creation: docker reads
    // `HEALTHCHECK` once and never again. Leaving it out of the hash means a
    // corrected check never reaches anything already running — the fix lands
    // in the code, the reconciler sees no difference, and the container goes
    // on answering the old question forever.
    //
    // Measured: the gateway's probe was corrected from `curl` (absent from
    // its image) to one that also tries wget, the node was reprovisioned,
    // and the container kept the curl-only check and kept reporting
    // unhealthy.
    healthCheck: config.healthCheck ?? null,
    // The network a container is on is not a detail of how it runs but of
    // what it can reach. A service moved between networks and not recreated
    // is on the old one, and its name resolves for nobody.
    network: config.network ?? null,
    ...(config.internalNetwork !== undefined && { internalNetwork: config.internalNetwork }),
    ...(config.internalProbeNetrc && { internalProbeNetrc: true }),
    restart: config.restart,
    ...(config.stopTimeoutSeconds !== undefined && { stopTimeoutSeconds: stopGrace(config.stopTimeoutSeconds) }),
    ...(schema === 2 && Object.keys(resources).length ? { resources } : {}),
    // What the mounted config files SAY, which the volume paths above cannot:
    // an nginx.conf rewritten in place has the same path. Only when present,
    // so a container with no config files keeps the hash it was created
    // with and an upgrade of omnitron recreates nothing on its account.
    ...(config.configDigest ? { configDigest: config.configDigest } : {}),
  });
  return createHash('sha1').update(normalized).digest('hex').slice(0, 16);
}

/** Revalidate a recorded migration against the current desired spec and native observation. */
export function containerSpecHashMatches(config: ResolvedContainer, actual: ContainerState,
  migration?: ContainerSpecHashMigration): boolean {
  if (config.internalNetwork !== actual.internalNetwork?.group) return false;
  const schema = actual.labels?.[SPEC_HASH_SCHEMA_LABEL];
  if (schema !== undefined && schema !== '1' && schema !== '2') return false;
  const current = containerSpecHash(config);
  if (actual.specHash === current && schema !== '1') return true;
  return Boolean(migration && migration.fromSchema === 1 && migration.toSchema === 2 && schema !== '2' &&
    migration.containerId === actual.containerId && /^[a-f0-9]{64}$/.test(migration.containerId) &&
    migration.fromHash === actual.specHash && migration.fromHash === legacyContainerSpecHash(config) &&
    migration.toHash === current && containerResourcesMatch(config, actual) &&
    Object.entries(config.labels).every(([key, value]) => actual.labels?.[key] === value));
}

/** A legacy spec binds the static settings and omits the native resource limits. */
export function hasLegacyContainerSpec(config: ResolvedContainer, actual: ContainerState): boolean {
  if (config.internalNetwork !== undefined || actual.internalNetwork) return false;
  const schema = actual.labels?.[SPEC_HASH_SCHEMA_LABEL];
  return (schema === undefined || schema === '1') && actual.specHash === legacyContainerSpecHash(config) &&
    Boolean(actual.containerId && /^[a-f0-9]{64}$/.test(actual.containerId)) &&
    Object.entries(config.labels).every(([key, value]) => actual.labels?.[key] === value);
}

/** One decision for inspection, startup and repair. Callers check native ownership before any effect. */
export function planContainerAction(desired: ResolvedContainer, actual: ContainerState | null,
  migration?: ContainerSpecHashMigration): ReconcileAction {
  containerResources(desired);
  validateInternalNetwork(desired);
  const service = desired.name;
  const recreate = (reason: string): ReconcileAction => ({ type: 'recreate', service, config: desired, reason });
  if (!actual) return { type: 'create', service, config: desired };
  if (desired.internalNetwork !== actual.internalNetwork?.group)
    throw Error('Review a full stop before changing the internal network allocation');
  if (!containerResourcesMatch(desired, actual)) return recreate('resource limits differ from Docker inspection');
  if (desired.stopTimeoutSeconds !== undefined && actual.stopTimeoutSeconds !== stopGrace(desired.stopTimeoutSeconds))
    return recreate('stop timeout differs from Docker inspection');
  const running = actual.status === 'running';
  if (!running && actual.status !== 'created' && actual.status !== 'exited') return recreate('status: ' + actual.status);
  if (running && actual.networkAttached === false) return recreate('network-detached (running but on no network)');
  if (actual.image !== desired.image)
    return recreate(`image changed${running ? '' : ' while stopped'}: ${actual.image} → ${desired.image}`);
  if (!actual.specHash) return recreate('native specification receipt is missing');
  if (!containerSpecHashMatches(desired, actual, migration))
    return recreate(`config drift${running ? '' : ' while ' + actual.status} (spec ${actual.specHash} → ${containerSpecHash(desired)})`);
  return running ? { type: 'noop', service } : { type: 'start', service, containerId: actual.containerId ?? service };
}

/** Bind the migrated observation to the exact container recorded by its owner. */
export function migrateContainerSpecHash(config: ResolvedContainer, actual: ContainerState,
  previous: ContainerState | undefined): ContainerSpecHashMigration | undefined {
  if (containerSpecHashMatches(config, actual)) return undefined;
  if (containerSpecHashMatches(config, actual, previous?.specHashMigration)) return previous?.specHashMigration;
  const id = actual.containerId, prior = previous?.containerId;
  if (!id || !/^[a-f0-9]{64}$/.test(id) || !prior || !actual.specHash ||
      (prior.length === 12 ? !id.startsWith(prior) : prior !== id) || previous?.specHash !== actual.specHash ||
      !hasLegacyContainerSpec(config, actual) || !containerResourcesMatch(config, actual)) return undefined;
  return { fromSchema: 1, toSchema: 2, fromHash: actual.specHash, toHash: containerSpecHash(config), containerId: id };
}

// =============================================================================
// Singleton DockerAdapter (lazy-loaded, self-healing)
// =============================================================================

let _adapter: any = null;

async function getAdapter(): Promise<any> {
  if (_adapter) return _adapter;
  const { DockerAdapter } = await import('@xec-sh/core');
  _adapter = new DockerAdapter();
  return _adapter;
}

/**
 * Patterns that mean "the docker daemon connection is gone" rather than
 * "this specific operation failed". When we see one, we invalidate the
 * cached adapter so the next call gets a fresh instance — without this,
 * a docker-daemon restart would leave us forever trying to talk to a
 * dead socket.
 */
const ADAPTER_DEAD_PATTERNS =
  /(?:cannot connect to the docker daemon|docker daemon is not running|connect ENOENT|connect ECONNREFUSED.*docker|EOF$|connection reset)/i;

function isAdapterDeadError(err: unknown): boolean {
  if (!err) return false;
  const msg = err instanceof Error ? err.message : String(err);
  return ADAPTER_DEAD_PATTERNS.test(msg);
}

/**
 * Run `op` against the docker adapter. If it fails with an error that
 * indicates the daemon connection is dead, invalidate the cached adapter
 * and retry exactly once with a fresh one — recovering automatically
 * from docker daemon restarts.
 */
async function withAdapter<T>(op: (adapter: any) => Promise<T>): Promise<T> {
  const adapter = await getAdapter();
  try {
    return await op(adapter);
  } catch (err) {
    if (!isAdapterDeadError(err)) throw err;
    _adapter = null;
    const fresh = await getAdapter();
    return await op(fresh);
  }
}

// =============================================================================
// Public API
// =============================================================================

/**
 * How many containers this host's Docker holds, by state — every container,
 * not only omnitron's.
 *
 * One `docker ps`, the CLI the rest of this file speaks, with a timeout that
 * ends it. The system snapshot asked Docker through systeminformation's
 * socket client instead, which sends `GET /info HTTP/1.0` and waits for the
 * connection to close; OrbStack answers `HTTP/1.1 200` and keeps it open, so
 * every question hung until the library's own timeout — measured 2026-09-23:
 * no answer in 20 s where `curl` on the same socket took 0.055 s — and left
 * its socket open behind it.
 */
export async function countContainersByState(
  timeoutMs = 10_000
): Promise<{ running: number; paused: number; stopped: number }> {
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const { stdout } = await promisify(execFile)('docker', ['ps', '-a', '--format', '{{.State}}'], {
    encoding: 'utf-8',
    timeout: timeoutMs,
  });
  const counts = { running: 0, paused: 0, stopped: 0 };
  for (const state of String(stdout)
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)) {
    if (state === 'running') counts.running++;
    else if (state === 'paused') counts.paused++;
    else counts.stopped++;
  }
  return counts;
}

/**
 * Check if Docker daemon is available.
 */
export async function isDockerAvailable(): Promise<boolean> {
  try {
    return await withAdapter((adapter) => adapter.isAvailable());
  } catch {
    return false;
  }
}

type InventoryMode = 'observe' | 'teardown';
type ContainerIdentity = { id: string; name: string };
/** Read ownership without locking each container for a full native inspection. */
async function managedContainerInventory(expected?: ReadonlySet<string>, scope?: { project: string; stack: string },
  signal?: AbortSignal, all?: ContainerIdentity[]): Promise<ContainerIdentity[]> {
  const format = '{"id":{{json .ID}},"name":{{json .Names}},"managed":{{json (.Label "omnitron.managed")}},"project":{{json (.Label "omnitron.project")}},"stack":{{json (.Label "omnitron.stack")}}}';
  const args = ['ps', '-a', '--no-trunc', '--format', format];
  // An expected name can be occupied by an unmanaged container. Include it in the ownership check.
  if (!expected?.size && !all) {
    args.push('--filter', 'label=omnitron.managed=true');
    if (scope) args.push('--filter', 'label=omnitron.project=' + scope.project, '--filter', 'label=omnitron.stack=' + scope.stack);
  }
  const { stdout } = await executeDocker(args, { maxBuffer: 32 * 1024 * 1024, ...(signal && { signal }) });
  signal?.throwIfAborted();
  const entries: ContainerIdentity[] = [];
  for (const line of stdout.trim().split('\n').filter(Boolean)) {
    const entry = JSON.parse(line);
    if (typeof entry?.name !== 'string' || !entry.name || typeof entry.id !== 'string' || !/^[a-f0-9]{64}$/.test(entry.id))
      throw Error('Container inventory has no immutable identity');
    const identity = { id: entry.id, name: entry.name };
    all?.push(identity);
    if (entry.managed !== 'true') {
      if (expected?.has(entry.name)) throw Error('A declared container name is occupied by an unmanaged container');
    } else if (scope && (entry.project !== scope.project || entry.stack !== scope.stack)) {
      if (expected?.has(entry.name)) throw Error(`Container '${entry.name}' belongs to another allocation`);
    } else {
      entries.push(identity);
    }
  }
  return entries;
}

/**
 * List all Omnitron-managed containers.
 *
 * `[]` when Docker cannot be asked, which is right for a listing and wrong for
 * a health check: «nothing is running» and «Docker did not answer» are
 * different states. `orThrow` keeps them apart.
 */
export async function listManagedContainers(options: { orThrow?: boolean; checkNames?: ReadonlySet<string>; consoleEvidence?: boolean;
  scope?: { project: string; stack: string }; signal?: AbortSignal } = {}): Promise<ContainerState[]> {
  try {
    const ownership = await managedContainerInventory(options.checkNames, options.scope, options.signal);
    if (!ownership.length) return [];
    const inspected = await inspectContainers(ownership.map(container => container.id), options.orThrow, options.signal);
    options.signal?.throwIfAborted();
    if (options.orThrow) {
      const names = new Map(inspected.map(container => [container.Id, container.Name]));
      if (ownership.some(container => names.get(container.id) !== '/' + container.name))
        throw Error('Container inventory changed during native inspection');
    }

    const managed: ContainerState[] = [];
    for (const info of inspected) {
      if (info?.Config?.Labels?.['omnitron.managed'] !== 'true') {
        if (options.checkNames?.has((info?.Name ?? '').replace(/^\//, ''))) throw new Error('A declared container name is occupied by an unmanaged container');
        continue;
      }
      if (options.scope && (info.Config.Labels['omnitron.project'] !== options.scope.project ||
          info.Config.Labels['omnitron.stack'] !== options.scope.stack)) {
        if (options.orThrow) throw Error('Container scope changed during native inspection');
        continue;
      }
      const failure = describeContainerFailure(info.State);
      const consoleEvidence = options.consoleEvidence && info.Config.Labels['omnitron.service'] === 'omnitron-nginx';
      managed.push({
        name: (info.Name ?? '').replace(/^\//, ''),
        image: info.Config?.Image ?? '',
        status: mapInspectStatus(info.State?.Status),
        containerId: info.Id,
        specHash: info.Config?.Labels?.[SPEC_HASH_LABEL],
        labels: info.Config?.Labels,
        health: mapInspectHealth(info.State?.Health?.Status, info.State?.Status),
        ...observedProbe(info),
        startedAt: info.State?.StartedAt,
        ...(consoleEvidence && info.Mounts && { mounts: nativeMounts(info.Mounts) }),
        ...(consoleEvidence && info.State?.Status === 'exited' && {
          exit: { finishedAt: info.State.FinishedAt, code: info.State.ExitCode,
            oomKilled: info.State.OOMKilled !== false, engineError: info.State.Error !== '' },
        }),
        ports: publishedPorts(info),
        resources: observedResources(info),
        ...(info.Config?.StopTimeout != null && { stopTimeoutSeconds: info.Config.StopTimeout }),
        service: info.Config?.Labels?.['omnitron.service'],
        project: info.Config?.Labels?.['omnitron.project'],
        stack: info.Config?.Labels?.['omnitron.stack'],
        app: info.Config?.Labels?.['omnitron.app'],
        ...(failure && { error: failure }),
      });
    }

    return managed;
  } catch (err) {
    if (options.orThrow || options.signal?.aborted) throw err;
    return [];
  }
}

/** Native IDs are the authority for destructive operations. Never follow a reused name. */
export async function inspectStackContainerOwnership(scope: { project: string; stack: string }, names: readonly string[] = [],
  ingress = new HostIngressService(), mode: InventoryMode = 'observe') {
  const expected = new Set(names);
  // Only the original, unpublished owner needs an unfiltered listing. Read it
  // under the publication lock and reuse the same snapshot for removal targets.
  let scoped: ContainerIdentity[] | undefined;
  const readTeardownInventory = async () => {
    const all: ContainerIdentity[] = [];
    scoped = await managedContainerInventory(expected, scope, undefined, all);
    return all;
  };
  const retained = await ingress.retainedOrigin(scope, mode === 'teardown' ? readTeardownInventory : undefined);
  const inventory = (scoped ?? await managedContainerInventory(expected, scope)).sort((a, b) => a.id.localeCompare(b.id));
  if (!retained) return { containers: inventory };
  if (!inventory.some(item => item.id === retained.id && item.name === retained.name) ||
      (expected.has(retained.name) && !(mode === 'teardown' && retained.unpublished)))
    throw new Error('Retained host ingress listener conflicts with the native stack inventory');
  return { containers: inventory.filter(item => item.id !== retained.id), retained };
}

export async function inspectStackContainers(scope: { project: string; stack: string }, names: readonly string[] = [], mode: InventoryMode = 'observe') {
  return (await inspectStackContainerOwnership(scope, names, undefined, mode)).containers;
}

/**
 * Published ports, as `"80/tcp" -> 9800`.
 *
 * `ContainerState.ports` was declared, documented as a name→port map, and
 * assigned by nothing — so the console's Ports column showed `--` for every
 * container on a host where all twelve publish ports. The data was already in
 * hand: `docker inspect` returns it, and this reads it out of the response
 * both call sites already have.
 *
 * The keys are container ports rather than the logical names a service config
 * uses (`main`, `rpc`), because that is what Docker knows. A container that
 * exposes a port without publishing it has a null binding and is left out —
 * it is not reachable from the host, so listing it would overstate what is
 * available.
 */
function publishedPorts(info: {
  NetworkSettings?: { Ports?: Record<string, Array<{ HostPort?: string }> | null> };
}): Record<string, number> | undefined {
  const raw = info.NetworkSettings?.Ports;
  if (!raw) return undefined;

  const out: Record<string, number> = {};
  for (const [containerPort, bindings] of Object.entries(raw)) {
    // Docker lists both the IPv4 and IPv6 binding for the same publish; they
    // carry the same host port, so the first usable one is the answer.
    const hostPort = bindings?.find((b) => b?.HostPort)?.HostPort;
    if (!hostPort) continue;
    const port = Number(hostPort);
    if (Number.isInteger(port) && port > 0) out[containerPort] = port;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * Inspect many containers in one call.
 *
 * `docker inspect` takes any number of names and returns a JSON array. Names
 * that no longer exist are reported on stderr and simply absent from the
 * array — which is the behaviour wanted here, since a container can be
 * removed between listing and inspecting.
 */
async function inspectContainers(names: string[], strict = false, signal?: AbortSignal): Promise<any[]> {
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const execFileAsync = promisify(execFile);

  try {
    signal?.throwIfAborted();
    const { stdout } = await execFileAsync('docker', ['inspect', ...names], {
      ...(signal && { signal }),
      timeout: 15_000,
      maxBuffer: 32 * 1024 * 1024,
    });
    const parsed = JSON.parse(stdout || '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch (err) {
    if (strict || signal?.aborted) throw err;
    // A non-zero exit means SOME name was unknown; docker still prints the
    // ones it found, so the output is worth parsing rather than discarding.
    const stdout = (err as { stdout?: string }).stdout;
    if (!stdout) return [];
    try {
      const parsed = JSON.parse(stdout);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
}

type NativePortBindings = Record<string, Array<{ HostPort?: string; HostIp?: string }> | null>;

// Argument inspection is private to the trusted internal group reader. Never request
// environments or health-check output, and never return the unprojected container.
type ProcessProof = false | 'process' | 'process-and-probe';
const creationInspectFormat = (mounts: boolean, processProof: ProcessProof) => `[{
  "Id":{{json .Id}},"Name":{{json .Name}},"Image":{{json .Image}},
  ${processProof ? '"Path":{{json .Path}},"Args":{{json .Args}},"ExecIDs":{{json .ExecIDs}},' : ''}
  "Config":{"Image":{{json .Config.Image}},"Labels":{{json .Config.Labels}},
    ${processProof ? '"Cmd":{{json (index .Config "Cmd")}},"Entrypoint":{{json (index .Config "Entrypoint")}},"User":{{json .Config.User}},"WorkingDir":{{json .Config.WorkingDir}},' : ''}
    ${processProof === 'process-and-probe' ? '{{with (index .Config "Healthcheck")}}"Healthcheck":{"Test":{{json (index . "Test")}}},{{end}}' : ''}
    "StopTimeout":{{json (index .Config "StopTimeout")}}},
  ${mounts ? '"Mounts":[{{range $i, $m := .Mounts}}{{if $i}},{{end}}{"Type":{{json $m.Type}},{{if eq $m.Type "volume"}}"Name":{{json $m.Name}},{{end}}"Source":{{json $m.Source}},"Destination":{{json $m.Destination}},"RW":{{json $m.RW}}}{{end}}],' : ''}
  "State":{"Status":{{json .State.Status}},"StartedAt":{{json .State.StartedAt}}{{with (index .State "Health")}},"Health":{"Status":{{json .Status}}}{{end}}},
  "HostConfig":{"PortBindings":{{json .HostConfig.PortBindings}},"NetworkMode":{{json .HostConfig.NetworkMode}},
    ${processProof ? ['RestartPolicy', 'Privileged', 'PublishAllPorts', 'CapAdd', 'Devices', 'DeviceRequests', 'ExtraHosts', 'VolumesFrom',
      'PidMode', 'UTSMode', 'IpcMode', 'UsernsMode', 'SecurityOpt'].map(key => `"${key}":{{json (index .HostConfig "${key}")}},`).join('') : ''}
    "Memory":{{json .HostConfig.Memory}},"MemoryReservation":{{json .HostConfig.MemoryReservation}},
    "NanoCpus":{{json .HostConfig.NanoCpus}},"ShmSize":{{json .HostConfig.ShmSize}},
    "CpuPeriod":{{json .HostConfig.CpuPeriod}},"CpuQuota":{{json .HostConfig.CpuQuota}}},
  "NetworkSettings":{"Ports":{{json .NetworkSettings.Ports}},"Networks":{{json .NetworkSettings.Networks}}}
}]`;

interface NativeContainerObservation {
  Id?: string;
  Image?: string;
  Name?: string;
  Path?: string;
  Args?: unknown;
  ExecIDs?: unknown;
  Config?: { Image?: string; Labels?: Record<string, string>; StopTimeout?: number | null; Healthcheck?: NativeProbeSchedule;
    Cmd?: unknown; Entrypoint?: unknown; User?: string; WorkingDir?: string };
  State?: { Status?: string; StartedAt?: string; ExitCode?: number; Error?: string; OOMKilled?: boolean;
    Health?: { Status?: string; Log?: unknown[] } };
  HostConfig?: Record<string, unknown> & { PortBindings?: NativePortBindings };
  NetworkSettings?: { Networks?: Record<string, unknown>; Ports?: NativePortBindings };
  Mounts?: Array<{ Source: string; Destination: string; Type?: string; Name?: string; RW?: boolean }>;
}

// An image can supply its own check even when the local service definition omits it.
function observedProbe(info: NativeContainerObservation) {
  const schedule = info.Config?.Healthcheck;
  const test = schedule?.Test;
  return {
    healthCheck: nativeHealthCheck(info.State?.Health, schedule),
    ...(Array.isArray(test) && test.length > 0 && test[0] !== 'NONE' && { healthCheckDeclared: true }),
  };
}

function nativeMounts(mounts: NonNullable<NativeContainerObservation['Mounts']>) {
  return mounts.map(mount => ({
    source: mount.Source,
    target: mount.Destination,
    ...(typeof mount.RW === 'boolean' && { readOnly: !mount.RW }),
    ...(mount.Type && { type: mount.Type }), ...(mount.Name && { name: mount.Name }),
  }));
}

/** Project the same native observation for one container and for a complete inventory. */
export function containerObservation(info: NativeContainerObservation, name: string, fullId: boolean): ContainerState {
  // Network attachment: an OrbStack/dockerd restart can leave a container
  // 'running' but detached from every network (empty Networks) with its
  // published ports gone — reachable by nothing. Surface it so callers can
  // recreate instead of trusting the 'running' status.
  const networkAttached = Object.keys(info.NetworkSettings?.Networks ?? {}).length > 0;
  const failure = describeContainerFailure(info.State);
  const bindings = info.NetworkSettings?.Ports;
  return {
    name: (info.Name ?? name).replace(/^\//, ''),
    image: info.Config?.Image ?? '',
    status: mapInspectStatus(info.State?.Status),
    containerId: fullId ? info.Id : info.Id?.slice(0, 12),
    health: mapInspectHealth(info.State?.Health?.Status, info.State?.Status),
    ...observedProbe(info),
    startedAt: info.State?.StartedAt,
    ports: publishedPorts(info),
    ...(fullId && bindings && { portBindings: Object.fromEntries(Object.entries(bindings).map(([key, values]) =>
      [key, (values ?? []).flatMap(({ HostIp, HostPort }) => {
        const port = Number(HostPort);
        return HostIp && Number.isInteger(port) && port > 0 && port <= 65535 ? [{ address: HostIp, port }] : [];
      })])) }),
    resources: observedResources(info),
    ...(info.Config?.StopTimeout != null && { stopTimeoutSeconds: info.Config.StopTimeout }),
    specHash: info.Config?.Labels?.[SPEC_HASH_LABEL],
    labels: info.Config?.Labels,
    ...(info.Mounts && { mounts: nativeMounts(info.Mounts) }),
    service: info.Config?.Labels?.['omnitron.service'],
    project: info.Config?.Labels?.['omnitron.project'],
    stack: info.Config?.Labels?.['omnitron.stack'],
    app: info.Config?.Labels?.['omnitron.app'],
    networkAttached,
    ...(failure && { error: failure }),
  };
}

/** Native inspection by name or immutable ID. Only a precise Docker absence reply establishes absence. */
async function inspectDockerContainer(ref: string, mounts: boolean, id?: string, timeout?: number, strictAbsence = false, host?: string,
  processProof: ProcessProof = false) {
  try {
    const args = ['container', 'inspect', '--format', creationInspectFormat(mounts, processProof), '--', ref];
    if (host) args.unshift('--host', host);
    const result = await executeDocker(args, {
      ...(timeout !== undefined && { timeout }), redactOutput: false,
    });
    let raw: NativeContainerObservation | undefined;
    try { [raw] = JSON.parse(result.stdout) as NativeContainerObservation[]; }
    catch { throw Error('Docker returned invalid container inspection data'); }
    if (!raw?.Id || !/^[a-f0-9]{64}$/.test(raw.Id) || id && raw.Id !== id)
      throw Error('Docker did not confirm the immutable container ID');
    return { ...raw, Id: raw.Id };
  } catch (error) {
    const stderr = (error as { stderr?: string })?.stderr;
    if (strictAbsence) {
      const stdout = (error as { stdout?: unknown })?.stdout;
      if (stdout !== undefined && (typeof stdout !== 'string' || !['', '[]'].includes(stdout.trim()))) throw error;
    }
    if (definiteDockerFailure(error) && /^(?:Error(?: response from daemon)?:\s*)?no such (?:object|container):\s*(.+)$/i.exec(stderr!.trim())?.[1] === ref)
      return null;
    throw error;
  }
}

/** Drop the original Docker error as well as its cause: either may include the command output. */
async function inspectInternalContainer(probe: boolean | undefined, ref: string, id?: string, timeout = 5000) {
  try { return await inspectDockerContainer(ref, true, id, timeout, false, undefined, probe ? 'process-and-probe' : 'process'); }
  catch { throw Error('Internal process inspection failed'); }
}

/** Only the owner receives Docker's raw test. The pin covers the exact mode,
 * loopback destination, request, watchdog and netrc path as one command. */
function internalProbeDigest(test: unknown): string {
  if (!Array.isArray(test) || test.length !== 2 || test[0] !== 'CMD-SHELL' ||
      typeof test[1] !== 'string' || !test[1].trim())
    throw Error('Missing or malformed internal health command');
  return createHash('sha256').update(JSON.stringify(test)).digest('hex');
}

function verifyInternalProbe(raw: NativeContainerObservation, digest: string, requireReady: boolean) {
  // The private file is mode 0600 and belongs to the rootless daemon account.
  const user = raw.Config?.User;
  if ((user !== '' && user !== '0' && user !== '0:0') ||
      internalProbeDigest(raw.Config?.Healthcheck?.Test) !== digest ||
      (requireReady && raw.State?.Health?.Status !== 'healthy'))
    throw Error('The internal health command, user or readiness could not be confirmed');
}

/** Existing containers can be started or restarted without a new Docker create.
 * Reopen the exact ID and verify its immutable process before either effect. */
export async function verifyInternalLaunch(config: ResolvedContainer, actual: ContainerState): Promise<void> {
  const owner = validateInternalNetwork(config);
  const id = ownedContainerId(config, actual);
  if (!owner || actual.internalNetwork?.group !== owner.group) throw Error('Missing internal group identity');
  const pin = internalProcessPin(config);
  const probe = config.internalProbeNetrc && internalProbeDigest(config.healthCheck?.test);
  const bridge = await readInternalBridge(internalDocker, owner);
  const raw = await inspectInternalContainer(config.internalProbeNetrc, id, id);
  if (!raw || raw.Name !== '/' + config.name || raw.State?.Status !== actual.status || raw.State?.StartedAt !== actual.startedAt ||
      !raw.Image || !/^sha256:[a-f0-9]{64}$/.test(raw.Image) || raw.Config?.Image !== config.image ||
      raw.Config.Labels?.[SPEC_HASH_SCHEMA_LABEL] !== '2' || raw.Config.Labels[SPEC_HASH_LABEL] !== containerSpecHash(config) ||
      actual.internalNetwork.id !== bridge.id) throw Error('The existing internal allocation changed before launch');
  verifyInternalEndpoint(bridge, raw, config);
  await verifyInternalProcess(internalDocker, pin, config.image, raw);
  if (probe) verifyInternalProbe(raw, probe, false);
}

export async function reviewedContainerState(ref: string, timeout?: number) {
  const byId = /^[a-f0-9]{64}$/.test(ref);
  const raw = await inspectDockerContainer(ref, true, byId ? ref : undefined, timeout);
  if (raw && !byId && raw.Name !== '/' + ref) throw Error('Docker did not confirm the reviewed container name');
  return raw ? verifiedObservation(raw, ref, true) : null;
}

export async function internalDocker(args: string[]) {
  return (await executeDocker(args, { timeout: 5000, redactOutput: false })).stdout;
}

async function verifiedObservation(raw: NativeContainerObservation, ref: string, fullId: boolean) {
  const state = containerObservation(raw, ref, fullId);
  const owner = observedInternalOwner(raw.Config?.Labels);
  if (owner) state.internalNetwork = verifyInternalEndpoint(await readInternalBridge(internalDocker, owner), raw);
  return state;
}

export interface InternalGroupObservation {
  group: string;
  networkId: string;
  containers: Array<{
    id: string; name: string; imageId: string; status: 'running'; startedAt: string;
    volumes: Array<{ name: string; target: string; readonly: boolean }>;
    ports: Array<{ host: number; container: number; bindHost: '127.0.0.1' }>;
  }>;
}

export interface InternalGroupPin extends Pick<ResolvedContainer, 'name' | 'image' | 'labels' | 'ports' | 'volumes' | 'resources' | 'shmSize'> {
  network: string;
  internalNetwork: string;
  internalProbeNetrc?: true;
  restart: 'no';
  hash: string;
  process: InternalProcessPin;
  probeDigest?: string;
}

const pinLabels = ['omnitron.managed', 'omnitron.project', 'omnitron.stack', 'omnitron.service', 'omnitron.app', 'omnitron.internal'];

/** Transfer only the allowlisted identity and the current sealed specification receipt to the execution owner. */
export function pinInternalGroup(configs: readonly ResolvedContainer[]): InternalGroupPin[] {
  const pins = configs.map((spec): InternalGroupPin => {
    const owner = validateInternalNetwork(spec);
    if (!owner) throw Error('Expected an internal service group');
    const { memory, memoryReservation, cpus, shmSize } = spec.resources ?? {};
    return {
      name: spec.name, image: spec.image, network: owner.name, internalNetwork: owner.group, restart: 'no',
      ...(spec.internalProbeNetrc && { internalProbeNetrc: true }),
      labels: Object.fromEntries(pinLabels.flatMap(key => spec.labels[key] === undefined ? [] : [[key, spec.labels[key]!]])),
      ports: spec.ports.map(({ host, container }) => ({ host, container, bindHost: '127.0.0.1' })),
      volumes: spec.volumes.map(({ source, target, readonly }) => ({ source, target, readonly: !!readonly })),
      ...(spec.resources && { resources: {
        ...(memory !== undefined && { memory }), ...(memoryReservation !== undefined && { memoryReservation }),
        ...(cpus !== undefined && { cpus }), ...(shmSize !== undefined && { shmSize }),
      } }),
      ...(spec.shmSize !== undefined && { shmSize: spec.shmSize }),
      hash: containerSpecHash(spec), process: internalProcessPin(spec),
      ...(spec.internalProbeNetrc && { probeDigest: internalProbeDigest(spec.healthCheck?.test) }),
    };
  });
  groupOwner(pins);
  return pins;
}

function groupOwner(specs: readonly InternalGroupPin[]) {
  const owner = specs.length && validateInternalNetwork(specs[0]!);
  if (!owner || specs.some(spec => validateInternalNetwork(spec)?.name !== owner.name ||
        (spec.internalProbeNetrc ? !/^[a-f0-9]{64}$/.test(spec.probeDigest ?? '') : spec.probeDigest !== undefined) ||
        !/^[a-f0-9]{16}$/.test(spec.hash) || Object.keys(spec.labels).some(label => !pinLabels.includes(label))) ||
      new Set(specs.map(spec => spec.name)).size !== specs.length)
    throw Error('An exact, nonempty internal group is required');
  return owner;
}

async function readGroup(expected: readonly InternalGroupPin[], bridge: InternalBridge): Promise<InternalGroupObservation> {
  const containers: InternalGroupObservation['containers'] = [];
  if (bridge.members.size !== expected.length) throw Error('Unexpected membership of the internal group');
  for (const config of expected) {
    const raw = await inspectInternalContainer(config.internalProbeNetrc, config.name);
    if (!raw || raw.State?.Status !== 'running' || !raw.Image || !/^sha256:[a-f0-9]{64}$/.test(raw.Image) ||
        !raw.State.StartedAt || !Number.isFinite(Date.parse(raw.State.StartedAt)))
      throw Error('Cannot verify the running internal group');
    const actual = containerObservation(raw, config.name, true);
    actual.internalNetwork = verifyInternalEndpoint(bridge, raw, config);
    const id = ownedContainerId(config, actual);
    if (actual.image !== config.image || actual.labels?.[SPEC_HASH_SCHEMA_LABEL] !== '2' ||
        actual.specHash !== config.hash || !containerResourcesMatch(config, actual) ||
        !actual.mounts || actual.mounts.length !== config.volumes.length ||
        config.volumes.some(v => !actual.mounts!.some(m => m.type === 'volume' && m.name === v.source &&
          m.target === v.target && m.readOnly === !!v.readonly)))
      throw Error('Internal container specification, image or volume identity differs');
    await verifyInternalProcess(internalDocker, config.process, config.image, raw);
    if (config.internalProbeNetrc) verifyInternalProbe(raw, config.probeDigest!, true);
    await verifyInternalVolumes(config, actual, 'running', undefined, internalDocker);
    containers.push({ id, name: config.name, imageId: raw.Image, status: 'running', startedAt: raw.State.StartedAt,
      volumes: config.volumes.map(v => ({ name: v.source, target: v.target, readonly: !!v.readonly })),
      ports: config.ports.map(p => ({ host: p.host, container: p.container, bindHost: '127.0.0.1' })) });
  }
  return { group: bridge.owner.group, networkId: bridge.id, containers };
}

/**
 * Local trusted read only. No config, labels, application credentials or RPC payloads leave this boundary.
 * A snapshot is evidence for these exact generations at observation time, not a lease. Recheck after
 * interruption and before acting. A Docker mutation, restart or change of issuer invalidates it.
 */
export async function inspectInternalGroup(expected: readonly ResolvedContainer[]): Promise<InternalGroupObservation> {
  return inspectPinnedInternalGroup(pinInternalGroup(expected));
}

/** Only for pins from the verified installed allocation, never from RPC caller input. */
export async function inspectPinnedInternalGroup(pins: readonly InternalGroupPin[]): Promise<InternalGroupObservation> {
  const specs = structuredClone(pins);
  const owner = groupOwner(specs);
  const read = async () => readGroup(specs, await readInternalBridge(internalDocker, owner));
  const before = await read();
  for (const c of before.containers) for (const port of c.ports) await probeInternalPort(port.host);
  const after = await read();
  if (!isDeepStrictEqual(before, after)) throw Error('Internal network observations changed during the loopback probes');
  return after;
}

const pgData = '/var/lib/postgresql/data';
const pgWal = pgData + '/pg_wal';
const journal = '/omnitron-journal';

const capacityTimeout = 2500;

/** Pin one endpoint per inventory, including a failed lookup. Unrelated containers need no Docker context. */
export function createContainerCapacityReader() {
  let selected: Promise<string> | undefined;
  const resolve = async () => (!process.env['DOCKER_CONTEXT'] && process.env['DOCKER_HOST']) ||
    (await executeDocker(['context', 'inspect', '--format', '{{(index .Endpoints "docker").Host}}'],
      { timeout: capacityTimeout })).stdout.trim();
  const endpoint = () => selected ??= resolve();
  return async (container: ContainerState) => {
    // Keep failures local to this reading. Never expose native arguments,
    // container output or endpoint paths to either of the report consumers.
    const progress = { stage: 'container selection' };
    try { return await readContainerCapacity(container, endpoint, progress); }
    catch { return { skipped: 'could not complete ' + progress.stage }; }
  };
}

async function readContainerCapacity(
  c: ContainerState, endpoint: () => Promise<string>, progress: { stage: string },
): Promise<ContainerVolumeReading[] | { skipped: string } | undefined> {
  const pg = c.image === 'postgres:17-alpine' || c.image === 'imresamu/postgis:17-3.5-alpine';
  if (!pg && c.image !== MINIO_IMAGE && c.image !== 'quay.io/minio/minio:RELEASE.2025-09-07T16-13-09Z') {
    if (c.service === 'minio' || /^(?:omnitron-local\/minio|(?:quay\.io\/)?minio\/minio)[:@]/.test(c.image))
      return { skipped: 'unverified MinIO image' };
    if (['omnitron-pg', 'postgres', 'postgresql', 'postgis'].includes(c.service ?? '') || /(?:^|\/)(?:postgres|postgis)[:@]/.test(c.image))
      return { skipped: 'unverified PostgreSQL image' };
    return undefined;
  }
  const id = c.containerId;
  if (c.status !== 'running' || !id || !/^[a-f0-9]{64}$/.test(id) || !c.startedAt || !c.labels || !c.service)
    return { skipped: 'incomplete running container identity' };
  const timeout = capacityTimeout;
  progress.stage = 'Docker endpoint lookup';
  const host = await endpoint();
  if (!/^unix:\/\/\/[^\s?#]+$/.test(host)) return { skipped: 'Docker endpoint is not a local Unix socket' };

  progress.stage = 'initial container inspection';
  const raw = await inspectDockerContainer(id, true, id, timeout, false, host);
  const native = raw && containerObservation(raw, id, true);
  if (!native || ownedContainerId({ name: c.name, labels: c.labels }, native) !== id ||
      native.status !== 'running' || native.startedAt !== c.startedAt || native.image !== c.image ||
      native.service !== c.service || native.project !== c.project || native.stack !== c.stack ||
      (c.image === MINIO_IMAGE && native.labels?.['org.omnitron.minio-recipe'] !== MINIO_RECIPE_SHA256))
    return { skipped: 'could not confirm the same local container generation' };

  const mounts = native.mounts ?? [];
  const data = pg ? pgData : '/data';
  const extra = pg ? mounts.find(m => m.target !== data) : undefined;
  const direct = extra?.type === 'bind' && /^\/var\/lib(?:\/[a-zA-Z0-9_-][a-zA-Z0-9._-]*)+$/.test(extra.target) &&
    !/^\/var\/lib\/postgresql(?:\/|$)/.test(extra.target);
  if (mounts.length !== (extra ? 2 : 1) || !mounts.some(m => m.target === data) ||
      extra && !direct && extra.target !== journal && extra.target !== pgWal ||
      !mounts.every(m => m.readOnly === false && (m.type === 'volume' && m.name || m.type === 'bind' && m.source.startsWith('/'))))
    return { skipped: 'expected verified writable data mounts' };

  const paths = pg ? [data, pgWal] : [data];
  const exec = ['--host', host, 'exec', ...(pg ? ['--user', 'postgres'] : []), '--', id];
  const options = { timeout, maxBuffer: 4096, redactOutput: false };
  if (direct) {
    progress.stage = 'WAL link verification';
    const link = await executeDocker([...exec, '/bin/busybox', 'readlink', '-n', pgWal], options);
    if (link.stdout !== extra.target) return { skipped: 'unverified direct WAL mount' };
  }
  const stat = async (...args: string[]) => {
    const { stdout } = await executeDocker([...exec, '/bin/stat', ...args], options);
    return stdout.trim().split('\n');
  };
  // The postmaster runs in the effective data directory. Follow pg_wal rather
  // than assuming a second mount is used. No process environment is read.
  const walDirectory = direct ? extra.target : extra?.target === journal ? journal + '/current' : undefined;
  const dirs = pg ? [...paths, '/proc/1/cwd', ...(walDirectory ? [walDirectory] : [])] : paths;
  progress.stage = 'data directory verification';
  const identities = await stat('-L', '-c', '%d %i %f', ...dirs);
  if (identities.length !== dirs.length || identities.some(line => !/^\d+ \d+ 4[0-9a-f]{3}$/i.test(line)) ||
      pg && (identities[0] !== identities[2] || walDirectory && identities[1] !== identities[3]))
    return { skipped: 'unverified effective data or WAL directory' };

  const observedAt = new Date().toISOString();
  progress.stage = 'filesystem counters';
  const rows = await stat('-f', '-c', '%i %S %b %f %a', ...paths);
  const engine = createHash('sha256').update(host).digest('hex');
  if (rows.length !== paths.length) return { skipped: 'missing filesystem reading' };
  const readings: ContainerVolumeReading[] = [];
  for (const [index, row] of rows.entries()) {
    const match = /^([a-f0-9]+) (\d+) (\d+) (\d+) (\d+)$/i.exec(row);
    if (!match || /^0+$/.test(match[1]!)) return { skipped: 'invalid filesystem reading' };
    const block = Number(match[2]), blocks = Number(match[3]), free = Number(match[4]), available = Number(match[5]);
    // Exclude reserved blocks from both the available and total capacities.
    const totalBytes = (blocks - free + available) * block;
    if (available > free || free > blocks || totalBytes <= 0 || !Number.isSafeInteger(blocks * block))
      return { skipped: 'inconsistent filesystem counters' };
    readings.push({
      engine, device: identities[index]!.split(' ')[0]!, filesystemId: match[1]!, observedAt,
      availableBytes: available * block, totalBytes, mount: index === 1 && extra ? direct ? pgWal : extra.target : data,
      role: !pg ? 'minio-data' : index === 0 ? 'postgres-data' : 'postgres-wal',
    });
  }
  if (pg && !extra && readings[0]!.device !== readings[1]!.device)
    return { skipped: 'unverified separate WAL filesystem' };
  progress.stage = 'final generation verification';
  const after = await inspectDockerContainer(id, false, id, timeout, false, host);
  if (after?.State?.Status !== 'running' || after.State.StartedAt !== c.startedAt)
    return { skipped: 'container generation changed while reading storage' };
  return readings;
}

/** Read only. Neither the managed inventory nor running containers alone can
 * exclude a renamed, stopped creation. Keep its nonce fenced for later sweeps. */
export async function retiredContainerCreationAbsent(incumbentId: string, stagedName: string, creation: string): Promise<boolean> {
  if (!/^[a-f0-9]{64}$/.test(incumbentId) || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]+$/.test(stagedName) ||
      !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(creation)) return false;
  const absent = async () => !(await inspectDockerContainer(incumbentId, false, incumbentId, 5000, true)) &&
    !(await inspectDockerContainer(stagedName, false, undefined, 5000, true));
  if (!await absent()) return false;
  const result = await executeDocker(['container', 'ls', '--all', '--no-trunc', '--filter',
    'label=omnitron.creation=' + creation, '--format', '{{.ID}}'], { timeout: 5000 });
  if (!result.ok || result.exitCode !== 0 || result.signal || result.aborted || result.stderr !== '' || result.stdout !== '') return false;
  return absent();
}

/** The caller records intent before this single request and reconciles its immutable ID after any unknown reply. */
export async function requestReviewedContainerRemoval(id: string): Promise<'issued' | 'refused'> {
  if (!/^[a-f0-9]{64}$/.test(id)) throw Error('Reviewed Docker removal requires an immutable container ID');
  try { await executeDocker(['container', 'rm', '--force', '--', id]); }
  catch (error) {
    if (definiteDockerFailure(error) && !/removal.+in progress|marked for removal/i.test((error as { stderr: string }).stderr))
      return 'refused';
  }
  return 'issued';
}

/**
 * Get state of a specific container by name.
 */
export async function getContainerState(name: string, options: { orThrow?: boolean; fullId?: boolean } = {}): Promise<ContainerState | null> {
  try {
    return await withAdapter(async (adapter) => {
      // containerExists deliberately returns false for every inspect failure.
      // Ownership transfer must distinguish confirmed absence from a daemon
      // outage: a successful complete listing proves absence; a listed object
      // that cannot then be inspected is an error, including deletion races.
      const exists = options.orThrow
        ? (await adapter.listContainers(true) as string[]).includes(name)
        : await adapter.containerExists(name);
      if (!exists) return null;

      const info = await adapter.inspectContainer(name);
      return verifiedObservation(info, name, options.fullId === true);
    });
  } catch (error) {
    if (options.orThrow) throw error;
    return null;
  }
}

/**
 * One `-p` value.
 *
 * `9800:80` publishes on every INTERFACE — Docker's default, and Docker's
 * iptables rules are inserted ahead of the host firewall's, so such a port is
 * reachable from the network no matter what `ufw status` says.
 *
 * An omission therefore used to mean the widest possible answer. This is the
 * single place a published port becomes a docker argument, and it now reads an
 * absent `bindHost` as loopback: a container that must be reachable says so,
 * with `bindHost: '0.0.0.0'`, in a line someone can see in a diff.
 *
 * `applyManagedDefaults` fills the same field in the resolver, and should —
 * that is what puts the binding into `containerSpecHash`, so changing it
 * recreates the container instead of leaving the old one published. But a
 * default that every resolver must remember is a default that one of them
 * will not: `resolveGateway` was the one return of four that did not call it,
 * and the gateway is the container that faces outward. Measured on the dev
 * stand: `sample-dev-gateway` published on 0.0.0.0:80 while the other ten
 * managed containers were all on 127.0.0.1, and a browser on the LAN could
 * sign in. Defence in depth, because the resolver-side default is the one
 * that can be forgotten and this one cannot.
 */
export function portArg(p: { host: number; container: number; bindHost?: string }): string {
  const bindHost = p.bindHost ?? DEFAULT_PORT_BIND_HOST;
  return `${bindHost}:${p.host}:${p.container}`;
}

/**
 * Docker state left over from a container that is gone.
 *
 * An orphaned libnetwork endpoint, or a `Created` husk holding the name.
 * Both are scrubbed and the run retried.
 */
export function isStaleContainerState(message: string): boolean {
  return /endpoint with name .* already exists|is already in use by container/i.test(message);
}

/**
 * A port whose previous holder has not let go yet.
 *
 * `docker rm` returns before the kernel releases the bind its docker-proxy
 * held, so removing a container and immediately recreating it races that
 * release. Measured on a node recreating postgres, redis and minio at once:
 * all three failed this way, each left in `Created`, and `docker start` by
 * hand a second later worked — which is what makes it a race rather than a
 * conflict, and a retry the right answer rather than a louder error.
 *
 * Narrow on purpose. A missing image, a bad flag, or a port genuinely held
 * by something else is permanent, and retrying it turns one clear error into
 * several identical ones separated by delays.
 */
export function isPortNotYetReleased(message: string): boolean {
  return /port is already allocated|failed to set up container networking/i.test(message);
}

/**
 * Which container holds a host port, if any.
 *
 * `port is already allocated` is true and useless: it names the port and
 * withholds the only thing an operator can act on. Measured on a node where
 * three services would not start —
 *
 *     Bind for 127.0.0.1:5432 failed: port is already allocated
 *
 * — and the holder was `omnitron-postgres`, a container from an earlier
 * naming of the same stack that the reconciler had stopped recognising and
 * therefore stopped managing. Nothing in the failure said that, and nothing
 * else would: the reconciler converges the containers it can name, and a
 * container it no longer names is invisible to it while remaining very
 * visible to the kernel.
 *
 * Answers null when nothing holds it, which is its own information: the
 * bind failed for another reason.
 */
export async function containerHoldingPort(hostPort: number): Promise<string | null> {
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  try {
    const { stdout } = await promisify(execFile)('docker', ['ps', '-a', '--format', '{{.Names}}\t{{.Ports}}'], {
      encoding: 'utf-8',
      timeout: 20_000,
    });
    for (const line of String(stdout).split('\n')) {
      const [name, ports] = line.split('\t');
      if (!name || !ports) continue;
      // `127.0.0.1:5432->5432/tcp` and `0.0.0.0:5480->5432/tcp`: the host
      // port is the one before the arrow, and it is the one that collides.
      if (new RegExp(`:${hostPort}->`).test(ports)) return name;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Explain a bind failure by naming what is holding the port.
 *
 * Kept separate from the retry because it answers a different question:
 * the retry asks "will this resolve on its own", and this asks "if not,
 * what do I tell the operator".
 */
export async function describeBindFailure(
  config: { name: string; ports: Array<{ host: number; bindHost?: string | undefined }> },
  original: string,
  /** The lookup, as a parameter so this is answerable without a docker. */
  lookup: (hostPort: number) => Promise<string | null> = containerHoldingPort
): Promise<string> {
  for (const port of config.ports) {
    const holder = await lookup(port.host);
    if (!holder || holder === config.name) continue;
    return (
      `${config.name} cannot take ${port.bindHost ?? '0.0.0.0'}:${port.host} — the container ` +
      `\`${holder}\` is holding it. If that is a leftover from an earlier naming of this stack, ` +
      `\`docker rm -f ${holder}\` releases the port and keeps its volume.`
    );
  }
  return original;
}

/**
 * Create and start a container from a resolved config.
 */
export async function createContainer(config: ResolvedContainer, options: { fullId?: boolean; pull?: 'never'; internalVolumeReceipt?: string } = {}): Promise<string> {
  return provisionContainer(config, options);
}

export class ContainerAllocationRefused extends Error {}
/** A complete name lookup found no staged container. This is not a refusal:
 * the original create may still complete, and its nonce must stay reserved. */
export class PreparedContainerNotObserved extends Error {}
type RecordPreparedId = (id: string) => Promise<void>;
export type PreparedCreateEvent = { kind: 'ack' | 'observed'; id: string } | { kind: 'timeout' | 'unknown' };
interface PreparedCreateObservation {
  issuedAt: number;
  record(event: PreparedCreateEvent): Promise<void>;
}
export type PreparedContainerAction =
  | { operation: 'allocate' | 'discover'; creation: string; id?: string; observation?: PreparedCreateObservation }
  | { operation: 'observe'; creation: string; id?: string }
  | { operation: 'claim'; creation: string; id: string; stagedName: string; issued: boolean; record: () => Promise<void> }
  | { operation: 'verify'; creation: string; id: string }
  | { operation: 'discard'; creation: string; id?: string; recordId: RecordPreparedId; unobservedId?: true }
  | { operation: 'discard'; creation: string; id: string; recordId?: RecordPreparedId }
  | { operation: 'publish'; creation: string; id: string; stagedName: string;
      configure: (running: boolean) => Promise<void>;
      issued: 'allocated' | 'renaming' | 'starting'; record: (effect: 'allocated' | 'renaming' | 'starting') => Promise<void> };

/** Reviewed allocation suspends between native create and start. Every resumed effect uses its original nonce and ID. */
export async function preparedContainer(config: ResolvedContainer, action: PreparedContainerAction): Promise<string> {
  if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(action.creation) ||
      action.id !== undefined && !/^[a-f0-9]{64}$/.test(action.id) ||
      action.operation === 'discard' && (!action.id || action.recordId !== undefined) && typeof action.recordId !== 'function' ||
      action.operation === 'claim' && (!action.id || typeof action.record !== 'function' || typeof action.issued !== 'boolean' ||
        !action.stagedName || action.stagedName === config.name) ||
      action.operation === 'verify' && !action.id) throw Error('Invalid prepared Docker allocation identity');
  return provisionContainer(config, { fullId: true, pull: 'never' }, action);
}

async function provisionContainer(config: ResolvedContainer, options: { fullId?: boolean; pull?: 'never'; internalVolumeReceipt?: string }, staged?: PreparedContainerAction): Promise<string> {
  const resources = containerResources(config);
  const internal = validateInternalNetwork(config);
  const processPin = internal && internalProcessPin(config);
  const probe = internal && config.internalProbeNetrc && internalProbeDigest(config.healthCheck?.test);
  if (Object.hasOwn(config.labels, 'omnitron.internal-volumes') || (!internal && options.internalVolumeReceipt !== undefined))
    throw Error('Internal volume receipts are owned by the internal group provisioner');
  if (internal && staged) throw Error('Internal services require a stack deployment');
  const bridge = internal && await readInternalBridge(internalDocker, internal, true);
  if (bridge) {
    for (const [id, { name }] of bridge.members) {
      const peer = await inspectDockerContainer(id, false, id, 5000);
      if (!peer || peer.Name !== '/' + name || peer.State?.Status !== 'running')
        throw Error('Cannot verify a member of the internal network');
      verifyInternalEndpoint(bridge, peer);
    }
  }
  // Ensure the managed network exists before we try to attach to it.
  // Idempotent — `docker network create` errors with "already exists"
  // when present, which we treat as success. Doing this here (rather
  // than at daemon start) keeps the provisioner self-sufficient and
  // means single-container test setups work without a manual prep step.
  if (config.network && !staged && !bridge) {
    await ensureNetwork(config.network);
  }

  // Ensure volumes exist. A `configroot:` source is a shipped directory this
  // node has no copy of (`shipped-config.ts`), not a volume to create: it
  // reaches `docker run`, which refuses it by name.
  const volumeLabels = bridge && await prepareInternalVolumes(config, options.internalVolumeReceipt, internalDocker);
  for (const vol of staged || bridge ? [] : config.volumes) {
    if (!vol.source.startsWith('/') && !vol.source.startsWith('.') && !vol.source.startsWith(CONFIG_ROOT_PREFIX)) {
      await createVolume(vol.source);
    }
  }

  // Pull image if not present
  if (options.pull !== 'never') await ensureImage(config.image);

  // Use the local Xec executor with explicit argv. The command can contain
  // credentials in environment, application flags and nested health checks;
  // raw execFile errors would print those arguments before any logger sees them.
  const args: string[] = ['container', 'create', '--name', config.name];
  if (options.pull === 'never' || config.image === MINIO_IMAGE) args.push('--pull=never');

  // Network — explicit network avoids the default bridge, which
  // accumulates phantom endpoints after dockerd restarts on macOS and
  // blocks container recreation with "endpoint with name X already
  // exists in network bridge". Falls back to docker's default when
  // unspecified so single-container / no-stack usage still works.
  if (config.network) {
    args.push('--network', bridge?.id ?? config.network);
  }

  for (const p of config.ports) {
    args.push('-p', portArg(p));
  }

  // Environment variables
  for (const [key, value] of Object.entries(config.environment)) {
    args.push('-e', `${key}=${value}`);
  }

  // Volumes
  for (const v of config.volumes) {
    if (bridge) args.push('--mount', `type=volume,src=${v.source},dst=${v.target},volume-nocopy${v.readonly ? ',readonly' : ''}`);
    else args.push('-v', `${v.source}:${v.target}${v.readonly ? ':ro' : ''}`);
  }

  // Labels — stamp the desired-spec fingerprint so a later reconcile can
  // detect config drift (env/ports/volumes/cmd change under the same image)
  // and recreate instead of silently no-op'ing.
  const creation = staged?.creation ?? randomUUID();
  const labels = { ...(config.labels ?? {}), [SPEC_HASH_LABEL]: containerSpecHash(config),
    [SPEC_HASH_SCHEMA_LABEL]: '2', 'omnitron.creation': creation, ...(bridge && internalLabels(bridge)), ...volumeLabels };
  for (const [key, value] of Object.entries(labels)) {
    args.push('--label', `${key}=${value}`);
  }

  // Restart policy
  if (bridge) args.push('--restart=no');
  else if (config.restart && config.restart !== 'no') {
    args.push('--restart', config.restart);
  }
  if (config.stopTimeoutSeconds !== undefined) args.push('--stop-timeout', String(stopGrace(config.stopTimeoutSeconds)));

  // Health check
  if (config.healthCheck) {
    const test =
      config.healthCheck.test.length === 2 && config.healthCheck.test[0] === 'CMD-SHELL'
        ? config.healthCheck.test[1]!
        : config.healthCheck.test.filter((t) => t !== 'CMD-SHELL' && t !== 'CMD').join(' ');
    args.push('--health-cmd', test);
    if (config.healthCheck.interval) args.push('--health-interval', config.healthCheck.interval);
    if (config.healthCheck.timeout) args.push('--health-timeout', config.healthCheck.timeout);
    if (config.healthCheck.retries) args.push('--health-retries', String(config.healthCheck.retries));
    if (config.healthCheck.startPeriod) args.push('--health-start-period', config.healthCheck.startPeriod);
  }

  // Extra hosts (e.g., host.docker.internal → host-gateway)
  if (config.extraHosts) {
    for (const entry of config.extraHosts) {
      args.push('--add-host', entry);
    }
  }

  args.push(...resourceArgs(resources));

  // Entrypoint override
  if (config.entrypoint) {
    args.push('--entrypoint', config.entrypoint[0]!);
  }

  // Image + command
  args.push(config.image);
  // If entrypoint has multiple args, append remaining after image
  if (config.entrypoint && config.entrypoint.length > 1) {
    args.push(...config.entrypoint.slice(1));
  }
  if (config.command) {
    args.push(...config.command);
  }

  // A timed-out Docker request can become visible later. Only create is issued before
  // the immutable ID is known, so a late allocation cannot also start serving.
  // Only preallocation happens while all serving processes remain untouched.
  // A slow volume can publish the Created ID long after the client has timed
  // out. Extend observation only, never the create call or a serving outage.
  const preallocating = staged?.operation === 'allocate' || staged?.operation === 'discover';
  // The local Console CLI may have exited while Docker retained the request.
  // Carry the elapsed wall time across invocations, then use the same monotonic
  // deadline as an uninterrupted call for the remainder of this observation.
  const observation = preallocating ? staged.observation : undefined;
  const elapsed = observation ? Date.now() - observation.issuedAt : 0;
  const budget = staged?.operation === 'observe' ? 5000 : (preallocating ? 2 : 1) * LONG_REQUEST_TIMEOUT;
  if (observation && (!Number.isSafeInteger(observation.issuedAt) || observation.issuedAt < 1 || elapsed < 0 || elapsed >= budget))
    throw Error('The Console allocation observation window has expired');
  const deadline = performance.now() + budget - elapsed;
  const remaining = (phase: string, id?: string, cause?: unknown) => {
    const ms = Math.ceil(deadline - performance.now());
    if (ms <= 0) throw Error(`Docker ${phase} is unconfirmed for ${config.name} (creation ${creation}${id ? ', id ' + id : ''})`, { cause });
    return ms;
  };
  const expectedBindings = config.ports.map(port => `${port.container}/tcp ${port.bindHost ?? DEFAULT_PORT_BIND_HOST} ${port.host}`).sort();
  const publication = (bindings: NativePortBindings | undefined, id: string) => {
    if (!expectedBindings.length) return 'published';
    if (bindings == null) return 'unconfirmed';
    if (typeof bindings !== 'object' || Array.isArray(bindings)) throw Error('Cannot verify native port bindings for ' + id);
    const observed = Object.entries(bindings).flatMap(([port, hosts]) => (hosts ?? []).map(host => `${port} ${host.HostIp} ${host.HostPort}`)).sort();
    if (observed.length === expectedBindings.length && observed.every((entry, index) => entry === expectedBindings[index])) return 'published';
    return observed.length > expectedBindings.length || observed.some(entry => !expectedBindings.includes(entry)) ? 'conflict' : 'pending';
  };
  const inspect = async (id?: string) => {
    // Address an acknowledged allocation by immutable ID. Only after a lost
    // create reply is the name needed to discover that ID.
    const ref = id ?? config.name;
    const raw = bridge ? await inspectInternalContainer(config.internalProbeNetrc, ref, id, remaining('inspection', id))
      : await inspectDockerContainer(ref, Boolean(staged), id, remaining('inspection', id));
    if (!raw) return null;
    if ((raw.Name !== '/' + config.name && !((staged?.operation === 'publish' || staged?.operation === 'claim') && raw.Name === '/' + staged.stagedName)) ||
        raw.Config?.Labels?.['omnitron.creation'] !== creation)
      throw Error(`Container '${config.name}' belongs to another creation`);
    const actual = containerObservation(raw, ref, true);
    if (actual.specHash !== labels[SPEC_HASH_LABEL]) throw Error('The Docker specification hash differs for ' + raw.Id);
    if (actual.image !== config.image) throw Error('The Docker image differs for ' + raw.Id);
    if (config.stopTimeoutSeconds !== undefined && raw.Config?.StopTimeout !== config.stopTimeoutSeconds)
      throw Error('The native stop timeout differs for ' + raw.Id);
    if (!Object.entries(labels).every(([key, value]) => actual.labels?.[key] === value))
      throw Error('The Docker ownership labels differ for ' + raw.Id);
    if ((staged || bridge) && (!actual.mounts || config.volumes.length !== actual.mounts.length ||
        !config.volumes.every(volume => actual.mounts!.some(mount => mountSourceMatches(volume.source, mount) &&
          mount.target === volume.target && mount.readOnly === Boolean(volume.readonly)))))
      throw Error('The native mounts differ for the prepared container ' + raw.Id);
    if (staged && !containerResourcesMatch(config, actual)) throw Error('The native resource limits differ for the prepared container ' + raw.Id);
    if (bridge) verifyInternalEndpoint(await readInternalBridge(internalDocker, bridge.owner), raw, config);
    if (processPin) await verifyInternalProcess(internalDocker, processPin, config.image, raw);
    if (probe) verifyInternalProbe(raw, probe, false);
    if (bridge && (actual.status === 'created' || actual.status === 'running'))
      await verifyInternalVolumes(config, actual, actual.status, actual.status === 'created' ? options.internalVolumeReceipt : undefined,
        internalDocker, !!probe && actual.status === 'created' && !options.internalVolumeReceipt);
    if ((actual.status === 'created' || actual.status === 'running') && publication(raw.HostConfig?.PortBindings, raw.Id) !== 'published')
      throw Error('The configured Docker port bindings differ for ' + raw.Id);
    if (observation && actual.status === 'created') await observation.record({ kind: 'observed', id: raw.Id });
    return { ...actual, id: raw.Id, publication: actual.status === 'running' ? publication(raw.NetworkSettings?.Ports, raw.Id) : 'unconfirmed' };
  };
  const sweepStaleEndpoint = async () => {
    if (!config.network || bridge) return 0;
    const { PhantomEndpointJanitor } = await import('./phantom-endpoint-janitor.js');
    const { createNullLogger } = await import('@omnitron-dev/titan/module/logger');
    return new PhantomEndpointJanitor({ networks: [config.network], logger: createNullLogger() }).sweepNetwork(config.network, config.name);
  };
  const waitForState = async (phase: 'create' | 'start', id: string | undefined, cause: unknown, reply: 'refused' | 'lost' | 'acknowledged') => {
    const failure = cause;
    let checkedNetwork = false;
    let removedPhantom = false;
    let pollMs = 500;
    for (;;) {
      let actual;
      try { actual = await inspect(id); }
      catch (error) {
        if (reply === 'refused' || !lostDockerTransport(error)) throw error;
        cause = error;
      }
      remaining(phase, id, cause);
      if (actual && (actual.status === 'running' || phase === 'create' && actual.status === 'created')) {
        id ??= actual.id;
        if (!containerResourcesMatch(config, actual)) {
          if (reply === 'acknowledged') await removeContainer(actual.id, { graceful: actual.status === 'running' });
          throw Error(`Container '${config.name}' does not enforce its declared resource limits`);
        }
        if (actual.status !== 'running' || actual.publication === 'published') return actual;
        if (staged && actual.publication === 'conflict') throw Error('The native publication conflicts with the prepared Docker ID ' + actual.id);
        // A missing binding can appear later. Rebuild only on a conflicting
        // publication or after verifying and clearing a same-name phantom.
        if (reply === 'acknowledged') {
          if (actual.publication === 'conflict' || removedPhantom && actual.publication === 'pending') return actual;
        }
        if ((reply === 'acknowledged' || staged) && actual.publication === 'pending' && config.network && !checkedNetwork) {
          checkedNetwork = true;
          removedPhantom = await sweepStaleEndpoint() > 0;
        }
        cause = Error(`Docker has not published the declared ports for ${actual.containerId}`, { cause: failure });
      } else if (actual && actual.status !== 'created') {
        throw Error(`Docker ${phase} left ${actual.containerId} in state ${actual.status}`, { cause });
      }
      if (reply === 'refused') throw cause;
      await new Promise(resolve => setTimeout(resolve, Math.min(pollMs, remaining(phase, id, cause))));
      if (preallocating) pollMs = Math.min(5000, pollMs * 2);
      remaining(phase, id, cause);
    }
  };

  const allocate = async (): Promise<{ id: string; running: boolean }> => {
    let failure: unknown;
    let acknowledged: string | undefined;
    try {
      // Keep time to inspect the committed effect even if the client never
      // receives its reply. Creation, startup and all observations share the deadline.
      const id = (await executeDocker(args, { timeout: Math.ceil(Math.min(LONG_REQUEST_TIMEOUT, remaining('create')) / 2) })).stdout.trim();
      if (/^[a-f0-9]{64}$/.test(id)) acknowledged = id;
      else failure = Error('Docker create returned no immutable container ID');
    } catch (error) {
      if (staged?.operation === 'allocate' && definiteDockerFailure(error))
        throw new ContainerAllocationRefused('Docker refused allocation of ' + config.name + ': ' + (error as { stderr: string }).stderr.trim(), { cause: error });
      if (definiteDockerFailure(error) && !isStaleContainerState((error as Error).message)) throw error;
      failure = error;
    }
    // A journal write failure is not a lost Docker reply. Never fall back to
    // a mutable name after receiving an immutable creation ID.
    if (acknowledged) {
      await observation?.record({ kind: 'ack', id: acknowledged });
      return { id: acknowledged, running: false };
    }
    await observation?.record({ kind: (failure as { code?: string })?.code === 'TIMEOUT_ERROR' ? 'timeout' : 'unknown' });
    const actual = await waitForState('create', undefined, failure, definiteDockerFailure(failure) ? 'refused' : 'lost');
    return { id: actual.id, running: actual.status === 'running' };
  };

  if (staged) {
    if (staged.operation === 'observe') {
      // Revisit a suspended reservation once. No create, polling or renewed observation window.
      const state = await inspect(staged.id);
      if (!state) throw new PreparedContainerNotObserved('Docker reservation is not yet visible for ' + config.name);
      if (state.status !== 'created') throw Error('Docker reservation is not in Created state for ' + config.name);
      return state.id;
    }
    if (staged.operation === 'claim') {
      // The final reviewed name is needed by both the new and the retained runtime.
      // A lost reply permits only readback of the original ID, never a second rename.
      const { id } = staged;
      let state = await inspect(id);
      if (!staged.issued) {
        if (state?.name !== staged.stagedName || state.status !== 'created')
          throw Error('The reserved Docker container changed before its claim');
        await staged.record();
        try { await executeDocker(['container', 'rename', '--', id, config.name], { timeout: Math.ceil(remaining('rename', id) / 2) }); }
        catch (error) { if (definiteDockerFailure(error)) throw error; }
        state = await inspect(id);
      }
      if (state?.name !== config.name || state.status !== 'created')
        throw Error('Docker reservation rename is unconfirmed for ' + id);
      return state.id;
    }
    if (staged.operation === 'publish') {
      const id = staged.id;
      let state = await inspect(id);
      if (!state || state.status !== 'created' && state.status !== 'running') throw Error('The prepared Docker ID is absent or stopped: ' + id);
      if (state.name === config.name && staged.issued === 'allocated') throw Error('The prepared Docker ID was renamed outside its recorded operation');
      if (state.name === staged.stagedName) {
        if (state.status !== 'created' || staged.issued === 'starting') throw Error('Unexpected state of the staged Docker container ' + id);
        if (staged.issued === 'allocated') {
          await staged.record('renaming');
          try { await executeDocker(['container', 'rename', '--', id, config.name], { timeout: Math.ceil(remaining('rename', id) / 2) }); }
          catch (error) {
            if (definiteDockerFailure(error)) {
              const native = await inspect(id);
              if (native?.name === staged.stagedName && native.status === 'created') await staged.record('allocated');
              throw error;
            }
          }
        }
        // A lost rename reply cannot authorize starting a container under the wrong name.
        for (;;) {
          try { state = await inspect(id); } catch (error) { if (!lostDockerTransport(error)) throw error; state = null; }
          remaining('rename', id);
          if (state?.name === config.name && (state.status === 'created' || state.status === 'running')) break;
          if (state && state.status !== 'created') throw Error('Cannot confirm the prepared Docker rename for ' + id);
          await new Promise(resolve => setTimeout(resolve, Math.min(500, remaining('rename', id))));
        }
      }
      if (state.status === 'running' && staged.issued !== 'starting') throw Error('The prepared Docker ID started outside its recorded operation');
      await staged.configure(state.status === 'running');
      if (state.status === 'created' && staged.issued !== 'starting') {
        await staged.record('starting');
        const start = async () => {
          try { await executeDocker(['container', 'start', '--', id], { timeout: Math.ceil(remaining('start', id) / 2) }); }
          catch (error) {
            if (!definiteDockerFailure(error)) return undefined;
            const native = await inspect(id);
            if (native?.status !== 'created' || native.name !== config.name) throw error;
            // The start was refused and the exact renamed ID is still inactive. Rollback may retire it.
            await staged.record('renaming');
            return error;
          }
          return undefined;
        };
        const failure = await start();
        if (failure) {
          if (!isStaleContainerState((failure as Error).message) || !await sweepStaleEndpoint()) throw failure;
          await staged.record('starting');
          const retryFailure = await start();
          if (retryFailure) throw retryFailure;
        }
      }
      const serving = await waitForState('start', id, undefined, 'lost');
      if (serving.name !== config.name) throw Error('The prepared Docker ID lost its published name');
      return id;
    }
    if (staged.operation === 'discard') {
      const state = await inspect(staged.id);
      if (!state && (!staged.id || 'unobservedId' in staged && staged.unobservedId)) throw new PreparedContainerNotObserved(
        'Docker allocation is still unconfirmed for ' + config.name + ' (creation ' + creation + ')');
      if (!state) return '';
      if (state.status !== 'created') throw Error('Cannot discard a prepared container in state ' + state.status);
      if (staged.recordId) {
        // Persist the verified ID before removal, even if its reply is lost. Recheck
        // by that exact ID after the write, never by the potentially reused name.
        await staged.recordId(state.id);
        const confirmed = await inspect(state.id);
        if (!confirmed) return '';
        if (confirmed.status !== 'created') throw Error('Cannot discard a prepared container in state ' + confirmed.status);
      }
      await removeContainer(state.id);
      if (await inspect(state.id)) throw Error('Prepared Docker removal is unconfirmed for ' + state.id);
      return '';
    }
    const id = staged.operation === 'allocate' ? (await allocate()).id : staged.id;
    const state = staged.operation === 'verify' ? await inspect(id) : await waitForState('create', id, undefined, 'lost');
    if (!state || state.status !== 'created') throw Error('The prepared Docker allocation is not in Created state for ' + config.name);
    return state.id;
  }

  let unpublished = false;
  for (let attempt = 1; ; attempt++) {
    const { id, running } = await allocate();
    if (!running) {
      if (bridge && (await inspect(id))?.status !== 'created') throw Error('Internal allocation changed before start');
      try {
        const started = await executeDocker(['container', 'start', '--', id], { timeout: Math.ceil(remaining('start', id) / 2) });
        if (started.stdout.trim() !== id) throw Error('Docker start did not acknowledge ' + id);
      } catch (error) {
        if (!definiteDockerFailure(error)) {
          await waitForState('start', id, error, 'lost');
          return options.fullId ? id : id.slice(0, 12);
        }
        const message = error instanceof Error ? error.message : String(error);
        const bindFailure = isPortNotYetReleased(message);
        if (!bindFailure && !isStaleContainerState(message)) throw error;
        // A failed start may leave an owned Created container. Verify that it
        // is still that stopped ID before releasing the name for another create.
        const actual = await inspect(id);
        if (!actual || actual.status !== 'created' && actual.status !== 'exited') throw error;
        await removeContainer(id);
        if (attempt >= 3) throw bindFailure ? Error(await describeBindFailure(config, message), { cause: error }) : error;
        if (bindFailure) {
          await new Promise(resolve => setTimeout(resolve, Math.min(attempt * 1000, remaining('start', id))));
        } else await sweepStaleEndpoint();
        continue;
      }
    }

    if (!running && (bridge || config.ports.length || Object.keys(resources).length || config.stopTimeoutSeconds !== undefined)) {
      const actual = await waitForState('start', id, undefined, 'acknowledged');
      if (actual.publication !== 'published') {
        await removeContainer(id, { graceful: true });
        if (unpublished) throw Error(`Docker did not publish the declared ports for ${config.name}`);
        unpublished = true;
        continue;
      }
    }
    return options.fullId ? id : id.slice(0, 12);
  }
}

function lostDockerTransport(error: unknown): boolean {
  const command = error as { code?: string; stderr?: string };
  return command?.code === 'TIMEOUT_ERROR' || command?.code === 'EXECUTION_OUTCOME_UNKNOWN' ||
    /(?:\bEOF\b|connection (?:reset|refused)|context cancel(?:ed|led)|deadline exceeded|timed? ?out|broken pipe|bad gateway|gateway timeout)/i.test(command?.stderr ?? '');
}

/** A transport failure or lost stdout can follow a committed Docker mutation. */
function definiteDockerFailure(error: unknown): boolean {
  const command = error as { code?: string; stderr?: string; signal?: string; aborted?: boolean };
  return command?.code === 'COMMAND_FAILED' && !command.signal && !command.aborted && Boolean(command.stderr?.trim()) && !lostDockerTransport(error);
}

/**
 * Start an existing stopped container.
 */
export async function startContainer(nameOrId: string): Promise<void> {
  const adapter = await getAdapter();
  await adapter.startContainer(nameOrId);
}

async function executeDocker(args: string[], { maxBuffer = 1024 * 1024, timeout = 60_000, redactOutput = true, stdin, signal }:
  { maxBuffer?: number; timeout?: number; redactOutput?: boolean; stdin?: Buffer; signal?: AbortSignal } = {}) {
  const { ExecutionEngine } = await import('@xec-sh/core');
  signal?.throwIfAborted();
  const engine = new ExecutionEngine({ defaultShell: false, enableEvents: false });
  try {
    return await engine.execute({ command: 'docker', args, shell: false, adapter: 'local',
      timeout, maxBuffer, redactOutput, ...(signal && { signal }), ...(stdin && { stdin }), throwOnNonZeroExit: true });
  } finally { await engine.dispose(); }
}

/** Read the outgoing generation's own policy, even when replacing it with a different declaration. */
async function shutdownTarget(ref: string, fallback: number) {
  const byId = /^[a-f0-9]{64}$/.test(ref);
  const native = await inspectDockerContainer(ref, true, byId ? ref : undefined);
  if (!native) return null;
  if (!byId && native.Name !== '/' + ref) throw Error('Docker did not confirm the requested container name');
  // An existing stateful allocation may predate stopTimeoutSeconds. A large
  // checkpoint can take minutes. Docker returns as soon as the process exits.
  const persistent = native.Mounts?.some(mount => mount.RW && (mount.Type === 'volume' || mount.Type === 'bind'));
  return { id: native.Id, seconds: stopGrace(native.Config?.StopTimeout ?? (persistent ? 180 : fallback)) };
}

export async function restartContainer(id: string): Promise<void> {
  if (!/^[a-f0-9]{64}$/.test(id)) throw new Error('Native restart requires an immutable Docker container ID');
  const target = await shutdownTarget(id, 10);
  if (!target) throw Error('The restart target no longer exists');
  await executeDocker(['container', 'restart', '--timeout', String(target.seconds), '--', id], { timeout: target.seconds * 1000 + 60_000 });
}

/**
 * Change a Docker network attachment using only immutable identities.
 */
export async function changeNetworkAttachment(operation: 'connect' | 'disconnect', networkId: string, containerId: string): Promise<void> {
  if (![networkId, containerId].every(id => /^[a-f0-9]{64}$/.test(id))) throw Error('Network attachment requires immutable Docker IDs');
  await executeDocker(['network', operation, '--', networkId, containerId]);
}

/**
 * Stop a running container gracefully.
 */
export async function stopContainer(nameOrId: string, timeout?: number): Promise<void> {
  const adapter = await getAdapter();
  if (timeout !== undefined) {
    await adapter.stopContainer(nameOrId, timeout);
    return;
  }
  const target = await shutdownTarget(nameOrId, 10);
  if (!target) throw Error('The stop target no longer exists');
  await adapter.stopContainer(target.id, target.seconds);
}

/**
 * A discarded allocation must still be stopped at removal. A running
 * generation must be explicitly selected for graceful shutdown.
 */
export async function removeContainer(nameOrId: string, options: { graceful?: boolean } = {}): Promise<void> {
  const adapter = await getAdapter();
  if (!options.graceful) {
    await adapter.removeContainer(nameOrId, false, options);
    return;
  }
  const target = await shutdownTarget(nameOrId, 30);
  if (target) await adapter.removeContainer(target.id, false, { graceful: true, stopTimeoutSeconds: target.seconds });
}

let preparingMinio: Promise<void> | undefined;

async function prepareMinioImage(): Promise<void> {
  const label = 'org.omnitron.minio-recipe';
  const adapter = await getAdapter();
  const tags: string[] = await adapter.listImages(MINIO_IMAGE);
  if (!tags.includes(MINIO_IMAGE)) {
    const recipe = await readFile(new URL('../../data/images/minio/Dockerfile', import.meta.url));
    if (createHash('sha256').update(recipe).digest('hex') !== MINIO_RECIPE_SHA256)
      throw new Error('The installed MinIO Dockerfile does not match its pinned recipe');
    // Docker receives only the verified Dockerfile, with an empty build context.
    await executeDocker(['build', '--label', `${label}=${MINIO_RECIPE_SHA256}`, '--tag', MINIO_IMAGE, '-'],
      { stdin: recipe, timeout: 600_000 });
  }
  const format = `{{.Id}} {{index .Config.Labels "${label}"}}`;
  const inspection = await executeDocker(['image', 'inspect', '--format', format, '--', MINIO_IMAGE]);
  const [id, recipe] = inspection.stdout.trim().split(' ');
  if (!/^sha256:[a-f0-9]{64}$/.test(id ?? '') || recipe !== MINIO_RECIPE_SHA256)
    throw new Error(`Cached image ${MINIO_IMAGE} does not identify its pinned MinIO recipe`);
}

const imageIdPattern = /^sha256:[a-f0-9]{64}$/;

async function inspectImageId(reference: string): Promise<string> {
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const { stdout } = await promisify(execFile)('docker', ['image', 'inspect', '--format', '{{.Id}}', '--', reference],
    { timeout: 15_000, maxBuffer: 4096 });
  const id = stdout.trim();
  if (!imageIdPattern.test(id)) throw new Error('Local image identity mismatch');
  return id;
}

/** Docker's default image list can omit an untagged local content ID. */
export async function probeLocalImage(image: string): Promise<'present' | 'missing' | 'invalid' | 'mismatch' | 'unknown'> {
  if (!imageIdPattern.test(image)) return 'invalid';
  try {
    return await inspectImageId(image) === image ? 'present' : 'mismatch';
  } catch (error) {
    const command = error as { code?: unknown; killed?: boolean; signal?: string; stdout?: unknown; stderr?: unknown };
    if (command?.code === 1 && !command.killed && !command.signal && typeof command.stderr === 'string' &&
        (command.stdout === undefined || (typeof command.stdout === 'string' && ['', '[]'].includes(command.stdout.trim()))) &&
        /^(?:Error(?: response from daemon)?:\s*)?no such (?:object|image):\s*(\S+)$/i.exec(command.stderr.trim())?.[1] === image)
      return 'missing';
    return 'unknown';
  }
}

/** Prepare the bundled MinIO recipe or obtain an explicitly referenced image. */
export async function ensureImage(image: string): Promise<void> {
  if (image === MINIO_IMAGE) {
    preparingMinio ??= prepareMinioImage().finally(() => { preparingMinio = undefined; });
    await preparingMinio;
    return;
  }
  // A local content ID is not a registry reference. Never turn it into a
  // pull of a repository named "sha256", or accept a missing local object.
  const local = image.startsWith('sha256:');
  if (local && !imageIdPattern.test(image)) throw new Error('Invalid local image ID');
  if (local || image.includes('@')) {
    try {
      const id = await inspectImageId(image);
      if (local && id !== image) throw new Error('Local image identity mismatch');
      return;
    } catch (error) { if (local) throw error; }
  } else {
    // A registry port belongs to the repository; an omitted tag means latest.
    const tagged = image.lastIndexOf(':') > image.lastIndexOf('/') ? image : image + ':latest';
    const adapter = await getAdapter();
    const images: string[] = await adapter.listImages(tagged);
    if (images.includes(tagged)) return;
  }
  const adapter = await getAdapter();
  await adapter.pullImage(image);
}

/**
 * Execute a command inside a running container.
 */
export async function execInContainer(nameOrId: string, command: string[]): Promise<string> {
  const adapter = await getAdapter();
  const result = await adapter.execute({
    command: command[0],
    args: command.slice(1),
    shell: false,
    adapterOptions: { type: 'docker', container: nameOrId },
  });
  return (result.stdout ?? '').trim();
}

/**
 * Wait for container health check to pass.
 */
export async function waitForHealthy(name: string, timeoutMs = 60_000): Promise<boolean> {
  const adapter = await getAdapter();
  try {
    await adapter.waitForHealthy(name, timeoutMs);
    return true;
  } catch {
    return false;
  }
}

/** Reuse existing Docker networks; create only an explicitly absent named bridge. */
export async function ensureNetwork(name: string): Promise<void> {
  assertOrdinaryNetwork(name);
  // Sharing another container's namespace is a runtime mode, not a network object.
  if (name.startsWith('container:') && name.length > 'container:'.length) return;
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const run = promisify(execFile);
  const options = { encoding: 'utf-8' as const, timeout: 15_000 };
  const inspect = async () => {
    const { stdout } = await run('docker', ['network', 'inspect', name], options);
    assertOrdinaryNetwork(name, stdout);
  };
  try {
    await inspect();
    // In particular, host/none/bridge are Docker-owned and must never be created.
    return;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (!/no such network|network .+ not found/i.test(message)) throw error;
  }
  try {
    await run('docker', ['network', 'create', name, '--driver', 'bridge'], options);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (!/already exists/i.test(message)) throw error;
    // A concurrent creator won. Verify its result rather than trusting error prose.
    await inspect();
  }
}

/**
 * Create a Docker volume if it doesn't exist.
 */
export async function createVolume(name: string): Promise<void> {
  const adapter = await getAdapter();
  try {
    await adapter.createVolume(name);
  } catch {
    // Volume may already exist
  }
}

/** Read the adoption label recorded when a replacement node reserves a volume. */
export async function credentialVolumeState(name: string): Promise<CredentialVolumeState> {
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  let labels: unknown;
  try {
    const { stdout } = await promisify(execFile)('docker', ['volume', 'inspect', '--format', '{{json .Labels}}', name], { timeout: 15_000 });
    labels = JSON.parse(stdout);
  } catch (err) {
    const { code, stderr } = err as { code?: unknown; stderr?: string };
    if (code === 1 && typeof stderr === 'string' && /\bno such volume\b/i.test(stderr)) return 'absent';
    throw new Error(`Cannot inspect Docker volume '${name}' before resolving its credentials.`, { cause: err });
  }
  if (labels === null) return 'existing';
  if (typeof labels !== 'object' || Array.isArray(labels)) throw new Error(`Invalid Docker labels for volume '${name}'.`);
  return Object.hasOwn(labels, 'org.omnitron.service-adoption') ? 'restored' : 'existing';
}

/**
 * Get container logs.
 */
export async function getContainerLogs(nameOrId: string, tail = 100): Promise<string> {
  const adapter = await getAdapter();
  return adapter.getLogs(nameOrId, { tail });
}

/**
 * Dispose the adapter (cleanup).
 */
export async function disposeEngine(): Promise<void> {
  if (_adapter && typeof _adapter.dispose === 'function') {
    await _adapter.dispose();
    _adapter = null;
  }
}

// =============================================================================
// Helpers
// =============================================================================

/**
 * Why a container is not running, in the words Docker already has.
 *
 * `ContainerState.error` has been part of the type all along and nothing ever
 * filled it, while `docker inspect` carries both the exit code and a
 * human-readable reason. So `omnitron doctor` could say "Container
 * omnitron-nginx is created" and no more, when the answer was sitting one
 * field away: "Bind for 0.0.0.0:9800 failed: port is already allocated".
 *
 * A container that is running, or that exited cleanly because it was asked
 * to, has nothing to report — returning something there would turn a normal
 * stop into a finding.
 */
function describeContainerFailure(state?: {
  Status?: string;
  ExitCode?: number;
  Error?: string;
  OOMKilled?: boolean;
}): string | undefined {
  if (!state) return undefined;
  if (state.Status?.toLowerCase() === 'running') return undefined;

  const parts: string[] = [];
  if (state.Error) parts.push(state.Error);
  if (state.OOMKilled) parts.push('killed by the OOM killer');
  // Exit 0 is a clean stop; only a non-zero code is worth carrying.
  if (typeof state.ExitCode === 'number' && state.ExitCode !== 0) {
    parts.push(`exit code ${state.ExitCode}`);
  }

  return parts.length > 0 ? parts.join(' — ') : undefined;
}

function mapInspectStatus(status?: string): ContainerStatus {
  if (!status) return 'not_found';
  const lower = status.toLowerCase();
  if (lower === 'running') return 'running';
  if (lower === 'exited') return 'exited';
  if (lower === 'created') return 'created';
  if (lower === 'restarting') return 'restarting';
  if (lower === 'paused') return 'paused';
  if (lower === 'dead') return 'dead';
  return 'not_found';
}

function mapInspectHealth(health?: string, status?: string): 'healthy' | 'unhealthy' | 'starting' | 'none' {
  // Docker retains its last probe after a stop. That historical verdict must
  // not be presented as a current measurement in CLI, Console or topology.
  if (status?.toLowerCase() !== 'running' || !health) return 'none';
  if (health === 'healthy') return 'healthy';
  if (health === 'unhealthy') return 'unhealthy';
  if (health === 'starting') return 'starting';
  return 'none';
}

/**
 * Exported for tests only.
 *
 * `describeContainerFailure` is a pure function over an inspect payload, and
 * the payloads worth testing are the ones a live Docker will not produce on
 * demand — a refused port bind, an OOM kill.
 */
export const __test__ = { describeContainerFailure, portArg };

export interface DockerInventory {
  containers: Array<{ name: string; running: boolean; health?: string; labels: Record<string, string>; observation: ContainerState; ports: Array<{ host: number; bindHost?: string }> }>;
  images: string[];
  volumes: string[];
}

/** Bounded, read-only host inventory, including unmanaged containers that can conflict with a plan. */
let pendingDockerInventory: Promise<DockerInventory> | undefined;
export async function readDockerInventory(): Promise<DockerInventory> {
  if (pendingDockerInventory) return pendingDockerInventory;
  pendingDockerInventory = inspectDockerInventory();
  try { return await pendingDockerInventory; } finally { pendingDockerInventory = undefined; }
}
async function inspectDockerInventory(): Promise<DockerInventory> {
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const run = promisify(execFile);
  const read = async (args: string[]) => (await run('docker', args, { encoding: 'utf8', timeout: 15_000, maxBuffer: 16 * 1024 * 1024 })).stdout;
  const [ids, images, volumes] = await Promise.all([
    read(['ps', '-aq']), read(['image', 'ls', '--no-trunc', '--digests', '--format', '{{json .}}']),
    read(['volume', 'ls', '--format', '{{.Name}}']),
  ]);
  const names = ids.trim().split('\n').filter(Boolean);
  const inspected = names.length ? await inspectContainers(names, true) : [];
  if (inspected.length !== names.length) throw new Error('Incomplete Docker snapshot');
  return {
    containers: inspected.map(info => ({
      name: String(info.Name).replace(/^\//, ''), running: info.State?.Running === true,
      observation: containerObservation(info, info.Name, true),
      health: info.State?.Health?.Status, labels: info.Config?.Labels ?? {},
      ports: Object.values(info.NetworkSettings?.Ports ?? {}).flatMap(bindings =>
        (Array.isArray(bindings) ? bindings : []).map(binding => ({ host: Number(binding.HostPort), bindHost: String(binding.HostIp) }))),
    })),
    images: images.trim().split('\n').filter(Boolean).flatMap(line => {
      const image = JSON.parse(line);
      // Only the ID column can establish a local sha256: reference. A tag
      // in a repository named "sha256" must not stand in for that ID.
      const references = [String(image.ID), `${image.Repository}@${image.Digest}`];
      if (image.Repository !== 'sha256') references.push(`${image.Repository}:${image.Tag}`);
      return references;
    }),
    volumes: volumes.trim().split('\n').filter(Boolean),
  };
}
/** A wildcard Docker binding reserves this port on every interface. */
export function hostPortsOverlap(a: { host: number; bindHost?: string }, b: { host: number; bindHost?: string }): boolean {
  return a.host === b.host && (!a.bindHost || !b.bindHost || a.bindHost === b.bindHost ||
    ['0.0.0.0', '::'].includes(a.bindHost) || ['0.0.0.0', '::'].includes(b.bindHost));
}
