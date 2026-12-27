/** Read verified artifact files without installing or evaluating an application. */
import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { parseStrict } from '../../data/operations/recovery-observations.js';
import { CLOSURE_FILE } from './application-closure.js';
import { physicalArtifactDirectory } from './artifact-volumes.js';
import { assertFrozenDirectory, assertFrozenLaunch, extractFrozenArchive, verifyFrozenApplication, verifyFrozenPayload } from './frozen-installation.js';
import { loadRelease } from './load.js';
import { verifyMigrationGraph } from './migration-graph.js';
import { physicalMigrationReader } from './migration-graph-files.js';
import type { ReleaseArtifact, ReleaseArtifactReference, ReleaseManifest } from './manifest.js';
import { artifactReleaseContext, assertImportableArtifact } from './origin.js';
import { archiveEntries, sha256File } from './portable-archive.js';
import { releaseNodeOptions, type TargetRuntime } from './target-runtime.js';

export interface InspectedReleaseFile {
  /** Package-relative physical regular member; never a temporary filesystem path. */
  readonly path: string;
  readonly sha256: string;
  readonly bytes: number;
  /** Exact bytes, not an import, evaluation or interpretation of declarations. */
  readonly contents?: Buffer;
}

export interface ReleaseArtifactInspection {
  readonly manifest: ReleaseManifest;
  readonly manifestSha256: string;
  /** Consumer name and artifact metadata as recorded in the selected manifest. */
  readonly artifact: ReleaseArtifact;
  readonly producer: {
    readonly manifest: ReleaseManifest;
    readonly manifestSha256: string;
    readonly app: string;
    readonly chain: readonly ReleaseArtifactReference[];
  };
  readonly closure: {
    readonly sha256: string;
    readonly payloadSha256: string;
    /** The producer's declared target, checked against its closure, not this host. */
    readonly target: TargetRuntime;
    readonly nodeOptions: string;
  };
  /** Launch (when present) first, then requested files in request order, each member once. */
  readonly files: readonly InspectedReleaseFile[];
  /** Offline file inventory only. No paths, mount, publication or serving evidence. */
  readonly subtree?: { readonly sha256: string; readonly files: number; readonly bytes: number };
  /** Source stamp and comparison digest for this exact verified tree. */
  readonly sourceStamp?: { readonly sourceCommit: string; readonly sha256: string; readonly outputsSha256: string };
}

export interface InspectReleaseFileRequest {
  readonly path: string;
  /** Explicit opt-in: at most 4 MiB/file and 16 MiB total. Default is streaming hash/size only. */
  readonly includeContents?: boolean;
}

export interface InspectReleaseArtifactOptions {
  readonly releasesRoot?: string;
  /** At most 64 distinct regular members of any type, in addition to the launch entry. */
  readonly files?: readonly InspectReleaseFileRequest[];
  /** Physical package-relative directory with independently trusted consumer manifest and archive pins. */
  readonly subtree?: { readonly directory: string; readonly manifestSha256: string; readonly artifactSha256: string };
  readonly sourceStamp?: { readonly path: string; readonly manifestSha256: string; readonly artifactSha256: string };
}

const MAX_FILE_BYTES = 4 * 1024 * 1024;
const MAX_TOTAL_BYTES = 16 * 1024 * 1024;
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

function recordedTarget(value: TargetRuntime | undefined): TargetRuntime {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      !['platform', 'arch', 'node', 'abi'].every(key => {
        const text = value[key as keyof TargetRuntime];
        return typeof text === 'string' && text.length > 0 && text.length <= 256;
      }) || typeof value.executableSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(value.executableSha256) ||
      (value.libc !== null && (typeof value.libc !== 'string' || !value.libc || value.libc.length > 256)))
    throw Error('Artifact inspection requires a complete recorded execution target');
  return { platform: value.platform, arch: value.arch, node: value.node, abi: value.abi,
    executableSha256: value.executableSha256, libc: value.libc };
}

/** Private extracted input only. Bound actual reads as well as the initial stat. */
async function readPhysical(file: string, limit: number): Promise<Buffer> {
  const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await handle.stat({ bigint: true });
    if (!before.isFile() || before.size > BigInt(limit)) throw Error('Inspected release file exceeds its byte limit or is not physical');
    const bytes = Buffer.alloc(Number(before.size) + 1);
    let length = 0;
    while (length < bytes.length) {
      const read = await handle.read(bytes, length, bytes.length - length, null);
      if (!read.bytesRead) break;
      length += read.bytesRead;
    }
    const after = await handle.stat({ bigint: true });
    if (BigInt(length) !== before.size || before.size !== after.size || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs)
      throw Error('Inspected release file changed while reading');
    return bytes.subarray(0, length);
  } finally { await handle.close(); }
}

/** Selection does not follow in-tree aliases, even though dependencies may use them. */
async function physicalMember(root: string, relative: string): Promise<string> {
  if (!relative || relative.length > 4096 || /[\\:\0]/.test(relative) ||
      relative.split('/').some(part => !part || part === '.' || part === '..'))
    throw Error('Expected a package-relative physical release file: ' + relative);
  const file = path.join(root, relative);
  if (file !== await fs.realpath(file) || !(await fs.lstat(file)).isFile())
    throw Error('Requested release member must be a physical regular file: ' + relative);
  return file;
}

async function inspectPhysical(file: string, includeContents: boolean, limit: number): Promise<Omit<InspectedReleaseFile, 'path'>> {
  if (includeContents) {
    const contents = await readPhysical(file, limit);
    return { sha256: hash(contents), bytes: contents.length, contents };
  }
  const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await handle.stat({ bigint: true });
    if (!before.isFile()) throw Error('Requested release member is not a physical regular file');
    const digest = createHash('sha256');
    let bytes = 0;
    for await (const chunk of handle.createReadStream({ autoClose: false })) {
      bytes += chunk.length;
      if (BigInt(bytes) > before.size) throw Error('Inspected release file changed while reading');
      digest.update(chunk);
    }
    const after = await handle.stat({ bigint: true });
    if (BigInt(bytes) !== before.size || before.size !== after.size || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs)
      throw Error('Inspected release file changed while reading');
    return { sha256: digest.digest('hex'), bytes };
  } finally { await handle.close(); }
}

/** Mask exactly one literal top-level JSON field. Preserve whitespace, ordering and all other bytes. */
function stampedHash(raw: Buffer, key: 'sourceCommit' | 'payloadSha256', expected: string) {
  const value = parseStrict(raw) as Record<string, unknown> | null;
  const original = raw.toString('utf8');
  const pattern = new RegExp('"' + key + '"\\s*:\\s*"' + expected + '"', 'g');
  if (value?.[key] !== expected || original.match(pattern)?.length !== 1 ||
      original.split(expected).length !== 2 || !Buffer.from(original).equals(raw))
    throw Error('Expected a single literal producer stamp in the verified payload');
  const masked = original.replace(expected, '-');
  if ((parseStrict(masked) as Record<string, unknown>)?.[key] !== '-') throw Error('Ambiguous producer stamp');
  return hash(Buffer.from(masked));
}

async function inspectStamp(payload: string, name: string, commit: string, closure: Buffer, payloadSha256: string) {
  if (!/^[a-f0-9]{40}$/.test(commit) || !/^(?:[\w.-]+\/)*asset\.json$/.test(name) ||
      name.split('/').includes('node_modules')) throw Error('Expected a physical asset.json and full producer commit');
  const stamp = await readPhysical(await physicalMember(payload, name), 65536);
  const metadata = stampedHash(stamp, 'sourceCommit', commit);
  const outputsSha256 = await compareOutputs(payload, closure, payloadSha256, new Map([[name, metadata]]));
  return { sourceCommit: commit, sha256: hash(stamp), outputsSha256 };
}

/** Compare every extracted member, masking only explicitly verified regular
 * files and the resulting payload digest in the independently checked seal. */
async function compareOutputs(payload: string, closure: Buffer, payloadSha256: string, replacements: Map<string, string>) {
  replacements.set(CLOSURE_FILE, stampedHash(closure, 'payloadSha256', payloadSha256));
  const outputs = createHash('sha256');
  // Keep modes, empty directories, links, dependencies and non-launch members.
  // Never rewrite a file or change the normal frozen payload verifier.
  for await (const entry of archiveEntries(payload)) {
    const relative = entry.relative.split(path.sep).join('/');
    const mode = (await fs.lstat(entry.file)).mode;
    let evidence: string;
    if (entry.link) evidence = await fs.readlink(entry.file);
    else if (entry.directory) evidence = '';
    else if (replacements.has(relative)) {
      evidence = replacements.get(relative)!;
      replacements.delete(relative);
    }
    else evidence = await sha256File(entry.file);
    outputs.update(JSON.stringify([relative, mode, evidence]) + '\n');
  }
  if (replacements.size) throw Error('Missing physical comparison member or closure');
  return outputs.digest('hex');
}

/** Reproducible from releaseFileHashes(directory). Sort the complete relative names, independently of traversal order. */
async function inspectSubtree(payload: string, directory: string) {
  const index: [string, string][] = [];
  let bytes = 0;
  await physicalArtifactDirectory(payload, directory, async (file, name) => {
    const entry = await inspectPhysical(file, false, 0);
    index.push([name, entry.sha256]);
    bytes += entry.bytes;
  });
  if (!index.length) throw Error('Release subtree contains no regular files');
  const digest = createHash('sha256');
  for (const pair of index.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0))
    digest.update(JSON.stringify(pair) + '\n');
  return { sha256: digest.digest('hex'), files: index.length, bytes };
}

/**
 * Diagnostic integrity evidence, not deployment admission or execution authorization.
 * Uses the same origin, extractor and closure checks as installation. The manifest's
 * producer target may differ from this host. No owner, package install, operational
 * receipt or application code execution is involved. Temporary copies are removed
 * on success and failure; only evidence and explicitly requested bounded bytes leave this scope.
 */
export async function inspectReleaseArtifact(
  releaseId: string, app: string, options: InspectReleaseArtifactOptions = {},
): Promise<ReleaseArtifactInspection> {
  return inspect(releaseId, app, options);
}

/** Internal direct-release rehearsal. Each approved output is still hashed in
 * inspection.files, where the caller requires a different digest on return. */
export async function inspectHandlerArtifact(releaseId: string, app: string, releasesRoot: string,
  files: readonly { path: string }[]) {
  const changes = new Map(files.map(file => [file.path, 'reviewed-handler']));
  if (!changes.size || changes.size !== files.length || [...changes.keys()].some(name =>
    !/^dist\/(?:[\w-]+\/)*[\w-]+(?:\.[\w-]+)*\.m?js$/.test(name) ||
    /\/(?:node_modules|migrations)\//.test(name))) throw Error('Invalid reviewed handler outputs');
  let unchangedSha256: string | undefined;
  const inspection = await inspect(releaseId, app, { releasesRoot, files }, async (payload, closure, payloadSha256) => {
    unchangedSha256 = await compareOutputs(payload, closure, payloadSha256, changes);
  });
  if (!unchangedSha256 || inspection.producer.chain.length) throw Error('Expected a directly issued handler archive');
  return { ...inspection, unchangedSha256 };
}

/** Internal only. Recompute the seal inside the same checked extraction.
 * The public inspection options never accept a callback or expose a path. */
export async function inspectEsbuildArtifact(releaseId: string, app: string, releasesRoot: string,
  entries: import('./esbuild-inputs.js').EsbuildEntries, expected: string) {
  const { verifyEsbuildSeal } = await import('./esbuild-recovery.js');
  let proof: Awaited<ReturnType<typeof verifyEsbuildSeal>> | undefined;
  const inspection = await inspect(releaseId, app, { releasesRoot }, async payload => {
    proof = await verifyEsbuildSeal(payload, entries, expected);
  });
  if (!proof) throw Error('Missing esbuild archive proof');
  return { inspection, proof };
}

async function inspect(releaseId: string, app: string, options: InspectReleaseArtifactOptions,
  verifyProfile?: (payload: string, closure: Buffer, payloadSha256: string) => Promise<void>): Promise<ReleaseArtifactInspection> {
  const input = options.files ?? [];
  if (!Array.isArray(input) || input.length > 64) throw Error('Expected at most 64 distinct release file requests');
  // Snapshot primitives before the first await; callers retain ownership of their arrays/objects.
  const requested = input.map(file => {
    if (!file || typeof file !== 'object') throw Error('Expected a release file request');
    const { path: relative, includeContents } = file;
    if (typeof relative !== 'string' || (includeContents !== undefined && typeof includeContents !== 'boolean'))
      throw Error('Expected a release path and optional boolean includeContents');
    return { path: relative, includeContents: includeContents === true };
  });
  if (new Set(requested.map(file => file.path)).size !== requested.length)
    throw Error('Expected at most 64 distinct release file requests');
  const selection = options.subtree;
  const field = options.sourceStamp;
  const stamp = field === undefined ? undefined : { ...field };
  if (stamp && (Object.keys(stamp).length !== 3 || typeof stamp.path !== 'string' || !stamp.path ||
      ![stamp.manifestSha256, stamp.artifactSha256].every(pin => typeof pin === 'string' && /^[a-f0-9]{64}$/.test(pin))))
    throw Error('Expected a source stamp path and full manifest and artifact SHA-256 pins');
  const subtree = selection === undefined ? undefined : { ...selection };
  if (subtree && (Object.keys(subtree).length !== 3 || typeof subtree.directory !== 'string' || !subtree.directory ||
      ![subtree.manifestSha256, subtree.artifactSha256].every(pin => typeof pin === 'string' && /^[a-f0-9]{64}$/.test(pin))))
    throw Error('Expected a release subtree directory and full manifest and artifact SHA-256 pins');
  // loadRelease validates all embedded origins and every archive SHA/size before selection.
  const release = await loadRelease(releaseId, options.releasesRoot);
  const artifact = release.manifest.artifacts.find(value => value.app === app);
  const archive = release.files.find(value => value.app === app);
  if (!artifact || !archive) throw Error('No release artifact for ' + releaseId + '/' + app);
  if (stamp && (release.manifestSha256 !== stamp.manifestSha256 || archive.sha256 !== stamp.artifactSha256))
    throw Error('Source stamp differs from the pinned manifest or artifact');
  if (subtree && (release.manifestSha256 !== subtree.manifestSha256 || archive.sha256 !== subtree.artifactSha256))
    throw Error('Release subtree differs from the pinned manifest or artifact');
  const producer = artifactReleaseContext(release.manifest, app);
  const launch = producer.artifact.launch;
  if (launch || !producer.artifact.closureSha256) assertFrozenLaunch(launch);
  const target = recordedTarget(producer.manifest.builtWith.target);
  if (!launch) assertImportableArtifact(producer.manifest, producer.artifact);
  const closureSha256 = producer.artifact.closureSha256 ?? launch!.closureSha256;
  const temporary = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'omnitron-artifact-inspection-'));
  try {
    await assertFrozenDirectory(temporary);
    const copied = path.join(temporary, 'archive.tar.gz'), payload = path.join(temporary, 'payload');
    await fs.mkdir(payload, { mode: 0o700 });
    await fs.copyFile(archive.path, copied, constants.COPYFILE_FICLONE | constants.COPYFILE_EXCL);
    if ((await fs.lstat(copied)).size !== archive.bytes || await sha256File(copied) !== archive.sha256)
      throw Error('Release archive changed before inspection');
    await extractFrozenArchive(copied, payload);
    const raw = await readPhysical(path.join(payload, CLOSURE_FILE), 2_000_000);
    if (hash(raw) !== closureSha256) throw Error('Frozen closure differs from the admitted manifest');
    const closure: unknown = JSON.parse(raw.toString('utf8'));
    if (!closure || typeof closure !== 'object' || Array.isArray(closure) ||
        !('nodeOptions' in closure) || typeof closure.nodeOptions !== 'string') throw Error('Invalid frozen closure Node options');
    if (!('protocol' in closure) || closure.protocol !== 1) throw Error('Unsupported frozen closure protocol');
    if (!('payloadSha256' in closure) || typeof closure.payloadSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(closure.payloadSha256))
      throw Error('Invalid frozen closure payload digest');
    const nodeOptions = releaseNodeOptions(closure.nodeOptions);
    const verify = () => launch ? verifyFrozenApplication(payload, launch, target, nodeOptions) : verifyFrozenPayload(payload, closureSha256, target, nodeOptions);
    await verify();
    for (const program of producer.artifact.packageSource?.migrationPrograms ?? []) {
      if (program.graph) await verifyMigrationGraph('release', program.release,
        physicalMigrationReader(payload), program.graph.release);
    }
    if (launch && producer.artifact.requestOnlyLaunch) {
      const { verifyRequestOnlyEntry } = await import('./request-only-launch.js');
      await verifyRequestOnlyEntry(payload, launch, producer.artifact.requestOnlyLaunch);
    }
    const files: InspectedReleaseFile[] = [];
    let total = 0;
    const selected = launch ? [{ path: launch.file, includeContents: requested.find(file => file.path === launch.file)?.includeContents ?? false },
      ...requested.filter(file => file.path !== launch.file)] : requested;
    for (const request of selected) {
      const file = await physicalMember(payload, request.path);
      const evidence = await inspectPhysical(file, request.includeContents === true, Math.min(MAX_FILE_BYTES, MAX_TOTAL_BYTES - total));
      total += evidence.contents?.length ?? 0;
      files.push({ path: request.path, ...evidence });
    }
    const inventory = subtree && await inspectSubtree(payload, subtree.directory);
    const sourceStamp = stamp && await inspectStamp(payload, stamp.path, producer.manifest.project.commit, raw, closure.payloadSha256);
    await verifyProfile?.(payload, raw, closure.payloadSha256);
    // Detect any change during requested reads, including private dependency bytes.
    await verify();
    return { manifest: release.manifest, manifestSha256: release.manifestSha256, artifact,
      producer: { manifest: producer.manifest,
        manifestSha256: producer.chain.at(-1)?.manifestSha256 ?? release.manifestSha256,
        app: producer.artifact.app, chain: producer.chain },
      closure: { sha256: closureSha256, payloadSha256: closure.payloadSha256, target, nodeOptions }, files,
      ...(inventory && { subtree: inventory }), ...(sourceStamp && { sourceStamp }) };
  } finally { await fs.rm(temporary, { recursive: true, force: true }); }
}
