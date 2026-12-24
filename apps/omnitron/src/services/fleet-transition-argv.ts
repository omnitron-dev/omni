import type { FleetTransitionRequest } from '../shared/dto/nodes.js';

interface InstalledTransition {
  node: string;
  cli: string;
  planFile: string;
  hostReview: string;
  account: string;
  instance: string;
  state: string;
  revision: number;
  operation: FleetTransitionRequest['operation'] | 'reconcile';
  review?: string | undefined;
}

/** Only the verified receipt supplies the executable and plan locations. */
export function transitionArgv(x: InstalledTransition) {
  return ['/usr/bin/env', '-i', 'HOME=/root', 'PATH=/usr/sbin:/usr/bin:/sbin:/bin',
    x.node, x.cli, '--json', 'service', 'system-transition', x.operation,
    '--account', x.account, '--instance', x.instance, '--state', x.state,
    '--revision', String(x.revision), '--plan', x.planFile, '--host-review', x.hostReview,
    ...(x.review ? ['--review', x.review] : [])];
}
