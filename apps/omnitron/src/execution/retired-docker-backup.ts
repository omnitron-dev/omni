import { assertExecutionResource, assertOperationId } from '@xec-sh/core';
import { releaseCommand } from '@xec-sh/ops/release';

const inventoryFormat = '{{.ID}}|{{.Label "sh.xec.execution"}}';
const targetFormat = '[' + [
  'Id', 'Created', 'State.StartedAt', 'State.Status', 'State.Running',
  'State.Pid', 'State.Health.Status', 'HostConfig.NetworkMode', 'NetworkSettings.Ports',
].map(field => '{{json .' + field + '}}').join(',') + ']';

function requireEvidence(condition: unknown): asserts condition {
  if (!condition) throw Error('Incomplete Docker evidence');
}

/** Verify actual publications, not requested HostConfig.PortBindings. Docker
 * may report both IP families for one publication, in either order. */
function checkPublication(ports: unknown, hostPort: number): void {
  requireEvidence(ports && typeof ports === 'object' && !Array.isArray(ports));
  const bindings = (ports as Record<string, unknown>)['5432/tcp'];
  requireEvidence(Array.isArray(bindings) && (bindings.length === 1 || bindings.length === 2));
  for (const [key, value] of Object.entries(ports)) {
    requireEvidence(key === '5432/tcp' || value === null);
  }
  for (const binding of bindings) {
    requireEvidence(binding && typeof binding === 'object' && binding.HostPort === String(hostPort));
  }
  const addresses = bindings.map(binding => binding.HostIp);
  const ipv6 = addresses.includes('127.0.0.1') ? '::1' : addresses.includes('0.0.0.0') ? '::' : undefined;
  requireEvidence(ipv6 && (bindings.length === 1 || addresses.includes(ipv6)));
}

/** Keep Docker's nanoseconds when ordering events and reject normalized invalid dates. */
function instant(value: unknown): string {
  requireEvidence(typeof value === 'string');
  const match = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d{1,9}))?Z$/.exec(value);
  requireEvidence(match && new Date(match[1] + 'Z').toISOString() === match[1] + '.000Z');
  return match[1] + '.' + (match[2] ?? '').padEnd(9, '0');
}

/** Observe replacement of the original database network namespace. This does
 * not identify a lost job container or attest that an archive was produced. */
export async function observeRetiredDockerBackup(input: {
  daemonId: string; operationId: string; previousId: string; currentId: string; reviewedAt: string; hostPort: number;
}): Promise<{ createdAt: string; startedAt: string; network: string }> {
  try {
    const { daemonId, operationId, previousId, currentId, reviewedAt, hostPort } = input;
    requireEvidence(Number.isSafeInteger(hostPort) && hostPort > 0 && hostPort <= 65535);
    requireEvidence(previousId !== currentId && operationId === operationId.toLowerCase());
    for (const id of [previousId, currentId]) {
      requireEvidence(typeof id === 'string');
      assertExecutionResource({ type: 'docker-container', daemonId, operationId, id });
    }
    const reviewed = instant(reviewedAt);
    const deadline = performance.now() + 15_000;
    const read = async (args: string[]): Promise<string> => {
      const remaining = Math.floor(deadline - performance.now());
      requireEvidence(remaining > 0);
      let confirmed = false;
      const output = await releaseCommand(process.cwd(), 'docker', args, {
        timeoutMs: Math.min(remaining, 5_000), outputLimit: 1024 * 1024,
        onEvent(event) {
          if (event.type === 'command-output') requireEvidence(event.stream === 'stdout');
          if (event.type === 'command-complete') {
            requireEvidence(event.status === 0 && !event.outputTruncated && !event.cancelled);
            confirmed = true;
          }
        },
      });
      requireEvidence(confirmed && performance.now() < deadline);
      return output;
    };
    const checkEngine = async () => {
      requireEvidence(JSON.parse(await read(['info', '--format', '{{json .ID}}'])) === daemonId);
    };
    await checkEngine();
    const filtered = await read(['ps', '-a', '--no-trunc', '--filter', 'label=sh.xec.execution=' + operationId, '--format', '{{.ID}}']);
    requireEvidence(filtered === '');
    await checkEngine();
    const inventory = await read(['ps', '-a', '--no-trunc', '--format', inventoryFormat]);
    const ids = new Set<string>();
    for (const row of inventory.split('\n')) {
      const [id, label, ...extra] = row.split('|');
      requireEvidence(id && /^[a-f0-9]{64}$/.test(id) && !ids.has(id) && id !== previousId);
      requireEvidence(label !== undefined && !extra.length);
      if (label) {
        assertOperationId(label);
        requireEvidence(label.toLowerCase() !== operationId && id !== currentId);
      }
      ids.add(id);
    }
    requireEvidence(ids.has(currentId));
    await checkEngine();
    const target: unknown = JSON.parse(await read(['inspect', '--type', 'container', '--format', targetFormat, '--', currentId]));
    await checkEngine();
    requireEvidence(Array.isArray(target) && target.length === 9);
    const [id, createdAt, startedAt, status, running, pid, health, network, ports] = target;
    requireEvidence(id === currentId && status === 'running' && running === true &&
      Number.isSafeInteger(pid) && pid > 0 && health === 'healthy');
    requireEvidence(typeof network === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,254}$/.test(network) &&
      !/^(host|none|container)$/i.test(network));
    checkPublication(ports, hostPort);
    const created = instant(createdAt);
    requireEvidence(created > reviewed && instant(startedAt) >= created);
    return { createdAt, startedAt, network };
  } catch {
    // Docker failures can include stderr, identifying labels and partial inventory.
    throw Error('Could not confirm retirement of the Docker backup network namespace');
  }
}
