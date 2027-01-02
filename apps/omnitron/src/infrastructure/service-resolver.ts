/**
 * Service Resolver — Converts high-level InfrastructureConfig into
 * low-level ResolvedContainer specs ready for Docker.
 *
 * This is the core abstraction that translates declarative config:
 *   { postgres: { databases: { main: {}, storage: {} }, port: 5432 } }
 * Into concrete Docker container definitions:
 *   { name: 'omnitron-postgres', image: 'postgres:17-alpine', ports: [...], env: [...] }
 */

import fs from 'node:fs';
import path from 'node:path';
import { AsyncLocalStorage } from 'node:async_hooks';

import { configFilesHash, type ConfigFile } from './config-payload.js';
import { assertArtifactVolumesBound } from './config-normalizer.js';
import { healthDurationNs, startupBudget, stopGrace } from './container-lifecycle.js';
import { shellEscape } from '../shared/shell-escape.js';
import { gatewayStaticLinkName } from '../services/static-carry-forward.js';
import { CONFIG_ROOT_PREFIX, shippedMountPath } from './shipped-config.js';
import { bindService, networkVariant, validateServiceOverrides } from './service-binding.js';
import { internalNetworkSpec, validateInternalNetwork } from './internal-network.js';
import { DEFAULT_PORT_BIND_HOST } from './types.js';
import { OMNITRON_HOME } from '../config/defaults.js';
import { consoleContainerName, CONSOLE_INSTANCE_LABEL } from '../webapp/console-container.js';

import type {
  InfrastructureConfig,
  GatewayServiceConfig,
  ResolvedContainer,
  IServiceHealthCheck,
  IServiceRequirement,
  IDockerServiceConfig,
  IServiceOverride,
  ContainerHealthCheck,
} from './types.js';

/**
 * Container naming: {project}-{stack}-{service}
 * Examples: myproj-dev-postgres, myproj-dev-redis, myproj-test-minio
 * Omnitron's own containers: omnitron-pg, omnitron-nginx (no project/stack prefix)
 *
 * Docker labels for stack grouping (Docker Desktop groups containers visually):
 *   com.docker.compose.project = omnitron-{project}-{stack}
 *   com.docker.compose.service = {service}
 *   omnitron.project = {project}
 *   omnitron.stack = {stack}
 */
interface InfrastructureScope {
  prefix: string;
  labels: Record<string, string>;
}
const infrastructureScopes = new AsyncLocalStorage<InfrastructureScope>();
let CONTAINER_PREFIX = 'omnitron';

/** Concurrent operations own their names/networks/volumes; ownerless work starts clean. */
export function withInfrastructureScope<T>(project: string | undefined, stack: string | undefined, work: () => T): T {
  if ((project === undefined) !== (stack === undefined))
    throw new Error('Infrastructure ownership requires project and stack together');
  const labels: Record<string, string> =
    project === undefined
      ? {}
      : {
          'omnitron.project': project,
          'omnitron.stack': stack!,
          'com.docker.compose.project': `omnitron-${project}-${stack}`,
        };
  return infrastructureScopes.run({ prefix: project === undefined ? 'omnitron' : `${project}-${stack}`, labels }, work);
}

/** Set the container prefix for project-scoped infrastructure */
export function setContainerPrefix(project: string, env: string): void {
  const scope = infrastructureScopes.getStore();
  if (scope) scope.prefix = `${project}-${env}`;
  else CONTAINER_PREFIX = `${project}-${env}`;
}

/** Get current prefix */
export function getContainerPrefix(): string {
  return infrastructureScopes.getStore()?.prefix ?? CONTAINER_PREFIX;
}

/**
 * A named volume two services of one stack mount by the same name:
 * `source: 'shared:gateway-socket'` is `<prefix>-gateway-socket` wherever it
 * is declared.
 *
 * Every other named volume is its service's — `<prefix>-<service>-<key>`,
 * whatever its `source` says — so nothing a stack could write gave two
 * containers one volume. The onion needed exactly that: Tor resolved
 * `sample-test-gateway` once, at start, and on 2026-09-26 a deploy gave the
 * gateway's old address to Nominatim; for ~10 minutes the onion served
 * Nominatim's Apache and nobody could sign in. A unix socket on a volume
 * both containers mount has no address to go stale.
 */
export const SHARED_VOLUME_PREFIX = 'shared:';

type DeclaredVolume = string | { source: string; target: string; readonly?: boolean };

/** A declared volume as docker mounts it for `service`: shared, bound, or the service's own. */
function resolveNamedOrBound(
  service: string,
  key: string,
  vol: DeclaredVolume
): { source: string; target: string; readonly?: boolean } {
  if (typeof vol === 'string') return { source: `${getContainerPrefix()}-${service}-${key}`, target: vol };
  const shared = vol.source.startsWith(SHARED_VOLUME_PREFIX) ? vol.source.slice(SHARED_VOLUME_PREFIX.length) : null;
  if (shared !== null && !/^[a-z0-9][a-z0-9_.-]*$/.test(shared)) {
    // Docker would refuse the name anyway; saying which declaration it was is
    // the useful part.
    throw new Error(
      `Volume "${key}" of ${service}: "${vol.source}" does not name a shared volume (lower-case letters, digits, «_.-»)`
    );
  }
  const isBindMount = vol.source.startsWith('/') || vol.source.startsWith('.');
  const entry: { source: string; target: string; readonly?: boolean } = {
    source:
      shared !== null
        ? `${getContainerPrefix()}-${shared}`
        : isBindMount
          ? vol.source
          : `${getContainerPrefix()}-${service}-${key}`,
    target: vol.target,
  };
  if (vol.readonly) entry.readonly = vol.readonly;
  return entry;
}

/**
 * Where to PUBLISH the gateway, which is not where it listens.
 *
 * After preset expansion `ports` holds CONTAINER ports — openresty's
 * `defaultPorts.http` is 80, because that is what the image listens on — and
 * a port named in the config becomes a HOST mapping under
 * `docker.portMappings`. Reading `ports.http` takes the first for the second,
 * so a stack asking for 8080 gets a gateway published on 80.
 *
 * Measured on the dev stand: `omnitron.config.ts` declares
 * `gateway.ports.http = 8080` and its own comment says ":8080" three times,
 * while `sample-dev-gateway` published `80/tcp -> 0.0.0.0:80`. The consequence
 * is quiet rather than loud — a browser arriving on :80 sends
 * `Origin: http://localhost` with no port, which is not in the gateway's
 * allow-list, so the portal cannot call the API through it at all. The portal
 * is reachable on 7080, so nothing complained.
 *
 * `resolveServiceRequirement` has read it correctly all along:
 * `host: docker.portMappings?.[name] ?? containerPort`. Same expression here,
 * because it is the same question — and a port the preset does not declare
 * really is a container port, which is why the fallback is not a mistake.
 */
export function gatewayHostPort(
  service:
    | {
        ports?: Record<string, number> | undefined;
        docker?: { portMappings?: Record<string, number> | undefined } | undefined;
      }
    | undefined,
  legacy: { port?: number | undefined } | undefined
): number {
  return service?.docker?.portMappings?.['http'] ?? service?.ports?.['http'] ?? legacy?.port ?? 8080;
}

function containerName(service: string): string {
  return `${getContainerPrefix()}-${service}`;
}

/**
 * How one managed container reaches another.
 *
 * Every container omnitron provisions joins the stack's named network, and
 * the network exists so they can address each other by name — the comment on
 * `networkName` below says exactly that. The gateway did not: it was given
 * `host.docker.internal` and the HOST-published port, and went out to the
 * host and back.
 *
 * That works on a developer's Mac, where `host.docker.internal` reaches the
 * host's loopback. It cannot work on a Linux node, where `host-gateway`
 * resolves to the docker0 bridge address and omnitron publishes every managed
 * port on `127.0.0.1` — deliberately, so a container is not reachable from
 * the LAN. Measured on the test node: the gateway sat on 172.19.0.2, redis on
 * 172.19.0.4 of the same network, and every request the gateway served spent
 * 200ms on `lua tcp socket connect timed out, upstream: 172.17.0.1:6379`
 * before failing open. The hardening that bound the ports closed this path,
 * and the only evidence was a warning nobody was reading.
 *
 * The port is the CONTAINER port for the same reason the host is a container
 * name: a stack whose redis is published on 6380 still listens on 6379
 * inside. Host and port are one decision and are answered here together,
 * because answering half of it is how a correct name ends up on the wrong
 * port.
 */
export function containerEndpoint(service: string, containerPort: number): { host: string; port: number } {
  return { host: containerName(service), port: containerPort };
}

/** Redis, as a container on the stack network sees it. */
export const REDIS_CONTAINER_PORT = 6379;

/** Provisioning and cold preview must bind the same endpoint in the stack's namespace. */
export function receiverGatewayRedis(db: number, password?: string) {
  return { ...containerEndpoint('redis', REDIS_CONTAINER_PORT), db, ...(password && { password }) };
}

/**
 * Convention-derived managed network name.
 *
 * Every container provisioned by omnitron lives on a named bridge network
 * (instead of docker's default `bridge`). This is the central piece that
 * eliminates a whole class of failures we observed in production:
 *
 *   - Docker's default `bridge` accumulates **phantom endpoint records**
 *     after dockerd restarts (host sleep/wake on macOS, dockerd crash).
 *     Recreating any container by name then fails with
 *     `endpoint with name X already exists in network bridge` — and
 *     `docker network disconnect -f bridge X` reports "not found" because
 *     the endpoint is dangling in dockerd's internal state, not actually
 *     attached. A named network has no such global pollution; if it gets
 *     corrupted we can blow it away and rebuild it without touching every
 *     other container on the host.
 *   - Inter-service DNS-by-name only works on named networks, so apps that
 *     need to reach `postgres:5432` from another container can do so
 *     without leaking host ports.
 *
 * Convention `${project}_default` matches what docker-compose creates by
 * default for `${project}` → seamless coexistence with compose-managed
 * adjacent infrastructure.
 */
export function getManagedNetwork(): string {
  return `${getContainerPrefix()}_default`;
}

/**
 * Stamp the managed network onto a container spec when it doesn't already
 * declare one. Centralised so every resolver — preset and built-in alike —
 * gets the same defaults without each having to remember.
 */
export function applyManagedDefaults(spec: ResolvedContainer): ResolvedContainer {
  if (spec.network === undefined) spec.network = getManagedNetwork();

  // Published ports bind to loopback unless a container asks otherwise.
  //
  // Docker's default is every interface, and Docker's iptables rules are
  // inserted ahead of ufw's — so a published port is reachable from the
  // internet despite the host firewall. This example uses a documentation
  // address to illustrate a host whose ufw rules allow only 22/tcp.
  //
  //     nc -vz 203.0.113.185 9700   → timed out (ufw, as configured)
  //     nc -vz 203.0.113.185 5480   → OPEN      (docker, straight past it)
  //
  // 5480 is omnitron's own Postgres. An operator who reads their firewall
  // rules and concludes the database is private is reading a control that
  // does not cover it, which is the worst kind of wrong: a check that
  // answers confidently about something it cannot see.
  //
  // The applications that use these containers run on the same host and
  // reach them over loopback. Anything further away comes through
  // omnitron's own transport, which is authenticated. So the default costs
  // nothing and the exposure had no beneficiary.
  //
  // A container that genuinely must be reachable says so by setting
  // `bindHost` — a deliberate line in a config, reviewable in a diff.
  for (const port of spec.ports ?? []) {
    if (port.bindHost === undefined) port.bindHost = DEFAULT_PORT_BIND_HOST;
  }

  return spec;
}

/**
 * Stack ownership labels — injected into every stack-scoped container.
 * Used by orphan reconciliation on daemon startup to identify
 * containers that belong to a specific project/stack.
 */
let STACK_LABELS: Record<string, string> = {};

/** Set stack labels for subsequent container creation calls */
export function setStackLabels(project: string, stack: string): void {
  const labels = {
    'omnitron.project': project,
    'omnitron.stack': stack,
    // Docker Desktop groups containers by com.docker.compose.project label
    'com.docker.compose.project': `omnitron-${project}-${stack}`,
  };
  const scope = infrastructureScopes.getStore();
  if (scope) scope.labels = labels;
  else STACK_LABELS = labels;
}

/** Clear stack labels (for internal/global containers) */
export function clearStackLabels(): void {
  const scope = infrastructureScopes.getStore();
  if (scope) scope.labels = {};
  else STACK_LABELS = {};
}

/** Get current stack labels */
function stackLabels(): Record<string, string> {
  return { ...(infrastructureScopes.getStore()?.labels ?? STACK_LABELS) };
}

// =============================================================================
// Service Requirement → ResolvedContainer (generic resolver for ALL services)
// =============================================================================

/**
 * Resolve an app-declared IServiceRequirement into a ResolvedContainer.
 * Applies networkMode variant selection and stack-level overrides.
 *
 * Returns null if:
 * - No Docker config (external-only service)
 * - Service is disabled by stack override
 * - Stack override provides an external address
 */
/**
 * An HTTP probe that works in the image it runs in.
 *
 * `curl -sf` was the generic form, and alpine-based images do not ship curl.
 * Measured on the gateway: `/bin/sh: curl: not found`, exit 1, every ten
 * seconds forever — a container serving traffic correctly (the onion in
 * front of it answered 200) reported `unhealthy` for its whole life, and
 * `provisionStack` reported the stack NOT ready because of it.
 *
 * The lesson was already learned once in this file: `resolveOmnitronNginx`
 * uses wget with a comment saying curl is not in the image. It was learned
 * for one container and not for the generic path every other service takes.
 *
 * Tries curl, then wget, then falls back to failing. Both spellings, because
 * busybox wget and GNU wget disagree about flags but agree about these:
 * `-q` quiet, `-O -` to stdout, `-T` timeout.
 */
/**
 * Which port an HTTP health check should knock on.
 *
 * The probe was `http://localhost<path>` — port 80, always. The gateway
 * listens on 8080, so the check connected to nothing:
 *
 *     wget: can't connect to remote host: Connection refused
 *
 * on a container that was serving correctly on its own port, through an
 * onion address that answered 200. Every service whose port is not 80 had
 * an unanswerable health check, and an unanswerable check is a permanent
 * negative — `provisionStack` reported the stack not ready because of it.
 *
 * A check may name its port, as the jsonrpc one already does. Otherwise the
 * service's own: `http` by convention, then whatever single port it
 * declares — a service with one port cannot mean another.
 */
function healthPort(check: NonNullable<IServiceRequirement['healthCheck']>, ports?: Record<string, number>): number {
  const named = (check as { port?: string }).port;
  if (named && ports?.[named]) return ports[named]!;
  if (ports?.['http']) return ports['http'];

  const declared = Object.values(ports ?? {});
  if (declared.length === 1) return declared[0]!;

  // Several ports and no way to choose: 80 is the convention, and saying so
  // here is better than an arbitrary pick that happens to work once.
  return 80;
}

function httpProbe(url: string): string {
  return (
    `curl -sf --max-time 5 ${url} >/dev/null 2>&1 ` +
    `|| wget -q -O /dev/null -T 5 ${url} >/dev/null 2>&1 ` +
    '|| exit 1'
  );
}

export function resolveServiceRequirement(
  serviceName: string,
  requirement: IServiceRequirement,
  override?: IServiceOverride,
  appName?: string,
  /** Where each service's shipped config directory is on THIS machine — see `shipped-config.ts`. */
  configRoots?: ReadonlyMap<string, string>
): ResolvedContainer | null {
  // A container only for a service this stack runs as one — not one it
  // disables, reaches elsewhere, or runs on the node as a system service
  // (`bindService`).
  const binding = bindService(requirement, override);
  if (binding.provisioning !== 'docker') return null;

  const baseDocker = requirement.docker;
  if (!baseDocker) return null;

  // Deep-merge: base → networkMode variant → stack override
  let docker: IDockerServiceConfig = { ...baseDocker };

  // The stack's answer first: an application declares the network that is
  // right on a laptop, and a stack is the scope that knows when it is not.
  const variant = networkVariant(baseDocker, binding.networkMode);
  if (variant) docker = deepMergeDocker(docker, variant);

  if (override?.docker) {
    docker = deepMergeDocker(docker, override.docker);
  }

  // Resolve image
  const image = docker.image ?? docker.build?.tag ?? `${serviceName}:latest`;

  // The ports the service listens on in this stack's network are the
  // container's (`bindService`); `docker.portMappings` says where each is published.
  const ports = binding.publishedPorts
    ? Object.entries(binding.publishedPorts).map(([name, host]) => ({ host, container: binding.ports[name]! }))
    : Object.entries(binding.ports).map(([name, container]) => ({ host: docker.portMappings?.[name] ?? container, container }));

  // Resolve volumes
  const shippedRoots = new Set<string>();
  const volumes = Object.entries(docker.volumes ?? {}).map(([name, vol]) => {
    if (typeof vol !== 'string' && vol.source.startsWith(CONFIG_ROOT_PREFIX)) {
      // The node's copy of a directory the master shipped. Unresolved — no
      // copy arrived — it stays as it is, and docker refuses it by name.
      const local = shippedMountPath(vol.source, configRoots);
      if (local) shippedRoots.add(local.root);
      const entry: { source: string; target: string; readonly?: boolean } = {
        source: local?.path ?? vol.source,
        target: vol.target,
      };
      if (vol.readonly) entry.readonly = vol.readonly;
      return entry;
    }
    return resolveNamedOrBound(serviceName, name, vol);
  });

  // Convert IServiceHealthCheck → ContainerHealthCheck
  const internal = typeof docker.network === 'object' && docker.network?.internal === true;
  let declaredCheck = requirement.healthCheck;
  if (override?.internalProbeAuth) {
    const rpc = declaredCheck?.jsonrpc;
    if (!internal || declaredCheck?.type !== 'jsonrpc' || !rpc || docker.healthCheck ||
        !Object.hasOwn(binding.ports, rpc.port) || (rpc.probeNetrcAuth && rpc.probeNetrcAuth !== override.internalProbeAuth))
      throw Error('internalProbeAuth requires an unambiguous declared JSON-RPC probe on an internal service');
    // Resolve the same endpoint as the original check. The original account
    // or cookie belongs to a different network and must never be inherited.
    declaredCheck = { ...declaredCheck, jsonrpc: {
      port: rpc.port, method: rpc.method, ...(rpc.path !== undefined && { path: rpc.path }),
      boundedProbe: true, requireResult: true, resultProfile: 'strict-v1',
      probeNetrcAuth: override.internalProbeAuth, probeNetrcFile: '/run/probe/health.netrc',
    } };
  }
  const probe = declaredCheck?.jsonrpc;
  const internalProbeNetrc = internal && probe?.probeNetrcAuth !== undefined;
  if (internal && probe?.auth !== undefined)
    throw Error('Internal JSON-RPC probes cannot use inline authentication');
  if (internalProbeNetrc) {
    const mount = docker.volumes?.['probe-netrc'];
    if (docker.healthCheck || declaredCheck?.type !== 'jsonrpc' ||
        !probe.boundedProbe || !probe.requireResult || probe.resultProfile !== 'strict-v1' ||
        !['basic', 'digest'].includes(probe.probeNetrcAuth!) || probe.probeNetrcFile !== '/run/probe/health.netrc' ||
        !mount || typeof mount === 'string' || mount.source !== 'probe-netrc' || mount.readonly !== true ||
        mount.target !== '/run/probe')
      throw Error('Internal probeNetrcAuth requires strict-v1 and the dedicated read-only probe-netrc volume');
  } else if (!docker.healthCheck && declaredCheck?.type === 'jsonrpc' && probe?.probeNetrcAuth !== undefined) {
    const file = probe.probeNetrcFile;
    const parent = typeof file === 'string' ? path.posix.dirname(file) : '';
    const mounts = volumes.filter(vol => path.posix.resolve('/', vol.target) === parent);
    if (!probe.boundedProbe || probe.auth !== undefined || !['basic', 'digest'].includes(probe.probeNetrcAuth) ||
        !file || !parent.startsWith('/') || parent === '/' || file !== path.posix.join(parent, 'health.netrc') ||
        mounts.length !== 1 || !mounts.some(vol => vol.readonly && vol.target === parent && path.isAbsolute(vol.source)) ||
        volumes.some(vol => path.posix.resolve('/', vol.target) === file))
      throw Error('JSON-RPC probeNetrcAuth requires a dedicated read-only directory bind for health.netrc and no inline auth');
  }
  const healthCheck = docker.healthCheck ?? convertHealthCheck(declaredCheck, binding.ports);

  const ownershipLabels: Record<string, string> = {
    'omnitron.managed': 'true',
    'omnitron.service': serviceName,
    'com.docker.compose.service': serviceName,
    ...(appName && { 'omnitron.app': appName }),
    ...stackLabels(),
  };
  for (const [key, value] of Object.entries(docker.labels ?? {})) {
    if ((key.startsWith('omnitron.') || key === 'com.docker.compose.project' || key === 'com.docker.compose.service') &&
        ownershipLabels[key] !== value) {
      throw new Error(`Docker label '${key}' is reserved for Omnitron ownership`);
    }
  }
  const startupTimeout = override?.startupTimeout === undefined ? requirement.startupTimeout : override.startupTimeout;
  const network = internalNetworkSpec(docker.network, ownershipLabels);
  const spec = applyManagedDefaults({
    name: containerName(serviceName),
    image,
    ports,
    environment: docker.environment ?? {},
    volumes,
    command: docker.command,
    entrypoint: docker.entrypoint,
    critical: override?.critical === true || (requirement.critical ?? true),
    ...(startupTimeout !== undefined && { startupTimeout: startupBudget(startupTimeout) }),
    ...(docker.stopTimeoutSeconds !== undefined && { stopTimeoutSeconds: stopGrace(docker.stopTimeoutSeconds) }),
    healthCheck,
    labels: { ...docker.labels, ...ownershipLabels },
    // Internal services need the owner's process and volume checks before every start.
    restart: network.internalNetwork && docker.restart === undefined ? 'no' : docker.restart ?? 'unless-stopped',
    shmSize: docker.shmSize,
    resources: docker.resources,
    ...(docker.extraHosts && docker.extraHosts.length > 0 ? { extraHosts: docker.extraHosts } : {}),
    // Service requirement can override the managed network when it has
    // a legitimate reason (host-net for low-latency wallet RPC, isolated
    // network for security boundary, etc.). When unset, applyManagedDefaults
    // stamps in the project-wide bridge.
    ...network,
    ...(internalProbeNetrc && { internalProbeNetrc: true }),
  });
  validateInternalNetwork(spec);
  // The content of what it mounts from shipped directories, so a changed
  // script recreates the container — the same reason as the gateway's.
  for (const root of shippedRoots) {
    const digest = mountedConfigDigest(root, spec.volumes);
    if (digest)
      spec.configDigest = spec.configDigest
        ? configFilesHash([
            { path: 'a', content: spec.configDigest, mode: '644' },
            { path: 'b', content: digest, mode: '644' },
          ])
        : digest;
  }
  return spec;
}

/**
 * Resolve all app-declared infrastructure services into ResolvedContainer[].
 * Respects dependsOn ordering — dependencies come first.
 */
export function resolveAppInfrastructure(
  infrastructure: Record<string, IServiceRequirement>,
  overrides?: Record<string, IServiceOverride>,
  appName?: string,
  configRoots?: ReadonlyMap<string, string>
): ResolvedContainer[] {
  validateServiceOverrides(overrides);
  const containers: ResolvedContainer[] = [];
  const resolved = new Set<string>();
  const pending = new Map(Object.entries(infrastructure));

  // Topological sort by dependsOn
  const resolve = (name: string, req: IServiceRequirement): void => {
    if (resolved.has(name)) return;
    resolved.add(name);

    // Resolve dependencies first
    for (const dep of req.dependsOn ?? []) {
      const depReq = pending.get(dep);
      if (depReq) resolve(dep, depReq);
    }

    const shared = overrides?.[name];
    const scoped = overrides?.[`${appName}/${name}`];
    // Selecting an app-specific configuration cannot drop a stack-wide readiness requirement.
    const override = scoped && shared?.critical ? { ...scoped, critical: true as const } : scoped ?? shared;
    const container = resolveServiceRequirement(name, req, override, appName, configRoots);
    if (container) containers.push(container);
  };

  for (const [name, req] of pending) {
    resolve(name, req);
  }

  return containers;
}

// jq's object parser silently keeps the last repeated field. In its streaming
// representation a scalar or empty container has one [path, value] event.
// A non-empty container ends with [path-to-last-child]. Count a field exactly
// once in either form, including escaped spellings and disjoint object values.
const strictReply = `
  reduce inputs as $event ({seen:{}, phase:0};
    $event[0] as $path | ($path | length) as $depth | $path[0] as $key |
    if .phase > 0 then
      if .phase == 1 and $event == [[],200] then .phase = 2
      elif .phase == 2 and $event == [[],0] then .phase = 3
      else error("transport") end
    elif $depth == 0 or $depth > 64 or ($key | type) != "string" then error("object")
    elif ($event[1] | type) == "number" and ($event[1] | (isfinite | not) or isnan) then error("number")
    elif $depth == 1 and ($event | length) == 1 then .phase = 1
    elif ($depth == 1 and ($event | length) == 2) or ($depth == 2 and ($event | length) == 1) then
      if .seen[$key] or $key == "error" or
         ($key == "id" and $event[1] != "health") or
         ($key == "jsonrpc" and $event[1] != "2.0") or
         ($key == "result" and $depth == 1 and $event[1] == null)
      then error("field") else .seen[$key] = true end
    else . end)
  | .phase == 3 and .seen.id and .seen.jsonrpc and .seen.result
`;

/** Docker times out the shell. Replace it with the probe and budget for
 * startup and teardown. curl treats a timeout of zero as unlimited. */
function boundedRpcProbe(rpc: NonNullable<IServiceHealthCheck['jsonrpc']>,
  port: string | number, timeout: string): string {
  const ns = healthDurationNs(timeout);
  if (!ns || ns < 2_000_000) throw Error('Bounded JSON-RPC health checks require a timeout of at least 2ms');
  const strict = rpc.resultProfile === 'strict-v1';
  if (strict && ns < 1_000_000_000) throw Error('Strict JSON-RPC health checks require a timeout of at least 1s');
  const totalMs = Math.floor(ns / 1e6 * (strict ? 0.7 : 0.8));
  const connectMs = Math.min(2000, Math.max(1, Math.floor(totalMs / 2)));
  if (!/^\d{1,5}$/.test(String(port)) || Number(port) < 1 || Number(port) > 65535)
    throw Error('Bounded JSON-RPC health checks require a resolved container port');
  const route = rpc.path ?? '/json_rpc';
  if (typeof route !== 'string' || (route && !route.startsWith('/')) || /[\r\n\0]/.test(route) ||
      typeof rpc.method !== 'string' || !rpc.method.length)
    throw Error('Invalid bounded JSON-RPC health check endpoint');
  const file = rpc.probeNetrcFile;
  if (rpc.auth?.type !== undefined && rpc.auth.type !== 'basic' && rpc.auth.type !== 'digest')
    throw Error('Bounded JSON-RPC health checks support Basic or Digest authentication');
  if (rpc.auth || rpc.probeNetrcAuth ? typeof file !== 'string' || !file.startsWith('/') || /[\r\n\0]/.test(file) : file !== undefined)
    throw Error('Bounded authenticated JSON-RPC health checks require a container netrc path');
  const body = JSON.stringify({ jsonrpc: '2.0', id: 'health', method: rpc.method });
  const command = [
    'curl -q -sf --globoff --noproxy', "'*'",
    rpc.requireResult ? "--max-filesize 65536 --write-out '\\n%{http_code}\\n'" : '--output /dev/null',
    '--connect-timeout', String(connectMs / 1000), '--max-time', String(totalMs / 1000),
    ...(file ? ['--netrc-file', shellEscape(file), (rpc.probeNetrcAuth ?? rpc.auth?.type) === 'digest' ? '--digest' : '--basic'] : []),
    '-X POST', shellEscape('http://localhost:' + port + route), "-H 'Content-Type: application/json'", '-d', shellEscape(body),
  ].join(' ');
  if (!rpc.requireResult) return 'exec ' + command;

  if (strict) {
    // Keep a separate watchdog alive even if the runtime kills just the
    // outer shell. GNU timeout signals its whole group, including a blocked
    // parser. No --foreground, retry, or second term/kill grace interval.
    const limit = Math.floor(ns / 1e6 * 0.8) / 1000;
    const pipe = '{ ' + command + '; printf \'\\n%s\\n\' "$?"; } | jq -ne --stream ' + shellEscape(strictReply);
    return 'exec >/dev/null 2>&1; LC_ALL=C timeout --signal=KILL ' + limit + ' /bin/sh -c ' + shellEscape(pipe) + '; exit "$?"';
  }

  // A POSIX pipeline returns only the last exit code. Send the transport
  // status after the response and HTTP code, even for truncated transfers.
  // Neither the body nor a parse diagnostic belongs in argv or health logs.
  const valid = 'length == 3 and .[2] == 0 and .[1] == 200 and ' +
    '(.[0] | type == "object" and .jsonrpc == "2.0" and .id == "health" and ' +
    '(has("error") | not) and has("result") and .result != null and ' +
    'all(.. | numbers; isfinite and (isnan | not)))';
  return '{ ' + command + '; printf \'\\n%s\\n\' "$?"; } | jq -es ' + shellEscape(valid) + ' >/dev/null 2>&1';
}

/** Convert IServiceHealthCheck to Docker ContainerHealthCheck */
function convertHealthCheck(
  check?: IServiceRequirement['healthCheck'],
  ports?: Record<string, number>
): ContainerHealthCheck | undefined {
  if (!check) return undefined;

  // One helper per default, not one helper for every duration field. A
  // single `(s) => s ?? '30s'` used to serve all three, which gave `timeout`
  // the interval's default: probes ran with a 30s deadline where the type
  // and the documentation both promise 10s, so an unresponsive service was
  // marked unhealthy up to three times later than stated — and with the
  // deadline equal to the gap between probes, they can overlap.
  const everyDefault = (s?: string): string => s ?? '30s';
  const deadlineDefault = (s?: string): string => s ?? '10s';

  switch (check.type) {
    case 'command':
      return {
        test: ['CMD-SHELL', check.target],
        interval: everyDefault(check.interval),
        timeout: deadlineDefault(check.timeout),
        retries: check.retries ?? 5,
        startPeriod: everyDefault(check.startPeriod),
      };
    case 'tcp':
      return {
        test: ['CMD-SHELL', `nc -z localhost ${check.target} || exit 1`],
        interval: everyDefault(check.interval),
        timeout: deadlineDefault(check.timeout),
        retries: check.retries ?? 5,
        startPeriod: everyDefault(check.startPeriod),
      };
    case 'http':
      return {
        test: ['CMD-SHELL', httpProbe(`http://localhost:${healthPort(check, ports)}${check.target}`)],
        interval: everyDefault(check.interval),
        timeout: deadlineDefault(check.timeout),
        retries: check.retries ?? 5,
        startPeriod: everyDefault(check.startPeriod),
      };
    case 'jsonrpc': {
      const portName = check.jsonrpc?.port ?? 'rpc';
      const port = ports?.[portName] ?? portName;
      const rpc = check.jsonrpc;
      if (rpc?.boundedProbe !== undefined && typeof rpc.boundedProbe !== 'boolean')
        throw Error('JSON-RPC boundedProbe must be a boolean');
      if (rpc?.probeNetrcFile !== undefined && !rpc.boundedProbe)
        throw Error('JSON-RPC probeNetrcFile requires boundedProbe');
      if (rpc?.requireResult !== undefined && (typeof rpc.requireResult !== 'boolean' || !rpc.boundedProbe))
        throw Error('JSON-RPC requireResult must be a boolean on a boundedProbe');
      if (rpc?.resultProfile !== undefined && (rpc.resultProfile !== 'strict-v1' || !rpc.boundedProbe || !rpc.requireResult))
        throw Error('JSON-RPC resultProfile must be strict-v1 with boundedProbe and requireResult');
      const timeout = deadlineDefault(check.timeout);
      const timing = {
        interval: everyDefault(check.interval), timeout,
        retries: check.retries ?? 5, startPeriod: everyDefault(check.startPeriod),
      };
      if (rpc?.boundedProbe) return { test: ['CMD-SHELL', boundedRpcProbe(rpc, port, timeout)], ...timing };
      // These exact bytes are part of the existing container's immutable spec.
      const method = check.jsonrpc?.method ?? check.target;
      const auth = check.jsonrpc?.auth;
      const authStr =
        auth && auth.type !== 'cookie'
          ? `-u ${auth.user}:${auth.password} ${auth.type === 'digest' ? '--digest' : ''}`
          : '';
      const rpcPath = check.jsonrpc?.path ?? '/json_rpc';
      return {
        test: [
          'CMD-SHELL',
          `curl -sf ${authStr} -X POST http://localhost:${port}${rpcPath} -H 'Content-Type: application/json' -d '{"jsonrpc":"2.0","id":"health","method":"${method}"}' || exit 1`,
        ],
        ...timing,
      };
    }
    default:
      return undefined;
  }
}

/** Deep merge Docker configs (base + variant/override) */
function deepMergeDocker(base: IDockerServiceConfig, overlay: Partial<IDockerServiceConfig>): IDockerServiceConfig {
  const merged: IDockerServiceConfig = { ...base, ...overlay };
  if (base.environment || overlay.environment) {
    merged.environment = { ...base.environment, ...overlay.environment };
  }
  if (base.portMappings || overlay.portMappings) {
    merged.portMappings = { ...base.portMappings, ...overlay.portMappings };
  }
  if (base.labels || overlay.labels) {
    merged.labels = { ...base.labels, ...overlay.labels };
  }
  // By key, like the environment: an overlay that adds a volume keeps the
  // base's. Replaced wholesale, a stack that gave Tor one more mount would
  // have taken away `/var/lib/tor` — its onion keys, and with them its address.
  if (base.volumes || overlay.volumes) {
    merged.volumes = { ...base.volumes, ...overlay.volumes };
  }
  if (overlay.resources === undefined && base.resources) {
    merged.resources = base.resources;
  }
  return merged;
}

// =============================================================================
// Omnitron Internal PostgreSQL
// =============================================================================

/**
 * Omnitron's own PostgreSQL container for internal data (logs, metrics,
 * alerts, portal users, deployments, cluster state).
 * Runs on port 5480 to avoid conflicting with app PG on 5432.
 */
export function resolveOmnitronPg(options?: {
  port?: number;
  user?: string;
  password?: string;
  image?: string;
}): ResolvedContainer {
  const image = options?.image ?? 'postgres:17-alpine';
  const port = options?.port ?? 5480;
  const user = options?.user ?? 'omnitron';
  const password = options?.password ?? 'omnitron';

  return applyManagedDefaults({
    name: 'omnitron-pg',
    network: 'omnitron_default',
    image,
    ports: [{ host: port, container: 5432 }],
    environment: {
      POSTGRES_USER: user,
      POSTGRES_PASSWORD: password,
      POSTGRES_DB: 'omnitron',
    },
    volumes: [{ source: 'omnitron-pg-data', target: '/var/lib/postgresql/data' }],
    command: [
      'postgres',
      '-c',
      'max_connections=50',
      '-c',
      'shared_buffers=64MB',
      '-c',
      'log_statement=none',
      '-c',
      'log_min_duration_statement=500',
    ],
    healthCheck: {
      test: ['CMD-SHELL', `pg_isready -U ${user} -d omnitron`],
      interval: '5s',
      timeout: '5s',
      retries: 5,
    },
    labels: {
      'omnitron.managed': 'true',
      'omnitron.service': 'omnitron-pg',
      'omnitron.internal': 'true',
    },
    restart: 'unless-stopped',
    shmSize: '128m',
  });
}

// =============================================================================
// Omnitron Nginx (Webapp + API Gateway)
// =============================================================================

/**
 * Omnitron's nginx container serving:
 * - Static webapp files from /usr/share/nginx/html (webapp dist/)
 * - API gateway: /api/* → daemon Netron HTTP (internal port)
 * - WebSocket proxy for real-time features
 *
 * Port 9800 (public) → nginx → port 9801 (internal daemon HTTP)
 */
/**
 * A digest of every file a container mounts from under `root`.
 *
 * `configFilesHash` was written for this — its docblock says it is «folded
 * into the container's spec hash by the caller, so a changed template
 * recreates the container» — and had no caller. So a node wrote each new
 * nginx.conf over the old one and kept serving the old one: the gateway
 * renders its template once, at start, and a reconcile that compares volume
 * PATHS saw nothing to do. The test gateway was recreated only when its
 * static bundle changed, which carried the config along by accident.
 *
 * Taken from the volumes themselves rather than a list of file names, so a
 * mount added later is covered without anyone remembering this function.
 * Read from disk on the machine that will run the container: on a node that
 * is the copy just written from the master's payload, on a master the
 * project's own files. Synchronous, because the resolver is — and small: the
 * sample gateway's files are 65 KB, read once per provision.
 *
 * `undefined` when there is nothing under `root` to read, or it cannot be
 * read — the spec hash then stays what it was without this.
 */
export function mountedConfigDigest(root: string, volumes: ResolvedContainer['volumes']): string | undefined {
  const prefix = root.endsWith('/') ? root : `${root}/`;
  const files: ConfigFile[] = [];
  const visit = (abs: string): void => {
    const stat = fs.statSync(abs);
    if (stat.isDirectory()) {
      for (const name of fs.readdirSync(abs).sort()) visit(`${abs}/${name}`);
    } else if (stat.isFile()) {
      // latin1 maps bytes to code units one to one, so the digest sees the
      // bytes the container will, text or not.
      files.push({
        path: abs.slice(prefix.length),
        content: fs.readFileSync(abs, 'latin1'),
        mode: (stat.mode & 0o777).toString(8),
      });
    }
  };
  try {
    for (const v of volumes) {
      // The root itself too: a service may mount its whole shipped directory
      // (`shipped-config.ts`), where the gateway mounts files inside it.
      if (v.source === root || v.source.startsWith(prefix)) visit(v.source);
    }
  } catch {
    return undefined;
  }
  return files.length > 0 ? configFilesHash(files) : undefined;
}

/**
 * Resolve API gateway container (OpenResty + Lua).
 *
 * Mounts project-level nginx configs as read-only bind volumes.
 * Parameterized via env vars — same config works for dev (Docker) and prod (bare-metal).
 *
 * @param config    Gateway service config from omnitron.config.ts
 * @param redisConfig  Stack's Redis connection info (host, port, password)
 * @param projectRoot  Absolute path to project root (for resolving configDir)
 */
/**
 * The gateway's config as the stack declares it: every field `resolveGateway`
 * reads, the preset's block first and the legacy `infrastructure.gateway`
 * after. The stack manager used to hand it two of them — `configDir` and
 * `staticDir` — so `env`, declared on `GatewayServiceConfig` as «passed to the
 * gateway container», reached nothing, and `volumes`, which carries the
 * onion's socket, would have reached nothing either.
 */
export function gatewayConfigOf(
  presetConfig: Readonly<Record<string, unknown>> | undefined,
  legacy: Partial<GatewayServiceConfig> | undefined,
  port: number,
  redisDb: number
): GatewayServiceConfig {
  const pick = <K extends keyof GatewayServiceConfig>(key: K): GatewayServiceConfig[K] | undefined =>
    (presetConfig?.[key] as GatewayServiceConfig[K] | undefined) ?? legacy?.[key];
  const staticDir = pick('staticDir');
  const env = pick('env');
  const volumes = pick('volumes');
  return {
    port,
    configDir: pick('configDir') ?? 'infra/nginx',
    redisDb,
    ...(staticDir ? { staticDir } : {}),
    ...(env ? { env } : {}),
    ...(volumes ? { volumes } : {}),
  };
}

/** Only the OpenResty preset owns the shipped template contract.
 * A service called "gateway" can declare a completely different container.
 */
export function usesGatewayTemplate(service: IServiceRequirement | undefined): boolean {
  return service?._preset === 'openresty';
}

export function resolveGateway(
  config: GatewayServiceConfig,
  redisConfig: { host: string; port: number; db: number; password?: string },
  projectRoot: string
): ResolvedContainer {
  const image = config.image ?? 'openresty/openresty:alpine';
  const port = config.port ?? 8080;
  const redisDb = redisConfig.db;
  const configDir = config.configDir ?? 'infra/nginx';

  // Resolve absolute path to config directory
  // Use join via string concatenation (ESM-safe, avoids sync require)
  const absConfigDir = projectRoot.endsWith('/') ? projectRoot + configDir : projectRoot + '/' + configDir;

  // The frontend, if this stack serves one. Absolute already means "a path on
  // the machine that will run this", which is how a node names its own copy;
  // a relative path is resolved against the project, like the config is.
  const staticDir = config.staticDir;
  const absStaticDir = !staticDir
    ? null
    : staticDir.startsWith('/')
      ? staticDir
      : `${projectRoot.replace(/\/$/, '')}/${staticDir.replace(/^\.\//, '')}`;

  /**
   * Mount the ROOT and serve through the link, when the node sent one.
   *
   * The build directory's path changes with every release, and it is the ONLY
   * field of this spec that does — `mountedConfigDigest` is rooted at the
   * config directory and the node's config root
   * (`~/.omnitron/stack-config/<project>/<stack>/<service>`) is stable. So the
   * container was recreated for every deployment, and that cost **1 s of 000**
   * on the gateway, measured on release 4 (81 s of deploy). Mounting the root
   * instead makes the mount a constant, and the swap of
   * `current-<project>-<stack>` inside it is what changes — atomically, with
   * `rename(2)`, picked up with no reload because nginx resolves `root` per
   * request and this config sets no `open_file_cache`.
   *
   * Only when the node says so. On a master `staticDir` is a path inside the
   * project — sample declares `apps/portal/dist` — and mounting ITS parent would
   * put `src/`, `node_modules` and `vite.config.ts` under the web root, while
   * `current-…` would not exist there at all and the entrypoint would fall
   * back to proxying a Vite that is not running.
   */
  const linkRoot = config.staticLinkRoot;
  const linkName = config.staticLinkName;
  const servesThroughLink = Boolean(linkRoot && linkName);
  const portalMount = servesThroughLink ? linkRoot! : absStaticDir;
  const portalRoot = servesThroughLink ? `/var/www/portal/${linkName}` : '/var/www/portal';

  // Default upstream host — host.docker.internal for Docker, overridable for bare-metal/cluster
  const upstreamHost = 'host.docker.internal';

  const spec = applyManagedDefaults({
    name: containerName('gateway'),
    image,
    ports: [{ host: port, container: 80 }],
    environment: {
      // Redis for maintenance mode + future PoW/rate-limit state.
      //
      // `redisConfig.host`, not a literal: this took the host as a parameter
      // alongside the port, the db and the password, and then ignored that
      // one field. Three of the four came from the caller and the fourth was
      // hard-coded to the developer's machine, which is why nothing in the
      // signature hinted that the gateway could not reach its Redis anywhere
      // else.
      REDIS_HOST: redisConfig.host,
      REDIS_PORT: String(redisConfig.port),
      REDIS_DB: String(redisDb),
      ...(redisConfig.password ? { REDIS_PASSWORD: redisConfig.password } : {}),
      // Upstream backend addresses (envsubst renders nginx.conf template)
      UPSTREAM_MAIN_HOST: upstreamHost,
      UPSTREAM_MAIN_PORT: '3001',
      UPSTREAM_STORAGE_HOST: upstreamHost,
      UPSTREAM_STORAGE_PORT: '3002',
      UPSTREAM_PRICING_HOST: upstreamHost,
      UPSTREAM_PRICING_PORT: '3003',
      UPSTREAM_PAYMENTS_HOST: upstreamHost,
      UPSTREAM_PAYMENTS_PORT: '3004',
      UPSTREAM_MESSAGING_HOST: upstreamHost,
      UPSTREAM_MESSAGING_PORT: '3005',
      UPSTREAM_MESSAGING_WS_HOST: upstreamHost,
      UPSTREAM_MESSAGING_WS_PORT: '3006',
      UPSTREAM_GEO_HOST: upstreamHost,
      UPSTREAM_GEO_PORT: '3007',
      // Where the entrypoint serves `/` from. `/var/www/portal` unless the
      // node mounted the root, in which case the link inside it — so the
      // gateway is pointed at a new build by a symlink swap and not by a new
      // container.
      PORTAL_ROOT: portalRoot,
      // User-supplied env overrides/additions (e.g. PORTAL_DEV_UPSTREAM). Merged
      // last so config can override a preset default when intended.
      ...(config.env ?? {}),
    },
    volumes: [
      // nginx.conf template — rendered by entrypoint via envsubst
      { source: `${absConfigDir}/nginx.conf`, target: '/etc/nginx/templates/nginx.conf', readonly: true },
      // Entrypoint script (envsubst + exec openresty)
      { source: `${absConfigDir}/docker-entrypoint.sh`, target: '/docker-entrypoint.sh', readonly: true },
      // Lua modules (maintenance_check, future PoW)
      { source: `${absConfigDir}/lua`, target: '/etc/nginx/lua', readonly: true },
      // Maintenance mode HTML page
      { source: `${absConfigDir}/maintenance.html`, target: '/etc/nginx/html/maintenance.html', readonly: true },
      // The built frontend, when the stack declares one. `/var/www/portal` is
      // the path nginx.conf serves `/` from whenever `PORTAL_DEV_UPSTREAM` is
      // unset, which is every deployment that has no Vite beside it.
      ...(portalMount ? [{ source: portalMount, target: '/var/www/portal', readonly: true }] : []),
      // What the stack adds — the onion's unix socket above all, on a
      // `shared:` volume the Tor container mounts too.
      ...Object.entries(config.volumes ?? {}).map(([key, vol]) => resolveNamedOrBound('gateway', key, vol)),
    ],
    entrypoint: ['/bin/sh', '/docker-entrypoint.sh'],
    healthCheck: {
      test: [
        'CMD-SHELL',
        '[ -S /usr/local/openresty/nginx/logs/nginx.pid ] || kill -0 $(cat /usr/local/openresty/nginx/logs/nginx.pid 2>/dev/null) 2>/dev/null || exit 1',
      ],
      interval: '10s',
      timeout: '5s',
      retries: 3,
    },
    labels: {
      'omnitron.managed': 'true',
      'omnitron.service': 'gateway',
      'com.docker.compose.service': 'gateway',
      ...stackLabels(),
    },
    restart: 'unless-stopped',
    extraHosts: ['host.docker.internal:host-gateway'],
    resources: config.resources,
  });
  const configDigest = mountedConfigDigest(absConfigDir, spec.volumes);
  if (configDigest) spec.configDigest = configDigest;
  return spec;
}

// =============================================================================
// Omnitron Admin Console (separate from API gateway)
// =============================================================================

/**
 * Nginx container for serving the Omnitron admin console webapp.
 * NOT the API gateway — this is the admin UI on port 9800.
 */
export function resolveOmnitronNginx(options?: {
  port?: number;
  internalApiPort?: number;
  image?: string;
  webappDistPath?: string;
  /** Interface to publish on. Loopback unless the caller says otherwise. */
  bindHost?: string;
}): ResolvedContainer {
  const image = options?.image ?? 'nginx:alpine';
  const port = options?.port ?? 9800;
  const internalPort = options?.internalApiPort ?? 9801;
  const webappDist = options?.webappDistPath;

  const volumes: Array<{ source: string; target: string; readonly?: boolean }> = [];
  if (webappDist) {
    volumes.push({ source: webappDist, target: '/usr/share/nginx/html', readonly: true });
  }

  return applyManagedDefaults({
    name: consoleContainerName(),
    image,
    ports: [{ host: port, container: 80, bindHost: options?.bindHost ?? DEFAULT_PORT_BIND_HOST }],
    environment: {
      OMNITRON_API_HOST: 'host.docker.internal',
      OMNITRON_API_PORT: String(internalPort),
    },
    volumes,
    // Reach the daemon on the host even when we're on a named bridge —
    // wget/curl health probes inside the container need this too.
    extraHosts: ['host.docker.internal:host-gateway'],
    // Use wget (busybox-shipped in nginx:alpine) — `curl` is not in the
    // base image, so the previous CMD-SHELL test was permanently
    // unhealthy on a vanilla alpine nginx until someone bind-mounted curl
    // in. wget is always present.
    //
    // Probe 127.0.0.1 (not `localhost`): musl resolves `localhost` to ::1
    // first, but nginx only `listen 80;` on IPv4, so an IPv6 probe gets
    // ECONNREFUSED and the container is reported permanently unhealthy even
    // though the console is serving fine over IPv4.
    healthCheck: {
      test: ['CMD-SHELL', 'wget -q --spider http://127.0.0.1/ || exit 1'],
      interval: '10s',
      timeout: '5s',
      retries: 3,
    },
    labels: {
      'omnitron.managed': 'true',
      'omnitron.service': 'omnitron-nginx',
      'omnitron.internal': 'true',
      [CONSOLE_INSTANCE_LABEL]: path.resolve(OMNITRON_HOME),
    },
    restart: 'unless-stopped',
  });
}

// =============================================================================
// Master Resolver
// =============================================================================

/**
 * Resolve an InfrastructureConfig into a list of concrete container specs.
 *
 * NEW PATH: if `normalizedServices` is provided, uses the generic resolver
 * for ALL services (postgres, redis, minio, custom — all through resolveServiceRequirement).
 *
 * LEGACY PATH: if `normalizedServices` is not provided, uses old hardcoded resolvers.
 * This will be removed once all callers migrate.
 */
/**
 * Resolve an InfrastructureConfig into concrete container specs.
 * Uses preset-normalized services map — all services go through resolveServiceRequirement().
 */
export function resolveInfrastructure(
  config: InfrastructureConfig,
  normalizedServices?: Record<string, IServiceRequirement>,
  /**
   * Stack overrides — `disabled`, `external`, per-service docker changes.
   *
   * This did not take them, and `resolveAppInfrastructure` was called
   * without them, so `serviceOverrides` was honoured for services an
   * APPLICATION declares and read by nothing for the ones a stack declares.
   * An operator writing `tiles: { disabled: true }` got tiles.
   *
   * Measured on the test server: a stack that disabled the geocoder and the
   * tile server provisioned both — a geocoding database that can reach tens
   * of gigabytes, on a host chosen for a payment system.
   */
  overrides?: Record<string, IServiceOverride>,
  /**
   * Where a service's config files live on THIS machine, by service name.
   *
   * The gateway is not an ordinary preset container: it needs four bind
   * mounts, an entrypoint and fifteen upstream variables, and `resolveGateway`
   * is the only thing that produces them. On a master they come from the
   * project root; on a node there is no project, so the files are sent over
   * and written locally, and this names where.
   *
   * Without it a node built its gateway through the generic preset path —
   * whose own `defaultDocker` comment says "Volumes and entrypoint configured
   * by resolveGateway" — and got bare openresty: an empty `Mounts` array, a
   * null entrypoint, zero UPSTREAM variables, and an onion serving
   * `Welcome to OpenResty!`.
   */
  configRoots?: Map<string, string>,
  gatewayContext?: {
    redis: { host: string; port: number; db: number; password?: string };
    port?: number;
    /** Where each service's static content lives on THIS machine. */
    staticRoots?: Map<string, string>;
    /**
     * The static ROOT per service, when the delivery made a
     * `current-<project>-<stack>` link inside it. Only a NODE sends this: on a
     * master `staticDir` is a path inside the project (sample declares
     * `apps/portal/dist`), and mounting ITS parent would put `src/` and
     * `node_modules` under the web root.
     */
    staticLinkRoots?: Map<string, string>;
  }
): ResolvedContainer[] {
  assertArtifactVolumesBound(config);
  if (!normalizedServices || Object.keys(normalizedServices).length === 0) {
    return [];
  }

  const gatewayRoot = configRoots?.get('gateway');
  if (
    !gatewayRoot ||
    !normalizedServices['gateway'] ||
    !usesGatewayTemplate(normalizedServices['gateway']) ||
    !gatewayContext
  ) {
    return resolveAppInfrastructure(normalizedServices, overrides, undefined, configRoots);
  }

  // One resolver for the gateway, wherever it runs. The rest go through the
  // generic path, which is right for them — with the node's copies of what
  // they mount from shipped directories (`shipped-config.ts`).
  const { gateway: _gateway, ...rest } = normalizedServices;
  const containers = resolveAppInfrastructure(rest, overrides, undefined, configRoots);
  const port = gatewayHostPort(normalizedServices['gateway'] as never, undefined);
  // The stack's whole gateway block — its env and its volumes as on a master
  // (`gatewayConfigOf`) — with the two paths a node names for itself. This
  // road passed port, configDir and staticDir only: on 2026-09-26 the node
  // built sample/test's gateway without GATEWAY_UNIX_SOCKET and without the
  // shared socket volume, Tor pointed at a socket nobody listened on, and the
  // onion was down for ~11 minutes. f0e19089 had fixed the master's road.
  const { staticDir: _declaredStaticDir, ...declared } = gatewayConfigOf(
    normalizedServices['gateway']._presetConfig,
    undefined,
    port,
    gatewayContext.redis.db
  );
  const staticRoot = gatewayContext.staticRoots?.get('gateway');
  const staticLinkRoot = gatewayContext.staticLinkRoots?.get('gateway');
  containers.push(
    resolveGateway(
      {
        ...declared,
        configDir: '.',
        // Absolute: a node names its own copy, not a path relative to a
        // project it does not have.
        ...(staticRoot ? { staticDir: staticRoot } : {}),
        // The project and the stack are not parameters here and do not need
        // to be: `setStackLabels` has already put them where every container
        // of this stack reads them, and the link is spelled by the one
        // function that spells it anywhere.
        ...(staticLinkRoot
          ? {
              staticLinkRoot,
              staticLinkName: gatewayStaticLinkName(
                stackLabels()['omnitron.project'] ?? '',
                stackLabels()['omnitron.stack'] ?? ''
              ),
            }
          : {}),
      },
      gatewayContext.redis,
      gatewayRoot
    )
  );
  return containers;
}
