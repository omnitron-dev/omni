/**
 * A release as a deployment takes it: read, and checked, before anything
 * moves.
 *
 * The manifest says what the release is; the files beside it are what would
 * be shipped. They are compared here, by size and sha256, on the master —
 * the node compares them again when they arrive (`release/delivered.ts`), and
 * the two checks answer different questions: this one, whether the release on
 * this disk is still the one that was built; that one, whether the transfer
 * delivered it.
 */

import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

import { OMNITRON_HOME } from '../config/defaults.js';
import { isReleaseId } from '../shared/release-reading.js';
import { parseStrict } from '../../data/operations/recovery-observations.js';
import type { ReleaseManifest } from './manifest.js';
import { MAX_RELEASE_MANIFEST_BYTES, isReadableReleaseManifest, validateReleaseOrigins } from './origin.js';
import { assertReleaseRepositoryIdentities } from './repository-identity.js';

const exec = promisify(execFile);

/** An atomic rename detaches only the payloads. The original release
 * directory remains available to the gateway and preparation log reader. */
export const retiredArtifacts = '.retired-artifacts';
export const archivesDetached = (directory: string) =>
  !!fs.lstatSync(path.join(directory, retiredArtifacts), { throwIfNoEntry: false });

export interface LoadedRelease {
  readonly id: string;
  readonly root: string;
  readonly manifest: ReleaseManifest;
  /** Digest of the exact manifest bytes admitted with these artifacts. */
  readonly manifestSha256: string;
  /** Each artifact's tarball on this machine, checked against the manifest. */
  readonly files: ReadonlyArray<{ app: string; version: string; path: string; sha256: string; bytes: number; inputs: string }>;
  /** The static bundle's directory, when the release carries one. */
  readonly staticsDir: string | null;
}

export function releasesRoot(): string {
  const configured = process.env['OMNITRON_RELEASES_DIR'];
  if (configured === undefined) return path.join(OMNITRON_HOME, 'releases');
  if (!path.isAbsolute(configured) || configured.includes('\0'))
    throw new Error('OMNITRON_RELEASES_DIR must be an absolute directory');
  // An external volume must already exist. Never create its missing mount
  // path on the system disk or silently substitute the default store.
  if (!fs.statSync(configured).isDirectory())
    throw new Error('OMNITRON_RELEASES_DIR must name an existing directory');
  return fs.realpathSync(configured);
}

const archiveWindow = 4;
const readFlags = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;

interface PinnedFile {
  file: string;
  physical: string;
  before: fs.BigIntStats;
}

function unchanged(pin: PinnedFile, current: fs.BigIntStats): void {
  const { before } = pin;
  if (!current.isFile() || current.dev !== before.dev || current.ino !== before.ino || current.size !== before.size ||
      current.mtimeNs !== before.mtimeNs || current.ctimeNs !== before.ctimeNs || current.nlink !== before.nlink)
    throw Error(`Release file changed during verification: ${pin.file}`);
}

function recheck(pin: PinnedFile): void {
  if (fs.realpathSync.native(pin.file) !== pin.physical)
    throw Error(`Release path changed during verification: ${pin.file}`);
  unchanged(pin, fs.lstatSync(pin.file, { bigint: true }));
}

function readManifest(pin: PinnedFile): Buffer {
  if (pin.before.size > BigInt(MAX_RELEASE_MANIFEST_BYTES)) throw Error('Release manifest exceeds 8 MiB');
  const fd = fs.openSync(pin.file, readFlags);
  try {
    unchanged(pin, fs.fstatSync(fd, { bigint: true }));
    const bytes = Buffer.allocUnsafe(Number(pin.before.size));
    for (let offset = 0; offset < bytes.length;) {
      const read = fs.readSync(fd, bytes, offset, bytes.length - offset, null);
      if (!read) throw Error('Release manifest changed during verification');
      offset += read;
    }
    unchanged(pin, fs.fstatSync(fd, { bigint: true }));
    return bytes;
  } finally { fs.closeSync(fd); }
}

async function sha256Of(pin: PinnedFile): Promise<string> {
  const handle = await fs.promises.open(pin.file, readFlags);
  try {
    unchanged(pin, await handle.stat({ bigint: true }));
    const hash = crypto.createHash('sha256');
    // Stream only the declared bytes. A growing file cannot prolong a scan.
    let remaining = Number(pin.before.size);
    const buffer = Buffer.allocUnsafe(Math.min(512 * 1024, remaining));
    while (remaining > 0) {
      const { bytesRead } = await handle.read(buffer, 0, Math.min(remaining, buffer.length), null);
      if (!bytesRead) throw Error(`Release file changed during verification: ${pin.file}`);
      hash.update(buffer.subarray(0, bytesRead));
      remaining -= bytesRead;
    }
    unchanged(pin, await handle.stat({ bigint: true }));
    return hash.digest('hex');
  } finally { await handle.close(); }
}

// The qualified-pair Xec reader also consumes this export.
export { isReleaseId };

export function assertReleaseId(id: string): void {
  if (!isReleaseId(id)) throw new Error(`'${id}' is not a release id`);
}

export class MissingReleaseError extends Error {}
/** A regular archive differs from its manifest. Never used for an unreadable
 * manifest, a changed path, an I/O error, or a failed ownership check. */
export class ReleasePayloadMismatch extends Error {}

export async function loadRelease(id: string, root: string = releasesRoot()): Promise<LoadedRelease> {
  assertReleaseId(id);
  const dir = path.join(root, id);
  if (archivesDetached(dir)) throw Error('The release archives have been retired');
  const manifestPath = path.join(dir, 'manifest.json');
  if (!fs.existsSync(manifestPath)) {
    const Failure = fs.lstatSync(dir, { throwIfNoEntry: false }) ? Error : MissingReleaseError;
    throw new Failure(`No release '${id}' on this machine — ${manifestPath} does not exist. \`ls ${root}\` lists what was built.`);
  }
  const physicalDir = path.join(fs.realpathSync.native(root), id);
  const header = { file: manifestPath, physical: path.join(physicalDir, 'manifest.json'),
    before: fs.lstatSync(manifestPath, { bigint: true }) };
  if (fs.realpathSync.native(manifestPath) !== header.physical || !header.before.isFile())
    throw Error('Release manifest must be a physical file in its store');
  const manifestBytes = readManifest(header);
  let manifest: unknown;
  try { manifest = parseStrict(manifestBytes); }
  catch { throw Error('Release manifest is not valid JSON'); }
  assertReleaseRepositoryIdentities(manifest);
  if (!isReadableReleaseManifest(manifest)) throw Error('Invalid or duplicate release artifact or manifest fields');
  const manifestSha256 = crypto.createHash('sha256').update(manifestBytes).digest('hex');
  if (manifest.id !== id) throw new Error(`${manifestPath} names release '${manifest.id}', not '${id}'`);
  validateReleaseOrigins(manifest);

  const files: Array<LoadedRelease['files'][number]> = [];
  const seen = new Set<string>();
  if (!Array.isArray(manifest.artifacts) || manifest.artifacts.length > 256) throw Error('Invalid release artifact inventory');
  // Pin every path before yielding, including later windows. Defer a metadata
  // error until earlier hashes finish so diagnostics stay in manifest order.
  const pins: PinnedFile[] = [];
  const prepare = (a: ReleaseManifest['artifacts'][number]) => {
    if (!a ||
      typeof a.version !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._+-]*$/.test(a.version) || a.version.includes('..') ||
      seen.has(a.app) || !Number.isSafeInteger(a.bytes) || a.bytes <= 0 || !/^[a-f0-9]{64}$/.test(a.sha256))
      throw Error('Invalid or duplicate release artifact');
    seen.add(a.app);
    const file = path.join(dir, 'artifacts', `${a.app}-${a.version}.tar.gz`);
    const before = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
    if (!before) throw new Error(`Release ${id} names ${a.app}@${a.version}, and ${file} is not there`);
    // Size first: it tells a truncated copy from a different file, which a
    // checksum mismatch alone does not.
    const physical = path.join(physicalDir, 'artifacts', path.basename(file));
    if (!before.isFile() || fs.realpathSync.native(file) !== physical)
      throw Error('Release artifact must be a physical file in its store');
    if (before.size !== BigInt(a.bytes)) {
      throw new ReleasePayloadMismatch(`Release ${id}: ${a.app}'s tarball is ${before.size} bytes, and the manifest recorded ${a.bytes}`);
    }
    pins.push({ file, physical, before });
  };
  let failure: { reason: unknown } | undefined;
  try { for (const artifact of manifest.artifacts) prepare(artifact); }
  catch (reason) { failure = { reason }; }
  for (let start = 0; start < pins.length; start += archiveWindow) {
    const results = await Promise.allSettled(pins.slice(start, start + archiveWindow).map(sha256Of));
    for (const [index, result] of results.entries()) {
      if (result.status === 'rejected') throw result.reason;
      const a = manifest.artifacts[start + index]!;
      const pin = pins[start + index]!;
      const sum = result.value;
      if (sum !== a.sha256)
        throw new ReleasePayloadMismatch(`Release ${id}: ${a.app}'s tarball hashes to ${sum.slice(0, 12)}…, and the manifest recorded ${a.sha256.slice(0, 12)}…`);
      files.push({ app: a.app, version: a.version, path: pin.file, sha256: sum, bytes: a.bytes, inputs: a.inputs ?? sum });
    }
  }
  if (failure) throw failure.reason;

  const staticsDir = manifest.statics ? path.join(dir, 'statics') : null;
  if (staticsDir && !fs.existsSync(staticsDir)) {
    throw new Error(`Release ${id} records a static bundle for ${manifest.statics!.stack}, and ${staticsDir} is not there`);
  }
  // Earlier windows must still name the same files when the last one closes.
  recheck(header);
  for (const pin of pins) recheck(pin);
  return { id, root: dir, manifest, manifestSha256, files, staticsDir };
}

/**
 * Is this directory's tracked content exactly `commit`, with nothing
 * untracked beside it? Ignored files — machine-local state such as a
 * generated dev secret — are not the commit's business and are not counted.
 */
export async function treeEqualsCommit(
  dir: string,
  commit: string,
  /** Only these paths (relative to `dir`); the whole tree when absent. */
  paths?: readonly string[],
  /** A source review must use the same restricted Git environment for every read. */
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ equal: true } | { equal: false; files: string[] }> {
  if (paths && paths.length === 0) return { equal: true };
  const repository = (await exec('git', ['rev-parse', '--show-toplevel'], { cwd: dir, env })).stdout.trimEnd();
  const selected = paths?.map(file => {
    const relative = path.relative(repository, path.resolve(dir, file));
    if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative))
      throw new Error('A compared deployment input is outside the source repository');
    return relative || '.';
  });
  const run = async (args: string[]) =>
    (await exec('git', ['--literal-pathspecs', ...args], { cwd: repository, env, maxBuffer: 16 * 1024 * 1024 })).stdout.split('\0').filter(Boolean);
  const scope = selected ? ['--', ...selected] : ['--'];
  const [changed, untracked] = await Promise.all([
    run(['diff', '--no-ext-diff', '--no-textconv', '--name-only', '-z', commit, ...scope]),
    run(['ls-files', '--others', '--exclude-standard', '-z', ...scope]),
  ]);
  const files = [...changed, ...untracked.map((f) => `${f} (untracked)`)];
  return files.length === 0 ? { equal: true } : { equal: false, files };
}
