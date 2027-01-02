import { isDeepStrictEqual } from 'node:util';
import type { IAppDefinition, IEcosystemAppEntry, IStackConfig } from '../config/types.js';
import { bindService, networkVariant } from '../infrastructure/service-binding.js';
import type { IServiceRequirement, ResolvedContainer } from '../infrastructure/types.js';
import { pinInternalGroup, inspectPinnedInternalGroup, type InternalGroupPin } from '../infrastructure/container-runtime.js';
import type { InstalledAppBinding, StackExecutionScope } from '../shared/dto/stack-execution.js';
import type { RuntimeInternalGroupObservation } from '../runtime/context.js';

/** Owner-generated launch data covered by installedEntryRevision. Never populated from app settings. */
export interface InternalServicePlan {
  origin: StackExecutionScope;
  execution: StackExecutionScope;
  app: string;
  group: string;
  pins: InternalGroupPin[];
}

export function internalServiceRequirements(
  app: string, declared: Readonly<Record<string, IServiceRequirement>>, overrides?: IStackConfig['serviceOverrides'],
): NonNullable<IStackConfig['managedServiceGroups']> {
  const required = [];
  for (const [name, requirement] of Object.entries(declared)) {
    const override = (app ? overrides?.[app + '/' + name] : undefined) ?? overrides?.[name];
    if (!requirement.docker) continue;
    const binding = bindService(requirement, override);
    if (binding.provisioning !== 'docker') continue;
    const variant = networkVariant(requirement.docker, binding.networkMode);
    const network = override?.docker?.network ?? variant?.network ?? requirement.docker.network;
    if (network && typeof network !== 'string' && network.internal === true) required.push({ app, service: name, group: network.name });
  }
  return required;
}

export function internalServicePlan(
  origin: StackExecutionScope,
  execution: StackExecutionScope,
  app: string,
  declaration: IAppDefinition | undefined,
  desired: readonly ResolvedContainer[],
  overrides?: IStackConfig['serviceOverrides'],
  allocation?: IStackConfig['managedServiceGroups'],
): InternalServicePlan | undefined {
  const declared = declaration?.omnitronConfig?.infrastructure ?? {};
  const selected = allocation?.filter(row => row.app === app) ??
    internalServiceRequirements(app, declared, overrides);
  const required = new Map(selected.map(row => [row.service, row.group]));
  if (required.size !== selected.length || selected.some(row =>
    !Object.hasOwn(declared, row.service) || !declared[row.service]?.docker ||
    typeof row.group !== 'string' || !/^[a-z0-9][a-z0-9_.-]{0,62}$/.test(row.group)))
    throw Error('Invalid managed service group selection');
  const members = desired.filter(c => c.internalNetwork !== undefined);
  const visible = members.filter(c => {
    const service = c.labels['omnitron.service'];
    return service && Object.hasOwn(declared, service) && declared[service] &&
      (!c.labels['omnitron.app'] || c.labels['omnitron.app'] === app);
  });
  for (const [name, network] of required) {
    if (!visible.some(c => c.labels['omnitron.service'] === name && c.internalNetwork === network))
      throw Error('Missing owner of an explicitly required internal service');
  }
  if (!visible.length) return undefined;
  if (visible.length !== required.size) throw Error('Unexpected member outside the selected private service group');
  const group = visible[0]!.internalNetwork!;
  const whole = members.filter(c => c.internalNetwork === group);
  if (!group || origin.project !== execution.project || whole.length !== visible.length ||
      new Set(visible.map(c => c.labels['omnitron.service'])).size !== visible.length ||
      visible.some(c => c.internalNetwork !== group || c.labels['omnitron.project'] !== origin.project ||
        c.labels['omnitron.stack'] !== origin.stack))
    throw Error('An installed application must declare one complete private service group');
  return { origin: { project: origin.project, stack: origin.stack }, execution: { ...execution }, app, group,
    pins: pinInternalGroup(visible) };
}

/** The child supplies no selector, credentials, paths or container references.
 * Re-read native state on every request and reject an observation that crossed a lifecycle boundary. */
export async function internalServiceObserver(
  entry: IEcosystemAppEntry,
  binding: InstalledAppBinding,
  fence: () => () => void,
  inspect = inspectPinnedInternalGroup,
  captureWorkers?: (processId: string, pid: number) => (() => boolean) | undefined,
) {
  if (!entry.internalServices) return undefined;
  const { origin, execution, app, group, pins } = structuredClone(entry.internalServices);
  const { project, stack } = origin;
  const consumer = binding.consumer ? { ...binding.consumer } :
    { releaseId: binding.releaseId, manifestSha256: binding.manifestSha256, app };
  if (!entry.releaseRoot || !entry.bootstrap || !app || !group || !stack || !project ||
      consumer.app !== app || execution.project !== project ||
      entry.name !== [project, execution.stack, app].join('/') || !pins.length ||
      pins.some(p => p.internalNetwork !== group || p.labels['omnitron.project'] !== project ||
        p.labels['omnitron.stack'] !== stack))
    throw Error('Invalid installed service group scope');
  // All workers in this launch share an owner-observed baseline. A replacement
  // that satisfies the same declaration must not silently join a running app.
  const checkLaunch = fence();
  checkLaunch();
  const initial = structuredClone(await inspect(pins));
  checkLaunch();
  if (initial.group !== group) throw Error('Unexpected internal service group at launch');
  return async ({ signal, processId, pid }: {
    signal: AbortSignal; processId?: string; pid?: number;
  }): Promise<RuntimeInternalGroupObservation> => {
    signal.throwIfAborted();
    const assertCurrent = fence();
    assertCurrent();
    // Only PM supplies the requesting fork. Pre-spawn and activation checks
    // have no requester and must never wait for the workers they are admitting.
    const confirm = typeof processId === 'string' && processId && typeof pid === 'number' && Number.isSafeInteger(pid) && pid > 0
      ? captureWorkers?.(processId, pid) : undefined;
    const observation = await inspect(pins);
    signal.throwIfAborted();
    assertCurrent();
    if (!isDeepStrictEqual(observation, initial)) throw Error('Installed service group changed');
    return { project, stack, consumer: { ...consumer }, workersReady: confirm?.() === true,
      observedAt: new Date().toISOString(), observation };
  };
}
