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
  operation: FleetTransitionRequest['operation'] | 'reconcile' | 'retire';
  review?: string | undefined;
}

/** Only the verified receipt supplies the executable and plan locations. */
function installed(x: InstalledTransition) {
  return [
    x.node, x.cli, '--json', 'service', 'system-transition', x.operation,
    '--account', x.account, '--instance', x.instance, '--state', x.state,
    '--revision', String(x.revision), '--plan', x.planFile, '--host-review', x.hostReview,
    ...(x.review ? ['--review', x.review] : [])];
}

export function transitionArgv(x: InstalledTransition) {
  return ['/usr/bin/env', '-i', 'HOME=/root', 'PATH=/usr/sbin:/usr/bin:/sbin:/bin', ...installed(x)];
}

/** Run only the installed operator, as a service with no SSH-owned pipes.
 * systemd-run waits under the ordinary machine lease and execution fence.
 * The operator also holds lockSystemPair for the whole native transaction. */
export function supervisedApply(x: InstalledTransition, timeout: number) {
  const args = installed(x);
  // This alphabet excludes both environment ($) and unit (%) expansion,
  // including on managers predating --expand-environment=no.
  if (x.operation !== 'apply' || !/^[a-f0-9]{64}$/.test(x.review ?? '') ||
      !Number.isSafeInteger(timeout) || timeout < 60_000 ||
      args.some(value => typeof value !== 'string' || !/^[a-zA-Z0-9._/-]+$/.test(value)))
    throw Error('Invalid direct operator identity');
  return ['/usr/bin/systemd-run', '--system', '--no-ask-password', '--quiet', '--wait', '--collect',
    '--unit=omnitron-direct-' + x.review + '.service', '--service-type=exec',
    '--property=UMask=0077', '--property=StandardInput=null', '--property=StandardOutput=null',
    '--property=StandardError=null', '--property=RuntimeMaxSec=' + (Math.floor(timeout / 1000) - 15) + 's',
    '--setenv=HOME=/root', '--setenv=PATH=/usr/sbin:/usr/bin:/sbin:/bin', '--', ...args];
}
