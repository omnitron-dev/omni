import { get } from 'node:http';
import type { OrchestratorControl } from '../orchestrator/execution-contract.js';
import type { StackExecutionPlan } from '../shared/dto/stack-execution.js';
import type { InstalledGatewayTransfer } from './gateway-handoff.js';

type Owner = Pick<OrchestratorControl, 'getHandle' | 'getApp' | 'refreshObservation'>;
const maxBytes = 32 * 1024;

/** This request has no configurable URL, proxy, credentials, redirects or
 * fallback path. Do not turn a successful transport into a readiness answer. */
function readAnswer(port: number, challenge: string, signal: AbortSignal): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const request = get({
      host: '127.0.0.1', family: 4, port, path: '/readyz', agent: false, maxHeaderSize: 8192,
      headers: { accept: 'application/json', 'x-request-id': challenge, 'cache-control': 'no-store' },
      signal: AbortSignal.any([signal, AbortSignal.timeout(3000)]),
    }, response => {
      response.on('error', reject);
      const fail = () => {
        reject(Error('Invalid readiness response from installed listener'));
        response.destroy();
      };
      if (response.statusCode !== 200 || response.headers['content-encoding'] ||
          !/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(response.headers['content-type'] ?? '') ||
          Number(response.headers['content-length'] ?? 0) > maxBytes) {
        fail();
        return;
      }
      const chunks: Buffer[] = [];
      let bytes = 0;
      response.on('data', (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > maxBytes) { fail(); return; }
        chunks.push(chunk);
      });
      response.once('end', () => {
        if (!response.complete) { fail(); return; }
        try { resolve(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)))); }
        catch { fail(); }
      });
    });
    request.on('error', reject);
    request.once('upgrade', (_response, socket) => {
      socket.destroy();
      reject(Error('Unexpected readiness protocol upgrade'));
    });
  });
}

/** Pin the exact owner process and HTTP port across the pre-publication,
 * drain and activation checks. The gateway compares the unmodified response
 * with its fresh challenge, expected PID, release and operation inventory. */
export function gatewayProbe(owner: Owner, plan: StackExecutionPlan, manifest: string,
  listeners: InstalledGatewayTransfer['listeners']): InstalledGatewayTransfer['probe'] {
  const bindings = listeners.map(({ app, process, pid }) => {
    const [member, duplicate] = plan.apps.filter(item => item.name === app);
    if (!member?.generation || duplicate || !Number.isSafeInteger(pid) || pid < 1)
      throw Error('Invalid gateway listener membership');
    const { generation } = member;
    let pinned: number | undefined;
    const port = () => {
      const info = owner.getApp(app);
      const handle = owner.getHandle(app);
      const [child, repeated] = info?.processes?.filter(item => item.name === process) ?? [];
      const [entry, extra] = handle?.topologyProcesses?.filter(item => item.name === process) ?? [];
      const http = entry?.transports?.http;
      if (!info || info.name !== app || info.status !== 'online' || info.generation !== generation ||
          info.release?.state !== 'confirmed' || info.release.launchId !== generation ||
          (info.release.consumer ?? info.release).manifestSha256 !== manifest ||
          !child || repeated || child.pid !== pid || child.type !== 'server' || child.status !== 'online' ||
          child.instances !== 1 || child.declaredInstances !== 1 || handle?.name !== app || handle.status !== 'online' ||
          extra || (entry?.instances ?? 1) !== 1 || http?.host !== '127.0.0.1' ||
          !Number.isSafeInteger(http.port) || http.port < 1 || http.port > 65535 ||
          (pinned !== undefined && pinned !== http.port))
        throw Error('Installed readiness listener changed');
      pinned = http.port;
      return pinned;
    };
    return { app, process, port };
  });
  return async (app, process, challenge, signal) => {
    signal.throwIfAborted();
    const [binding, duplicate] = bindings.filter(item => item.app === app && item.process === process);
    if (!binding || duplicate || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(challenge))
      throw Error('Invalid installed readiness probe');
    const answer = await readAnswer(binding.port(), challenge, signal);
    await owner.refreshObservation?.();
    signal.throwIfAborted();
    binding.port();
    return answer;
  };
}
