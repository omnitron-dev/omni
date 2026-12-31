import { posix as path } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { artifactVolumeBindings } from '../release/artifact-volumes.js';
import { isReleaseId } from '../shared/release-reading.js';
import type { PreparedArtifactVolume } from '../shared/dto/project.js';
import { containerSpecHash, SPEC_HASH_LABEL, SPEC_HASH_SCHEMA_LABEL } from './container-runtime.js';
import type { InfrastructureDefinition } from './infrastructure-definition.js';

const sha256 = (value: string) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);

/** getDefinition always emits serviceOverrides. The resolver omits it when
 * absent, and JSON recovery omits undefined resolver fields. Fill only those
 * slots, never arbitrary keys in environment, labels or other dictionaries. */
function comparisonShape(definition: InfrastructureDefinition) {
  const normalizedServices = Object.fromEntries(Object.entries(definition.normalizedServices).map(([name, service]) => {
    if (!service._preset) return [name, service];
    const defaults = service._preset === 'postgres' || service._preset === 'redis' ? { config: undefined, databases: undefined }
      : service._preset === 'minio' ? { buckets: undefined } : service._preset === 'openresty' ? { configDir: undefined } : {};
    return [name, { healthCheck: undefined, ...service,
      ...(service._presetConfig && { _presetConfig: { ...defaults, ...service._presetConfig } }) }];
  }));
  return { ...definition, serviceOverrides: definition.serviceOverrides, normalizedServices,
    containers: definition.containers.map(container => ({
      command: undefined, entrypoint: undefined, healthCheck: undefined, shmSize: undefined, resources: undefined, ...container,
    })) };
}

export function sameInfrastructureDefinition(a: InfrastructureDefinition, b: InfrastructureDefinition): boolean {
  return isDeepStrictEqual(comparisonShape(a), comparisonShape(b));
}

/** Both installationRoot variants end in <archive>-<binding>, including a
 * relocated installation. Only the installer can verify the origin suffix. */
function storeOf(volume: PreparedArtifactVolume) {
  const { source, directory, manifestSha256, artifactSha256, releaseId } = volume;
  // eslint-disable-next-line no-control-regex -- Docker encodes these mounts as source:target:ro.
  if (!isReleaseId(releaseId) || !sha256(manifestSha256) || !sha256(artifactSha256) || /[\\:\x00-\x1f\x7f]/.test(source) ||
      !path.isAbsolute(source) || path.normalize(source) !== source || !source.endsWith('/' + directory))
    throw Error('Expected a physical prepared artifact volume');
  const root = source.slice(0, -directory.length - 1);
  const group = path.dirname(root), store = path.dirname(group);
  const name = path.basename(root);
  if (path.basename(store) !== '.installed' || path.basename(group) !== manifestSha256 ||
      !name.startsWith(artifactSha256 + '-') || !sha256(name.slice(artifactSha256.length + 1)))
    throw Error('Artifact volume source does not match its installation');
  return store;
}

function inspect(definition: InfrastructureDefinition, volumes: readonly PreparedArtifactVolume[]) {
  const volume = volumes[0];
  if (!Array.isArray(volumes) || volumes.length !== 1 || !volume || volume.service !== 'gateway' || volume.readonly !== true)
    throw Error('Expected one prepared read-only gateway artifact volume');
  const { service, binding, app, directory, source, target } = volume;
  const declared = definition.config.services?.[service];
  const mount = { source, target, readonly: true };
  if (!declared || 'preset' in declared || !declared.docker?.volumes || definition.config.artifactVolumes !== undefined ||
      !isDeepStrictEqual(declared, definition.normalizedServices[service]) ||
      !Object.hasOwn(declared.docker.volumes, binding) || !isDeepStrictEqual(declared.docker.volumes[binding], mount) ||
      Object.hasOwn(definition.serviceOverrides?.[service]?.docker?.volumes ?? {}, binding))
    throw Error('Gateway declaration does not match the prepared artifact volume');

  // Recover the declaration before bindArtifactVolumes. Reuse its directory,
  // variant and target-overlap rules, without mutating shared resolver objects.
  const { [binding]: _bound, ...remaining } = declared.docker.volumes;
  const unbound = { ...declared, docker: { ...declared.docker, volumes: remaining } };
  const declaration = { service, app, directory, target };
  artifactVolumeBindings({ services: { [service]: unbound }, artifactVolumes: { [binding]: declaration } });
  const store = storeOf(volume);

  const gateways = definition.containers.filter(container => container.labels['omnitron.service'] === service);
  const gateway = gateways[0];
  if (!gateway || gateways.length !== 1 || gateway.labels['omnitron.managed'] !== 'true' ||
      gateway.labels['omnitron.app'] !== undefined || gateway.labels['omnitron.internal'] !== undefined ||
      definition.containers.filter(container => container.name === gateway.name).length !== 1)
    throw Error('Expected one independently managed gateway');
  const index = gateway.volumes.findIndex(item => isDeepStrictEqual(item, mount));
  if (index < 0 || gateway.volumes.some((item, i) => {
    if (i === index) return false;
    const other = path.resolve('/', item.target);
    return item.source === source || other === '/' || other === target ||
      other.startsWith(target + '/') || target.startsWith(other + '/');
  }))
    throw Error('Resolved gateway bind does not uniquely match the prepared artifact volume');

  // A stamped spec hash is derived from the entire desired container. Never
  // ignore configDigest, which covers the contents of other mounted files.
  const labels = { ...gateway.labels };
  if (Object.hasOwn(labels, SPEC_HASH_LABEL)) {
    if (labels[SPEC_HASH_SCHEMA_LABEL] !== '2' || labels[SPEC_HASH_LABEL] !== containerSpecHash(gateway))
      throw Error('Invalid gateway specification fingerprint');
    labels[SPEC_HASH_LABEL] = '';
  }
  const masked = { ...gateway, labels, volumes: gateway.volumes.map((item, i) => i === index ? { ...item, source: '' } : item) };
  const rest = {
    ...definition,
    config: { ...definition.config, services: { ...definition.config.services, [service]: unbound } },
    normalizedServices: { ...definition.normalizedServices, [service]: unbound },
    containers: definition.containers.map(item => item === gateway ? masked : item),
  };
  return { volume, store, declaration: { binding, ...declaration }, rest, container: gateway.name };
}

/** Compare independently verified inspectStackInstallation results. The caller
 * still owns native identity, stop and selector fences and must recheck them. */
export function reviewArtifactVolumeTransition(current: InfrastructureDefinition, candidate: InfrastructureDefinition,
  from: readonly PreparedArtifactVolume[], to: readonly PreparedArtifactVolume[]) {
  const a = inspect(current, from), b = inspect(candidate, to);
  if (a.store !== b.store || a.volume.releaseId === b.volume.releaseId || a.volume.manifestSha256 === b.volume.manifestSha256 ||
      a.volume.source === b.volume.source || !isDeepStrictEqual(a.declaration, b.declaration) || !sameInfrastructureDefinition(a.rest, b.rest))
    throw Error('Expected only a change of gateway artifact source between two verified releases');
  return { container: a.container, from: { ...a.volume }, to: { ...b.volume } };
}
