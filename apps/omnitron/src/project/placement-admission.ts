import type { FleetNode } from '../shared/dto/fleet.js';
import type { IStackNode } from '../config/types.js';
import { stackNodeKey } from './stack-placement.js';

export type PlacementFleet = {
  listDrainingEndpoints(): Promise<ReadonlyArray<Pick<FleetNode, 'address' | 'port'>>>;
};

/** Fleet members and enrolled execution nodes have independent identities.
 * Only an administrative exclusion of this exact endpoint applies across
 * registries. An unavailable configured source must not silently clear it. */
export async function drainingEndpoints(fleet?: PlacementFleet): Promise<ReadonlySet<string>> {
  const excluded = new Set<string>();
  if (fleet) {
    for (const member of await fleet.listDrainingEndpoints()) {
      excluded.add(stackNodeKey(member.address.toLowerCase(), member.port));
    }
  }
  return excluded;
}

export function isDraining(excluded: ReadonlySet<string>, node: Pick<IStackNode, 'host' | 'port'>): boolean {
  return excluded.has(stackNodeKey(node.host.toLowerCase(), node.port));
}

export async function assertPlacementOpen(
  fleet: PlacementFleet | undefined,
  recipients: readonly Pick<IStackNode, 'host' | 'port'>[]
) {
  const excluded = await drainingEndpoints(fleet);
  for (const node of recipients) {
    if (isDraining(excluded, node)) {
      throw new Error(
        'Fleet recipient ' +
          stackNodeKey(node.host, node.port) +
          ' is draining. Resume it or change the placement before deployment.'
      );
    }
  }
}
