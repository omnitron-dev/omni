/**
 * How a stack runs a service an application declares: where, on which
 * network, on which ports, with which credentials.
 *
 * Three readers answered this each for itself — the node's container
 * resolver, its bare-metal planner, and the master's resolver of the
 * applications' environment — and their answers had drifted apart on the
 * one service where being wrong costs money. Measured against the test
 * stack, which runs Bitcoin on mainnet (2026-09-23):
 *
 *   - nothing chose between a declaration's `docker` and `bareMetal` blocks:
 *     a node given the service would make the container AND plan the unit;
 *   - the bare-metal templates took their credentials from the
 *     application's declaration — `omni_regtest` / `omni_regtest_dev_password`,
 *     in git — whatever network the stack ran;
 *   - the applications' environment for a service provisioned on the node
 *     read the same declaration: the regtest port and the regtest password,
 *     beside `BITCOIN_NETWORK=mainnet`.
 *
 * One answer now, and one rule for credentials: an application's own
 * `secrets` belong to the network it declares — a laptop's. A stack that
 * runs another network gives its own (`serviceOverrides.<name>.secrets`,
 * vault references), and a credential it does not give is missing, not
 * borrowed from the laptop.
 */

import type { IServiceOverride, IServiceRequirement, Provisioning, SecretRef } from './types.js';

export interface ServiceBinding {
  /**
   * `none` is a service with nothing to provision it by: no docker block,
   * no bare-metal block, and no address to reach it at.
   */
  provisioning: Provisioning;
  networkMode: string | undefined;
  /** False when the stack runs another network than the declaration names. */
  declaredNetwork: boolean;
  ports: Record<string, number>;
  /** Exact host ports when a private Docker group restricts publication. */
  publishedPorts?: Record<string, number>;
  /** References until the master resolves them; values after. */
  secrets: Record<string, string | SecretRef>;
  /** Where an `external` service is. */
  host?: string | undefined;
}

/** What of a declaration the binding reads. */
type Requirement = {
  networkMode?: string | undefined;
  secrets?: IServiceRequirement['secrets'] | undefined;
  ports?: Record<string, number> | undefined;
  env?: IServiceRequirement['env'] | undefined;
  docker?: unknown;
  bareMetal?: unknown;
};

function assertServiceOverride(override?: IServiceOverride): void {
  if (override && Object.hasOwn(override, 'internalProbeAuth') &&
    (override.internalProbeAuth !== 'basic' && override.internalProbeAuth !== 'digest' ||
      override.disabled || override.external || override.provisioning === 'bareMetal'))
    throw Error('internalProbeAuth requires Basic or Digest on an internal Docker service');
  if (override && Object.hasOwn(override, 'critical') && override.critical !== true)
    throw Error('serviceOverrides may only set critical to true');
}

/** Check every declaration, including services that an application-specific override would mask. */
export function validateServiceOverrides(overrides?: Record<string, IServiceOverride>): void {
  for (const [key, override] of Object.entries(overrides ?? {})) {
    assertServiceOverride(override);
    const slash = key.indexOf('/');
    if (slash < 0 || override.disabled || override.external || override.provisioning === 'bareMetal') continue;
    // A scoped override replaces the shared override wholesale. It cannot
    // silently revert a restricted service to publishing every listener.
    const common = overrides?.[key.slice(slash + 1)];
    if (common?.internalProbeAuth && override.internalProbeAuth !== common.internalProbeAuth)
      throw Error('An application override cannot change shared internalProbeAuth');
    const shared = common?.docker?.publishPorts;
    const scoped = override.docker?.publishPorts;
    if (shared !== undefined && (!Array.isArray(shared) || !Array.isArray(scoped) ||
        scoped.some(name => !shared.includes(name))))
      throw Error('An application override cannot drop or extend shared publishPorts');
  }
}

export function bindService(requirement: Requirement, override?: IServiceOverride | undefined): ServiceBinding {
  assertServiceOverride(override);
  // Only omission inherits the declared network. A JSON null is not a choice.
  const networkMode = override?.networkMode === undefined ? requirement.networkMode : override.networkMode;
  const declaredNetwork = networkMode === requirement.networkMode;
  // The declaration's credentials serve the network it declares, and no other.
  const own = declaredNetwork ? (requirement.secrets ?? {}) : {};

  if (override?.disabled) {
    return { provisioning: 'disabled', networkMode, declaredNetwork, ports: {}, secrets: {} };
  }

  if (override?.external) {
    return {
      provisioning: 'external',
      networkMode,
      declaredNetwork,
      host: override.external.host,
      ports: { ...override.external.ports },
      secrets: { ...own, ...(override.external.secrets ?? {}) },
    };
  }

  const provisioning: Provisioning =
    override?.provisioning ?? (requirement.docker ? 'docker' : requirement.bareMetal ? 'bareMetal' : 'none');
  const block = provisioning === 'docker' ? requirement.docker : provisioning === 'bareMetal' ? requirement.bareMetal : undefined;
  const variant = networkVariant(block, networkMode);
  if (override?.internalProbeAuth) {
    const network = override.docker?.network ?? variant?.['network'] ?? (record(block) && block['network']);
    if (provisioning !== 'docker' || !record(block) || !record(network) || network['internal'] !== true)
      throw Error('internalProbeAuth requires an internal Docker group');
  }

  // An unlabelled service can share a base across environments. Once the
  // declaration names a network, only its chosen provisioner can switch it.
  if (requirement.networkMode !== undefined && !declaredNetwork) {
    if (!record(block) || !variant || !Object.keys(variant).length)
      throw Error(`Changing networkMode requires a declared ${provisioning} variant for the selected network`);
    // A port change alone must not start the original network's command.
    // Check the same own, enumerable settings that the provisioning plans merge.
    const settings: Record<string, unknown> = {
      ...variant,
      ...(provisioning === 'docker' ? override?.docker : override?.bareMetal),
    };
    const fields = provisioning === 'docker' ? ['command', 'entrypoint'] : ['unitTemplate', 'configTemplate', 'installCommand'];
    for (const field of fields) {
      if (block[field] === undefined) continue;
      const selected = settings[field];
      if (provisioning === 'docker'
        ? !Array.isArray(selected) || !selected.every(arg => typeof arg === 'string') || !selected[0]?.trim()
        : typeof selected !== 'string' || !selected.trim())
        throw Error(`Changing networkMode requires an explicit ${provisioning} ${field} for the selected variant`);
    }
  }

  const ports = { ...requirement.ports, ...variant?.ports, ...override?.ports };
  const publishedPorts = provisioning === 'docker'
    ? internalPublications(ports, requirement, variant, override?.docker) : undefined;
  return {
    provisioning,
    networkMode,
    declaredNetwork,
    ports,
    ...(publishedPorts && { publishedPorts }),
    secrets: { ...own, ...(override?.secrets ?? {}) },
  };
}

/** Keep the container's listeners independent of the addresses the application can use. */
function internalPublications(ports: Record<string, number>, requirement: Requirement,
  variant: Record<string, unknown> | undefined, override: IServiceOverride['docker']) {
  const layers = [requirement.docker, variant, override].filter(record);
  if (!layers.some(layer => Object.hasOwn(layer, 'publishPorts'))) return undefined;
  const selected = Object.assign(Object.create(null), ...layers) as Record<string, unknown>;
  const names = selected['publishPorts'], network = selected['network'];
  if (!record(network) || network['internal'] !== true ||
      (selected['bindHost'] !== undefined && selected['bindHost'] !== '127.0.0.1') ||
      !Array.isArray(names) || !names.length || new Set(names).size !== names.length)
    throw Error('publishPorts requires a nonempty list of distinct ports on an internal loopback network');

  const mappings: Record<string, unknown> = Object.create(null);
  for (const layer of layers) {
    const map = layer['portMappings'];
    if (map === undefined) continue;
    if (!record(map)) throw Error('Invalid portMappings for publishPorts');
    Object.assign(mappings, map);
  }
  const counts = new Map<number, number>();
  for (const port of Object.values(ports)) counts.set(port, (counts.get(port) ?? 0) + 1);
  const published = new Map<string, number>();
  const hosts = new Set<number>();
  for (const name of names) {
    if (typeof name !== 'string' || !/^\w[\w-]*$/.test(name) || !Object.hasOwn(ports, name))
      throw Error('publishPorts requires explicitly declared port names');
    const port = ports[name]!;
    const host = Object.hasOwn(mappings, name) ? mappings[name] : port;
    if (!Number.isSafeInteger(port) || port < 1 || port > 65535 ||
        typeof host !== 'number' || !Number.isSafeInteger(host) || host < 1 || host > 65535 ||
        hosts.has(host) || counts.get(port) !== 1)
      throw Error('publishPorts requires valid, unambiguous host and container ports');
    hosts.add(host);
    published.set(name, host);
  }
  // Never fall back to a container port in an app template for an unpublished listener.
  for (const template of Object.values(requirement.env ?? {})) {
    for (const [, name] of template.matchAll(/\$\{port:(\w[\w-]*)\}/g))
      if (!published.has(name!)) throw Error('Application port template is missing from publishPorts');
  }
  return Object.fromEntries(published);
}

/**
 * Read only explicitly declared variants, including the ports they name —
 * `docker.variants.mainnet.ports`, `bareMetal.variants.mainnet.ports`.
 *
 * payments declares Bitcoin's per network (testnet 18332/18333, mainnet
 * 8332/8333) and monerod's for mainnet (18081/18080) in its docker variants,
 * and nothing read them (2026-09-23): a stack running Bitcoin on mainnet in
 * a container would have published, addressed and health-checked regtest's
 * 18443 while the daemon listened on 8332, and a stack running it on the
 * node had to repeat 8332 in its own override.
 */
export function networkVariant<T>(block: { variants?: Record<string, T> }, mode: string | undefined): T | undefined;
export function networkVariant(block: unknown, mode: string | undefined): (Record<string, unknown> & { ports?: Record<string, number> }) | undefined;
export function networkVariant(block: unknown, mode: string | undefined): unknown {
  if (!record(block) || typeof mode !== 'string' || !mode || mode !== mode.trim() || !Object.hasOwn(block, 'variants')) return undefined;
  const variants = block['variants'];
  if (!record(variants) || !Object.hasOwn(variants, mode)) return undefined;
  const variant = variants[mode];
  return record(variant) ? variant : undefined;
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * The credentials that are values. A reference still standing — the master
 * did not resolve it, or the vault did not hold it — is left out, so a
 * template needing it reports it unfilled rather than writing
 * `[object Object]` into a config file.
 */
export function secretValues(binding: Pick<ServiceBinding, 'secrets'>): Record<string, string> {
  const values: Record<string, string> = {};
  for (const [key, value] of Object.entries(binding.secrets)) {
    if (typeof value === 'string') values[key] = value;
  }
  return values;
}
