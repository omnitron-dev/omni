import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { isDeepStrictEqual } from 'node:util';
import { mountSourceMatches, ownedContainerId } from './owned-container.js';
import { DEFAULT_STARTUP_MS, healthDurationNs as duration, laterContainerStart } from './container-lifecycle.js';
import { currentInstanceProbe, nativeProbeBlocker, nativeProbeIssue } from '../shared/native-probe.js';
import { containerObservation, containerResources, containerSpecHash, inspectInternalGroup, inspectStackContainerOwnership, startContainer } from './container-runtime.js';
import { internalGroups } from './internal-network.js';
import { DEFAULT_PORT_BIND_HOST, type ContainerState, type InfrastructureState, type ResolvedContainer } from './types.js';
import { stackDefinitionFingerprint } from '../project/node-stack-stop.js';
import type { ExistingInfrastructureReview } from '../shared/dto/project.js';
import { reviewCheckFailures } from '../shared/command-result.js';

/** Private native input. Environment and commands must never leave this reader. */
type Native = Record<string, any>;
export interface ExistingContainerProbes {
  inspect(names: string[]): Promise<Native[]>;
  image(id: string): Promise<Native>;
  inventory: typeof inspectStackContainerOwnership;
}
const execute = promisify(execFile);
async function inspect(args: string[]): Promise<Native[]> {
  try {
    const { stdout } = await execute('docker', args, { timeout: 15_000, maxBuffer: 32 * 1024 * 1024 });
    const answer: unknown = JSON.parse(stdout);
    if (!Array.isArray(answer)) throw Error();
    return answer;
  } catch { throw new Error('Native Docker inspection is unavailable'); }
}
export const existingContainerProbes: ExistingContainerProbes = {
  inventory: inspectStackContainerOwnership,
  inspect: names => inspect(['container', 'inspect', ...names]),
  image: async id => {
    const images = await inspect(['image', 'inspect', id]);
    if (images.length !== 1 || typeof images[0]?.['Id'] !== 'string') throw Error('Native image identity is unavailable');
    return images[0]!;
  },
};
export async function localBridgeId(name: string): Promise<string> {
  const [network] = await inspect(['network', 'inspect', '--', name]);
  if (!network || network['Name'] !== name || network['Driver'] !== 'bridge' || network['Scope'] !== 'local' ||
      !/^[a-f0-9]{64}$/.test(network['Id'] ?? '')) throw Error(`Cannot verify local Docker bridge ${name}`);
  return network['Id'];
}
const sorted = (values: unknown[]) => values.map(value => JSON.stringify(value)).sort();
const environment = (values: unknown): Record<string, string> => {
  if (!Array.isArray(values) || values.some(value => typeof value !== 'string' || !value.includes('=')))
    throw Error('Native environment is unavailable');
  const entries = values.map(value => [value.slice(0, value.indexOf('=')), value.slice(value.indexOf('=') + 1)]);
  if (new Set(entries.map(([key]) => key)).size !== entries.length) throw Error('Duplicate native environment');
  return Object.fromEntries(entries);
};
const host = (value: unknown) => value === '' || value === undefined || value === '0.0.0.0' ? '*' : value;

function mountsMatch(volumes: ResolvedContainer['volumes'], mounts: Native[], runtime: Native, imageConfig: Native): boolean {
  const declared = new Map(volumes.map(volume => [volume.target, volume]));
  const inherited = Object.keys(imageConfig['Volumes'] ?? {}).filter(target => !declared.has(target));
  const observed = new Map(mounts.map(mount => [mount['Destination'], mount]));
  if (declared.size !== volumes.length || observed.size !== mounts.length || observed.size !== declared.size + inherited.length) return false;
  if (inherited.length) {
    // Docker creates anonymous volumes for image VOLUME destinations. Prove that
    // no explicit mount supplied them. Their exact native identities enter the review digest.
    const binds = volumes.map(v => v.source + ':' + v.target + (v.readonly ? ':ro' : ''));
    if (!isDeepStrictEqual(sorted(runtime['Binds'] ?? []), sorted(binds)) || runtime['Mounts']?.length || runtime['VolumesFrom']?.length ||
        Object.keys(runtime['Tmpfs'] ?? {}).length || (runtime['VolumeDriver'] && runtime['VolumeDriver'] !== 'local')) return false;
    for (const target of inherited) {
      const actual = observed.get(target);
      if (actual?.['Type'] !== 'volume' || actual['Driver'] !== 'local' || !/^[a-f0-9]{64}$/.test(actual['Name'] ?? '') ||
          actual['RW'] !== true || actual['Mode'] !== '') return false;
    }
  }
  return volumes.every(wanted => {
    const actual = observed.get(wanted.target);
    return actual?.['RW'] === !wanted.readonly && mountSourceMatches(wanted.source, {
      source: actual['Source'], type: actual['Type'], name: actual['Name'],
    });
  });
}

/** Compare enforced settings, including image defaults. A historical label is not evidence of drift. */
export function existingContainerMismatch(desired: ResolvedContainer, native: Native, image: Native): string | null {
  return configurationMismatch(desired, native, image) ?? healthMismatch(desired, native, image);
}

function healthMismatch(desired: ResolvedContainer, native: Native, image: Native): string | null {
  const health = native['State']?.Health;
  const imageProbe = image['Config']?.Healthcheck;
  const requiresHealth = health || desired.healthCheck || (imageProbe && imageProbe.Test?.[0] !== 'NONE');
  return requiresHealth && health?.Status !== 'healthy' ? 'native health is not ready' : null;
}

function configurationMismatch(desired: ResolvedContainer, native: Native, image: Native, moduleAttested = false,
  lostEndpoint = false): string | null {
  const config = native['Config'], runtime = native['HostConfig'];
  if (!config || !runtime || !image['Config'] || image['Id'] !== native['Image']) return 'native configuration is incomplete';
  if (!/^sha256:[a-f0-9]{64}$/.test(image['Id'] ?? '')) return 'native image identity is unavailable';
  if (!/^[a-f0-9]{64}$/.test(native['Id'] ?? '') || native['Name'] !== '/' + desired.name) return 'native container identity differs';
  if (typeof native['State']?.StartedAt !== 'string' || !Number.isFinite(Date.parse(native['State'].StartedAt))) return 'native restart generation is unavailable';
  if (!lostEndpoint && (native['State']?.Status !== 'running' || native['State']?.Running !== true)) return 'container is not running';
  if (config['Image'] !== desired.image) return 'image reference differs';
  if (desired.stopTimeoutSeconds !== undefined && config.StopTimeout !== desired.stopTimeoutSeconds) return 'native stop timeout differs';
  if ((config.User ?? '') !== (image['Config'].User ?? '') || (config.WorkingDir ?? '') !== (image['Config'].WorkingDir ?? '') ||
      (config.StopSignal ?? '') !== (image['Config'].StopSignal ?? '') || config.Tty === true || config.OpenStdin === true ||
      runtime.Privileged === true || runtime.ReadonlyRootfs === true || runtime.PublishAllPorts === true || runtime.AutoRemove === true ||
      [runtime.CapAdd, runtime.CapDrop, runtime.Devices, runtime.DeviceRequests].some(value => value?.length) ||
      [runtime.PidMode, runtime.UTSMode, runtime.UsernsMode].some(value => value && value !== 'private')) return 'native runtime options differ';
  if (Object.entries(desired.labels).some(([key, value]) => config.Labels?.[key] !== value)) return 'stack ownership differs';
  // Native mount paths cannot prove which bytes a daemon loaded at creation.
  // Existing intent is usable only when its complete current spec reproduces the receipt.
  // A missing template or unreadable Lua tree leaves the resolver without a digest.
  // A service name alone does not establish that it uses the gateway preset.
  if (!desired.configDigest && desired.labels['omnitron.service'] === 'gateway' &&
      desired.volumes.some(volume => volume.target === '/etc/nginx/templates/nginx.conf') &&
      desired.volumes.some(volume => volume.target === '/docker-entrypoint.sh'))
    return 'mounted gateway configuration cannot be proved without a content digest';
  if (desired.configDigest && !moduleAttested && config.Labels?.['omnitron.spec-hash'] !== containerSpecHash(desired))
    return 'mounted configuration content cannot be proved from this spec receipt';
  if (!isDeepStrictEqual(environment(config.Env), { ...environment(image['Config'].Env ?? []), ...desired.environment })) return 'environment differs';
  const entrypoint = desired.entrypoint ? [desired.entrypoint[0]] : image['Config'].Entrypoint ?? null;
  const args = [...(desired.entrypoint?.slice(1) ?? []), ...(desired.command ?? [])];
  // docker run --entrypoint clears the image CMD, even when no positional arguments follow.
  const command = args.length || desired.entrypoint ? args : image['Config'].Cmd ?? [];
  if (!isDeepStrictEqual(config.Entrypoint ?? null, entrypoint) || !isDeepStrictEqual(config.Cmd ?? [], command)) return 'command or entrypoint differs';
  const wantedPorts = sorted(desired.ports.map(p => [p.container + '/tcp', host(p.bindHost ?? DEFAULT_PORT_BIND_HOST), String(p.host)]));
  const actualPorts = (bindings: Native | undefined) => sorted(Object.entries(bindings ?? {}).flatMap(([port, portBindings]) =>
    (portBindings as Native[] | null)?.map(binding => [port, host(binding['HostIp']), binding['HostPort']]) ?? []));
  // Docker withdraws published endpoints on exit. HostConfig must still
  // declare every binding, even before a controlled start of the same ID.
  const published = actualPorts(native['NetworkSettings']?.Ports);
  if (!isDeepStrictEqual(wantedPorts, actualPorts(runtime.PortBindings)) ||
      ((!lostEndpoint || published.length) && !isDeepStrictEqual(wantedPorts, published))) return 'published ports differ';
  if (!Array.isArray(native['Mounts'])) return 'native mounts are unavailable';
  if (!mountsMatch(desired.volumes, native['Mounts'], runtime, image['Config'])) return 'volume identity or mount permissions differ';
  const network = desired.network ?? 'bridge';
  // Docker retains the original NetworkMode after moving to another bridge, even across a restart.
  const namedBridge = (name: unknown) => typeof name === 'string' && /^[a-z0-9][a-z0-9_.-]*_default$/.test(name);
  const movedHostDatabase = desired.labels['omnitron.internal'] === 'true' && desired.labels['omnitron.service'] === 'omnitron-pg' &&
    namedBridge(runtime.NetworkMode) && namedBridge(network);
  const endpoint = native['NetworkSettings']?.Networks?.[network];
  const declaredMode = desired.internalNetwork ? endpoint?.NetworkID : network;
  if ((runtime.NetworkMode !== declaredMode && !movedHostDatabase) || !endpoint ||
      (!(lostEndpoint && endpoint.NetworkID === '') && !/^[a-f0-9]{64}$/.test(endpoint.NetworkID ?? '')) ||
      Object.keys(native['NetworkSettings'].Networks).length !== 1) return 'network attachment differs';
  const [restart, attempts] = (desired.restart || 'no').split(':');
  if ((runtime.RestartPolicy?.['Name'] || 'no') !== restart || runtime.RestartPolicy?.MaximumRetryCount !== Number(attempts ?? 0))
    return 'restart policy differs';
  if (!isDeepStrictEqual([...(runtime.ExtraHosts ?? [])].sort(), [...(desired.extraHosts ?? [])].sort())) return 'extra host bindings differ';
  const resources = containerResources(desired);
  const fields: Record<string, string> = { memoryBytes: 'Memory', memoryReservationBytes: 'MemoryReservation', nanoCpus: 'NanoCpus', shmBytes: 'ShmSize' };
  for (const [key, value] of Object.entries({ memoryBytes: 0, memoryReservationBytes: 0, nanoCpus: 0, ...resources })) {
    if (key === 'shmBytes' && value === 0) {
      if (!Number.isSafeInteger(runtime.ShmSize) || runtime.ShmSize <= 0) return 'shared memory limit is unavailable';
    } else if (runtime[fields[key]!] !== value) return 'resource limits differ';
  }
  if (runtime.CpuQuota > 0 || runtime.CpuPeriod > 0) return 'CPU quota differs';
  const health = config.Healthcheck ?? null;
  if (desired.healthCheck) {
    const declared = desired.healthCheck;
    const cmd = declared.test.length === 2 && declared.test[0] === 'CMD-SHELL' ? declared.test[1]
      : declared.test.filter(part => part !== 'CMD-SHELL' && part !== 'CMD').join(' ');
    if (!health || !isDeepStrictEqual(health.Test, ['CMD-SHELL', cmd]) ||
      Object.entries({ Interval: duration(declared.interval), Timeout: duration(declared.timeout),
        StartPeriod: duration(declared.startPeriod), Retries: declared.retries }).some(([key, value]) => (health[key] ?? 0) !== (value ?? image['Config'].Healthcheck?.[key] ?? 0)))
      return 'health-check specification differs';
  } else if (!isDeepStrictEqual(health, image['Config'].Healthcheck ?? null)) return 'health-check specification differs';
  return null;
}

export function nativeFingerprint(native: Native): string {
  // Docker enumerates mounts from a destination-keyed map. Keep every field
  // and duplicate intact for verification, without reordering the observation.
  const mounts = native['Mounts'] as Native[] | null | undefined;
  const byTarget = mounts && mounts.length > 1 ? [...mounts].sort((a, b) =>
    a['Destination'] < b['Destination'] ? -1 : a['Destination'] > b['Destination'] ? 1 : 0) : mounts;
  return fingerprintWithMounts(native, byTarget);
}

function fingerprintWithMounts(native: Native, mounts: unknown): string {
  // Health probe timestamps and counters are observations, not resource identity.
  const { Labels: labels, ...config } = native['Config'];
  const { ['omnitron.spec-hash']: _hash, ...ownership } = labels ?? {};
  return stackDefinitionFingerprint([native['Id'], native['Image'], native['State'].StartedAt,
    { ...config, Labels: ownership }, native['HostConfig'], mounts, native['NetworkSettings']]);
}

/** A pre-sort backend hashed Docker's original enumeration. Require one exact
 * historical receipt over the same fully verified inspection. Never select a
 * different representation per member or search for a matching permutation. */
function matchesHandoffOrder(desired: readonly ResolvedContainer[], approved: ExistingInfrastructureReview,
  current: ExistingInfrastructureReview, observed: Native[]): boolean {
  const byId = new Map(observed.map(member => [member['Id'], member]));
  if (!approved.digest || !current.digest || byId.size !== observed.length || byId.size !== current.containers.length) return false;
  const prior = { ...current, containers: current.containers.map(member => {
    const native = byId.get(member.id)!;
    return { ...member, fingerprint: fingerprintWithMounts(native, native['Mounts']) };
  }) };
  prior.digest = preservationDigest(desired, prior);
  return isDeepStrictEqual(prior, approved);
}

/** Only a fully matched, unchanged legacy container can wait for a new sample. */
export class LegacyProbePending extends Error {}

/** Read the same native evidence for preview and apply, including the complete predicted configuration. */
export async function planLegacyContainer(desired: ResolvedContainer, id: string, probes = existingContainerProbes,
  admission?: ContainerState) {
  const [before] = await probes.inspect([id]);
  if (!before || before['Id'] !== id) throw Error('Historical container identity changed during reconciliation');
  const fresh = admission && containerObservation(before, desired.name, true);
  if (admission && (admission.containerId !== id || !admission.startedAt || fresh?.startedAt !== admission.startedAt))
    throw Error('Historical container generation changed during review');
  const image = await probes.image(desired.image);
  const mismatch = existingContainerMismatch(desired, before, image);
  const blocker = fresh && nativeProbeBlocker(fresh, !!desired.healthCheck);
  if (blocker) {
    const prior = admission && nativeProbeBlocker(admission, !!desired.healthCheck);
    if (!mismatch && blocker.pending && (!prior || prior.pending))
      throw new LegacyProbePending('Historical container native readiness is pending');
    throw Error('Historical container native readiness changed during review');
  }
  const beforeFingerprint = nativeFingerprint(before);
  if (!mismatch) return { args: [], beforeFingerprint, expectedFingerprint: beforeFingerprint, image };
  if (mismatch !== 'resource limits differ') throw Error(`Cannot adopt existing ${desired.name}: ${mismatch}`);
  const resources = containerResources(desired);
  const old = before['HostConfig'];
  const expected = { ...old };
  const args: string[] = [];
  if (resources.memoryBytes && old.Memory === 0 && old.MemorySwap === 0) {
    expected.Memory = resources.memoryBytes;
    expected.MemorySwap = resources.memoryBytes * 2;
    if (!Number.isSafeInteger(expected.MemorySwap)) throw Error('Docker memory and swap limit exceeds exact byte representation');
    args.push('--memory', String(expected.Memory), '--memory-swap', String(expected.MemorySwap));
  }
  if (resources.memoryReservationBytes && old.MemoryReservation === 0) {
    expected.MemoryReservation = resources.memoryReservationBytes;
    args.push('--memory-reservation', String(expected.MemoryReservation));
  }
  const predicted = { ...before, HostConfig: expected };
  if (!args.length || existingContainerMismatch(desired, predicted, image))
    throw Error(`Existing ${desired.name} requires a separately reviewed resource transition`);
  return { args, beforeFingerprint, expectedFingerprint: nativeFingerprint(predicted), image };
}

/** Old Docker labels omitted limits. Converge memory in place only after proving every other native setting. */
export async function reconcileLegacyContainer(desired: ResolvedContainer, id: string, probes = existingContainerProbes,
  update = async (args: string[]) => { await execute('docker', ['container', 'update', ...args], { timeout: 15_000 }); }): Promise<void> {
  const { args, beforeFingerprint, expectedFingerprint, image } = await planLegacyContainer(desired, id, probes);
  if (!args.length) return;
  const [confirmed] = await probes.inspect([id]);
  if (!confirmed || confirmed['Id'] !== id || nativeFingerprint(confirmed) !== beforeFingerprint)
    throw Error('Historical container changed before applying memory limits');
  await update([...args, id]);
  const [observed] = await probes.inspect([id]);
  if (!observed || observed['Id'] !== id || existingContainerMismatch(desired, observed, image) || expectedFingerprint !== nativeFingerprint(observed))
    throw Error(`Cannot confirm the in-place memory update for ${desired.name}; inspect the retained container`);
}

/** Public admission report. Native state and mount paths stay on the host. */
export async function reviewExistingContainers(desired: readonly ResolvedContainer[], probes = existingContainerProbes,
  scope?: { project: string; stack: string }): Promise<ExistingInfrastructureReview> {
  return (await inspectExistingInfrastructure(desired, probes, scope, undefined, 'admit')).review;
}

/** Compare a monitoring observation with the approved receipt, using only its public evidence. */
export function preservationIssues(approved: ExistingInfrastructureReview, observed: ExistingInfrastructureReview):
  NonNullable<InfrastructureState['preservationIssues']> {
  if (approved.digest && approved.digest === observed.digest) return [];
  const issues = observed.checks.filter(check => check.state !== 'pass');
  if (!isDeepStrictEqual(approved.retainedIngress, observed.retainedIngress))
    issues.push({ code: 'infrastructure.retained-ingress-drift', resource: 'Host ingress', state: 'blocked',
      message: 'The host ingress takeover evidence changed since the preservation review.' });
  const previous = new Map(approved.containers.map(container => [container.name, container]));
  for (const container of observed.containers) {
    const prior = previous.get(container.name);
    if (prior?.id === container.id && prior.fingerprint === container.fingerprint) continue;
    issues.push({ code: 'infrastructure.preservation-drift', resource: container.name, state: 'blocked',
      message: prior?.id === container.id ? 'Container generation or configuration changed since the preservation review.'
        : 'Container identity differs from the preservation review.' });
  }
  if (!issues.length) issues.push({ code: 'infrastructure.preservation-unconfirmed', resource: 'Infrastructure',
    state: 'unknown', message: 'The current observation does not confirm the approved preservation review.' });
  const scope = approved.scope ?? observed.scope;
  return scope ? issues.map(check => ({ ...check, scope })) : issues;
}

/** A handoff also checks for a new generation that independently satisfies the declaration. */
export function preservationFailure(summary: string, observed: ExistingInfrastructureReview, approved?: ExistingInfrastructureReview): Error {
  const checks = approved ? preservationIssues(approved, observed) : observed.checks;
  return new Error([summary, ...reviewCheckFailures(checks)].join('\n'));
}

/** Reproduce the same receipt for the retained declaration as for a fresh inspection. */
export function preservationDigest(desired: readonly ResolvedContainer[], review: ExistingInfrastructureReview): string {
  return stackDefinitionFingerprint([
    'omnitron/infrastructure.preserve/v1', review.scope ?? null, [...desired].sort((a, b) => a.name.localeCompare(b.name)), review.containers,
    ...(review.retainedIngress ? [review.retainedIngress] : []),
  ]);
}

/** A complete passing native observation, but its declaration differs from the approved one. */
export class PreservedDeclarationChanged extends Error {
  constructor() { super('Preserved container declaration digest changed with the same scope, container IDs and ingress'); }
}

/** Both a running monitor and a reviewed owner replacement require the same
 * native inventory. A healthy replacement with new IDs is never a renewal. */
export function reviewPreservedInventory(scope: { project: string; stack: string }, desired: readonly ResolvedContainer[],
  previous?: ExistingInfrastructureReview, current?: ExistingInfrastructureReview) {
  if (!previous?.digest || !isDeepStrictEqual(previous.scope, scope) || previous.digest !== preservationDigest(desired, previous) ||
      !desired.length || desired.some(container => container.labels?.['omnitron.project'] !== scope.project ||
        container.labels?.['omnitron.stack'] !== scope.stack))
    throw Error('Revalidation requires an active, unchanged preserved declaration for this stack');
  const identities = (review: ExistingInfrastructureReview) => {
    const ids = new Map(review.containers.map(container => [container.name, container.id]));
    const verified = new Set(review.checks.filter(check => check.code === 'infrastructure.preserved').map(check => check.resource));
    if (review.protocol !== 1 || review.mode !== 'preserve' || review.checks.some(check => check.state !== 'pass') ||
        review.containers.some(item => !verified.has(item.name) || !/^[a-f0-9]{64}$/.test(item.id) || !/^[a-f0-9]{64}$/.test(item.fingerprint)) ||
        ids.size !== desired.length || ids.size !== review.containers.length ||
        new Set(ids.values()).size !== ids.size || desired.some(item => !ids.get(item.name)))
      throw Error('Incomplete preserved container inventory');
    return ids;
  };
  const expected = identities(previous);
  if (current) {
    if (!isDeepStrictEqual(current.scope, scope)) throw Error('Preserved container ownership scope changed');
    if (!isDeepStrictEqual(previous.retainedIngress, current.retainedIngress)) throw Error('Preserved host ingress receipt changed');
    const observed = identities(current);
    const replacements = [...expected].filter(([name, id]) => observed.get(name) !== id).map(([name]) => name);
    if (replacements.length) throw Error('Preserved container identities changed for ' + replacements.join(', '));
    if (current.digest !== preservationDigest(desired, current)) throw new PreservedDeclarationChanged();
  }
  return { digest: previous.digest, containers: structuredClone(previous.containers) };
}

/** A daemon can lose a process while restoring its container inventory.
 * A stopped member alone, a changed IP or a failing probe is not evidence
 * of this event. Require a sibling's new native start in the same restore
 * window. Never create, replace or restart anything here. */
export async function recoverPreservedExit(scope: { project: string; stack: string }, desired: readonly ResolvedContainer[],
  approved: ExistingInfrastructureReview, previousStarts: ReadonlyMap<string, string>, beforeStart: () => void,
  probes = existingContainerProbes, start = startContainer): Promise<string | undefined> {
  const { containers } = reviewPreservedInventory(scope, desired, approved);
  const ids = containers.map(c => c.id);
  if (ids.length < 2 || ids.some(id => !previousStarts.has(id))) return undefined;
  const read = async () => {
    const members = await probes.inspect(ids);
    if (members.length !== ids.length || !members.some(c => c['State']?.Status === 'exited')) return undefined;
    const ownership = await probes.inventory(scope, desired.map(c => c.name));
    if (!isDeepStrictEqual(approved.retainedIngress, ownership.retained) || ownership.containers.length !== ids.length ||
        containers.some(c => !ownership.containers.some(o => c.id === o.id && c.name === o.name))) return undefined;
    return members;
  };
  const members = await read();
  if (!members) return undefined;
  const boots: string[] = [];
  const exits: Array<{ id: string; finished: string }> = [];
  const now = Date.now();
  for (const { name, id, fingerprint } of containers) {
    const declaration = desired.find(c => c.name === name)!;
    const member = members.find(c => c['Id'] === id);
    if (!member || ownedContainerId(declaration, containerObservation(member, name, true)) !== id) return undefined;
    const state = member['State'];
    const previous = previousStarts.get(id)!;
    const started = state?.StartedAt;
    if (!(Date.parse(previous) > 0 && Date.parse(started) <= now) ||
        state.Dead || state.Paused || state.Restarting) return undefined;
    const exited = state.Status === 'exited';
    if (exited) {
      // A detached endpoint cannot attest an internal bridge for unattended restart.
      if (declaration.internalNetwork !== undefined) return undefined;
      const finished = state.FinishedAt;
      if (state.Running !== false || started !== previous || state.ExitCode !== 255 ||
          state.OOMKilled !== false || state.Error !== '' || !['unless-stopped', 'always'].includes(declaration.restart) ||
          !laterContainerStart(finished, started) || Date.parse(finished) > now) return undefined;
      exits.push({ id, finished });
    } else if (started !== previous) {
      if (!laterContainerStart(started, previous)) return undefined;
      boots.push(started);
    } else if (nativeFingerprint(member) !== fingerprint) return undefined;
    // Health may still be warming. The full passing review is required
    // later, before publishing any new generation to the monitor.
    const image = await probes.image(declaration.image);
    const attested = declaration.labels['omnitron.service'] === 'gateway' && !!declaration.configDigest &&
      await (await import('./gateway-checkout.js')).verifyStoppedGateway(
        scope, declaration, id, fingerprint, member['Config']?.Labels?.['omnitron.spec-hash'], previous);
    if (configurationMismatch(declaration, member, image, attested, exited)) return undefined;
  }
  const lost = exits[0];
  if (!lost || !exits.every(exit => boots.some(boot => laterContainerStart(boot, exit.finished) &&
      Date.parse(boot) - Date.parse(exit.finished) <= DEFAULT_STARTUP_MS))) return undefined;
  // Re-inspect all IDs after the image and checkout reads. Ignore only
  // changing health samples, never exit intent, endpoints or creation labels.
  const stamp = (c: Native) => {
    const { Health: _health, ...state } = c['State'];
    return [nativeFingerprint(c), c['Name'], c['Config'].Labels?.['omnitron.spec-hash'], state];
  };
  const initial = members.map(stamp);
  const confirmed = await read();
  if (!confirmed || !isDeepStrictEqual(initial, confirmed.map(stamp))) return undefined;
  beforeStart();
  await start(lost.id);
  return lost.id;
}

/** Only controlled, path-free diagnostics may cross the start review boundary. */
export class GatewayReviewRefused extends Error {}

/** Verify the creation spec. This is independent of the currently loaded
 * module and may only be used as input to a separate checkout review. */
export async function inspectGatewayCreation(desired: readonly ResolvedContainer[],
  scope: { project: string; stack: string }, created: string, mode: 'observe' | 'admit' = 'admit') {
  if (!/^[0-9a-f]{16}$/.test(created) || desired.filter(c => c.labels['omnitron.service'] === 'gateway').length !== 1)
    throw Error('Missing retained gateway declaration');
  const original = desired.map(c => c.labels['omnitron.service'] === 'gateway' ? { ...c, configDigest: created } : c);
  const { review, state } = await inspectInventory(original, existingContainerProbes, scope, undefined, mode, true);
  if (!state.ready || !review.digest)
    throw new GatewayReviewRefused('Gateway creation label, native inventory or health changed');
  const startedAt = new Map(review.containers.map(({ name, id }) => [id, state.services[name]?.startedAt]));
  return { review, startedAt };
}

/** A checkout already exposes the next bytes. Verify only identity, health and
 * the immutable creation labels against the incumbent inventory here. This
 * observation cannot issue a preservation receipt for the new declaration. */
export async function verifyGatewayCreation(desired: readonly ResolvedContainer[], baseline: ExistingInfrastructureReview,
  created: string, revalidate = false, mode: 'observe' | 'admit' = 'admit') {
  if (!baseline.scope || !baseline.digest || baseline.digest !== preservationDigest(desired, baseline))
    throw Error('Missing retained gateway declaration');
  const { review, startedAt } = await inspectGatewayCreation(desired, baseline.scope, created, mode);
  if (!revalidate && preservationDigest(desired, review) !== baseline.digest)
    throw new GatewayReviewRefused('Gateway creation label, native inventory or health changed');
  // Revalidation uses exactly the same complete inventory and identity tests
  // as stack revalidate, with only the immutable creation label projected back.
  try {
    reviewPreservedInventory(baseline.scope, desired, baseline, { ...review, digest: preservationDigest(desired, review) });
  } catch {
    throw new GatewayReviewRefused('Preserved container identities, ownership or ingress could not be verified');
  }
  return { containers: review.containers, startedAt };
}

/** Project the receipt and service states from a single complete Docker observation. */
/** Both preview and commit require a fresh success. Observation and restart recovery keep Docker semantics. */
export function inspectExistingInfrastructure(desired: readonly ResolvedContainer[], probes = existingContainerProbes,
  scope?: { project: string; stack: string }, handoff?: ExistingInfrastructureReview, mode: 'observe' | 'admit' = 'observe') {
  return inspectInventory(desired, probes, scope, handoff, mode);
}

async function inspectInventory(desired: readonly ResolvedContainer[], probes: ExistingContainerProbes,
  scope: { project: string; stack: string } | undefined, handoff: ExistingInfrastructureReview | undefined,
  mode: 'observe' | 'admit', creationOnly = false):
  Promise<{ review: ExistingInfrastructureReview; state: InfrastructureState; verifiedHandoffOrder?: true;
    verifiedContainers?: Array<{ name: string; id: string }> }> {
  const review: ExistingInfrastructureReview = { protocol: 1, mode: 'preserve', digest: null, checks: [], containers: [] };
  const state: InfrastructureState = { ready: false, lastReconciled: new Date().toISOString(),
    services: Object.fromEntries(desired.map(({ name, image }) => [name, {
      name, image, status: 'unknown', error: 'Native infrastructure has not been verified',
    } satisfies ContainerState])) };
  // Only these fixed stages and a declared name may reach status. Probe errors can contain native arguments.
  let stage = 'ownership verification';
  let resource: string | undefined;
  const verifiedContainers: Array<{ name: string; id: string }> = [];
  try {
    if (new Set(desired.map(c => c.name)).size !== desired.length) throw Error('Duplicate infrastructure declaration');
    const project = scope?.project ?? desired[0]?.labels['omnitron.project'], stack = scope?.stack ?? desired[0]?.labels['omnitron.stack'];
    if (desired.length && (!project || !stack || desired.some(container => container.labels['omnitron.project'] !== project || container.labels['omnitron.stack'] !== stack)))
      throw Error('Ambiguous infrastructure ownership');
    const ownership = project && stack ? await probes.inventory({ project, stack }) : { containers: [] };
    const inventory = ownership.containers;
    if (project && stack) review.scope = { project, stack };
    if (ownership.retained) {
      review.retainedIngress = ownership.retained;
      review.checks.push({ code: 'infrastructure.retained-ingress', resource: ownership.retained.name, state: 'pass',
        message: 'Host ingress verified this stopped listener against its committed takeover.' });
    }
    if (!isDeepStrictEqual(inventory.map(item => item.name).sort(), desired.map(item => item.name).sort())) {
      const expected = new Set(desired.map(item => item.name)), actual = new Set(inventory.map(item => item.name));
      const missing = [...expected].filter(name => !actual.has(name)).sort(), extra = [...actual].filter(name => !expected.has(name)).sort();
      review.checks.push({ code: 'infrastructure.preservation-footprint', resource: 'Infrastructure', state: 'blocked',
        message: ['Native container inventory differs.', missing.length && 'Missing: ' + missing.join(', '), extra.length && 'Unexpected: ' + extra.join(', ')].filter(Boolean).join(' ') });
      return { review, state };
    }
    stage = 'container inspection';
    const observed = desired.length ? await probes.inspect(desired.map(c => c.name)) : [];
    for (const declaration of [...desired].sort((a, b) => a.name.localeCompare(b.name))) {
      resource = declaration.name;
      stage = 'identity verification';
      const candidates = observed.filter(item => item['Name'] === '/' + declaration.name);
      const candidate = candidates.length === 1 ? candidates[0] : undefined;
      const native = candidate && inventory.some(item => item.name === declaration.name && item.id === candidate['Id'])
        ? candidate : undefined;
      let mismatch: string | null = 'native container is missing, replaced or ambiguous';
      const observation = native && containerObservation(native, declaration.name, true);
      if (native && observation) {
        stage = 'image inspection';
        const image = await probes.image(declaration.image);
        // A module-only reload never changes the creation label. Prove the
        // linked native lifetime and active workers, even on return to origin.
        stage = 'gateway module verification';
        const moduleAttested = !creationOnly && declaration.labels['omnitron.service'] === 'gateway' && !!declaration.configDigest &&
          !!project && !!stack && await (await import('./gateway-lua-selection.js')).attestGatewayModule(
            { project, stack }, declaration, native['Id'], nativeFingerprint(native), native['Config']?.Labels?.['omnitron.spec-hash']);
        stage = 'configuration verification';
        mismatch = configurationMismatch(declaration, native, image, moduleAttested);
        if (!mismatch) {
          stage = 'health verification';
          mismatch = healthMismatch(declaration, native, image);
          if (!mismatch && mode === 'admit') mismatch = nativeProbeIssue(observation, !!declaration.healthCheck);
          verifiedContainers.push({ name: declaration.name, id: native['Id'] });
        }
      }
      stage = 'status observation';
      if (mismatch) {
        const service = state.services[declaration.name]!;
        service.error = mismatch;
        const labels = native?.['Config']?.Labels;
        if (observation && labels?.['omnitron.project'] === project && labels?.['omnitron.stack'] === stack) {
          const { status, health, containerId, startedAt } = observation;
          Object.assign(service, { status, health, containerId, startedAt });
          const probe = currentInstanceProbe(observation);
          if (probe) service.healthCheck = probe;
        }
      } else if (native && observation) {
        observation.healthCheck = currentInstanceProbe(observation);
        review.containers.push({ name: declaration.name, id: native['Id'], fingerprint: nativeFingerprint(native) });
        state.services[declaration.name] = observation;
      }
      review.checks.push({ code: mismatch ? 'infrastructure.preservation-blocked' : 'infrastructure.preserved', resource: declaration.name,
        state: mismatch?.includes('cannot be proved') ? 'unknown' : mismatch ? 'blocked' : 'pass', message: mismatch ? `Cannot preserve: ${mismatch}.` : 'Existing native identity and specification verified; no infrastructure changes permitted.' });
    }
    resource = undefined;
    stage = 'receipt verification';
    if (review.checks.every(check => check.state === 'pass')) {
      for (const group of internalGroups(desired)) {
        stage = 'internal network verification';
        const proof = await inspectInternalGroup(group);
        for (const entry of proof.containers) {
          const observation = state.services[entry.name];
          if (observation?.containerId !== entry.id || observation.startedAt !== entry.startedAt)
            throw Error('Internal group changed during inspection');
          observation.internalNetwork = { group: proof.group, id: proof.networkId };
        }
      }
      review.digest = preservationDigest(desired, review);
      if (handoff && review.digest !== handoff.digest && matchesHandoffOrder(desired, handoff, review, observed)) {
        state.ready = true;
        return { review, state, verifiedContainers, verifiedHandoffOrder: true };
      }
    }
  } catch {
    review.digest = null;
    verifiedContainers.length = 0;
    const message = `Could not complete ${stage}.`;
    if (resource !== undefined) state.services[resource]!.error = message;
    review.checks.push({ code: 'infrastructure.preservation-unknown', resource: resource ?? 'Infrastructure', state: 'unknown', message });
  }
  state.ready = review.digest !== null;
  return { review, state, ...(verifiedContainers.length && verifiedContainers.length === desired.length ? { verifiedContainers } : {}) };
}
