import { posix as path } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { ownsStackInfrastructure } from '../project/infrastructure-ownership.js';
import { isReleaseId } from '../shared/release-reading.js';
import type { IStackInfo, PreparedArtifactVolume, ReleaseAdmission } from '../shared/dto/project.js';
import type {
  FleetStaticAssetReceipt, FleetStaticAssetRequest, FleetStaticAssetSource, StaticAssetOwner, StaticAssetSource,
  StaticAssetPublication, StaticAssetReceipt,
} from '../shared/dto/static-assets.js';
import { assertResidentApplicationRuntime, type InstalledBundle } from './host-upgrade.js';
import { managedApplicationCommand } from './managed-rollout.js';
import type { DeployTarget, RemoteDeployer } from './remote-deployer.service.js';
import { immutableAssetsRoot } from './static-carry-forward.js';

const digest = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && [Object.prototype, null].includes(Object.getPrototypeOf(value));
}
function exact(value: unknown, keys: string[]): boolean {
  return record(value) && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

/** Copy only the wire contract before doing a vault lookup or waiting for a lease. */
export function assetRequest(input: FleetStaticAssetRequest): FleetStaticAssetRequest {
  if (!exact(input, ['nodeId', 'owner', 'sources']) || !isReleaseId(input.nodeId) ||
      !exact(input.owner, ['project', 'stack', 'app']) || !Array.isArray(input.sources) ||
      input.sources.length < 1 || input.sources.length > 8) throw Error('Invalid Fleet asset request');
  immutableAssetsRoot(input.owner);
  const names = new Map<string, string>();
  const releases = new Set<string>();
  let count = 0;
  const sources = Array.from(input.sources, source => {
    if (!exact(source, ['releaseId', 'binding', 'manifestSha256', 'artifactSha256', 'files']) ||
        !isReleaseId(source.releaseId) || !isReleaseId(source.binding) ||
        !digest(source.manifestSha256) || !digest(source.artifactSha256) || !record(source.files) ||
        releases.has(source.releaseId)) throw Error('Invalid or duplicate Fleet asset source');
    releases.add(source.releaseId);
    const files = Object.entries(source.files);
    count += files.length;
    if (!files.length || count > 20_000) throw Error('Invalid Fleet asset inventory size');
    for (const [name, sha] of files) {
      if (name.length > 1024 || !name.split('/').every(part => /^[a-zA-Z0-9_@+-][a-zA-Z0-9._@+-]*$/.test(part)) ||
          !digest(sha) || (names.has(name) && names.get(name) !== sha)) throw Error('Invalid or conflicting immutable asset');
      names.set(name, sha);
    }
    return { ...source, files: Object.fromEntries(files) };
  });
  return { nodeId: input.nodeId, owner: { ...input.owner }, sources };
}

/** A failed transport can include unmasked output. Only these stage errors cross Netron. */
class AssetRefusal extends Error {}
type Admission = ReleaseAdmission & { project: string; stack: string; release: string; prepared?: boolean };
type StackRead = (action: 'status' | 'check-release' | 'prepare-release', release?: string) =>
  Promise<{ code: number; data: unknown }>;

/** Implementations hold the same machine lease across both inspections, the owner checks and the write. */
interface AssetHost {
  inspect(): Promise<InstalledBundle>;
  confirmRegistration?(): Promise<void>;
  read(command: string, timeoutMs: number): Promise<{ code: number; stdout: string }>;
  publish(input: StaticAssetPublication): Promise<StaticAssetReceipt>;
}

function stackReader(host: AssetHost, bundle: InstalledBundle, owner: StaticAssetOwner): StackRead {
  const managed = bundle.managed, account = managed?.applicationAccount;
  assertResidentApplicationRuntime(bundle.applicationRuntime);
  if (!managed || managed.platform !== 'linux' || !account || !digest(managed.backendArtifact) ||
      bundle.applicationRuntime.execution?.ownerId !== managed.ownerId || bundle.applicationRuntime.execution.pid !== managed.ownerPid ||
      bundle.root !== path.join(account.instanceHome, 'runtime/releases', managed.backendArtifact, 'packages/0'))
    throw new AssetRefusal('Asset publication requires a verified managed Linux runtime and service account');

  return async (action, release) => {
    const command = managedApplicationCommand(account, {
      artifact: managed.backendArtifact,
      args: [path.join(bundle.root, 'dist/cli/omnitron.js'), '--json', 'stack', action, owner.project, owner.stack,
        ...(release ? [release] : [])],
    });
    const { code, stdout } = await host.read(command, 120_000);
    const reply: unknown = JSON.parse(stdout);
    if (!record(reply) || reply['ok'] !== true || !record(reply['data']))
      throw new AssetRefusal('The installed stack command returned no verified result');
    return { code, data: reply['data'] };
  };
}

async function verifyOwner(read: StackRead, owner: StaticAssetOwner): Promise<void> {
  const { code, data } = await read('status');
  const stack = data as IStackInfo;
  const declared = stack.config?.apps;
  const apps = Array.isArray(stack.apps) ? stack.apps.filter(app => app.name === owner.app) : [];
  if (code !== 0 || stack.type !== 'local' || stack.name !== owner.stack ||
      stack.runtimeScope?.project !== owner.project || stack.runtimeScope.stack !== owner.stack ||
      stack.config?.type !== 'local' || stack.config.managedOrigin || !ownsStackInfrastructure(stack.config) ||
      (declared !== undefined && declared !== 'all' && (!Array.isArray(declared) || !declared.includes(owner.app))) ||
      apps.length !== 1 || apps[0]?.handleKey !== [owner.project, owner.stack, owner.app].join('/'))
    throw new AssetRefusal('The registered local stack does not own this application');
}

function assetDirectory(volume: PreparedArtifactVolume, source: FleetStaticAssetSource): string {
  const { directory, source: physical } = volume;
  if (volume.readonly !== true || volume.releaseId !== source.releaseId ||
      volume.manifestSha256 !== source.manifestSha256 || volume.artifactSha256 !== source.artifactSha256 ||
      typeof directory !== 'string' || !directory.split('/').every(part => !!part && part !== '.' && part !== '..') ||
      typeof physical !== 'string' || !path.isAbsolute(physical) || path.resolve(physical) !== physical ||
      !physical.endsWith('/' + directory)) throw new AssetRefusal('The prepared artifact volume differs from the request');
  // A relocated release store is valid. Its verified .installed/<manifest>/<archive>-<binding> layout is fixed.
  const root = physical.slice(0, -directory.length - 1);
  const prefix = source.artifactSha256 + '-';
  if (!path.dirname(root).endsWith('/.installed/' + source.manifestSha256) ||
      !path.basename(root).startsWith(prefix) || !digest(path.basename(root).slice(prefix.length)))
    throw new AssetRefusal('The volume is outside the verified release installation');
  return path.join(physical, 'assets');
}

async function verifiedSource(read: StackRead, owner: StaticAssetOwner, source: FleetStaticAssetSource): Promise<StaticAssetSource> {
  // Check first so publication cannot be used to pull a missing release or install an unprepared one.
  for (const action of ['check-release', 'prepare-release'] as const) {
    const { code, data } = await read(action, source.releaseId);
    const report = data as Admission;
    const stop = report.ok === false && report.state === 'requires-stop';
    if (report.project !== owner.project || report.stack !== owner.stack || report.release !== source.releaseId ||
        report.deployment || (!stop && (report.ok !== true || report.state !== undefined)) ||
        code !== (stop && action === 'check-release' ? 1 : 0))
      throw new AssetRefusal('The installed stack did not confirm release ' + source.releaseId);
    if (action === 'prepare-release' && report.prepared === true && Array.isArray(report.preparedArtifactVolumes)) {
      const matches = report.preparedArtifactVolumes.filter(item => item.binding === source.binding);
      if (matches.length === 1) return { root: assetDirectory(matches[0]!, source), files: source.files };
    }
  }
  throw new AssetRefusal('A unique verified artifact volume is required for ' + source.releaseId);
}

export async function publishVerifiedAssets(
  request: FleetStaticAssetRequest,
  withHost: (run: (host: AssetHost) => Promise<FleetStaticAssetReceipt>) => Promise<FleetStaticAssetReceipt>,
): Promise<FleetStaticAssetReceipt> {
  const { nodeId, owner } = request;
  let stage = 'verify the node and acquire the machine deployment lease';
  try {
    return await withHost(async host => {
      stage = 'verify the installed runtime';
      const bundle = await host.inspect();
      const read = stackReader(host, bundle, owner);
      stage = 'verify the static asset owner';
      await verifyOwner(read, owner);
      const sources: StaticAssetSource[] = [];
      for (const source of request.sources) {
        stage = 'verify release ' + source.releaseId;
        sources.push(await verifiedSource(read, owner, source));
      }
      stage = 'confirm the registered deployment identity';
      await host.confirmRegistration?.();
      if (!isDeepStrictEqual(bundle, await host.inspect()))
        throw new AssetRefusal('Managed runtime changed during asset verification');
      await verifyOwner(read, owner);
      stage = 'confirm publication of immutable assets';
      const { assetsRoot, manifestSha256, files, bytes, added, reused } = await host.publish({ owner, sources });
      return { nodeId, owner, assetsRoot, manifestSha256, files, bytes, added, reused };
    });
  } catch (error) {
    if (error instanceof AssetRefusal) throw error;
    // eslint-disable-next-line preserve-caught-error -- Raw transport errors can carry unmasked SSH and process output across Netron.
    throw Error('Could not ' + stage + '. Publication is unconfirmed. Verify the node before retrying the same inventory.');
  }
}

export async function publishFleetAssets(
  request: FleetStaticAssetRequest,
  resolve: (id: string) => Promise<DeployTarget>,
  deployer: RemoteDeployer,
): Promise<FleetStaticAssetReceipt> {
  return publishVerifiedAssets(request, async run => {
    const target = { ...await resolve(request.nodeId) };
    if (target.registrationId !== request.nodeId) throw new AssetRefusal('Fleet registration mismatch');
    return deployer.underLease(target, 'publish verified immutable assets', () => run({
      inspect: () => deployer.inspectInstalledBundle(target),
      read: async (command, timeout) => deployer.readFromNode(target, command, timeout),
      confirmRegistration: async () => {
        if (!isDeepStrictEqual(target, await resolve(request.nodeId)))
          throw new AssetRefusal('Fleet registration changed during asset verification');
      },
      publish: input => deployer.carryPreviousBuildForward(target, input),
    }));
  });
}
