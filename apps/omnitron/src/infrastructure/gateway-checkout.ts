import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { withKernelFileLock } from '@xec-sh/ops/utils/file-lock';
import { readPrivateRecord, writePrivateRecord } from '../daemon/execution-journal.js';
import { isCheckoutGatewayStartedAt, type ExistingInfrastructureReview, type RuntimeStackScope as Scope } from '../shared/dto/project.js';
import { laterContainerStart } from './container-lifecycle.js';
import { containerSpecHash } from './container-runtime.js';
import { existingContainerProbes, GatewayReviewRefused, inspectGatewayCreation, inspectExistingInfrastructure,
  preservationDigest, verifyGatewayCreation } from './existing-containers.js';
import { readGatewayCheckout } from './gateway-checkout-source.js';
import { gatewayDelta, gatewayMount, luaFingerprint } from './gateway-lua.js';
import { gatewayLuaModule } from './gateway-lua-pair.js';
import { checkJournalParent, gatewayLocation, readGatewayReceipt, readGatewayTree } from './gateway-lua-selection.js';
import { observeGateway, reloadMountedGateway, type GatewayWorkers } from './gateway-reload.js';
import type { ResolvedContainer } from './types.js';

type Commits = { sourceCommit: string; targetCommit: string };
type Inventory = { digest: string; containers: ExistingInfrastructureReview['containers'] };
type Renewal = {
  original: Inventory;
  baseline: string;
  current: string;
  changed: Array<{ name: string; id: string; startedAt: string }>;
};
type Binding = Commits & {
  scope: Scope; directory: string; native: string; created: string; from: string; to: string; file: string;
  renewal?: Renewal;
  retainedStop?: string;
};
type Receipt = Binding & {
  protocol: 1; phase: 'requested' | 'confirmed'; operation: string; group: GatewayWorkers;
  history?: { first: string; previous: string };
  restart?: { baseline: string; previousNative: string; current: string };
};

function mountDirectory(declaration: ResolvedContainer) {
  const mounts = declaration.volumes;
  const lua = mounts.find(v => v.target === '/etc/nginx/lua');
  if (!lua || !isAbsolute(lua.source) || lua.source.split('/').includes('..')) throw Error('Missing gateway checkout bind');
  const root = dirname(resolve(lua.source));
  const expected = [['nginx.conf', '/etc/nginx/templates/nginx.conf'], ['docker-entrypoint.sh', '/docker-entrypoint.sh'],
    ['maintenance.html', '/etc/nginx/html/maintenance.html'], ['lua', '/etc/nginx/lua']] as const;
  const binds = mounts.filter(v => resolve(v.source) === root || resolve(v.source).startsWith(root + '/') ||
    expected.some(([, destination]) => v.target === destination || v.target.startsWith(destination + '/')));
  if (binds.length !== expected.length || expected.some(([file, destination]) => !binds.some(v =>
    v.readonly && v.target === destination && isAbsolute(v.source) && !v.source.split('/').includes('..') &&
    resolve(v.source) === join(root, file)))) throw Error('Expected four exact read-only gateway binds');
  return root;
}

/** When there is no reload receipt, native labels only identify creation.
 * A saved declaration may have been captured before the checkout changed.
 * Re-read the actual four read-only OpenResty binds for every adoption and
 * monitor renewal. This is not a replacement for a worker reload receipt. */
export async function verifyInitialGatewayMount(declaration: ResolvedContainer) {
  const mounted = await fs.realpath(mountDirectory(declaration));
  if (gatewayMount(await readGatewayTree(mounted, 'binds')) !== declaration.configDigest)
    throw Error('Mounted gateway contents changed. Review the checkout before adoption.');
}

async function receipt(scope: Scope, id: string, directory: string) {
  const { checkout, record, state } = gatewayLocation(scope, id);
  await checkJournalParent(state);
  if (await readGatewayReceipt(record)) throw Error('Checkout reload cannot replace a managed release receipt');
  const prior = await readGatewayReceipt<Receipt>(checkout);
  if (prior && (prior.protocol !== 1 || prior.phase !== 'confirmed' || !isDeepStrictEqual(prior.scope, scope) ||
      prior.directory !== directory || prior.group.id !== id || prior.file !== prior.group.file ||
      !gatewayLuaModule.test(prior.file) || !/^[a-f0-9]{16}$/.test(prior.created) || prior.from === prior.to ||
      ![prior.operation, prior.native, prior.from, prior.to, prior.group.sha256].every(value => /^[a-f0-9]{64}$/.test(value)) ||
      prior.sourceCommit === prior.targetCommit || ![prior.sourceCommit, prior.targetCommit].every(sha => /^[a-f0-9]{40}$/.test(sha))))
    throw new GatewayReviewRefused('Gateway checkout reload requires reconciliation');
  if (prior && 'history' in prior) {
    // Bounded work on the monitor path, regardless of the number of reloads.
    for (const digest of new Set([prior.history?.first, prior.history?.previous])) {
      if (typeof digest !== 'string' || !/^[a-f0-9]{64}$/.test(digest) ||
          luaFingerprint(await readGatewayReceipt(join(state, 'checkout-' + digest + '.json'))) !== digest)
        throw new GatewayReviewRefused('Previous gateway receipt is missing or changed');
    }
  }
  if (prior && 'restart' in prior) {
    const { operation, ...proof } = prior;
    if (!prior.history || !prior.restart || operation !== restartOperation(proof))
      throw new GatewayReviewRefused('Gateway restart confirmation changed');
  }
  return prior;
}

function restartOperation(proof: Omit<Receipt, 'operation'>) {
  return luaFingerprint(['omnitron/checkout-restart/v1', proof]);
}

async function archiveReceipt(state: string, prior: Receipt) {
  const previous = luaFingerprint(prior);
  const archive = join(state, 'checkout-' + previous + '.json');
  if (!await readGatewayReceipt(archive)) await writePrivateRecord(archive, prior);
  if (!isDeepStrictEqual(await readGatewayReceipt(archive), prior))
    throw Error('Cannot preserve the previous gateway receipt');
  return { first: prior.history?.first ?? previous, previous };
}

function moduleHash(files: { path: string; content: string }[], file: string) {
  const module = files.find(item => item.path === file);
  if (!module) throw Error('Missing gateway module');
  return createHash('sha256').update(module.content).digest('hex');
}

async function verifyCheckoutTree(prior: Receipt, declaration: ResolvedContainer) {
  const files = await readGatewayTree(prior.directory);
  if (luaFingerprint(files) !== prior.to || moduleHash(files, prior.file) !== prior.group.sha256 ||
      gatewayMount(files) !== declaration.configDigest)
    throw new GatewayReviewRefused('Gateway checkout bytes differ from the confirmed module');
}

/** The stopped container cannot prove a worker group. This only verifies its
 * original read-only inputs against the already retained native lifetime. */
export async function verifyStoppedGateway(scope: Scope, declaration: ResolvedContainer, id: string,
  priorFingerprint: string, label: string | undefined, startedAt: string): Promise<boolean> {
  const directory = await fs.realpath(mountDirectory(declaration));
  const prior = await receipt(scope, id, directory);
  if (!prior) {
    if (!declaration.configDigest || containerSpecHash(declaration) !== label)
      throw new GatewayReviewRefused('Gateway creation label changed');
    await verifyInitialGatewayMount(declaration);
    return false;
  }
  if (prior.native !== priorFingerprint || !isCheckoutGatewayStartedAt(startedAt) || prior.group.startedAt !== startedAt ||
      containerSpecHash({ ...declaration, configDigest: prior.created }) !== label)
    throw new GatewayReviewRefused('Gateway does not match the retained checkout lifetime');
  await verifyCheckoutTree(prior, declaration);
  return true;
}

/** The normal preservation path never projects a future reload. Even after
 * rollback to the creation label it requires the last confirmed worker group. */
export async function attestCheckoutGateway(scope: Scope, declaration: ResolvedContainer, id: string, native: string,
  label: string | undefined) {
  const directory = await fs.realpath(mountDirectory(declaration));
  const prior = await receipt(scope, id, directory);
  if (!prior || prior.native !== native || containerSpecHash({ ...declaration, configDigest: prior.created }) !== label)
    throw Error('Gateway checkout does not match the confirmed creation receipt');
  await verifyCheckoutTree(prior, declaration);
  if (!isDeepStrictEqual(prior.group, await observeGateway(id, prior.file, prior.group.sha256)))
    throw Error('Gateway checkout does not match the confirmed workers and creation receipt');
  return true;
}

export type CheckoutChange = {
  root: string; commits: Commits; retained: ResolvedContainer[]; planned: ResolvedContainer[]; baseline: ExistingInfrastructureReview;
  retainedStop?: string;
  /** Only supplied by the monitor on an explicit joint revalidation. */
  revalidate?: Inventory;
};
export type CheckoutPlan = Awaited<ReturnType<typeof reviewCheckoutGateway>>;
export type CheckoutTransition = {
  change: CheckoutChange; plan: CheckoutPlan; review: string; verify: () => Promise<void>;
};

async function checkoutFiles(root: string, gateway: ResolvedContainer, commits: Commits) {
  // A registered root can itself be a workspace link. Never accept a second
  // indirection inside that root or take a filesystem path from the client.
  const mount = mountDirectory(gateway);
  const physical = await fs.realpath(root);
  const directory = await fs.realpath(mount);
  if (!isAbsolute(root) || resolve(physical, relative(root, mount)) !== directory || !directory.startsWith(physical + '/'))
    throw Error('Gateway bind is outside the registered checkout');
  const { source, target } = await readGatewayCheckout(physical, directory, commits.sourceCommit, commits.targetCommit);
  return { source, target, directory };
}

/** A completed local stop has no live monitor after a cold restart. Bind
 * the full current inventory to that stop before projecting a Lua change.
 * The stop does not prove prior worker lifetimes or approve a new launch. */
export async function reviewStoppedCheckout(scope: Scope, root: string, commits: Commits, retainedStop: string,
  planned: ResolvedContainer[], verifyInventory: (inventory: Inventory['containers']) => void) {
  const gateways = planned.filter(c => c.labels['omnitron.service'] === 'gateway');
  const gateway = gateways[0];
  if (!gateway || gateways.length !== 1) throw Error('Expected one local checkout gateway');
  const { source, target, directory } = await checkoutFiles(root, gateway, commits);
  const { before, after } = gatewayDelta(source, target);
  if (gateway.configDigest !== after || before === after) throw Error('Gateway target differs from the planned declaration');
  const retained = planned.map(c => c === gateway ? { ...c, configDigest: before } : c);
  const identity = (await existingContainerProbes.inventory(scope)).containers.find(item => item.name === gateway.name);
  if (!identity) throw Error('Missing stopped gateway');
  const prior = await receipt(scope, identity.id, directory);
  const { review, startedAt } = await inspectGatewayCreation(retained, scope, prior?.created ?? before);
  if (review.retainedIngress || !review.containers.some(c => c.name === gateway.name && c.id === identity.id))
    throw Error('Stopped gateway requires independent stable ownership');
  verifyInventory(review.containers);
  const revalidation = review.containers.map(({ name, id }) => {
    const time = startedAt.get(id);
    if (!isCheckoutGatewayStartedAt(time)) throw Error('Invalid stopped gateway inventory generation');
    return { name, id, startedAt: time };
  });
  const baseline = { ...review, digest: preservationDigest(retained, review) };
  const change: CheckoutChange = { root, commits, retained, planned, baseline, retainedStop };
  const plan = await reviewCheckoutGateway(change);
  if (!isDeepStrictEqual(prior, plan.prior)) throw Error('Stopped gateway receipt changed');
  return { change, plan, revalidation };
}

async function inspectChange(change: CheckoutChange) {
  const { root, commits, retained, planned, baseline } = change;
  const scope = baseline.scope;
  const gateways = retained.filter(c => c.labels['omnitron.service'] === 'gateway');
  const gateway = gateways[0];
  const member = baseline.containers.find(item => item.name === gateway?.name);
  if (!scope || gateways.length !== 1 || !gateway || !member || !baseline.digest ||
      preservationDigest(retained, baseline) !== baseline.digest) throw Error('Expected one preserved gateway');
  const { source, target, directory } = await checkoutFiles(root, gateway, commits);
  const { from, to, before, after, file } = gatewayDelta(source, target);
  const projected = retained.map(c => c === gateway ? { ...c, configDigest: after } : c);
  // Compare the exact v1 wire representation. Handoff serializes through
  // JSON, which drops own undefined options on freshly resolved declarations.
  if (gateway.configDigest !== before || before === after || JSON.stringify(planned) !== JSON.stringify(projected))
    throw Error('Only the reviewed mounted gateway digest may change');
  const { id } = member;
  const prior = await receipt(scope, id, directory);
  const created = prior?.created ?? before;
  const { containers, startedAt } = await verifyGatewayCreation(retained, baseline, created, !!change.revalidate);
  const native = containers.find(c => c.id === id)!.fingerprint;
  const observed = { ...baseline, containers };
  observed.digest = preservationDigest(planned, observed);
  const binding: Binding = { scope, directory, native, created, from, to, file, ...commits };
  if (change.retainedStop) binding.retainedStop = change.retainedStop;
  if (change.revalidate) {
    const original = change.revalidate;
    if (original.digest !== preservationDigest(retained, { ...baseline, containers: original.containers }) ||
        !isDeepStrictEqual(original.containers.map(c => c.id), baseline.containers.map(c => c.id)))
      throw Error('Gateway revalidation requires the original preserved inventory');
    const fingerprints = new Map(baseline.containers.map(c => [c.id, c.fingerprint]));
    const changed = containers.flatMap(({ name, id: containerId, fingerprint }) => {
      if (fingerprint === fingerprints.get(containerId)) return [];
      const time = startedAt.get(containerId);
      if (!isCheckoutGatewayStartedAt(time)) throw Error('Invalid native start generation');
      return [{ name, id: containerId, startedAt: time }];
    });
    if (!changed.some(c => c.id === id)) throw new GatewayReviewRefused('Joint revalidation requires a changed gateway observation');
    binding.renewal = { original, baseline: baseline.digest, current: observed.digest, changed };
  }
  return { id, binding, prior, observed, startedAt: startedAt.get(id), sha256: moduleHash(target, file) };
}

/** Docker restarted a previously selected checkout. A new lifetime may only
 * attest the exact accepted bytes. Ordinary reads remain strictly read-only
 * and an in-flight selection or a worker change alone is never recoverable. */
async function observeCheckoutRestart(scope: Scope, desired: readonly ResolvedContainer[], baseline: ExistingInfrastructureReview,
  mode: 'observe' | 'admit') {
  const gateways = desired.filter(d => d.labels['omnitron.service'] === 'gateway');
  if (!gateways.length) return null;
  const gateway = gateways[0]!;
  const member = baseline.containers.find(c => c.name === gateway.name);
  if (gateways.length !== 1 || !member || !baseline.digest || !isDeepStrictEqual(scope, baseline.scope))
    throw new GatewayReviewRefused('Missing retained checkout inventory');
  const { id } = member;
  if (!await readGatewayReceipt(gatewayLocation(scope, id).checkout)) return null;
  const directory = await fs.realpath(mountDirectory(gateway));
  const prior = await receipt(scope, id, directory);
  // If the monitor stopped after writing the receipt, bind the retry to
  // the same original owner, even if Docker has since restarted again.
  if (!prior || (prior.native !== member.fingerprint &&
      (prior.restart?.baseline !== baseline.digest || prior.restart.previousNative !== member.fingerprint)))
    throw new GatewayReviewRefused('Gateway confirmation does not belong to the preserved inventory');
  const observed = await verifyGatewayCreation(desired, baseline, prior.created, true, mode);
  const current = preservationDigest(desired, { ...baseline, containers: observed.containers });
  const containers = observed.containers.map(({ name, id: containerId }) => {
    const startedAt = observed.startedAt.get(containerId);
    if (!isCheckoutGatewayStartedAt(startedAt)) throw new GatewayReviewRefused('Missing container start generation');
    return { name, id: containerId, startedAt };
  });
  const native = observed.containers.find(c => c.id === id)!.fingerprint;
  await verifyCheckoutTree(prior, gateway);
  const group = await observeGateway(id, prior.file, prior.group.sha256);
  if (group.id !== id || group.startedAt !== observed.startedAt.get(id) || group.file !== prior.file ||
      group.sha256 !== prior.group.sha256 || group.configSha256 !== prior.group.configSha256)
    throw new GatewayReviewRefused('Restarted gateway configuration or generation changed');
  if (prior.native === native && isDeepStrictEqual(prior.group, group)) return null;
  if (prior.native === native || !laterContainerStart(group.startedAt, prior.group.startedAt))
    throw new GatewayReviewRefused('Expected a later start of the confirmed gateway');
  const previous = luaFingerprint(prior);
  const proof: Omit<Receipt, 'operation'> = {
    protocol: 1, phase: 'confirmed', scope, directory, native, group, created: prior.created,
    sourceCommit: prior.sourceCommit, targetCommit: prior.targetCommit, file: prior.file, from: prior.from, to: prior.to,
    history: { first: prior.history?.first ?? previous, previous },
    restart: { baseline: baseline.digest, previousNative: member.fingerprint, current },
  };
  return { prior, proof, observed: observed.containers, review: { digest: restartOperation(proof), containers, current } };
}

export async function reviewCheckoutRestart(scope: Scope, desired: readonly ResolvedContainer[], baseline: ExistingInfrastructureReview) {
  return (await observeCheckoutRestart(scope, desired, baseline, 'admit'))?.review ?? null;
}

export type CheckoutRestartReview = NonNullable<Awaited<ReturnType<typeof reviewCheckoutRestart>>>;

/** Held under the caller's stack ownership fence and the same kernel lock
 * as a checkout reload. No file publication, signal or application start. */
export async function recoverCheckoutGateway(scope: Scope, desired: readonly ResolvedContainer[], baseline: ExistingInfrastructureReview,
  verify: (review: CheckoutRestartReview, observed: Inventory['containers']) => Promise<void>, expected?: string): Promise<boolean> {
  // Only the automatic recovery owner operates without a reviewed checkout digest.
  const mode = expected === undefined ? 'observe' : 'admit';
  const plan = await observeCheckoutRestart(scope, desired, baseline, mode);
  if (expected !== undefined && plan?.review.digest !== expected)
    throw new GatewayReviewRefused('Gateway restart review changed');
  if (!plan) return false;
  const { checkout, state } = gatewayLocation(scope, plan.proof.group.id);
  return withKernelFileLock(join(state, 'lock'), async () => {
    await verify(plan.review, plan.observed);
    await archiveReceipt(state, plan.prior);
    await verify(plan.review, plan.observed);
    if (!isDeepStrictEqual(plan, await observeCheckoutRestart(scope, desired, baseline, mode)))
      throw new GatewayReviewRefused('Gateway restart changed during confirmation');
    if (!isDeepStrictEqual(plan.prior, await readGatewayReceipt(checkout)))
      throw new GatewayReviewRefused('Gateway receipt changed during confirmation');
    await writePrivateRecord(checkout, { ...plan.proof, operation: plan.review.digest });
    return true;
  });
}

export async function reviewCheckoutGateway(change: CheckoutChange) {
  const { id, binding, prior, observed, startedAt, sha256 } = await inspectChange(change);
  const group = await observeGateway(id, binding.file, sha256);
  if (group.id !== id || group.startedAt !== startedAt) throw Error('Gateway changed after inventory inspection');
  const adopt = prior?.to === binding.to;
  if (prior) {
    const previous = change.baseline.containers.find(c => c.id === id)!;
    const renewed = binding.renewal && !adopt;
    const validWorkers = renewed
      ? laterContainerStart(group.startedAt, prior.group.startedAt) && prior.group.configSha256 === group.configSha256
      : isDeepStrictEqual({ ...prior.group, sha256 }, group);
    if (!validWorkers || prior.file !== binding.file || (adopt
      ? prior.native !== binding.native || prior.from !== binding.from || prior.sourceCommit !== binding.sourceCommit ||
        prior.targetCommit !== binding.targetCommit || prior.retainedStop !== binding.retainedStop ||
        !isDeepStrictEqual(prior.renewal, binding.renewal)
      : prior.native !== previous.fingerprint || prior.to !== binding.from))
      throw new GatewayReviewRefused('Gateway source or previously confirmed workers changed');
  }
  const generation = luaFingerprint([binding, group, prior]);
  const operation = adopt ? 'adopt' as const : 'reload' as const;
  return { binding, group, generation, operation, observed, prior };
}

/** The caller holds the project, stack and monitor mutation fences. There is
 * no file publication here. A return needs its own reviewed Git transition. */
export async function applyCheckoutGateway(change: CheckoutChange, plan: CheckoutPlan, review: string, verify: () => Promise<void>) {
  if (!/^[0-9a-f]{64}$/.test(review)) throw Error('Missing checkout gateway review digest');
  const { checkout, state } = gatewayLocation(plan.binding.scope, plan.group.id);
  await checkJournalParent(state);
  await fs.mkdir(state, { recursive: true, mode: 0o700 });
  await checkJournalParent(state);
  return withKernelFileLock(join(state, 'lock'), async () => {
    if (!isDeepStrictEqual(plan, await reviewCheckoutGateway(change))) throw Error('Gateway checkout review superseded');
    if (plan.operation === 'adopt') { await verify(); return; }
    const intent: Receipt = { ...plan.binding, protocol: 1, phase: 'requested', operation: review, group: plan.group };
    const verifyCold = async () => {
      await verify();
      await verifyGatewayCreation(change.retained, change.baseline, plan.binding.created);
      await confirmCheckoutGateway({ change, plan, review, verify });
    };
    const group = await reloadMountedGateway(plan.group, async () => {
      await verify();
      const { binding, prior, sha256 } = await inspectChange(change);
      if (sha256 !== plan.group.sha256 || !isDeepStrictEqual(binding, plan.binding) ||
          plan.generation !== luaFingerprint([binding, plan.group, prior]))
        throw Error('Gateway changed during checkout validation');
    }, async () => {
      // Preserve the original evidence across a second reviewed reload, including a return to A.
      if (plan.prior) intent.history = await archiveReceipt(state, plan.prior);
      if (!isDeepStrictEqual(await readGatewayReceipt(checkout), plan.prior))
        throw Error('Gateway receipt changed before dispatch');
      if (change.retainedStop) await verifyCold();
      await writePrivateRecord(checkout, intent);
    });
    // An uncertain post-dispatch observation remains requested, so neither
    // an ordinary start nor a subsequent review can implicitly repeat it.
    if (change.retainedStop) await verifyCold();
    if (!isDeepStrictEqual(await readPrivateRecord(checkout), intent))
      throw Error('Gateway checkout dispatch receipt changed');
    // A durable confirmation makes a lost policy update resumable by a
    // fresh adoption review. A missing acknowledgement never dispatches again.
    await writePrivateRecord(checkout, { ...intent, phase: 'confirmed', group });
  });
}

/** The only change to a disabled stack is the durable checkout receipt.
 * Confirm it through the ordinary preservation path, without starting a monitor. */
export async function applyStoppedCheckout(transition: CheckoutTransition) {
  const { change, plan, review, verify } = transition;
  if (!change.retainedStop || change.revalidate) throw Error('Missing stopped gateway review');
  await applyCheckoutGateway(change, plan, review, verify);
  const current = await inspectExistingInfrastructure(change.planned, undefined, plan.binding.scope, undefined, 'admit');
  if (!current.state.ready || !current.review.digest || current.review.digest !== plan.observed.digest)
    throw Error('Native infrastructure changed during stopped checkout confirmation');
  await confirmCheckoutGateway(transition);
  await verify();
}

/** Recheck HEAD and the index as well as live bytes. The native inspection
 * alone would accept an intervening commit that left mounted files unchanged. */
export async function confirmCheckoutGateway({ change, plan }: CheckoutTransition) {
  const { directory, sourceCommit, targetCommit, to } = plan.binding;
  const { target } = await readGatewayCheckout(await fs.realpath(change.root), directory, sourceCommit, targetCommit);
  if (luaFingerprint(target) !== to) throw Error('Gateway target changed before confirmation');
}
