import fs from 'node:fs/promises';
import { createWriteStream } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { isDeepStrictEqual } from 'node:util';
import { list } from 'tar';
import { readOwnedServiceBytes, serviceReadFlags } from '../commands/service-record.js';
import { OMNITRON_HOME } from '../config/defaults.js';
import { sha256File, writePortableArchive } from '../release/portable-archive.js';
import { parseBuildStamp, readBuildStamp } from '../shared/build-stamp.js';
import type { KernelCatalogEntry } from '../shared/dto/kernel-catalog.js';
import { readRuntimeManifest, runtimeArtifactDigest, runtimeDigestRecord } from '../shared/runtime-artifact.js';

type Variant = Pick<KernelCatalogEntry, 'platform' | 'arch' | 'nodeVersion'>;
const sha256 = /^[0-9a-f]{64}$/;
const slot = /^[a-f0-9]{40}-linux-[a-z0-9]{1,16}-v\d+\.\d+\.\d+$/;
const catalogDir = (home: string) => path.join(home, 'kernel-catalog');
export const MAX_KERNEL_ARCHIVE_BYTES = 2 * 1024 ** 3;

function variantKey(commit: string, variant: Variant) {
  const key = [commit, variant.platform, variant.arch, variant.nodeVersion].join('-');
  if (!slot.test(key)) throw Error('A managed catalog build requires a full source commit and an exact Linux architecture and Node version');
  return key;
}

async function privateEntry(filename: string, directory: boolean) {
  const stat = await fs.lstat(filename);
  if ((directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1) ||
      stat.uid !== process.getuid?.() || (stat.mode & 0o077) || await fs.realpath(filename) !== filename) {
    throw Error('Unsafe kernel catalog entry: ' + path.basename(filename));
  }
  return stat;
}

async function readEntry(root: string, key: string) {
  if (!slot.test(key)) throw Error('Invalid kernel catalog key');
  const dir = path.join(root, key);
  await privateEntry(dir, true);
  const receipt = path.join(dir, 'build.json');
  if ((await privateEntry(receipt, false)).size > 4096) throw Error('Oversized kernel catalog receipt');
  const entry: KernelCatalogEntry = JSON.parse(await fs.readFile(receipt, 'utf8'));
  if (variantKey(entry.commit, entry) !== key || !sha256.test(entry.artifact) || !sha256.test(entry.archive) ||
      !Number.isSafeInteger(entry.bytes) || entry.bytes <= 0 || entry.bytes > MAX_KERNEL_ARCHIVE_BYTES) throw Error('Invalid kernel catalog receipt');
  const archive = path.join(dir, 'runtime.tgz');
  if ((await privateEntry(archive, false)).size !== entry.bytes) throw Error('Kernel archive size differs from its receipt');
  return { entry, archive };
}

/** Reads only published receipts. Unfinished imports stay private to their publisher. */
export async function listKernelBuilds(home = OMNITRON_HOME): Promise<KernelCatalogEntry[]> {
  const root = catalogDir(home);
  try { await privateEntry(root, true); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const keys = (await fs.readdir(root)).filter(key => !key.startsWith('.import-')).sort();
  if (keys.length > 1024) throw Error('Kernel catalog exceeds 1024 builds. Archive superseded builds before continuing.');
  const builds: KernelCatalogEntry[] = [];
  for (const key of keys) builds.push((await readEntry(root, key)).entry);
  return builds;
}

/** The daemon can distribute published variants, but no RPC imports a controller path. */
export async function resolveKernelBuild(commit: string, variant: Variant, home = OMNITRON_HOME) {
  const key = variantKey(commit, variant);
  try {
    const root = catalogDir(home);
    await privateEntry(root, true);
    const found = await readEntry(root, key);
    if (await sha256File(found.archive) !== found.entry.archive) throw Error('Published kernel archive failed SHA-256 verification');
    return found;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw Error('Missing controller build for ' + key, { cause: error });
    throw error;
  }
}

async function sync(filename: string) {
  const handle = await fs.open(filename, 'r');
  try { await handle.sync(); } finally { await handle.close(); }
}

type Build = Omit<KernelCatalogEntry, 'archive' | 'bytes'>;
type Source = { directory: string; packages: number } |
  { archive: string; expected: KernelCatalogEntry; assertUnchanged: () => void };

function metadata(bytes: Uint8Array) {
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  const value: unknown = JSON.parse(text);
  if (![JSON.stringify(value), JSON.stringify(value) + '\n', JSON.stringify(value, null, 2) + '\n'].includes(text))
    throw Error('Ambiguous packed runtime metadata');
  return value;
}

// Both packers use the protocol-1 depth-first traversal. Verify the exact
// archive without extracting it, loading a module, or invoking its Node.
async function verifyPackedBuild(archive: string, build: Build, source: Source) {
  const digest = createHash('sha256');
  const members = new Map<string, string>(), aliases = new Set<string>(), links = new Map<string, string>();
  let manifest: unknown, stamped = false, bytes = 0, packages = 0, node = false;
  await list({ file: archive, strict: true, async onEntry(entry) {
    const name = entry.type === 'Directory' ? entry.path.replace(/\/$/, '') : entry.path;
    const key = name.normalize('NFC').toLowerCase(), parent = path.posix.dirname(name);
    const mode = entry.mode ?? 0;
    if (members.size >= 200_000 || name.length > 4096 || /[\\:\0]/.test(name) ||
        name.split('/').some(part => !part || part === '.' || part === '..') || aliases.has(key) ||
        (parent !== '.' && members.get(parent) !== 'Directory') ||
        !Number.isSafeInteger(entry.size) || entry.size < 0 || entry.size > 268_435_456 ||
        (bytes += entry.size) > MAX_KERNEL_ARCHIVE_BYTES || (entry.type !== 'File' && entry.size !== 0) ||
        (entry.type !== 'SymbolicLink' && mode & 0o7022))
      throw Error('Invalid packed runtime member: ' + name);
    members.set(name, entry.type);
    aliases.add(key);
    if (parent === 'packages') {
      if (entry.type !== 'Directory' || !/^packages\/(0|[1-9]\d*)$/.test(name))
        throw Error('Invalid packed runtime package');
      packages++;
    }
    if (entry.type === 'File') {
      if (name === 'RUNTIME.json' || name === 'packages/0/dist/BUILD.json') {
        if (entry.size > 16_384 || (mode & 0o111)) throw Error('Invalid packed runtime metadata');
        const raw = await entry.bytes();
        if (name === 'RUNTIME.json') { manifest = metadata(raw); return; }
        const stamp = parseBuildStamp(metadata(raw));
        stamped = !!stamp && !stamp.dirty && stamp.commit === build.commit;
        digest.update(runtimeDigestRecord(name, { mode })).update(raw);
      } else {
        if (name === 'node') node = !!(mode & 0o100) && entry.size > 0;
        digest.update(runtimeDigestRecord(name, { mode }));
        for await (const chunk of entry.body) digest.update(chunk);
      }
      digest.update('\0');
    } else if (entry.type === 'SymbolicLink') {
      const link = entry.linkpath ?? '';
      // A parent step after a named component could traverse a symlink.
      const parts = link.split('/').filter(part => part && part !== '.');
      const first = parts.findIndex(part => part !== '..');
      if (!link || link.length > 4096 || path.posix.isAbsolute(link) || /[\\:\0]/.test(link) ||
          (first >= 0 && parts.includes('..', first)))
        throw Error('Invalid packed runtime link');
      links.set(name, path.posix.join(parent, link).replace(/\/$/, ''));
      digest.update(runtimeDigestRecord(name, { link }));
    } else if (entry.type !== 'Directory') throw Error('Unsupported packed runtime member');
  } });
  for (let target of links.values()) {
    for (let count = 0; links.has(target) && count < 40; count++) target = links.get(target)!;
    if (!members.has(target) || links.has(target)) throw Error('Unresolved packed runtime link');
  }
  for (let i = 0; i < packages; i++)
    if (!members.has('packages/' + i)) throw Error('Missing packed runtime package');
  if (!stamped) throw Error('Unexpected packed runtime build stamp');
  const { artifact, platform, arch, nodeVersion } = build;
  if (!packages || ('directory' in source ? packages !== source.packages :
      !node || members.get('packages/0/dist/cli/omnitron.js') !== 'File') ||
      digest.digest('hex') !== artifact || !isDeepStrictEqual(manifest,
        { protocol: 1, sha256: artifact, platform, arch, nodeVersion, packages }))
    throw Error('Packed runtime differs from the sealed build');
}

/** Called locally by the daemon account or its release pipeline, including for foreign CPU/Node targets. */
export async function importKernelBuild(directory: string, home = OMNITRON_HOME): Promise<KernelCatalogEntry> {
  const manifest = await readRuntimeManifest(directory);
  const stamp = readBuildStamp(path.join(directory, 'packages/0/dist'));
  if (!stamp || stamp.dirty) throw Error('The candidate must carry a clean Omnitron build stamp');
  if (await runtimeArtifactDigest(directory) !== manifest.sha256) throw Error('The candidate changed after it was sealed');
  return publishBuild({ commit: stamp.commit, platform: manifest.platform, arch: manifest.arch,
    nodeVersion: manifest.nodeVersion, artifact: manifest.sha256 }, { directory, packages: manifest.packages }, home);
}

/** Import a pre-reviewed native archive without changing even its gzip header. */
export async function importKernelArchive(archive: string, expected: KernelCatalogEntry, assertUnchanged: () => void, home: string) {
  const { commit, platform, arch, nodeVersion, artifact } = expected;
  if (!sha256.test(artifact) || !sha256.test(expected.archive) || !Number.isSafeInteger(expected.bytes) ||
      expected.bytes < 1 || expected.bytes > MAX_KERNEL_ARCHIVE_BYTES) throw Error('Invalid native archive receipt');
  const entry = await publishBuild({ commit, platform, arch, nodeVersion, artifact }, { archive, expected, assertUnchanged }, home);
  return { entry, catalogEntry: path.join(catalogDir(home), variantKey(commit, entry), 'build.json') };
}

async function copyNativeArchive(source: string, archive: string, bytes: number) {
  const input = await fs.open(source, serviceReadFlags);
  try {
    const before = await input.stat({ bigint: true });
    if (!before.isFile() || before.uid !== BigInt(process.getuid!()) || before.nlink !== 1n ||
        (before.mode & 0o7733n) !== 0o600n || before.size !== BigInt(bytes) || await fs.realpath(source) !== source)
      throw Error('Invalid native archive owner, type, size or mode');
    await pipeline(input.createReadStream({ autoClose: false, end: bytes - 1 }),
      createWriteStream(archive, { flags: 'wx', mode: 0o600 }));
    const after = await fs.lstat(source, { bigint: true });
    if (before.ino !== after.ino || before.dev !== after.dev || before.ctimeNs !== after.ctimeNs)
      throw Error('Native archive changed during import');
  } finally { await input.close(); }
}

// An existing slot must satisfy the receiver's private input contract too.
// A parsed JSON object alone cannot attest the exact LF-terminated bytes.
async function checkNativeSlot(directory: string, expected: KernelCatalogEntry) {
  const receipt = path.join(directory, 'build.json');
  if (((await privateEntry(directory, true)).mode & 0o7777) !== 0o700 ||
      !isDeepStrictEqual((await fs.readdir(directory)).sort(), ['build.json', 'runtime.tgz']) ||
      ((await privateEntry(receipt, false)).mode & 0o7777) !== 0o600 ||
      ((await privateEntry(path.join(directory, 'runtime.tgz'), false)).mode & 0o7777) !== 0o600 ||
      !readOwnedServiceBytes(receipt, process.getuid!(), 4096, true).equals(Buffer.from(JSON.stringify(expected) + '\n')))
    throw Error('Unexpected native catalog inventory or receipt');
}

async function publishBuild(build: Build, source: Source, home: string): Promise<KernelCatalogEntry> {
  const key = variantKey(build.commit, build);
  const root = catalogDir(home);
  await fs.mkdir(root, { recursive: true, mode: 0o700 });
  await privateEntry(root, true);
  const final = path.join(root, key);
  const existing = async () => {
    const found = await resolveKernelBuild(build.commit, build, home);
    if (found.entry.artifact !== build.artifact || ('expected' in source && !isDeepStrictEqual(found.entry, source.expected)))
      throw Error('Another artifact already occupies this immutable build variant');
    if ('expected' in source) await checkNativeSlot(final, source.expected);
    return found.entry;
  };
  const occupied = await fs.lstat(final).catch(error => { if (error.code !== 'ENOENT') throw error; return null; });
  // A matching published slot does not vouch for the supplied native inputs.
  if (occupied && 'directory' in source) return existing();
  const temporary = await fs.mkdtemp(path.join(root, '.import-'));
  try {
    const archive = path.join(temporary, 'runtime.tgz');
    if ('directory' in source) {
      await writePortableArchive(source.directory, archive, { preserveExecutableBits: true });
      await fs.chmod(archive, 0o600);
    } else await copyNativeArchive(source.archive, archive, source.expected.bytes);
    const bytes = (await privateEntry(archive, false)).size;
    if (bytes <= 0 || bytes > MAX_KERNEL_ARCHIVE_BYTES) throw Error('Kernel archive exceeds the 2 GiB distribution limit');
    const before = await fs.lstat(archive, { bigint: true });
    const entry: KernelCatalogEntry = { ...build, archive: await sha256File(archive), bytes };
    if ('expected' in source && !isDeepStrictEqual(entry, source.expected))
      throw Error('Native archive differs from its reviewed SHA-256 or size');
    await verifyPackedBuild(archive, build, source);
    const receipt = path.join(temporary, 'build.json');
    await fs.writeFile(receipt, JSON.stringify(entry) + '\n', { flag: 'wx', mode: 0o600 });
    await sync(archive); await sync(receipt); await sync(temporary);
    if ('expected' in source) await checkNativeSlot(temporary, source.expected);
    const after = await fs.lstat(archive, { bigint: true });
    if (before.ino !== after.ino || before.dev !== after.dev || before.ctimeNs !== after.ctimeNs)
      throw Error('Staged kernel archive changed during verification');
    if ('expected' in source) source.assertUnchanged();
    if (occupied) return await existing();
    try { await fs.rename(temporary, final); }
    catch (error) {
      if (!['ENOTEMPTY', 'EEXIST'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
      return existing();
    }
    await sync(root);
    return entry;
  } finally { await fs.rm(temporary, { recursive: true, force: true }); }
}
