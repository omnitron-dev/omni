import { isSshHostFingerprint } from '../../apps/omnitron/src/services/node-host-key.ts';

// Fixed argv, no paths or shell fragments from the caller. One pass counts a
// hard link once. Keep parents and children separate when interpreting totals.
export function hostUsage({ nodeId, fingerprint, tree = 'root' }) {
  const scopes = new Map([
    ['root', '/'],
    ['outside-service', '/'],
    ['outside-workers', '/'],
    ['producer', '/var/lib/omnitron-linux-producer'],
    ['service-data', '/var/lib/omnitron-node/.local/share'],
    ['runtime', '/var/lib/omnitron-node/.omnitron'],
  ]);
  const capacity = tree === 'capacity';
  if (!capacity && !scopes.has(tree)) throw Error('Unknown usage scope');
  const directory = scopes.get(tree);
  const seconds = tree === 'producer' ? 1200 : 360;
  const exclude = (tree.startsWith('outside-') ? ' --exclude=/var/lib/omnitron-node' : '') +
    (tree === 'outside-workers' ? ' --exclude=/var/lib/omnitron-linux-producer' : '');
  if (typeof nodeId !== 'string' || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(nodeId) ||
      !isSshHostFingerprint(fingerprint)) throw Error('Expected a registered node ID and reviewed SSH key fingerprint');
  return {
    name: 'Filesystem usage ' + tree + ' ' + nodeId,
    description: capacity
      ? 'Read available bytes and inodes for / and /home. The two paths may share one filesystem.'
      : 'Allocated bytes for directories of at least 2 GB under ' + directory + exclude + '. Totals include descendants.',
    triggers: [{ type: 'manual', config: {} }],
    steps: [
      { name: 'registered-pin', run: 'omnitron node ssh-key --expect ' + fingerprint + ' -- ' + nodeId,
        timeout: 60_000, retries: 0 },
      capacity ? {
        name: 'filesystem-capacity', nodeId, dependsOn: ['registered-pin'], timeout: 45_000, retries: 0,
        run: '/usr/bin/timeout -k 5s 25s /usr/bin/df --block-size=1 ' +
          '--output=source,fstype,size,used,avail,itotal,iavail,target -- / /home',
      } : { name: 'allocated-bytes', nodeId, dependsOn: ['registered-pin'], timeout: (seconds + 60) * 1000, retries: 0,
        run: '/usr/bin/timeout -k 10s ' + seconds + 's /usr/bin/ionice -c 3 /usr/bin/nice -n 19 /usr/bin/du ' +
          '--one-file-system --block-size=1 --max-depth=5 --threshold=2000000000' + exclude + ' -- ' + directory },
    ],
  };
}

export function command(program) {
  program.command('host-usage').allowExcessArguments(false)
    .description('Export a manual read-only pipeline for disk capacity or allocated space on a registered Linux node')
    .option('--tree <scope>', 'capacity, root, outside-service, outside-workers, producer, service-data or runtime', 'root')
    .requiredOption('--node-id <uuid>', 'Registered node UUID')
    .requiredOption('--fingerprint <pin>', 'Reviewed SSH SHA256 fingerprint')
    .action(options => console.log(JSON.stringify(hostUsage(options))));
}
