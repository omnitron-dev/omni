import type { IAppDefinition, IEcosystemAppEntry } from '../config/types.js';
import type { ResolvedContainer } from '../infrastructure/types.js';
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

export function internalServicePlan(
  origin: StackExecutionScope,
  execution: StackExecutionScope,
  app: string,
  declaration: IAppDefinition | undefined,
  desired: readonly ResolvedContainer[],
): InternalServicePlan | undefined {
  const declared = declaration?.omnitronConfig?.infrastructure;
  if (!declared) return undefined;
  const members = desired.filter(c => c.internalNetwork !== undefined);
  const visible = members.filter(c => {
    const service = c.labels['omnitron.service'];
    return service && Object.hasOwn(declared, service) && declared[service] &&
      (!c.labels['omnitron.app'] || c.labels['omnitron.app'] === app);
  });
  if (!visible.length) return undefined;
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
export function internalServiceObserver(
  entry: IEcosystemAppEntry,
  binding: InstalledAppBinding,
  fence: () => () => void,
  inspect = inspectPinnedInternalGroup,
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
  return async ({ signal }: { signal: AbortSignal }): Promise<RuntimeInternalGroupObservation> => {
    signal.throwIfAborted();
    const assertCurrent = fence();
    assertCurrent();
    const observation = await inspect(pins);
    signal.throwIfAborted();
    assertCurrent();
    if (observation.group !== group) throw Error('Installed service group changed');
    return { project, stack, consumer: { ...consumer }, observedAt: new Date().toISOString(), observation };
  };
}
