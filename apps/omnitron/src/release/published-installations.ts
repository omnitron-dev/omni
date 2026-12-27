import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { parseStrict } from '../../data/operations/recovery-observations.js';
import { OMNITRON_HOME } from '../config/defaults.js';
import { ExecutionJournal } from '../daemon/execution-journal.js';
import { attestManagedOwnerRuntime } from '../daemon/managed-owner-build.js';
import { readManagedRuntime } from '../daemon/managed-runtime.js';
import { residentApplicationRuntime } from '../daemon/resident-application-runtime.js';
import { stackDefinitionFingerprint } from '../project/node-stack-stop.js';
import { artifactDirOnNode, installationKey, type VerifiedPair } from '../services/remote-deployer.service.js';
import { verifyFrozenApplication } from './frozen-installation.js';
import { readInstalledReleaseReceipt, type ReleaseArtifactOrigin } from './installed-origin.js';
import { isReleaseId, loadRelease, releasesRoot } from './load.js';
import type { ReleaseLaunch } from './manifest.js';
import { releaseArtifactOrigins, requestOnlyArtifactOrigins } from './origin.js';
import { RELEASE_RECEIPT, releaseTreeDigest } from './runtime-provenance.js';
import { readReleaseManifestRecord } from './store.js';
import { assertReleaseTarget, releaseNodeOptions } from './target-runtime.js';

interface Inspection {
  protocol: 1;
  project: string;
  releaseId: string;
  manifestSha256: string;
  ownerSha256: string;
  accountSha256: string;
  members: Array<{ app: string; nodeOptions: string }>;
}

function decode(payload: string) {
  if (typeof payload !== 'string' || payload.length > 65536 || !/^[a-zA-Z0-9_-]+$/.test(payload))
    throw Error('Invalid publication verification request');
  const bytes = Buffer.from(payload, 'base64url');
  const request = parseStrict(bytes) as Inspection;
  if (bytes.toString('base64url') !== payload || request?.protocol !== 1 || Object.keys(request).length !== 7 ||
      !isReleaseId(request.project) || !isReleaseId(request.releaseId) ||
      ![request.manifestSha256, request.ownerSha256, request.accountSha256].every(value =>
        typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)) ||
      !Array.isArray(request.members) || !request.members.length || request.members.length > 256 ||
      request.members.some(m => !m || Object.keys(m).length !== 2 || !isReleaseId(m.app) ||
        typeof m.nodeOptions !== 'string' || releaseNodeOptions(m.nodeOptions) !== m.nodeOptions) ||
      new Set(request.members.map(m => m.app)).size !== request.members.length)
    throw Error('Invalid publication verification request');
  return request;
}

async function residentOwner(request: Inspection) {
  const { uid, gid, homedir } = os.userInfo();
  if (uid <= 0 || gid <= 0 || uid !== process.getuid?.() || uid !== process.geteuid?.() ||
      gid !== process.getgid?.() || gid !== process.getegid?.() || path.join(homedir, '.omnitron') !== OMNITRON_HOME ||
      stackDefinitionFingerprint({ uid, gid, instanceHome: OMNITRON_HOME }) !== request.accountSha256)
    throw Error('Unexpected publication service account');
  const config = await readManagedRuntime(OMNITRON_HOME);
  if (!config) throw Error('No managed application owner');
  const journal = new ExecutionJournal(path.join(config.directory, 'controller.json'));
  const record = await journal.read();
  if (!record) throw Error('No active publication owner');
  const runtime = await attestManagedOwnerRuntime(OMNITRON_HOME, record.owner);
  const owner = residentApplicationRuntime(runtime.packageRoot, runtime.executable, runtime.build.commit,
    runtime.target, record.owner, record.grant.epoch, runtime.lifetime);
  if (stackDefinitionFingerprint(owner) !== request.ownerSha256 || !isDeepStrictEqual(record, await journal.read()))
    throw Error('Publication owner changed');
  return owner;
}

/** Match the ownership policy of canonical archive delivery and pin the
 * paths across the two tree measurements, including earlier members. */
async function publicationEntry(file: string, directory = true) {
  const stat = await fs.lstat(file, { bigint: true });
  if (await fs.realpath(file) !== file || (stat.mode & 0o022n) ||
      (stat.uid !== BigInt(process.getuid!()) && (!directory || stat.uid !== 0n)) ||
      (directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1n))
    throw Error('Untrusted physical publication entry');
  return [stat.dev, stat.ino, stat.ctimeNs];
}

/** The installed CLI derives every physical path and both launch entries
 * from the recipient's own manifest and attested owner. No repair is allowed. */
export async function verifyPublishedInstallations(payload: string) {
  const request = decode(payload);
  const owner = await residentOwner(request);
  const store = releasesRoot();
  const pins = new Map<string, { directory: boolean; identity: bigint[] }>();
  const pin = async (name: string, directory = true) => {
    if (!pins.has(name)) pins.set(name, { directory, identity: await publicationEntry(name, directory) });
  };
  const release = path.join(store, request.releaseId);
  await pin(store);
  await pin(release);
  await pin(path.join(release, 'artifacts'));
  await pin(path.join(release, 'manifest.json'), false);
  const { manifest, manifestSha256, files } = await loadRelease(request.releaseId, store);
  if (manifestSha256 !== request.manifestSha256 || manifest.artifacts.length !== request.members.length)
    throw Error('Recipient publication differs from the reviewed release');
  assertReleaseTarget(manifest.builtWith.target, owner.target);
  for (const file of files) await pin(file.path, false);
  const applications = new Map(releaseArtifactOrigins(manifest, manifestSha256).map(item => [item.app, item]));
  const listeners = new Map(requestOnlyArtifactOrigins(manifest, manifestSha256).map(item => [item.app, item]));
  const members: VerifiedPair[] = [];
  for (const { app, nodeOptions } of request.members) {
    const primary = applications.get(app), listener = listeners.get(app);
    if (!primary?.artifact.launch || !listener || primary.chain.length || listener.chain.length)
      throw Error('Missing local application launch pair');
    const name = (origin: ReleaseArtifactOrigin) =>
      primary.artifact.version + '-' + installationKey(origin, owner, nodeOptions);
    const directory = name(primary.origin), requestDirectory = name(listener.origin);
    const parent = path.dirname(artifactDirOnNode(request.project, app, directory));
    await pin(path.dirname(path.dirname(parent)));
    await pin(path.dirname(parent));
    await pin(parent);
    const unique = async () => {
      if (await fs.realpath(parent) !== parent) throw Error('Nonphysical publication directory');
      for await (const entry of await fs.opendir(parent)) {
        if (entry.name.startsWith(directory + '-') || entry.name.startsWith(requestDirectory + '-'))
          throw Error('Ambiguous frozen installation');
      }
    };
    const measure = async (installed: string, launch: ReleaseLaunch, origin: ReleaseArtifactOrigin) => {
      const root = artifactDirOnNode(request.project, app, installed);
      const file = path.join(root, RELEASE_RECEIPT);
      await pin(root);
      await pin(file, false);
      const receipt = await readInstalledReleaseReceipt(root);
      if (receipt.version !== 2 || receipt.nodeOptions !== nodeOptions ||
          receipt.ownerPackage !== owner.root || !isDeepStrictEqual(receipt.origin, origin) ||
          receipt.installedFrameworkCommit !== origin.frameworkCommit || !receipt.artifactPayloadUnchanged ||
          !receipt.frameworkContentUnchanged || !isDeepStrictEqual(receipt.target, owner.target))
        throw Error('Published application binding changed');
      await verifyFrozenApplication(root, launch, owner.target, nodeOptions);
      const tree = await releaseTreeDigest(root);
      if (tree !== receipt.treeSha256)
        throw Error('Published application tree or receipt changed');
      return tree;
    };
    await unique();
    const treeSha256 = await measure(directory, primary.artifact.launch, primary.origin);
    const requestTreeSha256 = await measure(requestDirectory, listener.artifact.requestOnlyLaunch, listener.origin);
    await unique();
    members.push({ app, directory, treeSha256, requestDirectory, requestTreeSha256 });
  }
  await residentOwner(request);
  for (const [name, { directory, identity }] of pins)
    if (!isDeepStrictEqual(identity, await publicationEntry(name, directory)))
      throw Error('Publication changed during verification');
  if (releasesRoot() !== store || readReleaseManifestRecord(request.releaseId, store).sha256 !== manifestSha256)
    throw Error('Recipient publication changed during verification');
  return { protocol: 1 as const, requestSha256: stackDefinitionFingerprint(request), members };
}
