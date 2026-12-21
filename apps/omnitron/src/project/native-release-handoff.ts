import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { INSTALLED_RESUME_TTL_MS } from '../cluster/stop-authority.js';
import { assertExecutionCapabilities, STANDBY_OWNER_CAPABILITIES } from '../daemon/execution-capabilities.js';
import type { GatewaySocketBinding } from '../infrastructure/gateway-listeners.js';
import type { InstalledHandoffHost, InstalledHandoffInput } from '../infrastructure/installed-handoff.js';
import { installedEntryRevision, installedExecutable } from '../orchestrator/installed-execution.js';
import { readInstalledReleaseReceipt } from '../release/installed-origin.js';
import type { StackExecutionScope } from '../shared/dto/stack-execution.js';
import { handoffRequestFingerprint, installedHandoffAdmission, InstalledReleaseHandoff,
  type HandoffRequest, type HandoffTicket } from './release-handoff.js';
import { topologyRevision } from './topology-plan.js';

/** Launch policy comes from the recipient's verified installation. Artifact
 * identity is checked against the receipt at that exact physical location. */
export type NativeHandoffApp = Omit<InstalledHandoffInput['apps'][number], 'installed'> & {
  artifactSha256: string;
};

export interface NativeHandoffPair extends Pick<HandoffRequest,
  'project' | 'stack' | 'nodeId' | 'source' | 'target' | 'definition'> {
  gateway: InstalledHandoffInput['target'];
  sockets: GatewaySocketBinding;
  apps: readonly NativeHandoffApp[];
}

/** Only a scope and a digest may select local installation material. */
export type ResolveNativeHandoff = (scope: StackExecutionScope, fingerprint: string) => Promise<NativeHandoffPair>;

export async function admitInstalledApp(app: NativeHandoffApp, local: NativeHandoffPair,
  host: Pick<InstalledHandoffHost, 'cwd' | 'config'>, role: 'applications' | 'requests'):
Promise<InstalledHandoffInput['apps'][number]> {
  const { entry, processes, operations, artifactSha256 } = app;
  const root = entry.releaseRoot;
  if (!root || root !== entry.cwd || !entry.bootstrap || entry.watch || entry.script ||
      entry.env?.['OMNITRON_STACK'] !== local.stack)
    throw Error('The local handoff requires an installed bootstrap');
  const receipt = await readInstalledReleaseReceipt(root);
  const { origin, treeSha256 } = receipt;
  const runtime = origin.runtimeOrigin;
  const stack = role === 'requests' ? 'requests' : local.gateway.slot === 'a' ? 'deployed' : 'deployed-b';
  if (receipt.version !== 2 || !runtime || runtime.entry.mode !== 'bootstrap' ||
      receipt.frameworkContentUnchanged !== true || receipt.installedFrameworkCommit !== origin.frameworkCommit ||
      receipt.artifactPayloadUnchanged !== true || origin.artifactSha256 !== artifactSha256 ||
      runtime.consumer.releaseId !== local.target.release || runtime.consumer.manifestSha256 !== local.target.manifestSha256 ||
      entry.name !== local.project + '/' + stack + '/' + runtime.consumer.app ||
      installedExecutable(entry, host.cwd) !== join(root, runtime.entry.relativeFile))
    throw Error('The installed application differs from its reviewed release or executable');
  // Derive the expected binding from the seal. reviewInstalledHandoff compares
  // it with an independent full tree and runtime verification before admission.
  return { entry, processes, operations, installed: {
    entrySha256: installedEntryRevision(entry, host.config, host.cwd), treeSha256,
    releaseId: origin.releaseId, manifestSha256: origin.manifestSha256, artifactSha256, consumer: runtime.consumer,
  } };
}

/** Resolve both directions through one recipient-local installer. On replay
 * only the original admission can supply the predecessor, UUID and deadline.
 * The gateway and owner still verify the actual serving generation on use. */
export async function nativeReleaseHandoff(request: HandoffRequest, host: InstalledHandoffHost,
  resolve: ResolveNativeHandoff, ticket?: HandoffTicket): Promise<InstalledReleaseHandoff> {
  const pair = structuredClone(request);
  const fingerprint = handoffRequestFingerprint(pair);
  const saved = installedHandoffAdmission(pair, host.store);
  if (ticket !== undefined && (!saved || !isDeepStrictEqual(saved.ticket, ticket)))
    throw Error('No matching native handoff admission');
  const { project, stack } = pair;
  await host.admit();
  assertExecutionCapabilities(host.execution.getExecutionCapabilities(), STANDBY_OWNER_CAPABILITIES, 'Installed handoff');
  const local = structuredClone(await resolve({ project, stack }, fingerprint));
  const { gateway, sockets, apps } = local;
  if (local.project !== project || local.stack !== stack || local.nodeId !== pair.nodeId ||
      local.definition !== pair.definition || !isDeepStrictEqual(local.source, pair.source) ||
      !isDeepStrictEqual(local.target, pair.target) || gateway.manifestSha256 !== local.target.manifestSha256 ||
      gateway.owner !== pair.retention.owner || gateway.inventory !== pair.retention.inventory ||
      !sockets || !Array.isArray(apps) || !apps.length || apps.length > 128 ||
      new Set(apps.map(app => app.entry.name)).size !== apps.length)
    throw Error('The locally installed handoff pair differs from the request');
  const original = saved ? { id: saved.verified.from, generation: saved.source } : await host.gateway.selected();
  if (original.id !== pair.route || original.generation.slot === gateway.slot)
    throw Error('The native handoff source route changed');
  const verified: InstalledHandoffInput['apps'][number][] = [];
  for (const app of apps) verified.push(await admitInstalledApp(app, local, host, 'applications'));
  const input: InstalledHandoffInput = {
    project, stack, operationId: saved?.ticket.operationId ?? randomUUID(),
    expiresAt: saved?.ticket.expiresAt ?? Math.min(Date.now() + INSTALLED_RESUME_TTL_MS,
      host.sourceApproval?.expiresAt ?? Infinity),
    source: original.generation, target: gateway, apps: verified, sockets, offset: sockets.offset,
  };
  if (saved && topologyRevision(input) !== saved.binding)
    throw Error('The installed handoff changed since its admission');
  return new InstalledReleaseHandoff(pair, input, host);
}
