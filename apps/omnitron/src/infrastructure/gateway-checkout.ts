import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { withKernelFileLock } from '@xec-sh/ops/utils/file-lock';
import { readPrivateRecord, writePrivateRecord } from '../daemon/execution-journal.js';
import type { ExistingInfrastructureReview, RuntimeStackScope as Scope } from '../shared/dto/project.js';
import { containerSpecHash } from './container-runtime.js';
import { preservationDigest, verifyGatewayCreation } from './existing-containers.js';
import { readGatewayCheckout } from './gateway-checkout-source.js';
import { gatewayDelta, gatewayMount, luaFingerprint } from './gateway-lua.js';
import { gatewayLuaModule } from './gateway-lua-pair.js';
import { checkJournalParent, gatewayLocation, readGatewayReceipt, readGatewayTree } from './gateway-lua-selection.js';
import { observeGateway, reloadMountedGateway, type GatewayWorkers } from './gateway-reload.js';
import type { ResolvedContainer } from './types.js';

type Commits = { sourceCommit: string; targetCommit: string };
type Binding = Commits & {
  scope: Scope; directory: string; native: string; created: string; from: string; to: string; file: string;
};
type Receipt = Binding & {
  protocol: 1; phase: 'requested' | 'confirmed'; operation: string; group: GatewayWorkers;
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

async function receipt(scope: Scope, id: string, native: string, directory: string) {
  const { checkout, record, state } = gatewayLocation(scope, id);
  await checkJournalParent(state);
  if (await readGatewayReceipt(record)) throw Error('Checkout reload cannot replace a managed release receipt');
  const prior = await readGatewayReceipt<Receipt>(checkout);
  if (prior && (prior.protocol !== 1 || prior.phase !== 'confirmed' || !isDeepStrictEqual(prior.scope, scope) ||
      prior.native !== native || prior.directory !== directory || prior.group.id !== id || prior.file !== prior.group.file ||
      !gatewayLuaModule.test(prior.file) || !/^[a-f0-9]{16}$/.test(prior.created) || prior.from === prior.to ||
      ![prior.operation, prior.from, prior.to, prior.group.sha256].every(value => /^[a-f0-9]{64}$/.test(value)) ||
      prior.sourceCommit === prior.targetCommit || ![prior.sourceCommit, prior.targetCommit].every(sha => /^[a-f0-9]{40}$/.test(sha))))
    throw Error('Gateway checkout reload requires reconciliation');
  return prior;
}

function moduleHash(files: { path: string; content: string }[], file: string) {
  const module = files.find(item => item.path === file);
  if (!module) throw Error('Missing gateway module');
  return createHash('sha256').update(module.content).digest('hex');
}

/** The normal preservation path never projects a future reload. Even after
 * rollback to the creation label it requires the last confirmed worker group. */
export async function attestCheckoutGateway(scope: Scope, declaration: ResolvedContainer, id: string, native: string,
  label: string | undefined) {
  const directory = await fs.realpath(mountDirectory(declaration));
  const prior = await receipt(scope, id, native, directory);
  const files = await readGatewayTree(directory);
  if (!prior || luaFingerprint(files) !== prior.to || moduleHash(files, prior.file) !== prior.group.sha256 ||
      gatewayMount(files) !== declaration.configDigest || containerSpecHash({ ...declaration, configDigest: prior.created }) !== label ||
      !isDeepStrictEqual(prior.group, await observeGateway(id, prior.file, prior.group.sha256)))
    throw Error('Gateway checkout does not match the confirmed workers and creation receipt');
  return true;
}

export type CheckoutChange = {
  root: string; commits: Commits; retained: ResolvedContainer[]; planned: ResolvedContainer[]; baseline: ExistingInfrastructureReview;
};
export type CheckoutPlan = Awaited<ReturnType<typeof reviewCheckoutGateway>>;
export type CheckoutTransition = {
  change: CheckoutChange; plan: CheckoutPlan; review: string; verify: () => Promise<void>;
};

async function inspectChange(change: CheckoutChange) {
  const { root, commits, retained, planned, baseline } = change;
  const scope = baseline.scope;
  const gateways = retained.filter(c => c.labels['omnitron.service'] === 'gateway');
  const gateway = gateways[0];
  const member = baseline.containers.find(item => item.name === gateway?.name);
  if (!scope || gateways.length !== 1 || !gateway || !member || !baseline.digest ||
      preservationDigest(retained, baseline) !== baseline.digest) throw Error('Expected one preserved gateway');
  // A registered root can itself be a workspace link. Never accept a second
  // indirection inside that root or take a filesystem path from the client.
  const mount = mountDirectory(gateway);
  const physical = await fs.realpath(root);
  const directory = await fs.realpath(mount);
  if (!isAbsolute(root) || resolve(physical, relative(root, mount)) !== directory || !directory.startsWith(physical + '/'))
    throw Error('Gateway bind is outside the registered checkout');
  const { source, target } = await readGatewayCheckout(physical, directory, commits.sourceCommit, commits.targetCommit);
  const { from, to, before, after, file } = gatewayDelta(source, target);
  const projected = retained.map(c => c === gateway ? { ...c, configDigest: after } : c);
  // Compare the exact v1 wire representation. Handoff serializes through
  // JSON, which drops own undefined options on freshly resolved declarations.
  if (gateway.configDigest !== before || before === after || JSON.stringify(planned) !== JSON.stringify(projected))
    throw Error('Only the reviewed mounted gateway digest may change');
  const { id, fingerprint: native } = member;
  const prior = await receipt(scope, id, native, directory);
  const created = prior?.created ?? before;
  await verifyGatewayCreation(retained, baseline, created);
  const binding: Binding = { scope, directory, native, created, from, to, file, ...commits };
  return { id, binding, prior, sha256: moduleHash(target, file) };
}

export async function reviewCheckoutGateway(change: CheckoutChange) {
  const { id, binding, prior, sha256 } = await inspectChange(change);
  const group = await observeGateway(id, binding.file, sha256);
  const adopt = prior?.to === binding.to;
  if (prior && (prior.file !== binding.file || (adopt
    ? prior.from !== binding.from || prior.sourceCommit !== binding.sourceCommit || prior.targetCommit !== binding.targetCommit
    : prior.to !== binding.from) || !isDeepStrictEqual({ ...prior.group, sha256 }, group)))
    throw Error('Gateway source or previously confirmed workers changed');
  const generation = luaFingerprint([binding, group, prior?.operation ?? null]);
  const observed = { ...change.baseline, digest: preservationDigest(change.planned, change.baseline) };
  const operation = adopt ? 'adopt' as const : 'reload' as const;
  return { binding, group, generation, operation, observed };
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
    if (plan.operation === 'adopt') return;
    const intent: Receipt = { ...plan.binding, protocol: 1, phase: 'requested', operation: review, group: plan.group };
    const group = await reloadMountedGateway(plan.group, async () => {
      await verify();
      const { binding, prior, sha256 } = await inspectChange(change);
      if (sha256 !== plan.group.sha256 || !isDeepStrictEqual(binding, plan.binding) ||
          plan.generation !== luaFingerprint([binding, plan.group, prior?.operation ?? null]))
        throw Error('Gateway changed during checkout validation');
    }, () => writePrivateRecord(checkout, intent));
    if (!isDeepStrictEqual(await readPrivateRecord(checkout), intent))
      throw Error('Gateway checkout dispatch receipt changed');
    // A durable confirmation makes a lost policy update resumable by a
    // fresh adoption review. A missing acknowledgement never dispatches again.
    await writePrivateRecord(checkout, { ...intent, phase: 'confirmed', group });
  });
}

/** Recheck HEAD and the index as well as live bytes. The native inspection
 * alone would accept an intervening commit that left mounted files unchanged. */
export async function confirmCheckoutGateway({ change, plan }: CheckoutTransition) {
  const { directory, sourceCommit, targetCommit, to } = plan.binding;
  const { target } = await readGatewayCheckout(await fs.realpath(change.root), directory, sourceCommit, targetCommit);
  if (luaFingerprint(target) !== to) throw Error('Gateway target changed before confirmation');
}
