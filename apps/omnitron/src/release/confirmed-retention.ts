/**
 * Automatic retention is deliberately narrower than reviewed release prune.
 * Keep evidence, workspaces and every unresolved owner. Retire only verified
 * application archives in the confirming owner's physical store.
 */
import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { isReleaseId, readReleaseId, releaseInScope } from '../shared/release-reading.js';
import type { RuntimeStackScope } from '../shared/dto/project.js';
import { archivesDetached, loadRelease, ReleasePayloadMismatch, retiredArtifacts } from './load.js';
import type { ReleaseManifest } from './manifest.js';
import { artifactReleaseContexts } from './origin.js';
import { matchesCommit, readReleaseManifestRecord } from './store.js';

export interface ConfirmedRelease extends RuntimeStackScope {
  release: string;
  manifestSha256: string;
  review: string;
}

type Entry = { id: string; manifest: ReleaseManifest; digest: string; retired?: boolean };
type Candidate = Pick<Entry, 'id' | 'digest'>;
const projectIdentity = ({ repo, directory, workspace }: ReleaseManifest['project']) => [repo, directory, workspace];
const byBuild = (a: Entry, b: Entry) =>
  a.manifest.builtAt === b.manifest.builtAt ? (a.id < b.id ? 1 : -1) : a.manifest.builtAt < b.manifest.builtAt ? 1 : -1;

/** The same five-build floor as release prune, independently for each
 * physical project. Imported producer references survive across aliases. */
export function supersededReleases(event: ConfirmedRelease, entries: readonly Entry[], protectedIds: readonly string[],
  detached?: string): Candidate[] {
  const identity = readReleaseId(event.release);
  const anchor = entries.find(item => item.id === event.release && item.digest === event.manifestSha256);
  if (!anchor || !isReleaseId(identity.project) || !releaseInScope(event.release, identity.project)) return [];
  const keep = new Set([event.release, ...protectedIds]);
  const builds: Entry[] = [];
  for (const item of entries) {
    const { id, manifest } = item;
    for (const imported of manifest.imports ?? []) {
      const producer = entries.find(source => source.digest === imported.sha256);
      if (producer) keep.add(producer.id);
    }
    for (const { chain } of artifactReleaseContexts(manifest)) for (const source of chain) keep.add(source.release);
    if ((item.retired && id !== detached) || !releaseInScope(id, identity.project)) continue;
    const key = readReleaseId(id);
    if (!isDeepStrictEqual(projectIdentity(manifest.project), projectIdentity(anchor.manifest.project)) ||
        !isDeepStrictEqual(projectIdentity(manifest.omni), projectIdentity(anchor.manifest.omni)) ||
        !matchesCommit(manifest.project.commit, key.projectCommit) || !matchesCommit(manifest.omni.commit, key.omniCommit) ||
        new Date(manifest.builtAt).toISOString() !== manifest.builtAt) return [];
    // Incomplete builds are never victims, nor evidence that older complete releases expired.
    if (!manifest.artifacts.length || manifest.artifactFailures?.length || !manifest.gates.length ||
        manifest.gates.some(gate => gate.status !== 'passed')) continue;
    builds.push(item);
  }
  if (!builds.includes(anchor)) return [];
  return builds.sort(byBuild).slice(5).filter(item => !keep.has(item.id) && item.manifest.builtAt < anchor.manifest.builtAt)
    .map(({ id, digest }) => ({ id, digest }));
}

function pin(file: string, directory = false) {
  const stat = fs.lstatSync(file, { bigint: true });
  if (fs.realpathSync.native(file) !== file || !process.getuid || stat.uid !== BigInt(process.getuid()) ||
      (stat.mode & 0o022n) || (directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1n))
    throw Error('Release retention requires an owned physical store');
  return { dev: stat.dev, ino: stat.ino, changed: stat.ctimeNs, modified: stat.mtimeNs, size: stat.size };
}

function inventory(root: string): Entry[] {
  pin(root, true);
  const result: Entry[] = [];
  let bytesRead = 0;
  for (const id of fs.readdirSync(root)) {
    if (!isReleaseId(id)) continue;
    const dir = path.join(root, id);
    pin(dir, true);
    const file = path.join(dir, 'manifest.json');
    const before = pin(file);
    bytesRead += Number(before.size);
    if (result.length >= 1024 || bytesRead > 64 * 1024 * 1024) throw Error('Release inventory exceeds the automatic retention budget');
    const { manifest, sha256 } = readReleaseManifestRecord(id, root, true);
    if (!manifest || !sha256) throw Error('Incomplete release inventory');
    if (!isDeepStrictEqual(before, pin(file))) throw Error('Ambiguous release inventory');
    const retired = archivesDetached(dir);
    if (retired) {
      pin(path.join(dir, retiredArtifacts), true);
      if (fs.lstatSync(path.join(dir, 'artifacts'), { throwIfNoEntry: false })) throw Error('Conflicting release archives');
    }
    result.push({ id, manifest, digest: sha256, retired });
  }
  return result;
}

function snapshot(root: string, entry: Entry, retired = false) {
  const source = path.join(root, entry.id);
  if (fs.lstatSync(path.join(source, 'src'), { throwIfNoEntry: false })) throw Error('Release source is still retained');
  if (archivesDetached(source) !== retired || (retired && fs.lstatSync(path.join(source, 'artifacts'), { throwIfNoEntry: false })))
    throw Error('Release retirement state changed');
  const directory = path.join(source, retired ? retiredArtifacts : 'artifacts');
  const location = pin(directory, true);
  const files = entry.manifest.artifacts.map(a => a.app + '-' + a.version + '.tar.gz').sort();
  const present = fs.readdirSync(directory).sort();
  if (files.some(name => !/^[A-Za-z0-9][A-Za-z0-9._+-]*\.tar\.gz$/.test(name) || name.includes('..')) ||
      new Set(files).size !== files.length || present.some(name => !files.includes(name))) throw Error('Unexpected release archives');
  const result = {
    root: pin(root, true), source: pin(source, true), directory: location,
    statics: entry.manifest.statics ? pin(path.join(source, 'statics'), true) : null,
    manifest: pin(path.join(source, 'manifest.json')), files: present.map(name => ({ name, identity: pin(path.join(directory, name)) })),
  };
  if (present.length !== files.length) throw new ReleasePayloadMismatch('Incomplete release archives');
  return result;
}

/** One atomic retirement before freeing payloads. A crash or unlink failure
 * leaves evidence and any remaining files out of the deployable namespace.
 * Never recursively remove a directory or follow a manifest-supplied path. */
function retire(root: string, entry: Entry, expected: ReturnType<typeof snapshot>, checkRollback?: () => void) {
  if (!isDeepStrictEqual(snapshot(root, entry), expected)) throw Error('Release paths changed');
  checkRollback?.();
  const source = path.join(root, entry.id);
  const history = path.join(source, retiredArtifacts);
  fs.renameSync(path.join(source, 'artifacts'), history);
  const moved = snapshot(root, entry, true);
  if (!isDeepStrictEqual(moved.root, expected.root) ||
      moved.source.dev !== expected.source.dev || moved.source.ino !== expected.source.ino ||
      moved.directory.dev !== expected.directory.dev || moved.directory.ino !== expected.directory.ino ||
      !isDeepStrictEqual(moved.manifest, expected.manifest) || !isDeepStrictEqual(moved.statics, expected.statics) ||
      !isDeepStrictEqual(moved.files, expected.files)) throw Error('Retired release identity changed');
  checkRollback?.();
  for (const { name, identity } of moved.files) {
    const archive = path.join(history, name);
    if (!isDeepStrictEqual(pin(archive), identity)) throw Error('Retired archive changed');
    fs.unlinkSync(archive);
  }
  return path.relative(root, history);
}

/** Authority must run the final comparison and file operation synchronously
 * under the state writer lock. Hashing never runs inside that transaction. */
export async function retainConfirmedRelease(event: ConfirmedRelease, root: string, authority: {
  /** The recipient's independently observed launch before its completed stop. */
  rollback?: Candidate;
  protectedIds(): Promise<readonly string[]>;
  /** Optional preparation with no filesystem effects, before the final owner read. */
  inspectInstallations?(candidate: Candidate): Promise<void>;
  withOwnership<T>(candidate: Candidate, action: () => T, phase: 'verify' | 'retire'): T | undefined;
  record(candidate: Candidate, history: string): Promise<void>;
  /** Reconsider only previously detached payloads. Never run retire() twice. */
  revisit?(entries: Candidate[], eligible: (candidate: Candidate, protect: readonly string[]) => boolean): Promise<void>;
}) {
  const initial = inventory(root);
  const required = authority.rollback;
  const rollback = required && initial.find(item => item.id === required.id && item.digest === required.digest);
  if (required && (!rollback || rollback.retired || !rollback.manifest.artifacts.length ||
      rollback.manifest.artifactFailures?.length || !rollback.manifest.gates.length ||
      rollback.manifest.gates.some(gate => gate.status !== 'passed'))) throw Error('Missing confirmed release for rollback');
  const candidates = supersededReleases(event, initial, await authority.protectedIds());
  let damaged: ReleasePayloadMismatch | undefined;
  for (const candidate of candidates) {
    if (rollback && (candidate.id === rollback.id || candidate.digest === rollback.digest)) continue;
    const entry = initial.find(item => item.id === candidate.id)!;
    if (fs.lstatSync(path.join(root, entry.id, 'src'), { throwIfNoEntry: false })) continue;
    if (!authority.withOwnership(candidate, () => true, 'verify')) continue;
    // Pin both inventories before yielding. Hash outside the writer, then
    // compare the exact files inside it. A rollback error stops the pass.
    const backup = rollback && snapshot(root, rollback);
    let initialFiles: ReturnType<typeof snapshot> | undefined;
    try {
      initialFiles = snapshot(root, entry);
      if ((await loadRelease(entry.id, root)).manifestSha256 !== entry.digest) throw Error('Release changed during verification');
    } catch (error) {
      // Only a defect of these obsolete bytes is local to a candidate. Keep
      // reporting it after independent candidates have been considered.
      if (!(error instanceof ReleasePayloadMismatch)) throw error;
      if (initialFiles && !isDeepStrictEqual(snapshot(root, entry), initialFiles))
        throw Error('Release paths changed', { cause: error });
      damaged ??= error;
      continue;
    }
    const expected = initialFiles;
    if (rollback && (await loadRelease(rollback.id, root)).manifestSha256 !== rollback.digest)
      throw Error('Rollback changed during verification');
    await authority.inspectInstallations?.(candidate);
    const protect = await authority.protectedIds();
    const fresh = inventory(root);
    if (!supersededReleases(event, fresh, protect).some(item => isDeepStrictEqual(item, candidate))) continue;
    const history = authority.withOwnership(candidate, () => retire(root, entry, expected, rollback ? () => {
      if (!isDeepStrictEqual(snapshot(root, rollback), backup)) throw Error('Rollback paths changed');
    } : undefined), 'retire');
    if (history) await authority.record(candidate, history);
  }
  const detached = initial.filter(item => item.retired).map(({ id, digest }) => ({ id, digest }));
  if (detached.length) await authority.revisit?.(detached, (candidate, protect) => {
    const fresh = inventory(root), dir = path.join(root, candidate.id);
    return fresh.some(item => item.retired && item.id === candidate.id && item.digest === candidate.digest) &&
      !fs.lstatSync(path.join(dir, 'src'), { throwIfNoEntry: false }) &&
      !fs.readdirSync(path.join(dir, retiredArtifacts)).length &&
      supersededReleases(event, fresh, protect, candidate.id).some(item => isDeepStrictEqual(item, candidate));
  });
  if (damaged) throw damaged;
}
