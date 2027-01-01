import { createHash } from 'node:crypto';
import path from 'node:path';
import { isDeepStrictEqual as same } from 'node:util';
import type { IEcosystemAppEntry } from '../config/types.js';
import { readPrivateRecord, writePrivateRecord } from '../daemon/execution-journal.js';
import { readRuntimeUpdateReceipt, runtimeUpdatePlanDigest } from '../daemon/runtime-update.js';
import { readRestartConfiguration } from '../project/runtime-restart.js';
import type { ApplicationRuntime } from '../services/host-upgrade.js';
import type { ManagedReleasePin, RuntimeRestartStack, RuntimeUpdatePlan } from '../shared/dto/runtime-update.js';
import { stackExecutionKey } from '../shared/dto/stack-execution.js';
import { readInstalledReleaseReceipt, type InstalledReleaseReceipt } from './installed-origin.js';
import { releaseTreeDigest } from './runtime-provenance.js';
import { assertReleaseTarget, releaseOptionsForEnv, targetRuntime } from './target-runtime.js';

const sha = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const updates = (home: string) => path.join(home, 'runtime/local-updates');
const packageRoot = (home: string, artifact: string) => path.join(home, 'runtime/releases', artifact, 'packages/0');
const index = (home: string, target: string, scope: string) =>
  path.join(updates(home), 'managed-' + sha([target, scope]) + '.json');

/** The index only locates the private local update journal. It is not authority
 * to launch. Install it under the existing admission lock, before retirement. */
export async function indexManagedRestart(plan: RuntimeUpdatePlan, digest: string) {
  const managed = plan.stacks.filter(stack => stack.managedOrigin);
  if (!managed.length) return;
  const record = await readRuntimeUpdateReceipt(updates(plan.instance));
  if (plan.before.scope !== 'user' || record?.phase !== 'draining' ||
      record.digest !== digest || digest !== runtimeUpdatePlanDigest(plan))
    throw Error('Managed restart is outside the active user admission');
  for (const stack of managed)
    await writePrivateRecord(index(plan.instance, plan.target.artifact, stackExecutionKey(stack)), { digest });
}

/** Preserve the original owner receipt, including a usable return to the old
 * binary. Only an independently reviewed user-pair boot may authorize another
 * owner. A past attempt that did not reach acceptance cannot grant authority. */
export function matchesManagedRestart(ownerPackage: string, entry: IEcosystemAppEntry, receipt: InstalledReleaseReceipt) {
  return matchesAuthority(ownerPackage, entry, receipt, 'launch');
}

async function matchesAuthority(ownerPackage: string, entry: IEcosystemAppEntry, receipt: InstalledReleaseReceipt,
  purpose: 'launch' | 'observe') {
  const home = path.resolve(ownerPackage, '../../../../..');
  const target = path.basename(path.resolve(ownerPackage, '../..'));
  const parts = entry.name.split('/');
  if (parts.length !== 3 || parts[1] !== 'deployed' || !/^[a-f0-9]{64}$/.test(target) ||
      packageRoot(home, target) !== ownerPackage) return false;
  const scope = parts.slice(0, 2).join('/');
  const pointer = await readPrivateRecord<{ digest: string }>(index(home, target, scope));
  if (!pointer || !/^[a-f0-9]{64}$/.test(pointer.digest)) return false;
  const current = await readRuntimeUpdateReceipt(updates(home));
  const active = current?.digest === pointer.digest;
  const record = active ? current : await readRuntimeUpdateReceipt(updates(home), pointer.digest);
  if (!record || record.restoreAttempted || record.rollbackOwner || record.preflightHealth?.length) return false;
  const { plan } = record;
  const { systemPair: pair, before, configuration } = plan;
  const stack = plan.stacks.find(s => stackExecutionKey(s) === scope);
  const pin = pair?.userStops?.find(stop => stop.stack === scope)?.managed;
  if (plan.instance !== home || before.scope !== 'user' || before.owner !== before.guardian ||
      before.owner === target || before.backend !== target || plan.target.artifact !== target ||
      before.backendCommit !== plan.target.commit || !pair || pair.direct || pair.projects || pair.forwardBoot ||
      configuration?.basis !== 'retained-next-start' || configuration.sha256 !== pair.restartSha256 ||
      !pin || !stack || !same(stack.managedOrigin, pin.origin) || !same(stack.selection, { kind: 'release', ...pin.release }) ||
      stackExecutionKey(stack.runtimeScope) !== scope || !stack.apps.some(app => app.handleKey === entry.name)) return false;
  if (record.phase === 'accepted') {
    const accepted = record.acceptance;
    const observed = accepted?.stacks.find(s => stackExecutionKey(s) === scope);
    if (!accepted || !accepted.ownerId || accepted.ownerId === before.ownerId ||
        [accepted.backend, accepted.owner, accepted.guardian].some(role => role !== target) ||
        !observed || !same(observed.selection, stack.selection) || observed.apps.length !== stack.apps.length ||
        !stack.apps.every(app => observed.apps.some(a => a.handleKey === app.handleKey && a.health === 'healthy' &&
          a.generation && a.generation !== app.generation && same(a.release, pin.release)))) return false;
  } else if (!active || !['starting', 'verifying'].includes(record.phase)) {
    // A lost response permits observing the already-running candidate only.
    if (!active || purpose !== 'observe' || !record.phaseEnteredAt?.starting ||
        !['failed', 'recovery-required'].includes(record.phase)) return false;
  }
  const original = await readRestartConfiguration(home, configuration.sha256);
  const retained = original.stacks.find(s => stackExecutionKey(s) === scope);
  return original.ownerId === before.ownerId && retained?.managedReceipts?.[entry.name] === sha(receipt) &&
    same(retained.definition.managedOrigin, pin.origin) && retained.definition.infrastructureOwnership === 'controller' &&
    retained.review.digest === stack.startReview && retained.selection === null &&
    same(retained.launches.find(item => item.name === entry.name), JSON.parse(JSON.stringify(entry)));
}

/** The deployment controller, not the recipient's release store, owns the
 * release selection. Re-prove every installed tree with both measured Node
 * binaries and both copies of the exact executable path. */
export async function captureManagedReceipts(stack: RuntimeRestartStack, pin: ManagedReleasePin,
  owner: ApplicationRuntime): Promise<Record<string, string>> {
  const result: Record<string, string> = {};
  const target = await targetRuntime();
  assertReleaseTarget(owner.target, target);
  const definition = stack.definition;
  if (!same(definition.managedOrigin, pin.origin) || definition.infrastructureOwnership !== 'controller' ||
      definition.installedHandoff || stack.selection !== null || stack.project !== pin.origin.project ||
      stack.stack !== 'deployed' || !stack.entries.length || stack.entries.length !== pin.applications.length ||
      stack.launches.length !== stack.entries.length) throw Error('Incomplete managed allocation');
  for (const entry of stack.entries) {
    const name = stackExecutionKey(stack) + '/' + entry.name;
    const launch = stack.launches.find(item => item.name === name);
    const expected = pin.applications.find(a => a.name === entry.name);
    const root = entry.releaseRoot;
    if (!launch || !root || !expected || Object.hasOwn(result, name)) throw Error('Ambiguous managed release entry');
    const receipt = await readInstalledReleaseReceipt(root);
    const { origin } = receipt;
    const runtime = origin.runtimeOrigin;
    const executable = (item: IEcosystemAppEntry) => runtime && !item.watch && !item.releaseFrom &&
      item.releaseRoot === root && item.cwd === root && Boolean(item.script) !== Boolean(item.bootstrap) &&
      item[runtime.entry.mode] === path.join(root, runtime.entry.relativeFile);
    if (receipt.version !== 2 || !runtime || !executable(entry) || !executable(launch) ||
        receipt.nodeOptions !== releaseOptionsForEnv(launch.env) || !receipt.artifactPayloadUnchanged ||
        !receipt.frameworkContentUnchanged || receipt.installedFrameworkCommit !== origin.frameworkCommit ||
        origin.app !== entry.name || runtime.producerApp !== entry.name || origin.releaseId !== pin.release.id ||
        origin.manifestSha256 !== pin.release.manifestSha256 || runtime.consumer.releaseId !== pin.release.id ||
        runtime.consumer.manifestSha256 !== pin.release.manifestSha256 || origin.artifactSha256 !== expected.artifactSha256 ||
        receipt.treeSha256 !== expected.treeSha256 || (receipt.ownerPackage !== owner.root &&
          !await matchesAuthority(owner.root, launch, receipt, 'observe')))
      throw Error('The managed launch or original release receipt changed');
    assertReleaseTarget(receipt.target, target);
    if (await releaseTreeDigest(root) !== expected.treeSha256 || !same(receipt, await readInstalledReleaseReceipt(root)))
      throw Error('Managed release tree or receipt changed during observation');
    result[name] = sha(receipt);
  }
  return result;
}

/** Repeat the physical check in the new controller before a retained launch.
 * Neither a working tree start nor a separate registration can consume it. */
export async function verifyManagedBoot(home: string, digest: string, stack: RuntimeRestartStack, owner: ApplicationRuntime) {
  const record = await readRuntimeUpdateReceipt(updates(home));
  const plan = record?.plan;
  const pin = plan?.systemPair?.userStops?.find(stop => stop.stack === stackExecutionKey(stack))?.managed;
  if (!record || record.digest !== digest || !plan || !pin || plan.instance !== home || plan.before.scope !== 'user' ||
      !['starting', 'verifying', 'restoring'].includes(record.phase) ||
      owner.root !== packageRoot(home, record.phase === 'restoring' ? plan.before.owner : plan.target.artifact) ||
      !same(stack.managedReceipts, await captureManagedReceipts(stack, pin, owner)))
    throw Error('Cannot prove the retained managed launch on this execution owner');
}
