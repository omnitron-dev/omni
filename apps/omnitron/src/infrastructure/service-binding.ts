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
  docker?: unknown;
  bareMetal?: unknown;
};

function assertCriticalOverride(override?: IServiceOverride): void {
  if (override && Object.hasOwn(override, 'critical') && override.critical !== true)
    throw Error('serviceOverrides may only set critical to true');
}

/** Check every declaration, including services that an application-specific override would mask. */
export function validateServiceOverrides(overrides?: Record<string, IServiceOverride>): void {
  for (const override of Object.values(overrides ?? {})) assertCriticalOverride(override);
}

export function bindService(requirement: Requirement, override?: IServiceOverride | undefined): ServiceBinding {
  assertCriticalOverride(override);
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

  return {
    provisioning,
    networkMode,
    declaredNetwork,
    // The declaration's, the network's, the stack's.
    ports: {
      ...(requirement.ports ?? {}),
      ...variant?.ports,
      ...(override?.ports ?? {}),
    },
    secrets: { ...own, ...(override?.secrets ?? {}) },
  };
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
