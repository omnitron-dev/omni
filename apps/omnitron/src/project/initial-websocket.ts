import { realpath } from 'node:fs/promises';
import { join, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { InitialListenerBinding } from '../config/managed-handoff.js';
import type { OrchestratorControl } from '../orchestrator/execution-contract.js';
import { installedExecutable } from '../orchestrator/installed-execution.js';
import { readInstalledReleaseReceipt } from '../release/installed-origin.js';
import { releaseTreeDigest } from '../release/runtime-provenance.js';
import type { StackExecutionPlan } from '../shared/dto/stack-execution.js';
import { readBootstrapMetadata } from './bootstrap-metadata.js';
import { topologyRevision } from './topology-plan.js';

type Reader = Pick<OrchestratorControl, 'getHandle' | 'getApp'>;

/** Older owners project HTTP only. Recover the declaration from the exact
 * sealed launch. A declaration still needs a live PID check on the socket.
 * Memoization is scoped to a single review and never spans generations. */
export function initialWebSockets(execution: Reader) {
  const cached = new Map<string, { key: string; path: string }>();
  return async (plan: StackExecutionPlan, manifest: string, pins: readonly InitialListenerBinding[]) => {
    const sockets = new Map<number, string>();
    for (const pin of pins) {
      if (pin.transport !== 'websocket') continue;
      const handle = execution.getHandle(pin.app);
      const info = execution.getApp(pin.app);
      const release = info?.release;
      const entry = handle?.entry;
      const root = entry?.releaseRoot;
      const generation = plan.apps.find(item => item.name === pin.app)?.generation;
      const [child, extra] = handle?.topologyProcesses?.filter(item => item.name === pin.process) ?? [];
      const [http, duplicate] = pins.filter(item => item.app === pin.app && item.process === pin.process && item.transport === 'http');
      if (!child?.transports?.http || extra || !http || duplicate || http.pid !== pin.pid ||
          http.host !== child.transports.http.host || http.port !== child.transports.http.port ||
          !generation || !info || info.generation !== generation || info.status !== 'online' ||
          release?.state !== 'confirmed' || release.launchId !== generation ||
          (release.consumer ?? release).manifestSha256 !== manifest)
        throw Error('No matching primary listener for WebSocket inspection');
      const reported = child.transports.websocket;
      if (reported && (reported.host !== pin.host || reported.port !== pin.port))
        throw Error('Owner reported a different WebSocket listener');
      if (reported && plan.stack === 'deployed') continue;
      if (!entry?.bootstrap || entry.script || !root || !release.treeSha256)
        throw Error('Missing sealed WebSocket installation');
      const file = installedExecutable(entry, root);
      const key = topologyRevision([generation, release.treeSha256, release.artifactSha256, manifest, root, file, pin, http, reported]);
      const previous = cached.get(pin.app + '/' + pin.process);
      if (previous) {
        if (previous.key !== key) throw Error('WebSocket installation changed during review');
        sockets.set(pin.port, previous.path);
        continue;
      }
      const receipt = await readInstalledReleaseReceipt(root);
      const runtime = receipt.origin.runtimeOrigin;
      if (receipt.version !== 2 || !runtime || runtime.entry.mode !== 'bootstrap' ||
          !receipt.artifactPayloadUnchanged || !receipt.frameworkContentUnchanged ||
          receipt.installedFrameworkCommit !== receipt.origin.frameworkCommit ||
          !isDeepStrictEqual(runtime.consumer, release.consumer) ||
          receipt.origin.manifestSha256 !== release.manifestSha256 || receipt.origin.releaseId !== release.releaseId ||
          receipt.origin.artifactSha256 !== release.artifactSha256 || receipt.treeSha256 !== release.treeSha256 ||
          await realpath(root) !== root || !file.startsWith(root + sep) || file !== join(root, runtime.entry.relativeFile) ||
          await realpath(file) !== file || await releaseTreeDigest(root) !== release.treeSha256)
        throw Error('WebSocket launch is not sealed to this installation');
      const { definition } = await readBootstrapMetadata(file, false, 60_000, root);
      const [process, repeated] = definition.processes.filter(item => item.name === pin.process);
      const ws = process?.transports?.websocket;
      const primary = process?.transports?.http;
      if (!ws || !primary || repeated || definition.name !== runtime.consumer.app ||
          (process?.instances ?? 1) !== 1 || primary.host !== http.host || primary.port !== http.port ||
          ws.host !== pin.host || ws.port !== pin.port || !ws.path || (reported && reported.path !== ws.path))
        throw Error('Sealed WebSocket and HTTP declarations differ from the requested binding');
      cached.set(pin.app + '/' + pin.process, { key, path: ws.path });
      sockets.set(pin.port, ws.path);
    }
    return sockets;
  };
}
