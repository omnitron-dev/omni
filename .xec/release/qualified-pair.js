import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, readFile, readdir, realpath } from 'node:fs/promises';
import { basename, isAbsolute, join, posix, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { isDeepStrictEqual as equal } from 'node:util';
import { createGunzip } from 'node:zlib';
import { parseStrict } from '../../apps/omnitron/data/operations/recovery-observations.js';
import { sdkReproduction } from '../../apps/omnitron/data/operations/sdk-reproduction.js';
import { inspectTarMembers } from '../../apps/omnitron/data/operations/tar-members.js';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const digest = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
const sha = value => typeof value === 'string' && /^[0-9a-f]{40}$/.test(value);
const uuid = value => typeof value === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value);
const fields = (value, keys) => value && typeof value === 'object' && !Array.isArray(value) &&
  equal(Object.keys(value).sort(), keys.sort());
const relative = name => typeof name === 'string' && name.length <= 4096 && !/[\\:\0]/.test(name) &&
  name.split('/').every(part => part && part !== '.' && part !== '..');

let modules;
async function readers() {
  // Only platform modules from this Xec checkout. The supplied store is data.
  const { tsImport } = await import('tsx/esm/api');
  const read = name => tsImport('../../apps/omnitron/src/release/' + name + '.ts', import.meta.url);
  return { ...await read('load'), ...await read('manifest'), ...await read('origin'),
    ...await read('target-runtime'), ...await read('portable-archive') };
}

// Snapshot every file authorised for copying, including previously checked pairs.
// No stat following a symlink, no private logs, scripts or issuer checkout in the result.
async function identity(file, directory) {
  const stat = await lstat(file, { bigint: true });
  if (!(directory ? stat.isDirectory() : stat.isFile()) || await realpath(file) !== file)
    throw Error('Expected a physical release store member');
  return [stat.dev, stat.ino, stat.mode, stat.size, stat.mtimeNs, stat.ctimeNs];
}

function validatePin(pin, api) {
  if (!fields(pin, ['id', 'commit', 'manifestSha256', 'gates',
    ...['sdkReceipt', 'staticsSha256'].filter(k => pin?.[k] !== undefined)]) ||
      !api.isReleaseId(pin.id) || !sha(pin.commit) || !digest(pin.manifestSha256) ||
      pin.staticsSha256 !== undefined && !digest(pin.staticsSha256))
    throw Error('Invalid qualified release pin');
  api.validateProducerGates(pin.gates);
}

function validate(input, observed, api) {
  if (!fields(input, ['storeRoot', 'sdk', 'producer', 'consumer', 'apps', 'recipient']) ||
      !sha(input.sdk) || typeof input.storeRoot !== 'string' || !isAbsolute(input.storeRoot) ||
      input.storeRoot === '/' || resolve(input.storeRoot) !== input.storeRoot || /[\x00-\x1f\\]/.test(input.storeRoot))
    throw Error('Expected an absolute store and exact SDK commit');
  const { producer, consumer, apps, recipient } = input;
  validatePin(producer, api);
  validatePin(consumer, api);
  if (producer.id === consumer.id || producer.manifestSha256 === consumer.manifestSha256 ||
      !Array.isArray(apps) || !apps.length || apps.length > 256 ||
      apps.some(item => !fields(item, ['app', 'producerApp', ...(item?.migrations === undefined ? [] : ['migrations'])]) ||
        !api.isReleaseId(item.app) || !api.isReleaseId(item.producerApp)) ||
      new Set(apps.map(item => item.app)).size !== apps.length)
    throw Error('Expected a distinct producer, consumer and complete application mapping');
  if (!fields(recipient, ['nodeId', 'project', 'stack', 'ownerSha256', 'target']) ||
      !uuid(recipient.nodeId) || !digest(recipient.ownerSha256) || ![recipient.project, recipient.stack].every(api.isReleaseId) ||
      !fields(recipient.target, ['platform', 'arch', 'node', 'abi', 'executableSha256', 'libc']) ||
      recipient.target.platform !== 'linux' || !recipient.target.libc || !equal(recipient, observed))
    throw Error('Expected the independently observed Linux release recipient');
  api.assertReleaseTarget(recipient.target, observed.target);
}

function verifySdk({ omni, builtWith }, pin, expected) {
  const prior = omni.reproduced?.verifiedManifestSha256;
  if (omni.commit !== expected || !builtWith.omnitron || (omni.registry && omni.reproduced) ||
      (prior === undefined ? pin.sdkReceipt !== undefined :
        !digest(prior) || sdkReproduction(prior, omni, builtWith.target) !== pin.sdkReceipt))
    throw Error('SDK commit or prior reproduction receipt differs');
  if (omni.reproduced !== undefined) sdkReproduction(pin.manifestSha256, omni, builtWith.target);
  if (omni.registry !== undefined) {
    const packages = omni.registry?.packages;
    if (!Array.isArray(packages) || !packages.length || packages.some(pkg =>
      !pkg || typeof pkg.name !== 'string' || !pkg.name || typeof pkg.version !== 'string' || !pkg.version ||
      typeof pkg.integrity !== 'string' || !/^sha512-[A-Za-z0-9+/]{86}==$/.test(pkg.integrity)) ||
      new Set(packages.map(pkg => pkg.name)).size !== packages.length)
      throw Error('Invalid qualified registry SDK inventory');
  }
}

// Inspect the producer stream once. The consumer must have exactly the same
// compressed bytes (loadRelease checks both). No extraction or code execution.
// Payload tree replay, bootstrap resolution and volume binding still belong to
// the recipient's normal prepare-release, before switching any application.
async function inspectArchive(file, artifact, api, target, signal) {
  const names = new Map(), files = new Set();
  const seal = '.omnitron-closure.json';
  let closure, bytes = 0, recovery;
  const members = inspectTarMembers(entry => {
    const name = entry.path.replace(/\/$/, ''), key = name.normalize('NFC').toLowerCase();
    if (!relative(name) || names.has(key) || names.size >= 200_000 ||
        ['.omnitron-release.json', '.artifact-sha256'].includes(posix.basename(key)) ||
        !['File', 'Directory', 'SymbolicLink'].includes(entry.type) ||
        !Number.isSafeInteger(entry.size) || entry.size < 0 || entry.size > 268_435_456 ||
        (bytes += entry.size) > 2_147_483_648 || (name === seal && entry.size > 2_000_000))
      throw Error('Invalid or duplicate frozen archive member');
    names.set(key, entry.type);
    if (entry.type === 'SymbolicLink') {
      const link = entry.linkpath;
      if (!link || posix.isAbsolute(link) || !relative(posix.join(posix.dirname(name), link)))
        throw Error('Invalid frozen archive link');
    }
    if (entry.type !== 'File') return;
    files.add(name);
    if (name === seal) return { retain: true, finish(sum, raw) {
      if (sum !== (artifact.closureSha256 ?? artifact.launch?.closureSha256)) throw Error('Frozen closure digest differs');
      closure = parseStrict(raw);
    } };
    if (name === '.omnitron-esbuild-recovery.json') return { finish(sum) { recovery = sum; } };
  });
  await pipeline(createReadStream(file), createGunzip(), members, { signal });
  for (const name of names.keys()) {
    if (posix.dirname(name) !== '.' && names.get(posix.dirname(name)) !== 'Directory')
      throw Error('Invalid frozen archive parent');
  }
  if (closure?.protocol !== 1 || !digest(closure.payloadSha256) || typeof closure.nodeOptions !== 'string' ||
      api.releaseNodeOptions(closure.nodeOptions) !== closure.nodeOptions || !files.has('package.json') ||
      recovery !== artifact.esbuildRecoverySha256 ||
      [artifact.launch, artifact.requestOnlyLaunch].some(entry => entry && !files.has(entry.file)))
    throw Error('Incomplete frozen payload, launch or recovery evidence');
  api.assertReleaseTarget(closure.runtime, target);
}

async function readIssue(pin, input, api, watch, producer, signal) {
  const dir = join(input.storeRoot, pin.id), file = join(dir, 'manifest.json'), archives = join(dir, 'artifacts');
  await watch(dir, true);
  const stamp = await watch(file);
  if (stamp[3] > BigInt(api.MAX_RELEASE_MANIFEST_BYTES) || hash(await readFile(file)) !== pin.manifestSha256)
    throw Error('Release manifest differs from the qualified bytes');
  await watch(archives, true);
  const names = await readdir(archives);
  if (!names.length || names.length > 256) throw Error('Invalid archive inventory');
  for (const name of names) await watch(join(archives, name));
  const loaded = await api.loadRelease(pin.id, input.storeRoot);
  signal?.throwIfAborted();
  const { manifest, manifestSha256, files } = loaded;
  if (manifestSha256 !== pin.manifestSha256 || manifest.project.commit !== pin.commit ||
      !equal(names.sort(), files.map(item => basename(item.path)).sort()))
    throw Error('Release commit, manifest or archive inventory differs');
  if (manifest.testPlan?.mode !== 'all' || manifest.artifactFailures?.length ||
      !equal(manifest.gates.map(gate => gate.name).sort(), [...pin.gates].sort()))
    throw Error('The qualification requires the complete gate set and no artifact failures');
  const decision = api.decideStackRelease(manifest, { requiredGates: pin.gates,
    ...(!producer && { requiredProducerGates: input.producer.gates }) }, files.map(item => item.app));
  if (decision.action !== 'promote') throw Error('Release qualification failed: ' + decision.because);
  api.assertReleaseTarget(manifest.builtWith.target, input.recipient.target);
  verifySdk(manifest, pin, input.sdk);
  if (producer) {
    if (manifest.imports !== undefined || manifest.artifacts.some(artifact => artifact.origin !== undefined))
      throw Error('The qualified producer must own the original artifacts');
    for (const [i, artifact] of manifest.artifacts.entries()) {
      api.assertImportableArtifact(manifest, artifact);
      await inspectArchive(files[i].path, artifact, api, input.recipient.target, signal);
    }
  }

  // Legacy staticDir metadata contains only totals. Refuse it without an
  // independent file inventory digest, even when totals still match.
  const bundle = manifest.statics;
  if (Boolean(bundle) !== (pin.staticsSha256 !== undefined) ||
      Boolean(bundle) !== (await readdir(dir)).includes('statics'))
    throw Error('Missing or unexpected pinned static inventory');
  if (bundle) {
    if (bundle.stack !== input.recipient.stack || !bundle.files || !relative(bundle.dir))
      throw Error('Invalid static bundle for this stack');
    const root = join(dir, 'statics');
    await watch(root, true);
    let bytes = 0;
    const inventory = [];
    for await (const item of api.archiveEntries(root)) {
      if (item.link || !relative(item.relative)) throw Error('Invalid static member');
      const stat = await watch(item.file, item.directory);
      if (item.directory) continue;
      bytes += Number(stat[3]);
      inventory.push([item.relative, await api.sha256File(item.file)]);
    }
    if (bytes !== bundle.bytes || inventory.length !== bundle.files ||
        hash(JSON.stringify(inventory)) !== pin.staticsSha256) throw Error('Static inventory differs from the qualified bytes');
  }
  return loaded;
}

function pairEvidence(input, producer, consumer, api, history) {
  const records = consumer.manifest.imports;
  if (records?.length !== 1 || records[0].sha256 !== producer.manifestSha256 ||
      hash(records[0].manifestJson) !== producer.manifestSha256 || consumer.files.length !== input.apps.length)
    throw Error('Expected exactly one matching embedded producer and the full consumer inventory');
  const required = new Map(input.apps.map(item => [item.app, item]));
  const artifacts = api.releaseArtifactOrigins(consumer.manifest, consumer.manifestSha256).map(source => {
    const { app, artifact, chain, origin } = source;
    const expected = required.get(app);
    const original = producer.manifest.artifacts.find(item => item.app === expected?.producerApp);
    const destination = consumer.files.find(item => item.app === app);
    if (chain.length !== 1 || chain[0].release !== producer.id || chain[0].manifestSha256 !== producer.manifestSha256 ||
        !original || !equal(artifact, original) || destination.sha256 !== original.sha256 || destination.bytes !== original.bytes)
      throw Error('Application differs from its directly qualified producer');
    // Independent approval covers exact package-relative Git filenames and
    // their source SHA-256, never a consumer workspace or a database checksum.
    // Two otherwise valid releases can both omit the same historical file.
    const { directory, migrations } = original.packageSource;
    const paths = Object.keys(migrations);
    if (!equal(expected.migrations === undefined ? {} : expected.migrations, migrations) ||
        paths.some(path => !/(?:^|\/)migrations\/[^/]+\.(?:ts|mts|js|mjs|sql)$/.test(path) ||
          /\p{Cc}/u.test(path) || path.split('/').some(part => part.toLowerCase() === '.git')))
      throw Error('File migrations differ from the approved history for ' + app);
    if (paths.length) history.set(app, { repo: producer.manifest.project.repo, directory, migrations });
    return { app, producerApp: original.app, version: destination.version, origin,
      ...(expected.migrations !== undefined && { migrations }) };
  });
  return { producer: input.producer, consumer: input.consumer, artifacts };
}

// Input pins come from independent qualification, never inferred from the
// store. observedRecipient must come from the current registered owner. Only
// manifest.json, the declared archives and pinned statics are reviewed here.
// Recheck at transfer and on the recipient. This receipt grants no activation.
export async function verifyQualifiedPairs(inputs, observedRecipient, { signal } = {}) {
  signal?.throwIfAborted();
  if (!Array.isArray(inputs) || !inputs.length || inputs.length > 32) throw Error('Expected 1–32 qualified pairs');
  const [plans, observed] = structuredClone([inputs, observedRecipient]);
  const api = await (modules ??= readers()), pins = new Map(), consumers = new Set();
  for (const input of plans) {
    validate(input, observed, api);
    if (plans[0].storeRoot !== input.storeRoot || plans[0].sdk !== input.sdk || consumers.has(input.consumer.id))
      throw Error('Different stores, SDKs or repeated consumer');
    consumers.add(input.consumer.id);
    for (const pin of [input.producer, input.consumer]) {
      if (pins.has(pin.id) && !equal(pins.get(pin.id), pin)) throw Error('Conflicting qualifications for a release ID');
      pins.set(pin.id, pin);
    }
  }
  const observedFiles = new Map(), producers = new Map(), pairs = [];
  const watch = async (file, directory = false) => {
    signal?.throwIfAborted();
    const stamp = await identity(file, directory);
    const previous = observedFiles.get(file);
    if (previous && !equal(previous.stamp, stamp)) throw Error('Release store changed during verification');
    observedFiles.set(file, { stamp, directory });
    return stamp;
  };
  let baseline;
  await watch(plans[0].storeRoot, true);
  for (const input of plans) {
    if (!producers.has(input.producer.id))
      producers.set(input.producer.id, await readIssue(input.producer, input, api, watch, true, signal));
    const consumer = await readIssue(input.consumer, input, api, watch, false, signal);
    const history = new Map();
    pairs.push(pairEvidence(input, producers.get(input.producer.id), consumer, api, history));
    if (baseline && !equal(history, baseline)) throw Error('Qualified pairs have different migration owners or histories');
    baseline ??= history;
  }
  for (const [file, { directory }] of observedFiles) await watch(file, directory);
  signal?.throwIfAborted();
  return { schema: 1, sdk: plans[0].sdk, recipient: observed, pairs, activationAuthorized: false };
}

export async function verifyQualifiedPair(input, observedRecipient, options) {
  const { pairs, ...receipt } = await verifyQualifiedPairs([input], observedRecipient, options);
  return { ...receipt, ...pairs[0] };
}
