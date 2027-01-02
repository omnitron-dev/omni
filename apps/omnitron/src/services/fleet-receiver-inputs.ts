import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { readOwnedServiceBytes, serviceReadFlags } from '../commands/service-record.js';
import { verifyOperatorInputs } from '../commands/system-delivery-inputs.js';
import { inboxIdPattern } from '../commands/system-delivery-site.js';
import { OMNITRON_HOME } from '../config/defaults.js';
import operatorPin from '../shared/qualified-system-operator.json' with { type: 'json' };
import { recordDelivery, sha } from './fleet-delivery-inputs.js';
import { MAX_KERNEL_ARCHIVE_BYTES, resolveKernelBuild } from './kernel-catalog.js';
import { isSshHostFingerprint } from './node-host-key.js';

const digest = z.string().regex(/^[0-9a-f]{64}$/);
const operatorIdentity = z.strictObject({
  commit: z.string().regex(/^[a-f0-9]{40}$/), artifact: digest,
  nativeRun: z.int().positive(), proofRun: z.int().positive(), review: digest,
}).refine(pin => pin.nativeRun !== pin.proofRun);
const currentOperator = operatorIdentity.parse(operatorPin);
// Retain the original installation evidence across a pin rotation. Only
// inspection of an issued attempt and a bound predecessor take this path.
const originalOperator = operatorIdentity.parse({
  commit: 'cb06422c9764c8e792c6f5f40853f56e1deb0685',
  artifact: '34b86a7d0a5fded854d810750e6ea9af0aabe2c4f13b3eff6acfe0a0e65393e1',
  nativeRun: 50816300329, proofRun: 50816281604,
  review: 'b607efd3cfdff75567fdb1a7964286d020d3b93b7b7efa53fa315a1770fe4fdc',
});
const inboxId = z.string().regex(inboxIdPattern);
export const receiverRequest = z.strictObject({
  operation: z.enum(['review', 'install', 'inspect']), inboxId, manifest: digest, review: digest.optional(),
}).refine(q => (q.operation === 'review') === (q.review === undefined));
export type ReceiverRequest = z.infer<typeof receiverRequest>;

const bindingSchema = z.strictObject({
  schema: z.literal(1), inboxId, nodeId: z.string().regex(/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/),
  sshFingerprint: z.string().refine(isSshHostFingerprint), endpointSha256: digest,
  receiverReview: digest, qualificationSha256: digest, operatorReview: digest,
  previous: z.strictObject({ inboxId, manifest: digest, review: digest, artifact: digest }).optional(),
}).refine(b => b.previous?.inboxId !== b.inboxId, 'A previous receiver must have an independent binding');

// Pin the published Xec release independently of both incoming inventories.
// The release archive and the extracted executable have different digests.
const verifier = z.strictObject({
  name: z.literal('@xec-sh/linux-fs'), version: z.literal('0.13.10'),
  source: z.literal('b2f94809ace6e17817f4991472a66c05000da1f3'),
  integrity: z.literal('sha512-/wh3khwVn06m/UfxMf6qBiJNP2ZPs2zb2PopVTGbTlXM7vUorYN6LvfZlYYC++7UYu9PMXjCNbcQHapN2z+pRA=='),
  runId: z.literal(51952731256), attempt: z.literal(1), platform: z.literal('linux'), arch: z.literal('x64'),
  sha256: z.literal('d2f8fa849507fac5b8a47f97bb6357b731970df8eced28af1403936313bbd99e'),
});
// Original installations used a different archive with byte-identical x64
// verifier. Accept its complete provenance only for a historical installation.
const originalVerifier = verifier.extend({
  version: z.literal('0.13.4'), source: z.literal('9e731db982457fb948730e9cd38ac08705a2b6cb'),
  integrity: z.literal('sha512-vhzeuVXom/mbKjG9rxZ7XdTLKO64ae8Ar6h1QJRv6Yo5d42j4oQ6f7BMQNzsvHTefnTu/19DZBKCWz7N0PnU0Q=='),
  runId: z.literal(50798186759),
});
const inventory = z.strictObject({
  schema: z.literal(1), kind: z.literal('receiver-inventory'), activationAuthorized: z.literal(false),
  readerArtifact: digest, catalogReview: digest,
  entry: z.strictObject({
    commit: z.string().regex(/^[a-f0-9]{40}$/), platform: z.literal('linux'), arch: z.literal('x64'),
    nodeVersion: z.literal('v24.10.0'), artifact: digest, archive: digest, bytes: z.int().positive().max(MAX_KERNEL_ARCHIVE_BYTES),
  }),
  verifier: z.union([verifier, originalVerifier]), manifestSha256: digest,
  tree: z.strictObject({ schema: z.literal(1), sha256: digest, entries: z.int().positive().max(1_000_000), bytes: z.int().nonnegative() }),
});
const revision = z.int().positive();
const additional = z.strictObject({
  hostReview: digest, review: digest, stacks: z.literal(3), applications: z.literal(3),
  revisions: z.tuple([revision, revision, revision]),
});
const qualification = z.strictObject({
  schema: z.literal(1), activationAuthorized: z.literal(false), review: digest, descriptor: inventory,
  evidence: z.strictObject({
    mode: z.literal('passive-install'), confirmations: z.tuple([z.literal('source'), z.literal('source'), z.literal('installed')]),
    selected: z.literal(false), operatorReview: digest,
    repeat: additional, delivered: additional,
  }),
  systemProofSha256: digest,
});
const compact = (value: unknown) => Buffer.from(JSON.stringify(value));
const pretty = (value: unknown) => Buffer.from(JSON.stringify(value, null, 2) + '\n');
const parse = (bytes: Buffer): unknown => JSON.parse(bytes.toString('utf8'));
const root = (home: string) => path.join(home, 'system-receiver-inputs');

function physical(file: string) {
  if (!path.isAbsolute(file) || fs.realpathSync(file) !== file) throw Error('Expected a physical absolute receiver input');
  const stat = fs.lstatSync(file, { bigint: true });
  if (stat.uid !== BigInt(process.getuid!())) throw Error('Unexpected receiver input owner');
  return stat;
}

function directory(dir: string) {
  const st = physical(dir);
  if (!st.isDirectory() || (st.mode & 0o7777n) !== 0o700n) throw Error('Expected a private receiver directory');
}

// Downloaded GitHub artifacts can be 0644 inside a private source directory.
// All stored controller inputs, including the inert helper, must be 0600.
function identity(file: string, limit: number, downloaded = false) {
  const st = physical(file);
  if (!st.isFile() || st.nlink !== 1n || !st.size || st.size > BigInt(limit) ||
      (st.mode & (downloaded ? 0o7733n : 0o7777n)) !== 0o600n)
    throw Error('Unexpected receiver input mode, type or size');
  return [st.dev, st.ino, st.size, st.ctimeNs] as const;
}

function read(file: string, limit = 16_384, downloaded = false) {
  const before = identity(file, limit, downloaded);
  const bytes = readOwnedServiceBytes(file, process.getuid!(), limit, !downloaded);
  if (!isDeepStrictEqual(before, identity(file, limit, downloaded))) throw Error('Receiver input changed');
  return bytes;
}

function binding(bytes: Buffer) {
  const raw = parse(bytes);
  if (!bytes.equals(pretty(raw)) && !bytes.equals(compact(raw))) throw Error('Unexpected receiver binding encoding');
  return bindingSchema.parse(raw);
}

// Pin every native receipt (including run and attempt) to the operator that
// exercised that chain. Expiry of its CI artifacts cannot authorize a replay.
const originalBuilds = 'e0a86505de2f43b469934cb53fb8edbfe3af05cc8cb92dd97890ad51520cb5a1';
const receiverBuilds = 'c69fbaea91a5c5b7d86dfeb199c5a89a1ce75a5e98b1671afd7c4b9959afb959';

// Run this before occupying an immutable catalog slot and again on the
// private copies. The two CI jobs must agree on the original archive.
export function receiverCatalogReview(dir: string, review: string, file: string, qualificationSha256: string) {
  return reviewCatalog(dir, review, file, qualificationSha256, false);
}

function reviewCatalog(dir: string, review: string, file: string, qualificationSha256: string, previous: boolean) {
  directory(dir);
  directory(path.dirname(file));
  const proof = read(file, 16_384, true);
  const native = read(path.join(dir, 'NATIVE.json'), 16_384, true);
  const system = read(path.join(dir, 'system-transition-proof.json'), 16_384, true);
  const op = verifyOperatorInputs(read(path.join(dir, 'operator.json')), review, native, system);
  const ci = qualification.parse(parse(proof));
  const original = ci.evidence.operatorReview === originalOperator.review;
  if (!previous || !original) verifier.parse(ci.descriptor.verifier);
  if (original && !previous) throw Error('Original receiver proof requires an existing installation');
  const deliveredOperator = original ? originalOperator : currentOperator;
  z.literal(deliveredOperator.review).parse(ci.evidence.operatorReview);
  const { entry, catalogReview } = ci.descriptor;
  // Installing the administrative receiver has its own qualified bootstrap.
  // A direct node transition never authorizes a receiver replacement.
  if (op.builds.length !== 3) throw Error('Receiver installation requires its original three-build rehearsal');
  const [owner, backend, target] = op.builds;
  if (!proof.equals(pretty(ci)) || sha(proof) !== qualificationSha256 ||
      sha(system) !== ci.systemProofSha256 || sha(compact(ci.descriptor)) !== ci.review ||
      sha(compact(op.builds)) !== (original ? originalBuilds : receiverBuilds) || ci.descriptor.readerArtifact !== target.runtime ||
      catalogReview !== sha(JSON.stringify(entry) + '\n'))
    throw Error('Receiver inventory differs from the reviewed installation rehearsal');

  // The new supervisor is the subject of host-operator. The older delivered
  // operator exercised in its rehearsal must remain a separate build and run.
  const { mixed, retained, finalRevision, resultSha256, run } = JSON.parse(system.toString('utf8'));
  if (entry.commit !== op.operator || entry.artifact !== op.operatorDigest ||
      entry.archive !== op.archiveSha256 || entry.bytes !== op.bytes ||
      entry.commit === deliveredOperator.commit || entry.artifact === deliveredOperator.artifact ||
      [Number(run), JSON.parse(native.toString('utf8')).runId].some(id =>
        id === deliveredOperator.nativeRun || id === deliveredOperator.proofRun))
    throw Error('Expected an independent receiver matching the qualified native archive');

  // Reconstruct the exact system-transition.json emitted by the isolated runner.
  // This also binds the two extra returns and the CI inventory back to the system proof.
  const { repeat, delivered, confirmations, operatorReview } = ci.evidence;
  const result = { schema: 2, operator: op.operatorDigest, owner: owner.runtime, backend: backend.runtime,
    target: target.runtime, applied: true, restored: true, mixed, retained, finalRevision,
    delivery: operatorReview, receiverReview: ci.review, additional: [repeat, delivered], confirmations };
  if (sha(compact(result)) !== resultSha256 ||
      [repeat, delivered].some(item => !isDeepStrictEqual(item.revisions, retained.revisions)) ||
      new Set([mixed, retained, repeat, delivered].flatMap(item => [item.hostReview, item.review])).size !== 8)
    throw Error('No matching independent receiver returns');
  return ci.descriptor;
}

function verifyInputs(dir: string, b: z.infer<typeof bindingSchema>, previous: boolean) {
  const raw = read(path.join(dir, 'receiver.json'));
  const descriptor = inventory.parse(parse(raw));
  const { entry, verifier: helper, readerArtifact } = descriptor;
  const qualified = reviewCatalog(dir, b.operatorReview, path.join(dir, 'receiver-proof.json'), b.qualificationSha256, previous);
  if (!raw.equals(compact(descriptor)) || sha(raw) !== b.receiverReview || readerArtifact === entry.artifact ||
      !isDeepStrictEqual(descriptor, { ...qualified, readerArtifact }))
    throw Error('Receiver inventory differs from the reviewed installation rehearsal');
  if (sha(read(path.join(dir, 'verify-tree'), 1024 ** 2)) !== helper.sha256)
    throw Error('Unexpected receiver verifier binary');
  return descriptor;
}

export async function checkNativeArchive(file: string, entry: Pick<z.infer<typeof inventory>['entry'], 'archive' | 'bytes'>,
  downloaded = true) {
  const before = identity(file, entry.bytes, downloaded);
  const handle = await fs.promises.open(file, serviceReadFlags);
  try {
    const st = await handle.stat({ bigint: true });
    if (!st.isFile() || st.size !== BigInt(entry.bytes) || !isDeepStrictEqual(before, [st.dev, st.ino, st.size, st.ctimeNs]))
      throw Error('The native archive changed before verification');
    const hash = createHash('sha256');
    for await (const chunk of handle.createReadStream({ autoClose: false, end: entry.bytes - 1 })) hash.update(chunk);
    if (hash.digest('hex') !== entry.archive || !isDeepStrictEqual(before, identity(file, entry.bytes, downloaded)))
      throw Error('The native archive differs from its receipt');
  } finally { await handle.close(); }
}

async function catalogArchive(descriptor: z.infer<typeof inventory>, home: string, source?: string) {
  const { entry, catalogReview } = descriptor;
  if (source) await checkNativeArchive(path.join(source, 'runtime.tgz'), entry);

  // Only resolveKernelBuild can supply the upload path. The native archive
  // above is evidence and is never copied into the controller inbox.
  const slot = [entry.commit, entry.platform, entry.arch, entry.nodeVersion].join('-');
  const expected = path.join(home, 'kernel-catalog', slot, 'runtime.tgz');
  const original = identity(expected, entry.bytes);
  const found = await resolveKernelBuild(entry.commit, entry, home);
  const receipt = read(path.join(path.dirname(found.archive), 'build.json'), 4096);
  if (found.archive !== expected || !isDeepStrictEqual(found.entry, entry) ||
      !isDeepStrictEqual(original, identity(found.archive, entry.bytes)) ||
      !receipt.equals(Buffer.from(JSON.stringify(entry) + '\n')) || sha(receipt) !== catalogReview)
    throw Error('The receiver catalog entry changed');
  return found.archive;
}

/** A first install takes its Linux runtime from the local publisher, never from a browser path or URI. */
export async function initialNodePackage(commit: string, home = OMNITRON_HOME) {
  const { listKernelBuilds } = await import('./kernel-catalog.js');
  const entries = (await listKernelBuilds(home)).filter(row => row.commit === commit &&
    row.platform === 'linux' && row.arch === 'x64' && row.nodeVersion === 'v24.10.0');
  if (entries.length !== 1 || !digest.safeParse(entries[0]!.artifact).success)
    throw Error('Missing controller Linux distribution');
  const parent = path.join(home, 'initial-node-catalog');
  const dir = path.join(parent, entries[0]!.artifact);
  const binary = path.join(dir, 'verify-tree');
  const check = () => {
    directory(parent);
    directory(dir);
    const raw = read(path.join(dir, 'inventory.json'));
    const descriptor = inventory.parse(parse(raw));
    verifier.parse(descriptor.verifier);
    if (!raw.equals(compact(descriptor)) || !isDeepStrictEqual(descriptor.entry, entries[0]) ||
        descriptor.readerArtifact === descriptor.entry.artifact ||
        sha(read(binary, 1024 ** 2)) !== descriptor.verifier.sha256)
      throw Error('Unconfirmed Linux distribution');
    return descriptor;
  };
  const descriptor = check();
  const archive = await catalogArchive(descriptor, home);
  if (!isDeepStrictEqual(check(), descriptor)) throw Error('Linux distribution changed during review');
  return { archive, descriptor, binary };
}

async function checkedInputs(dir: string, b: z.infer<typeof bindingSchema>, home: string, source?: string, previous = false) {
  const descriptor = verifyInputs(dir, b, previous);
  const archive = await catalogArchive(descriptor, home, source);
  directory(dir);
  // Recheck the small files after the asynchronous archive reads.
  verifyInputs(dir, b, previous);
  return { dir, descriptor, binary: path.join(dir, 'verify-tree'), archive };
}

// Recheck only the pinned predecessor. Its own earlier reference remains
// covered by its manifest, without recursively following historical inboxes.
async function previousReceiver(home: string, current: z.infer<typeof bindingSchema>, descriptor: z.infer<typeof inventory>) {
  const pin = current.previous;
  if (!pin) return undefined;
  const dir = path.join(root(home), pin.inboxId);
  directory(dir);
  const file = path.join(dir, 'manifest.json');
  const bytes = read(file);
  if (sha(bytes) !== pin.manifest) throw Error('Previous receiver binding changed');
  const b = binding(bytes);
  if (b.inboxId !== pin.inboxId || b.nodeId !== current.nodeId || b.sshFingerprint !== current.sshFingerprint ||
      b.endpointSha256 !== current.endpointSha256 || pin.artifact === descriptor.entry.artifact ||
      b.previous?.artifact === descriptor.entry.artifact)
    throw Error('Expected a distinct previous receiver for the same registration');
  const previous = await checkedInputs(dir, b, home, undefined, !b.previous);
  if (previous.descriptor.entry.artifact !== pin.artifact || previous.descriptor.entry.commit === descriptor.entry.commit ||
      !bytes.equals(read(file))) throw Error('Previous receiver differs from its approved identity');
  return { ...pin, dir, b, descriptor: previous.descriptor };
}

// Only the local CLI can name files. Publish the binding last, once all
// independently reviewed bytes have been verified under this fresh UUID.
export async function importReceiver(bindingFile: string, options: {
  inventoryDirectory: string; qualification: string; operatorDirectory: string;
}, home = OMNITRON_HOME) {
  const bytes = read(bindingFile);
  const b = binding(bytes);
  const { inventoryDirectory, operatorDirectory } = options;
  directory(inventoryDirectory);
  directory(operatorDirectory);
  directory(path.dirname(options.qualification));
  const parent = physical(home);
  if (!parent.isDirectory() || (parent.mode & 0o022n)) throw Error('Untrusted controller home');
  const catalog = root(home);
  if (!fs.existsSync(catalog)) fs.mkdirSync(catalog, { mode: 0o700 });
  directory(catalog);
  const dir = path.join(catalog, b.inboxId);
  fs.mkdirSync(dir, { mode: 0o700 });
  try {
    for (const name of ['receiver.json', 'verify-tree'])
      recordDelivery(dir, name, read(path.join(inventoryDirectory, name), name === 'verify-tree' ? 1024 ** 2 : 16_384));
    for (const name of ['operator.json', 'NATIVE.json', 'system-transition-proof.json'])
      recordDelivery(dir, name, read(path.join(operatorDirectory, name), 16_384, name !== 'operator.json'));
    recordDelivery(dir, 'receiver-proof.json', read(options.qualification, 16_384, true));
    const { descriptor } = await checkedInputs(dir, b, home, operatorDirectory);
    const previous = await previousReceiver(home, b, descriptor);
    recordDelivery(dir, 'manifest.json', bytes);
    return { inboxId: b.inboxId, manifest: sha(bytes), receiverArtifact: descriptor.entry.artifact,
      ...(previous && { previousArtifact: previous.artifact }), activationAuthorized: false as const };
  } catch (error) {
    if (!fs.existsSync(path.join(dir, 'manifest.json'))) fs.rmSync(dir, { recursive: true });
    throw error;
  }
}

export async function loadReceiver(request: ReceiverRequest, home = OMNITRON_HOME) {
  const q = receiverRequest.parse(request);
  directory(root(home));
  const dir = path.join(root(home), q.inboxId);
  directory(dir);
  const bytes = read(path.join(dir, 'manifest.json'));
  if (sha(bytes) !== q.manifest) throw Error('Receiver binding changed');
  const b = binding(bytes);
  if (b.inboxId !== q.inboxId) throw Error('Receiver binding belongs to a different inbox');
  // A lost response for the original version can still be inspected. An
  // unattempted import, a new review or an installation cannot use that pin.
  const historical = q.operation === 'inspect' && !b.previous &&
    read(path.join(dir, 'attempt.json'), 4096).equals(compact({ ...q, operation: 'install' }));
  const input = await checkedInputs(dir, b, home, undefined, historical);
  const previous = await previousReceiver(home, b, input.descriptor);
  if (!bytes.equals(read(path.join(dir, 'manifest.json')))) throw Error('Receiver binding changed during review');
  if (q.operation !== 'inspect' && fs.lstatSync(path.join(dir, 'attempt.json'), { throwIfNoEntry: false }))
    throw Error('Receiver installation already attempted. Use inspect with the original ID. Do not repeat install.');
  return { q, b, ...input, ...(previous && { previous }) };
}
