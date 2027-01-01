import { createHash } from 'node:crypto';
import { readdir, realpath } from 'node:fs/promises';
import { infrastructureIntent, type BackendHandoffState } from './backend-handoff-types.js';
import type { InfrastructureHandoffState } from '../infrastructure/infrastructure.service.js';
import type { ContainerState, ResolvedContainer } from '../infrastructure/types.js';
import { isDeepStrictEqual } from 'node:util';
import { gatewayRedisDb } from '../infrastructure/gateway-redis-db.js';
import { nativeProbeBlocker } from '../shared/native-probe.js';

const MAX_INPUT_BYTES = 16 * 1024 * 1024;

interface InfrastructurePreflightInput {
  protocol: 1;
  infrastructure: InfrastructureHandoffState[];
  managedDatabase?: boolean;
}

/** Only the infrastructure projection crosses this read-only child boundary. */
export function backendInfrastructureInput(state: Pick<BackendHandoffState, 'infrastructure' | 'projects'>, managedDatabase?: boolean): string {
  if (!state || !Array.isArray(state.projects?.infrastructure) ||
      (state.infrastructure !== null && (typeof state.infrastructure !== 'object' || Array.isArray(state.infrastructure))))
    throw new Error('Backend infrastructure snapshot is incomplete');
  const input: InfrastructurePreflightInput = { protocol: 1, infrastructure: [
    ...(state.infrastructure ? [state.infrastructure] : []), ...state.projects.infrastructure.map(entry => entry.infrastructure),
  ], ...(managedDatabase !== undefined && { managedDatabase }) };
  const serialized = JSON.stringify(input);
  if (Buffer.byteLength(serialized) > MAX_INPUT_BYTES) throw new Error('Backend infrastructure preflight exceeds 16 MiB');
  return serialized;
}

export function backendInfrastructureDigest(input: string | Buffer): string {
  return createHash('sha256').update(input).digest('hex');
}

/** Review authority survives health sweeps. The child still proves every exact input byte separately. */
export function backendInfrastructureIntentDigest(input: string | Buffer): string {
  const parsed = parseInfrastructure(Buffer.isBuffer(input) ? input : Buffer.from(input));
  return backendInfrastructureDigest(JSON.stringify({ ...parsed, infrastructure: parsed.infrastructure.map(infrastructureIntent) }));
}

function parseInfrastructure(input: Buffer): InfrastructurePreflightInput {
  if (input.byteLength > MAX_INPUT_BYTES) throw new Error('Backend infrastructure preflight exceeds 16 MiB');
  let parsed: InfrastructurePreflightInput;
  try { parsed = JSON.parse(input.toString('utf8')) as InfrastructurePreflightInput; }
  catch { throw new Error('Invalid backend infrastructure preflight JSON'); }
  if (!parsed || parsed.protocol !== 1 || !Array.isArray(parsed.infrastructure) ||
      Object.keys(parsed).some(key => !['protocol', 'infrastructure', 'managedDatabase'].includes(key)) ||
      (parsed.managedDatabase !== undefined && typeof parsed.managedDatabase !== 'boolean')) throw new Error('Invalid backend infrastructure preflight protocol');
  return parsed;
}

/** Candidate code inspects native resources; it never constructs or starts a daemon. */
export async function validateBackendInfrastructureInput(input: Buffer): Promise<{ protocol: 1; digest: string }> {
  const parsed = parseInfrastructure(input);
  const { InfrastructureService } = await import('../infrastructure/infrastructure.service.js');
  for (const snapshot of parsed.infrastructure) await InfrastructureService.validateHandoff(snapshot);
  return { protocol: 1, digest: backendInfrastructureDigest(input) };
}

export interface ColdInfrastructurePreview {
  protocol: 1;
  digest: string;
  controlPlaneDatabase?: Awaited<ReturnType<typeof import('./control-plane-database.js').inspectControlPlaneDatabase>>;
  containers: Array<{ name: string; action: 'retain' | 'create' | 'start' | 'replace' | 'update-limits' | 'unknown';
    id?: string; changed?: string[]; reason?: string;
    issue?: 'inspection-unavailable' | 'ownership-unverified' | 'unhealthy' | 'peer-unverified' | 'peer-unhealthy' | 'probe-unverified' | 'probe-pending' }>;
}

/** Only canonical receiver directories can restore a binding. The container
 * paths identify which bindings were used, never which arbitrary files to read.
 * The resolver then hashes the files again, including their permission bits. */
async function receiverBindings(snapshot: InfrastructureHandoffState, project?: string, stack?: string) {
  if (!project || !stack) return undefined;
  const { nodeConfigRoot } = await import('../infrastructure/config-payload.js');
  const { homeDir } = await import('../shared/env-config.js');
  const { shippedDirsOf } = await import('../infrastructure/shipped-config.js');
  const { receiverGatewayRedis, usesGatewayTemplate } = await import('../infrastructure/service-resolver.js');
  const { GATEWAY_STATIC_ROOT } = await import('../services/static-carry-forward.js');
  const roots = new Map<string, string>();
  for (const { service } of shippedDirsOf(snapshot.config, snapshot.normalizedServices)) {
    const root = nodeConfigRoot(homeDir(), project, stack, service);
    const prior = snapshot.containers.find(c => c.labels['omnitron.service'] === service);
    if (!prior?.configDigest || !prior.volumes.some(v => v.source === root || v.source.startsWith(root + '/'))) continue;
    try {
      if (await realpath(root) !== root) continue;
      const entries = await readdir(root, { withFileTypes: true, recursive: true });
      if (entries.every(entry => entry.isFile() || entry.isDirectory())) roots.set(service, root);
    } catch {
      // Missing or unreadable trees cannot reproduce the original specification.
    }
  }
  if (!roots.has('gateway') || !usesGatewayTemplate(snapshot.normalizedServices['gateway'])) return { roots };
  const redis = snapshot.config.redis;
  if (redis?.password !== undefined && typeof redis.password !== 'string') throw Error('Unresolved Redis binding in gateway preview');
  const staticLinkRoots = new Map<string, string>();
  const gateway = snapshot.containers.find(c => c.labels['omnitron.service'] === 'gateway');
  if (gateway?.volumes.some(v => v.target === '/var/www/portal' && v.readonly && v.source === GATEWAY_STATIC_ROOT))
    staticLinkRoots.set('gateway', GATEWAY_STATIC_ROOT);
  return { roots, mounts: { staticLinkRoots, redis: receiverGatewayRedis(gatewayRedisDb(redis?.databases), redis?.password) } };
}

function checkoutMounts(container: ResolvedContainer) {
  return container.volumes.some(volume => volume.target === '/etc/nginx/templates/nginx.conf') &&
    container.volumes.some(volume => volume.target === '/docker-entrypoint.sh');
}

/** Only the project checkout has an immutable creation label across module reloads.
 * Bind the head before reviewing the other containers, then attest the full group. */
async function checkoutProof(snapshot: InfrastructureHandoffState, gateway: ResolvedContainer, id: string, initial: ContainerState) {
  const project = gateway.labels['omnitron.project'], stack = gateway.labels['omnitron.stack'];
  if (!project || !stack || snapshot.preservationPending ||
      snapshot.containers.filter(c => c.labels['omnitron.service'] === 'gateway').length !== 1)
    throw Error('Ambiguous preserved checkout scope');
  const scope = { project, stack };
  const { reviewPreservedInventory } = await import('../infrastructure/existing-containers.js');
  const approved = reviewPreservedInventory(scope, snapshot.containers, snapshot.preservation);
  if (!approved.containers.some(member => member.name === gateway.name && member.id === id))
    throw Error('The gateway identity differs from the preserved inventory');
  const { gatewayLocation, readGatewayReceipt } = await import('../infrastructure/gateway-lua-selection.js');
  const { checkout, record, state: directory } = gatewayLocation(scope, id);
  const receipt = await readGatewayReceipt(checkout);
  if (await readGatewayReceipt(record)) throw Error('Unexpected managed gateway receipt');
  if (!receipt) {
    // Returning to the creation bytes archives the prior head. Do not mistake loss for first boot.
    const history = await readdir(directory).catch(error => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
    if (history.some(file => /^checkout-[0-9a-f]{64}\.json$/.test(file))) throw Error('Incomplete checkout history');
    const { verifyInitialGatewayMount } = await import('../infrastructure/gateway-checkout.js');
    await verifyInitialGatewayMount(gateway);
    if (await readGatewayReceipt(checkout) || await readGatewayReceipt(record))
      throw Error('Gateway receipt changed during mount inspection');
    // Only a confirmed reload can explain a changed label. Even an unchanged
    // label still needs the group and lifetime checks below.
    const { planContainerAction } = await import('../infrastructure/container-runtime.js');
    if (planContainerAction(gateway, initial).type !== 'noop') return undefined;
  }
  return async (observations: ReadonlyMap<string, ContainerState>) => {
    const { InfrastructureService } = await import('../infrastructure/infrastructure.service.js');
    const { SPEC_HASH_SCHEMA_LABEL } = await import('../infrastructure/container-runtime.js');
    const { isCheckoutGatewayStartedAt } = await import('../shared/dto/project.js');
    const schema = observations.get(gateway.name)?.labels?.[SPEC_HASH_SCHEMA_LABEL];
    if (schema !== undefined && schema !== '2') throw Error('Unknown gateway label schema');
    // Handoff checks the creation label, mounts, traffic, peers, checkout contents and active workers.
    const { state } = await InfrastructureService.validateHandoff(snapshot);
    if (!state.ready || observations.size !== approved.containers.length)
      throw Error('Incomplete native observations');
    let pending = false;
    for (const member of approved.containers) {
      const actual = observations.get(member.name), live = state.services[member.name], saved = snapshot.state.services[member.name];
      if (!actual || !live || !saved || !isCheckoutGatewayStartedAt(live.startedAt) ||
          [actual, live, saved].some(c => c.containerId !== member.id || c.status !== 'running' ||
            c.startedAt !== live.startedAt || c.health !== live.health || c.specHash !== live.specHash) ||
          !isDeepStrictEqual(actual.resources, live.resources) || actual.networkAttached !== live.networkAttached ||
          actual.image !== live.image || actual.stopTimeoutSeconds !== live.stopTimeoutSeconds)
        throw Error('Container identity or configuration changed during gateway inspection');
      const blocker = nativeProbeBlocker(live);
      if (blocker && !blocker.pending) throw Error('Unverified gateway group probe');
      if (blocker) pending = true;
    }
    if (!isDeepStrictEqual(receipt, await readGatewayReceipt(checkout)) || await readGatewayReceipt(record))
      throw Error('The gateway receipt changed during validation');
    return pending ? 'probe-pending' as const : 'retain' as const;
  };
}

/** Re-expand the candidate's presets. Preserve the captured gateway and application bindings separately. */
export async function previewColdInfrastructure(input: Buffer): Promise<ColdInfrastructurePreview> {
  const { infrastructure, managedDatabase } = parseInfrastructure(input);
  const { resolveInfrastructure, withInfrastructureScope, usesGatewayTemplate } = await import('../infrastructure/service-resolver.js');
  const { normalizeInfraConfig } = await import('../infrastructure/config-normalizer.js');
  const { createDefaultRegistry } = await import('../infrastructure/presets/index.js');
  const { getContainerState, hasLegacyContainerSpec, planContainerAction, containerSpecHash, containerSpecHashMatches } = await import('../infrastructure/container-runtime.js');
  const { assertReplacementVolumes, ownedContainerId } = await import('../infrastructure/owned-container.js');
  const { planLegacyContainer, LegacyProbePending } = await import('../infrastructure/existing-containers.js');
  const containers: ColdInfrastructurePreview['containers'] = [];
  for (const snapshot of infrastructure) {
    const retained = snapshot.containers;
    const project = retained[0]?.labels['omnitron.project'], stack = retained[0]?.labels['omnitron.stack'];
    if (retained.some(container => container.labels['omnitron.project'] !== project || container.labels['omnitron.stack'] !== stack))
      throw Error('Cannot preview mixed infrastructure ownership');
    await withInfrastructureScope(project, stack, async () => {
      const fresh = normalizeInfraConfig(snapshot.config, createDefaultRegistry());
      const bindings = await receiverBindings(snapshot, project, stack);
      const resolve = (services: InfrastructureHandoffState['normalizedServices']) =>
        resolveInfrastructure(snapshot.config, services, snapshot.serviceOverrides, bindings?.roots, bindings?.mounts);
      const previouslyResolved = resolve(snapshot.normalizedServices);
      const next = resolve(Object.fromEntries(Object.keys(snapshot.normalizedServices)
        .filter(key => fresh[key]).map(key => [key, fresh[key]!])));
      const observed = new Map<string, ContainerState>();
      const firstMember = containers.length;
      let checkout: { entry: ColdInfrastructurePreview['containers'][number];
        verify: (observations: ReadonlyMap<string, ContainerState>) => Promise<'probe-pending' | 'retain'> } | undefined;
      for (const prior of retained) {
        const original = previouslyResolved.find(c => c.name === prior.name);
        const desired = original ? next.find(c => c.name === prior.name) : prior;
        if (!desired || (original && containerSpecHash(original) !== containerSpecHash(prior))) {
          containers.push({ name: prior.name, action: 'unknown', reason: 'The retained declaration could not be reproduced' });
          continue;
        }
        const changed = (Object.keys({ ...prior, ...desired }) as Array<keyof ResolvedContainer>)
          .filter(key => !isDeepStrictEqual(prior[key], desired[key]));
        const metadata = { name: desired.name, ...(changed.length ? { changed } : {}) };
        let inspected = false;
        try {
          const actual = await getContainerState(desired.name, { orThrow: true, fullId: true });
          if (!actual) { containers.push({ ...metadata, action: 'create' }); continue; }
          inspected = true;
          const id = ownedContainerId(desired, actual);
          observed.set(prior.name, actual);
          // Only project gateways are extra containers. Receiver bindings
          // and applications named gateway follow the usual spec check.
          if (!original && !bindings?.mounts && snapshot.preservation && prior.labels['omnitron.service'] === 'gateway' &&
              prior.labels['omnitron.app'] === undefined && (usesGatewayTemplate(fresh['gateway']) || checkoutMounts(prior))) {
            if (!prior.configDigest || !checkoutMounts(prior) || snapshot.normalizedServices['gateway'] ||
                (fresh['gateway'] && !usesGatewayTemplate(fresh['gateway'])) ||
                next.some(c => c.name === prior.name || c.labels['omnitron.service'] === 'gateway'))
              throw Error('Ambiguous project gateway declaration');
            const verify = await checkoutProof(snapshot, prior, id, actual);
            if (verify) {
              checkout = { entry: { ...metadata, id, action: 'unknown' }, verify };
              containers.push(checkout.entry);
              continue;
            }
          }
          if (actual.status === 'running' && hasLegacyContainerSpec(desired, actual) && !containerSpecHashMatches(desired, actual)) {
            const plan = await planLegacyContainer(desired, id, undefined, actual);
            containers.push({ ...metadata, id, action: plan.args.length ? 'update-limits' : 'retain' });
            continue;
          }
          const action = planContainerAction(desired, actual);
          if (action.type === 'recreate') {
            try { assertReplacementVolumes(desired, actual); }
            catch { containers.push({ ...metadata, id, action: 'unknown', reason: 'Replacement would require explicit volume verification or migration' }); continue; }
            containers.push({ ...metadata, id, action: 'replace', reason: action.reason });
          }
          else if (action.type === 'noop' || action.type === 'start') containers.push({ ...metadata, id, action: action.type === 'noop' ? 'retain' : 'start' });
          else throw Error('Unexpected existing container action');
        } catch (error) {
          // Only report health for an identified member of this allocation.
          const member = observed.get(prior.name);
          if (error instanceof LegacyProbePending && member?.containerId) {
            containers.push({ ...metadata, id: member.containerId, action: 'unknown', issue: 'probe-pending' });
            continue;
          }
          const issue = !inspected ? 'inspection-unavailable' : !member ? 'ownership-unverified' :
            member.health === 'unhealthy' ? 'unhealthy' : undefined;
          containers.push({ ...metadata, action: 'unknown', ...(issue && { issue }),
            reason: 'Current native settings or ownership could not be verified' });
        }
      }
      if (checkout) {
        const { entry } = checkout;
        try {
          if (await checkout.verify(observed) === 'retain') entry.action = 'retain';
          else entry.issue = 'probe-pending';
        } catch {
          entry.reason = 'Preserved checkout or native generation could not be verified';
          // The gateway proof spans the group. Report missing or unhealthy peers
          // without attributing a peer's health to the gateway itself.
          if (retained.some(member => !observed.has(member.name))) entry.issue = 'peer-unverified';
          else if (retained.some(member => member.name !== entry.name && observed.get(member.name)?.health === 'unhealthy'))
            entry.issue = 'peer-unhealthy';
        }
      }
      // All paths to retain, including checkout and legacy adoption, use this one full-ID inspection.
      for (const entry of containers.slice(firstMember)) {
        if (entry.action !== 'retain') continue;
        const actual = observed.get(entry.name);
        const blocker = actual && entry.id === actual.containerId
          ? nativeProbeBlocker(actual, retained.some(c => c.name === entry.name && !!c.healthCheck))
          : { issue: 'native identity is unknown', pending: false };
        if (blocker) {
          entry.action = 'unknown';
          entry.issue = blocker.pending ? 'probe-pending' : actual?.health === 'unhealthy' ? 'unhealthy' : 'probe-unverified';
          entry.reason = blocker.issue;
        }
      }
    });
  }
  const controlPlaneDatabase = managedDatabase ? await (await import('./control-plane-database.js')).inspectControlPlaneDatabase(undefined, 'admit') : undefined;
  return { protocol: 1, digest: backendInfrastructureDigest(input), containers, ...(controlPlaneDatabase && { controlPlaneDatabase }) };
}

export async function readBackendInfrastructureInput(input: AsyncIterable<Uint8Array>): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of input) {
    bytes += chunk.byteLength;
    if (bytes > MAX_INPUT_BYTES) throw new Error('Backend infrastructure preflight exceeds 16 MiB');
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks, bytes);
}
