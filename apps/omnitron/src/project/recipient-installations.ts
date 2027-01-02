import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual as same } from 'node:util';
import { readOwnedServiceBytes } from '../commands/service-record.js';
import { noMounts } from '../commands/duplicate-runtime-tree.js';
import type { ProcessInfoDto } from '../config/types.js';
import type { DaemonStateStore } from '../daemon/daemon-state-store.service.js';
import { verifyFrozenApplication } from '../release/frozen-installation.js';
import { readInstalledReleaseReceipt } from '../release/installed-origin.js';
import { releasesRoot } from '../release/load.js';
import { releaseArtifactOrigins } from '../release/origin.js';
import { RELEASE_RECEIPT } from '../release/runtime-provenance.js';
import { readReleaseManifestRecord } from '../release/store.js';
import { artifactDirOnNode, installationKey, matchesInstallation } from '../services/remote-deployer.service.js';
import { stackExecutionKey, type StackExecutionReceipt } from '../shared/dto/stack-execution.js';
import { isReleaseId } from '../shared/release-reading.js';
import type { NodeStackStopPlan } from './node-stack-stop.js';
import { requireDeploymentGuards, retiredTree } from './retired-tree.js';

type Allocation = { registration: string; apps: Array<{ app: string; root: string; row: ProcessInfoDto }> };
export type ApplicationAllocation = () => Allocation | undefined;
type Launch = { app: string; directory: string; generation: string; tree: string; artifact: string; identity: string };
export type StoppedInstallations = {
  registration: string; scope: string; stop: string; revision: number; apps: Launch[]; binding: string;
};
type Publication = {
  release: string; digest: string; peer: string; rootId: string; retired?: string; installations?: StoppedInstallations;
};
const digest = (value?: string): value is string => !!value && /^[a-f0-9]{64}$/.test(value);
const checksum = (input: string | Buffer) => createHash('sha256').update(input).digest('hex');
const binding = (key: string, grant: Publication, { scope, registration, stop, revision, apps }: Omit<StoppedInstallations, 'binding'>) =>
  checksum(JSON.stringify(['stopped-apps-v1', key, grant.peer, grant.rootId, grant.release, grant.digest,
    scope, registration, stop, revision, apps]));

function identity(root: string) {
  const uid = process.getuid!();
  const directory = fs.lstatSync(root, { bigint: true });
  if (!uid || process.geteuid?.() !== uid || !directory.isDirectory() || directory.uid !== BigInt(uid) ||
      directory.mode & 0o077n || fs.realpathSync.native(root) !== root) throw Error('Unexpected installed application root');
  const receipt = readOwnedServiceBytes(path.join(root, RELEASE_RECEIPT), uid, 16384, true);
  return checksum([directory.dev, directory.ino, directory.ctimeNs, checksum(receipt)].join(':'));
}

/** A successful stop, not a name match or a filesystem scan, identifies each exact launch directory.
 * Consume no authority on a retry, a handoff, another publisher, or an unconfirmed stop. */
export function captureStoppedInstallations(store: DaemonStateStore, plan: NodeStackStopPlan,
  prior: { id: string; manifestSha256: string }, allocation: ApplicationAllocation) {
  const run = plan.execution;
  if (os.platform() !== 'linux' || process.env['OMNITRON_RELEASES_DIR'] !== undefined || plan.audience ||
      !run || run.project !== plan.project || run.stack !== 'deployed' || run.phase !== 'running' ||
      !run.apps.length || run.apps.length > 32 || !isReleaseId(prior.id) || !digest(prior.manifestSha256)) return undefined;
  const snapshot = allocation();
  if (!snapshot || snapshot.apps.length !== run.apps.length) return undefined;
  const apps = snapshot.apps.map(({ app, row, root }) => {
    const evidence = row.release;
    const directory = path.basename(root);
    if (root !== artifactDirOnNode(plan.project, app, directory) || !isReleaseId(directory) ||
        row.name !== stackExecutionKey(run) + '/' + app || row.status !== 'online' || !row.generation ||
        !run.apps.some(r => r.name === row.name && r.generation === row.generation) ||
        evidence?.state !== 'confirmed' || evidence.launchId !== row.generation || evidence.basis !== 'verified-launch' ||
        evidence.releaseId !== prior.id || evidence.manifestSha256 !== prior.manifestSha256 ||
        !digest(evidence.treeSha256) || !digest(evidence.artifactSha256) ||
        (evidence.consumer && !same(evidence.consumer, { app, releaseId: prior.id, manifestSha256: prior.manifestSha256 })))
      throw Error('Not a local frozen launch');
    return { app, directory, generation: row.generation, tree: evidence.treeSha256,
      artifact: evidence.artifactSha256, identity: identity(root) };
  });
  if (new Set(apps.map(a => a.app)).size !== apps.length) return undefined;
  const lookup = () => store.initSync().prepare(
    "SELECT key FROM state_kv WHERE key GLOB 'files:release-ack:*' AND instr(value, ?) LIMIT 2")
    .all(prior.manifestSha256) as { key: string }[];
  const keys = lookup(), key = keys[0]?.key;
  if (keys.length !== 1 || !key) return undefined;
  const read = () => store.kvGetSync<Publication>(key, { strict: true });
  const grant = read();
  if (!grant || grant.release !== prior.id || grant.digest !== prior.manifestSha256 ||
      grant.retired !== undefined || grant.installations !== undefined) return undefined;
  return (receipt: StackExecutionReceipt) => {
    if (!store.initSync().inTransaction || receipt.operationId !== plan.operationId ||
        stackExecutionKey(receipt) !== stackExecutionKey(run) || !Number.isSafeInteger(receipt.revision) ||
        receipt.revision <= run.revision || !same([...receipt.stopped].sort(), run.apps.map(a => a.name).sort()) ||
        !same(lookup(), keys) || !same(read(), grant)) return;
    const stopped = { registration: snapshot.registration, scope: stackExecutionKey(plan),
      stop: receipt.operationId, revision: receipt.revision, apps };
    store.kvSetSync(key, { ...grant, installations: { ...stopped, binding: binding(key, grant, stopped) } });
  };
}

/** An old delivery without a local stopped-launch receipt is archive-only.
 * All hashing runs outside the writer. The final check has no await before
 * moving the exact verified roots out of the launch namespace. */
export async function prepareStoppedInstallations(key: string, grant: Publication,
  current: { project: string; stack: string; operationId: string; revision: number },
  allocation: ApplicationAllocation) {
  const stopped = grant.installations;
  if (os.platform() !== 'linux' || !stopped || grant.retired !== undefined ||
      stopped.scope !== stackExecutionKey(current) || stopped.stop === current.operationId ||
      !Number.isSafeInteger(stopped.revision) || stopped.revision >= current.revision ||
      !stopped.apps.length || stopped.apps.length > 32 || stopped.binding !== binding(key, grant, stopped)) return undefined;
  const scope = allocation();
  if (!scope || scope.registration !== stopped.registration || scope.apps.length !== stopped.apps.length) return undefined;
  const { manifest, sha256 } = readReleaseManifestRecord(grant.release, releasesRoot(), true);
  if (!manifest || manifest.id !== grant.release || sha256 !== grant.digest || manifest.artifacts.length !== stopped.apps.length) return undefined;
  const sources = releaseArtifactOrigins(manifest, sha256);
  const trees: Awaited<ReturnType<typeof retiredTree>>[] = [];
  const active = () => {
    const live = allocation();
    if (!live || live.registration !== scope.registration || live.apps.length !== scope.apps.length) return false;
    return stopped.apps.every(old => {
      const now = live.apps.find(item => item.app === old.app), expected = scope.apps.find(item => item.app === old.app);
      return now && expected && now.root === expected.root && now.row.generation === expected.row.generation &&
        now.row.status === 'online' && now.row.generation !== old.generation && now.row.release?.state === 'confirmed' &&
        now.row.release.releaseId !== grant.release && now.row.release.manifestSha256 !== grant.digest &&
        now.root === artifactDirOnNode(current.project, old.app, path.basename(now.root)) &&
        fs.realpathSync.native(now.root) === now.root && fs.lstatSync(now.root).isDirectory() &&
        path.basename(now.root) !== old.directory;
    });
  };
  if (!active()) return undefined;
  requireDeploymentGuards();
  const budget = { entries: 0, bytes: 0 };
  for (const item of stopped.apps) {
    const source = sources.find(s => s.app === item.app);
    if (!source?.artifact.launch || source.chain.length || source.artifact.sha256 !== item.artifact ||
        !isReleaseId(item.directory)) return undefined;
    const root = artifactDirOnNode(current.project, item.app, item.directory);
    if (identity(root) !== item.identity) return undefined;
    noMounts(path.dirname(path.dirname(path.dirname(root))));
    const receipt = await readInstalledReleaseReceipt(root);
    if (receipt.version !== 2 || !receipt.target || !receipt.ownerPackage || receipt.nodeOptions === undefined ||
        !same(receipt.origin, source.origin) || receipt.treeSha256 !== item.tree ||
        !receipt.frameworkContentUnchanged || !receipt.artifactPayloadUnchanged ||
        receipt.installedFrameworkCommit !== source.origin.frameworkCommit ||
        !same(receipt.target, manifest.builtWith.target) ||
        !matchesInstallation(item.directory, source.artifact.version + '-' +
          installationKey(source.origin, { root: receipt.ownerPackage }, receipt.nodeOptions))) return undefined;
    const marker = path.join(root, '.artifact-sha256');
    if (fs.lstatSync(marker, { throwIfNoEntry: false }) &&
        readOwnedServiceBytes(marker, process.getuid!(), 64).toString() !== (source.artifact.inputs ?? item.artifact)) return undefined;
    const tree = await retiredTree(root, budget);
    let measured: string | undefined;
    await verifyFrozenApplication(root, source.artifact.launch, receipt.target, receipt.nodeOptions, value => { measured = value; });
    if (measured !== item.tree || identity(root) !== item.identity) return undefined;
    trees.push(tree);
  }
  return () => {
    if (!active()) throw Error('Application ownership changed');
    for (const [i, tree] of trees.entries()) {
      if (identity(tree.root) !== stopped.apps[i]!.identity) throw Error('Application identity changed');
      tree.check();
    }
    return trees.map(tree => tree.detach());
  };
}
