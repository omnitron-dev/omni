import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { verifyRuntimeArtifact } from '../../apps/omnitron/src/shared/runtime-artifact.ts';
import { buildReceiverInventory, checkCatalogEntry } from './receiver.js';
import { checkedTree, readInput, sha256 } from './tree-verifier.js';
import release from './linux-fs.json' with { type: 'json' };
import transitionBuilds from './system-transition-builds.json' with { type: 'json' };
import receiverBuilds from './receiver-builds.json' with { type: 'json' };
import directReader22 from './direct-reader-22.json' with { type: 'json' };

// A delivered operator can only apply its own exact reviewed A/B/C chain.
// Its original C is also the independent inventory reader on that route.
export const rehearsalBuilds = delivery => delivery ? receiverBuilds : transitionBuilds;
// The operator is qualified before its commit and both runs are pinned.
// Never ask it to deliver itself, or recursively require a previous operator.
export function usesReceiverChain(env) {
  if (env.RECEIVER_OPERATOR === 'true') {
    if (env.CHECK_DELIVERY !== 'false' || env.CHECK_FORWARD !== 'false' || env.DIRECT_BUILDS ||
        !env.OPERATOR || env.OPERATOR !== env.GITHUB_SHA)
      throw Error('Qualify the independent receiver operator alone at its exact revision');
    return true;
  }
  return env.CHECK_DELIVERY === 'true';
}

// The controller imports the catalog reader into its own process. Bind
// the reader to the same Node build as the operator and both endpoints.
function inventoryReader(delivery, node) {
  const reader = !delivery && node === directReader22.node ? directReader22 : rehearsalBuilds(delivery)[2];
  if (reader.node !== node) throw Error('No reviewed inventory reader for this Node version');
  return reader;
}

// A direct A -> C rehearsal can have neither endpoint on the reader's
// revision. Keep the same independently qualified reader even when a pin
// names the same commit from a different native attempt. Never import the
// operator or a caller-selected build as the catalog authority.
export function rehearsalInputs(temp, pins, delivery = false) {
  const builds = rehearsalBuilds(delivery);
  if ((delivery || pins.length !== 2) && !isDeepStrictEqual(pins, builds))
    throw Error('Unexpected rehearsal chain for the requested receiver route');
  const reader = inventoryReader(delivery, pins[0].node);
  if (pins.some(pin => pin.node !== reader.node)) throw Error('Expected a single Node version for the rehearsal');
  const included = pins.some(pin => isDeepStrictEqual(pin, reader));
  const inputs = pins.map(pin => ({ pin, directory: temp }));
  const readerDirectory = included ? temp : path.join(temp, 'inventory-reader');
  if (!included) inputs.push({ pin: reader, directory: readerDirectory });
  return { inputs, readerDirectory };
}

const paths = temp => ({
  home: path.join(temp, 'receiver-controller'),
  output: path.join(temp, 'receiver-input'),
  linuxFs: path.join(temp, 'linux-fs.tgz'),
});
const slot = (home, revision, reader) => path.join(home, 'kernel-catalog', [revision, reader.platform, reader.arch, reader.node].join('-'));

// The current candidate cannot vouch for its own first installation. Use the
// previously qualified native release as an independent unprivileged reader.
export async function stageInventory(temp, source, revision, artifact, readerDirectory = temp, delivery = false) {
  const reader = inventoryReader(delivery, process.version);
  const { home, output, linuxFs } = paths(temp);
  const trusted = path.join(readerDirectory, 'omnitron-handoff-' + reader.commit);
  await verifyRuntimeArtifact(trusted, reader.runtime);
  const sdk = path.join(home, 'runtime/releases', reader.runtime);
  await fs.mkdir(home, { mode: 0o700 });
  await fs.mkdir(path.dirname(sdk), { recursive: true, mode: 0o700 });
  await fs.cp(trusted, sdk, { recursive: true, verbatimSymlinks: true, errorOnExist: true, force: false });
  await verifyRuntimeArtifact(sdk, reader.runtime);
  const url = pathToFileURL(path.join(sdk, 'packages/0/dist/services/kernel-catalog.js'));
  const { importKernelBuild } = await import(url.href);
  const entry = await importKernelBuild(source, home);
  if (entry.artifact !== artifact || entry.commit !== revision) throw Error('Unexpected receiver catalog import');
  const catalogEntry = path.join(slot(home, revision, reader), 'build.json');
  const catalogReview = sha256(await readInput(catalogEntry, 4096));
  const result = await buildReceiverInventory(home, { catalogEntry, catalogReview, readerArtifact: reader.runtime,
    receiverArtifact: artifact, linuxFs, output });
  await readInventory(temp, revision, artifact, result.review, delivery);
}

export async function readInventory(temp, revision, artifact, review, delivery = false) {
  const builds = rehearsalBuilds(delivery), reader = inventoryReader(delivery, process.version);
  const { home, output } = paths(temp);
  const bytes = await readInput(path.join(output, 'receiver.json'), 16384);
  if (sha256(bytes) !== review || !/^[0-9a-f]{40}$/.test(revision) || reader.runtime === artifact ||
      builds.some(item => item.runtime === artifact))
    throw Error('Receiver review is unconfirmed');
  const descriptor = JSON.parse(bytes.toString('utf8'));
  const directory = slot(home, revision, reader);
  const catalog = await readInput(path.join(directory, 'build.json'), 4096);
  const entry = checkCatalogEntry(catalog, descriptor.catalogReview, artifact);
  const verifier = { name: '@xec-sh/linux-fs', version: release.version, source: release.source,
    integrity: release.integrity, runId: release.runId, attempt: release.attempt, platform: 'linux', arch: 'x64',
    sha256: release.sha256['verify-tree-x64'] };
  const binary = path.join(output, 'verify-tree');
  if (descriptor.kind !== 'receiver-inventory' || descriptor.schema !== 1 || descriptor.activationAuthorized !== false ||
      descriptor.readerArtifact !== reader.runtime || entry.commit !== revision || entry.arch !== reader.arch ||
      entry.nodeVersion !== reader.node || !isDeepStrictEqual(entry, descriptor.entry) ||
      !isDeepStrictEqual(verifier, descriptor.verifier) || sha256(await readInput(binary, 1024 * 1024)) !== verifier.sha256 ||
      !/^[0-9a-f]{64}$/.test(descriptor.manifestSha256))
    throw Error('Receiver inputs differ from the reviewed native build');
  checkedTree(descriptor.tree);
  return { descriptor, binary, archive: path.join(directory, 'runtime.tgz') };
}
