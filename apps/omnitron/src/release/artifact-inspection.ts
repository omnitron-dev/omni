/** Read verified artifact files without installing or evaluating an application. */
import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { isBuiltin } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { moduleResolve } from 'import-meta-resolve';
import { parseBuildStamp } from '../shared/build-stamp.js';
import { isGitOid } from '../shared/git-oid.js';
import { frameworkDependencyDigest } from './runtime-provenance.js';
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
  if (!isGitOid(commit) || !/^(?:[\w.-]+\/)*asset\.json$/.test(name) ||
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

/** Registry CLI rehearsal reads the complete physical dist inventory inside
 * the checked extraction. The graph verifier sees bytes, never a file URL. */
async function registryDist(payload: string) {
  if (await fs.realpath(path.join(payload, 'dist')) !== path.join(payload, 'dist'))
    throw Error('Expected a physical dist directory');
  const paths: string[] = [], seen = new Set<string>();
  for await (const entry of archiveEntries(payload, 'dist')) {
    const name = entry.relative.split(path.sep).join('/');
    const folded = name.normalize('NFC').toLowerCase();
    if (entry.link || seen.has(folded) || /(?:^|\/)(?:node_modules|package\.json)(?:\/|$)/i.test(name))
      throw Error('Ambiguous or redirected CLI output');
    seen.add(folded);
    if (!entry.directory) paths.push(name);
  }
  const members = new Set(paths);
  let budget = 64 * 1024 * 1024;
  return { paths, async read(name: string) {
    if (!members.has(name)) throw Error('Missing registry CLI output');
    const bytes = await readPhysical(await physicalMember(payload, name), Math.min(8 * 1024 * 1024, budget));
    budget -= bytes.length;
    return bytes;
  } };
}

/** Recheck actual ESM resolution without loading entry points. With nested
 * dist packages excluded, all compiled CLI modules use this same boundary. */
async function verifyRegistryPackages(payload: string, raw: Buffer, entry: string,
  pins: RegistryCliPackage, externals: readonly string[]) {
  const pkg = async (dir: string) => parseStrict(await readPhysical(await physicalMember(dir, 'package.json'),
    1024 * 1024)) as { name: string; version: string; gitHead?: string; type?: string; dependencies?: Record<string, string> };
  const application = await pkg(payload);
  if (application.name !== pins.name || application.version !== pins.version || application.type !== 'module')
    throw Error('Registry application differs from its Git package');
  const closure = parseStrict(raw) as { bindings: Record<string, string[]>; frameworkSha256: string };
  const roots: Record<string, string> = {};
  const insidePackage = async (dir: string) => {
    const real = await fs.realpath(dir);
    if (!/^node_modules\/\.omnitron\/[1-9][0-9]*$/.test(path.relative(payload, real).split(path.sep).join('/')))
      throw Error('Registry package is outside the materialized dependency graph');
    return real;
  };
  const verifySdk = async (name: string, dir: string) => {
    const meta = await pkg(dir);
    if (meta.name !== name || meta.gitHead !== pins.commit || meta.version !== pins.sdk.get(name))
      throw Error('Installed SDK identity differs from the registry inventory');
  };
  for (const [name, edges] of Object.entries(closure.bindings)) {
    if (!/^@omnitron-dev\/[\w-]+$/.test(name) || !Array.isArray(edges) || !edges.length)
      throw Error('Invalid framework binding');
    for (const edge of edges) {
      if (typeof edge !== 'string' || !edge.endsWith('/' + name) || !/^(?:node_modules\/\.omnitron\/[1-9]\d*\/)?node_modules\/@omnitron-dev\/[\w-]+$/.test(edge))
        throw Error('Invalid framework edge');
      const actual = await insidePackage(path.join(payload, edge));
      if (roots[name] && roots[name] !== actual) throw Error('Inconsistent SDK binding');
      roots[name] = actual;
    }
    await verifySdk(name, roots[name]!);
  }
  const titan = '@omnitron-dev/titan', omni = '@omnitron-dev/omnitron';
  if (!roots[titan] || await frameworkDependencyDigest(payload, roots) !== closure.frameworkSha256)
    throw Error('Registry SDK closure differs from its sealed bindings');
  const conditions = new Set(['node', 'node-addons', 'import', 'module-sync']);
  const parent = pathToFileURL(await physicalMember(payload, entry));
  for (const specifier of new Set([titan, omni, ...externals])) {
    if (specifier.startsWith('node:') && isBuiltin(specifier)) continue;
    const name = specifier.split('/').slice(0, specifier.startsWith('@') ? 2 : 1).join('/');
    if (!/^(?:@[\w-]+\/)?[\w-]+$/.test(name) || !Object.hasOwn(application.dependencies ?? {}, name) ||
        !pins.direct.has(name)) throw Error('Missing registry CLI dependency');
    const dir = await insidePackage(path.join(payload, 'node_modules', name));
    const meta = await pkg(dir);
    const file = await fs.realpath(fileURLToPath(moduleResolve(specifier, parent, conditions)));
    if (meta.name !== name || meta.version !== pins.direct.get(name) || !file.startsWith(dir + path.sep) ||
        !(await fs.lstat(file)).isFile()) throw Error('Unproven registry CLI import');
    if (name === omni) {
      await verifySdk(name, dir);
      const stamp = parseBuildStamp(parseStrict(await readPhysical(await physicalMember(dir, 'dist/BUILD.json'), 1024 * 1024)));
      if (!stamp || stamp.dirty || stamp.timeBasis !== 'source' || stamp.commit !== pins.commit)
        throw Error('Registry CLI builder differs from the approved SDK');
    } else if (name.startsWith('@omnitron-dev/') && roots[name] !== dir) throw Error('Unexpected SDK package binding');
  }
}

export interface RegistryCliPackage {
  readonly name: string;
  readonly version: string;
  readonly commit: string;
  readonly sdk: ReadonlyMap<string, string>;
  readonly direct: ReadonlyMap<string, string>;
}

type HandlerSidecar = { readonly path: string; readonly source: string; readonly sha256: string };

/** A reviewed declaration still needs the compiler's mapping back to the
 * same tracked TypeScript parent. A matching filename alone is insufficient. */
async function verifyHandlerSidecar(dist: Awaited<ReturnType<typeof registryDist>>,
  item: HandlerSidecar, outputs: readonly string[]) {
  const js = item.source.replace(/^src\//, 'dist/').replace(/\.ts$/, '.js');
  const declaration = js.slice(0, -3) + '.d.ts';
  const parent = item.path === js + '.map' ? js : declaration;
  const map = parent + '.map';
  if (!outputs.includes(js) || (item.path !== declaration && item.path !== map))
    throw Error('Invalid derived handler path');
  const raw = await dist.read(map), output = await dist.read(parent);
  const text = new TextDecoder('utf-8', { fatal: true }).decode(output);
  const link = '//# sourceMappingURL=' + path.posix.basename(map);
  const value = parseStrict(raw) as Record<string, unknown>;
  if (hash(item.path === map ? raw : output) !== item.sha256 ||
      text.split('sourceMappingURL=').length !== 2 || text.trimEnd().split(/\r?\n/).at(-1) !== link ||
      Object.keys(value).sort().join(',') !== 'file,mappings,names,sourceRoot,sources,version' ||
      value['version'] !== 3 || value['file'] !== path.posix.basename(parent) || value['sourceRoot'] !== '' ||
      !isDeepStrictEqual(value['sources'], [path.posix.relative(path.posix.dirname(map), item.source)]) ||
      !isDeepStrictEqual(value['names'], []) || typeof value['mappings'] !== 'string' ||
      !/^[A-Za-z0-9+/,;]*$/.test(value['mappings']))
    throw Error('Unverified handler source map or declaration');
}

export async function inspectRegistryCliArtifact(releaseId: string, artifact: ReleaseArtifact, releasesRoot: string,
  source: { paths: string[]; read(name: string): Promise<Uint8Array> }, pins: RegistryCliPackage, outputs: readonly string[],
  sidecars: readonly HandlerSidecar[]) {
  const { verifyRegistryCliGraph } = await import('./registry-cli-graph.js');
  const pkg = artifact.packageSource!, program = pkg.migrationPrograms![0]!;
  let graph: Awaited<ReturnType<typeof verifyRegistryCliGraph>> | undefined;
  let unchangedSha256: string | undefined;
  const files = outputs.map(name => ({ path: name }));
  const inspection = await inspect(releaseId, artifact.app, { releasesRoot, files }, async (payload, closure, payloadSha256) => {
    const release = await registryDist(payload);
    graph = await verifyRegistryCliGraph({ program, source, release, migrations: pkg.migrations });
    await verifyRegistryPackages(payload, closure, program.release, pins, graph.externals);
    for (const sidecar of sidecars) await verifyHandlerSidecar(release, sidecar, outputs);
    if (outputs.length) unchangedSha256 = await compareOutputs(payload, closure, payloadSha256,
      new Map([...outputs, ...sidecars.map(item => item.path)].map(name => [name, 'reviewed-handler'])));
  });
  if (!graph || inspection.producer.chain.length || !isDeepStrictEqual(artifact, inspection.artifact))
    throw Error('Expected an unchanged directly issued CLI artifact');
  return { inspection, graph, unchangedSha256 };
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
