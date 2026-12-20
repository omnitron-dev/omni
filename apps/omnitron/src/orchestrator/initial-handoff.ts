import { createHash } from 'node:crypto';
import { readFile, realpath } from 'node:fs/promises';
import { isAbsolute, join, dirname, resolve, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { IEcosystemAppEntry, IEcosystemConfig } from '../config/types.js';
import type { DaemonStateStore } from '../daemon/daemon-state-store.service.js';
import { assertExecutionCapabilities } from '../daemon/execution-capabilities.js';
import { checkListenerOperations } from '../infrastructure/gateway-handoff.js';
import { gatewayProbe } from '../infrastructure/gateway-probe.js';
import { inventory } from '../infrastructure/installed-handoff.js';
import { readBootstrapMetadata } from '../project/bootstrap-metadata.js';
import { topologyRevision } from '../project/topology-plan.js';
import { readInstalledReleaseReceipt } from '../release/installed-origin.js';
import { validRequestOnlyEntry } from '../release/origin.js';
import { releaseTreeDigest } from '../release/runtime-provenance.js';
import { assertResidentApplicationRuntime, type ApplicationRuntime } from '../services/host-upgrade.js';
import { stackExecutionKey, type InstalledAppBinding, type StackExecutionPlan } from '../shared/dto/stack-execution.js';
import { applicationBootstrapRuntime } from './application-runtime.js';
import type { OrchestratorControl } from './execution-contract.js';
import { installedEntryRevision, installedExecutable, requireInstalledBinding } from './installed-execution.js';
import type { RequestOnlySpec } from './request-only.js';

type Installation = { entry: IEcosystemAppEntry; installed: InstalledAppBinding };

/** Entirely recipient-local. The controller cannot supply entry points,
 * module paths, credentials, process inventories or a replacement owner. */
export interface InitialListeners {
  operationId: string;
  expiresAt: number;
  source: StackExecutionPlan;
  sourceManifest: string;
  owner: ApplicationRuntime;
  stack: string;
  apps: readonly (Installation & {
    ordinary: Installation;
    seals: string;
    requestOnly: RequestOnlySpec;
    adapterSha256: string;
    operations: Readonly<Record<string, readonly string[]>>;
  })[];
}

export interface InitialListenerHost {
  execution: OrchestratorControl;
  store: Pick<DaemonStateStore, 'kvGetSync' | 'kvUpdateSync'>;
  cwd: string;
  config: IEcosystemConfig;
}

export interface InitialReceipt {
  digest: string;
  plan: StackExecutionPlan;
  listeners: { app: string; process: string; pid: number; operations: string[] }[];
}

type Member = StackExecutionPlan['apps'][number];
interface Journal {
  digest: string;
  revision: number;
  members: Member[];
  submitted?: string;
  receipt?: InitialReceipt;
}

const sha = /^[a-f0-9]{64}$/;
const id = /^[a-zA-Z0-9][\w.:-]{0,126}$/;
const scopeOf = (input: InitialListeners) => ({ project: input.source.project, stack: 'requests' });
// One bootstrap reservation per destination. Different operation IDs must
// not both pass an empty-scope observation before the first fork.
const journalKey = (input: InitialListeners) => 'initial-listeners:' + stackExecutionKey(scopeOf(input));

function validate(input: InitialListeners) {
  const { source, apps, sourceManifest, stack, owner } = input;
  assertResidentApplicationRuntime(owner);
  if (!owner.execution?.lifetime || !owner.target) throw Error('Missing native initial listener owner proof');
  stackExecutionKey({ project: source.project, stack });
  const manifest = apps[0]?.installed.consumer?.manifestSha256;
  if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(input.operationId) ||
      !Number.isSafeInteger(input.expiresAt) || source.stack !== 'deployed' || source.phase !== 'running' ||
      !manifest || !sha.test(manifest) || manifest === sourceManifest || !sha.test(sourceManifest) ||
      !apps.length || apps.length > 128 || source.apps.length !== apps.length)
    throw Error('Invalid initial listener scope or release');
  const names = new Set(source.apps.map(app => app.name));
  const roots = new Set<string>();
  for (const { entry, installed, requestOnly, adapterSha256, ordinary, seals } of apps) {
    const app = installed.consumer?.app;
    if (!app || !id.test(app) || !names.delete(source.project + '/deployed/' + app) ||
        entry.name !== source.project + '/requests/' + app || !entry.releaseRoot || entry.cwd !== entry.releaseRoot ||
        !isAbsolute(entry.releaseRoot) || !entry.bootstrap || entry.watch || entry.script || entry.releaseFrom || entry.releaseEntry ||
        entry.env?.['OMNITRON_STACK'] !== stack || installed.consumer?.manifestSha256 !== manifest ||
        installed.consumer.releaseId !== apps[0]!.installed.consumer!.releaseId ||
        !ordinary || ordinary.entry.name !== source.project + '/deployed-b/' + app ||
        !ordinary.entry.releaseRoot || ordinary.entry.cwd !== ordinary.entry.releaseRoot ||
        !isAbsolute(ordinary.entry.releaseRoot) || !ordinary.entry.bootstrap || ordinary.entry.watch ||
        ordinary.entry.script || ordinary.entry.releaseFrom || ordinary.entry.releaseEntry ||
        ordinary.entry.env?.['OMNITRON_STACK'] !== stack || ordinary.entry.requestOnlyEntry || entry.requestOnlyEntry ||
        !isDeepStrictEqual(ordinary.installed.consumer, installed.consumer) ||
        ordinary.installed.manifestSha256 !== installed.manifestSha256 || ordinary.installed.releaseId !== installed.releaseId ||
        ordinary.installed.artifactSha256 !== installed.artifactSha256 ||
        ![adapterSha256, seals, ordinary.installed.entrySha256, ordinary.installed.treeSha256,
          installed.entrySha256, installed.treeSha256, installed.artifactSha256, installed.manifestSha256].every(v => sha.test(v)) ||
        !Number.isSafeInteger(requestOnly.portOffset) || requestOnly.portOffset < 1 ||
        requestOnly.portOffset !== apps[0]!.requestOnly.portOffset)
      throw Error('Invalid initial listener installation');
    roots.add(entry.releaseRoot);
    roots.add(ordinary.entry.releaseRoot);
  }
  if (roots.size !== apps.length * 2) throw Error('Initial listener installations must be separate');
  return manifest;
}

async function sameOwner(input: InitialListeners, host: InitialListenerHost) {
  const { execution } = host;
  assertExecutionCapabilities(execution.getExecutionCapabilities(), { stackControl: 1, installedStackStart: 1,
    applicationRuntimeResolution: 2, stoppedStackReconciliation: 1, executionScopes: 1 }, 'Request-only bootstrap');
  if (execution.getExecutionOwnerPid?.() !== input.owner.execution?.pid ||
      !isDeepStrictEqual(await execution.getExecutionOwnerRuntime?.(), input.owner))
    throw Error('Initial listener owner changed');
}

async function serving(input: InitialListeners, host: InitialListenerHost) {
  const { source, sourceManifest } = input;
  await sameOwner(input, host);
  const plan = await host.execution.inspectStackExecution({ project: source.project, stack: source.stack });
  await host.execution.refreshObservation?.();
  if (!isDeepStrictEqual(plan, source) || plan.apps.some(({ name, generation }) => {
    const info = host.execution.getApp(name);
    return info?.status !== 'online' || !generation || info.generation !== generation ||
      info.release?.state !== 'confirmed' || info.release.launchId !== generation ||
      (info.release.consumer ?? info.release).manifestSha256 !== sourceManifest;
  })) throw Error('Initial serving generation changed');
}

// Each private receipt is outside the tree digest. Bind both to the journal
// so even a coordinated replacement cannot be adopted on a lost reply.
async function readPair(ordinary: IEcosystemAppEntry, requests: IEcosystemAppEntry) {
  const primary = await readInstalledReleaseReceipt(ordinary.releaseRoot!);
  const passive = await readInstalledReleaseReceipt(requests.releaseRoot!);
  const active = primary.origin.runtimeOrigin;
  const runtime = passive.origin.runtimeOrigin;
  if (!active || !runtime || !validRequestOnlyEntry(runtime.entry.relativeFile, active.entry.relativeFile) ||
      primary.nodeOptions !== passive.nodeOptions || runtime.producerApp !== runtime.consumer.app ||
      !isDeepStrictEqual(primary.origin, { ...passive.origin, runtimeOrigin: { ...runtime, entry: active.entry } }))
    throw Error('The request-only and ordinary installations have different origins');
  return { primary, passive };
}

export async function initialPairDigest(ordinary: IEcosystemAppEntry, requests: IEcosystemAppEntry) {
  return topologyRevision(await readPair(ordinary, requests));
}

async function verifyInstallation({ entry, installed }: Installation,
  receipt: Awaited<ReturnType<typeof readInstalledReleaseReceipt>>, input: InitialListeners, host: InitialListenerHost) {
  const root = entry.releaseRoot!;
  const runtime = receipt.origin.runtimeOrigin;
  const file = installedExecutable(entry, host.cwd);
  if (receipt.version !== 2 || !runtime || runtime.entry.mode !== 'bootstrap' ||
      receipt.ownerPackage !== input.owner.root || !isDeepStrictEqual(receipt.target, input.owner.target) ||
      !receipt.artifactPayloadUnchanged || !receipt.frameworkContentUnchanged ||
      receipt.installedFrameworkCommit !== receipt.origin.frameworkCommit ||
      !isDeepStrictEqual(runtime.consumer, installed.consumer) ||
      receipt.origin.manifestSha256 !== installed.manifestSha256 || receipt.origin.releaseId !== installed.releaseId ||
      receipt.origin.artifactSha256 !== installed.artifactSha256 ||
      installedEntryRevision(entry, host.config, host.cwd) !== installed.entrySha256 ||
      await realpath(root) !== root || file !== join(root, runtime.entry.relativeFile) || await realpath(file) !== file ||
      !file.startsWith(root + sep) || receipt.treeSha256 !== installed.treeSha256 ||
      await releaseTreeDigest(root) !== installed.treeSha256)
    throw Error('Initial installed entry changed');
  return file;
}

async function verifyPair(app: InitialListeners['apps'][number], input: InitialListeners, host: InitialListenerHost) {
  const pair = await readPair(app.ordinary.entry, app.entry);
  if (topologyRevision(pair) !== app.seals) throw Error('Initial installation receipts changed');
  await verifyInstallation(app.ordinary, pair.primary, input, host);
  const file = await verifyInstallation(app, pair.passive, input, host);
  if (await initialPairDigest(app.ordinary.entry, app.entry) !== app.seals) throw Error('Initial installation receipts changed');
  return file;
}

async function verifyEntry(app: InitialListeners['apps'][number], input: InitialListeners, host: InitialListenerHost) {
  const { entry, installed, requestOnly, adapterSha256, operations } = app;
  const root = entry.releaseRoot!;
  const file = await verifyPair(app, input, host);
  const adapter = await applicationBootstrapRuntime(file, join(input.owner.root, 'dist/orchestrator/bootstrap-process.js'));
  if (!adapter.startsWith(root + sep) || await realpath(adapter) !== adapter ||
      createHash('sha256').update(await readFile(adapter)).digest('hex') !== adapterSha256)
    throw Error('Request-only SDK adapter differs from the admitted application');
  const { definition } = await readBootstrapMetadata(file, false, 60000, root);
  if (!('requestOnly' in definition) || !isDeepStrictEqual(definition.requestOnly, { ...requestOnly, protocol: 1 }) ||
      definition.name !== installed.consumer!.app || !definition.processes.length ||
      definition.processes.length !== requestOnly.processes.length)
    throw Error('The installed bootstrap lacks the reviewed request-only declaration');
  const listeners = definition.processes.filter(p => p.transports?.http);
  if (!listeners.length || listeners.length !== Object.keys(operations).length ||
      listeners.some(p => !Object.hasOwn(operations, p.name) || !Array.isArray(operations[p.name]) ||
        !operations[p.name]!.length || operations[p.name]!.length > 128 ||
        new Set(operations[p.name]).size !== operations[p.name]!.length ||
        operations[p.name]!.some(op => !id.test(op))))
    throw Error('Invalid initial listener operations');
  const ports: number[] = [];
  for (const child of definition.processes) {
    const expected = requestOnly.processes.find(item => item.name === child.name);
    const module = resolve(dirname(file), child.module);
    if (!expected || expected.module !== child.module || expected.instances !== (child.instances ?? 1) ||
        !module.startsWith(root + sep) || await realpath(module) !== module ||
        (!child.transports?.http && !child.topology?.expose))
      throw Error('Unexpected initial process or module');
    for (const listener of [child.transports?.http, child.transports?.websocket]) {
      if (!listener) continue;
      if (listener.host !== '127.0.0.1' || !Number.isSafeInteger(listener.port) ||
          listener.port <= requestOnly.portOffset || listener.port > 65535) throw Error('Invalid request-only port');
      ports.push(listener.port);
    }
  }
  return ports;
}

async function observe(input: InitialListeners, host: InitialListenerHost, plan: StackExecutionPlan) {
  const manifest = validate(input);
  const { execution } = host;
  await sameOwner(input, host);
  await execution.refreshObservation?.();
  if (plan.apps.length !== input.apps.length || plan.phase !== 'running' ||
      !isDeepStrictEqual(await execution.inspectStackExecution(scopeOf(input)), plan))
    throw Error('Request-only allocation changed');
  const listeners = inventory(host, plan, manifest).flatMap(app => {
    const review = input.apps.find(item => item.entry.name === app.name);
    const handle = execution.getHandle(app.name);
    const info = execution.getApp(app.name);
    if (!review || !handle || !info?.release) throw Error('Missing request-only member');
    requireInstalledBinding(info.release, installedEntryRevision(handle.entry, host.config, host.cwd), review.installed);
    const servers = app.processes.filter(p => p.type === 'server');
    if (servers.length !== Object.keys(review.operations).length) throw Error('Unexpected request-only listener count');
    return servers.map(({ name, pid }) => {
      const operations = review.operations[name];
      if (!pid || !operations) throw Error('Unreviewed request-only listener');
      return { app: app.name, process: name, pid, operations: [...operations] };
    });
  });
  await checkListenerOperations(execution, plan, manifest, listeners, gatewayProbe(execution, plan, manifest, listeners));
  await sameOwner(input, host);
  return { digest: topologyRevision(input), plan, listeners };
}

/** Recheck the live scope at each socket barrier without rescanning every
 * release tree per socket. This check alone cannot confirm a preparation. */
export async function observeInitialListeners(input: InitialListeners, host: InitialListenerHost, receipt: InitialReceipt) {
  const saved = host.store.kvGetSync<Journal>(journalKey(input), { strict: true });
  if (!saved?.receipt || !isDeepStrictEqual(saved.receipt, receipt) || topologyRevision(input) !== receipt.digest ||
      !isDeepStrictEqual(await observe(input, host, receipt.plan), receipt))
    throw Error('Initial listener receipt changed');
}

/** A saved receipt confirms an earlier launch, not the current files. */
export async function verifyInitialListeners(input: InitialListeners, host: InitialListenerHost, receipt: InitialReceipt) {
  await observeInitialListeners(input, host, receipt);
  for (const app of input.apps) await verifyPair(app, input, host);
  await observeInitialListeners(input, host, receipt);
}

/** Prepare HTTP only. Each submission is recorded before entering startApp.
 * After a lost reply, only the exact owner observation can complete it. This
 * function has no route selector, stop, restart or background-work grant. */
export async function startInitialListeners(request: InitialListeners,
  host: InitialListenerHost & { confirm: () => Promise<void> }): Promise<InitialReceipt> {
  const input = structuredClone(request);
  validate(input);
  const key = journalKey(input);
  const digest = topologyRevision(input);
  const { store, execution } = host;
  const destination = () => execution.inspectStackExecution(scopeOf(input));
  await host.confirm();
  let saved = store.kvGetSync<Journal>(key, { strict: true });
  if (saved && saved.digest !== digest) throw Error('Conflicting initial listener operation');
  if (saved?.receipt) {
    await verifyInitialListeners(input, host, saved.receipt);
    return saved.receipt;
  }
  await serving(input, host);
  const ports = new Set<number>();
  for (const app of input.apps) {
    for (const port of await verifyEntry(app, input, host)) {
      if (ports.has(port)) throw Error('Duplicate initial listener port');
      ports.add(port);
    }
  }
  const replace = (next: Journal) => store.kvUpdateSync<Journal>(key, previous => {
    if (!isDeepStrictEqual(previous, saved)) throw Error('Concurrent initial listener operation');
    return next;
  });
  for (const { entry } of input.apps) {
    if (saved?.members.some(m => m.name === entry.name)) continue;
    await serving(input, host);
    const current = await destination();
    const known = saved?.members ?? [];
    if (current.phase !== 'running' || (saved && current.revision !== saved.revision) ||
        current.apps.some(m => !known.some(n => isDeepStrictEqual(n, m)) && m.name !== saved?.submitted) ||
        known.some(m => !current.apps.some(n => isDeepStrictEqual(n, m))))
      throw Error('Initial listener destination changed or occupied');
    if (!saved?.submitted) {
      // Tree validation and earlier members can outlast the local review.
      // Check the exclusive grant immediately before reserving each launch.
      await host.confirm();
      if (Date.now() >= input.expiresAt) throw Error('Initial listener admission expired');
      saved = replace({ digest, revision: current.revision, members: known, submitted: entry.name });
      await execution.startApp(entry, host.config);
    } else if (saved.submitted !== entry.name) throw Error('Unexpected initial listener submission');
    const after = await destination();
    const member = after.apps.find(m => m.name === entry.name);
    if (!member || !member.generation || after.phase !== 'running' || after.revision !== current.revision ||
        after.apps.length !== known.length + 1 || known.some(m => !after.apps.some(n => isDeepStrictEqual(n, m))))
      throw Error('Initial listener launch unconfirmed, refusing replay');
    saved = replace({ digest, revision: after.revision, members: [...known, member] });
  }
  const plan = await destination();
  if (!saved || saved.revision !== plan.revision || saved.members.length !== plan.apps.length ||
      saved.members.some(m => !plan.apps.some(n => isDeepStrictEqual(n, m))))
    throw Error('Initial listener generations changed');
  const receipt = await observe(input, host, plan);
  await serving(input, host);
  replace({ ...saved, receipt });
  return receipt;
}
