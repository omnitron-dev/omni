/**
 * What is on this master's disk, as a list.
 *
 * `load.ts` opens ONE release and checks every byte of it, because a
 * deployment is about to ship it. A list is a different question: an operator
 * looking at twenty releases in a console wants to know what each one is and
 * what it is worth, and paying a sha256 over two gigabytes to draw a table
 * would make the page unusable. So this reads manifests and sizes, says
 * plainly when a directory has no manifest — a build that failed leaves its
 * logs and nothing else — and leaves the verification to the deployment.
 *
 * Both readers use it: `commands/release.ts` prints these rows, and
 * `services/release.rpc-service.ts` sends them to the console, so the two
 * never drift into two answers about one disk.
 */

import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { parseStrict } from '../../data/operations/recovery-observations.js';

import { loadAttestations, type StoredAttestation } from './attest.js';
import { isGitOid } from '../shared/git-oid.js';
import { isReleaseId, readReleaseId, releaseInScope } from '../shared/release-reading.js';
import { archivesDetached } from './load.js';
import { releasesRoot } from './load.js';
import type { GateOutcome, ReleaseManifest } from './manifest.js';
import { artifactReleaseContexts, isReadableReleaseManifest, MAX_RELEASE_MANIFEST_BYTES, validateReleaseOrigins } from './origin.js';
import { assertReleaseRepositoryIdentities, RepositoryIdentityError } from './repository-identity.js';
import type { ArtifactSourceReading } from '../shared/dto/releases.js';

export { releasesRoot };

/** One release, as a list shows it. */
export interface ReleaseSummary {
  readonly id: string;
  /** Exact bytes already read while listing. Older daemons omit this field. */
  readonly manifestSha256?: string | null;
  /** The project it was built for, read back out of the id. */
  readonly project: string;
  /** True only for readable recorded metadata; manifestError distinguishes refusal from absence. */
  readonly complete: boolean;
  /** Present when recorded metadata was refused, rather than absent from an unfinished build. */
  readonly manifestError?: string;
  readonly builtAt: string | null;
  readonly builtBy: string | null;
  /** The omnitron that packed it — version and the omni commit it ran from. */
  readonly builtWith: string | null;
  readonly projectCommit: string | null;
  readonly omniCommit: string | null;
  readonly projectRepo: string | null;
  readonly omniRepo: string | null;
  /** Recorded source publication; null means it could not be verified, not that it is unpublished. */
  readonly onRemote: { project: boolean | null; omni: boolean | null };
  /**
   * One count per outcome word. `timedOut` and `killed` are optional in the
   * TYPE only: the console reads daemons that predate them through a
   * `Partial` of this shape. This side always writes them.
   */
  readonly gates: { total: number; passed: number; failed: number; notRun: number; timedOut?: number; killed?: number };
  /**
   * Every gate, in the order the build recorded them.
   *
   * Carried in the LIST and not only in the detail: «19 of 21» is not an
   * answer to «can I deploy this», and a console that had to open each
   * release to find out which gate failed would be asking twenty questions
   * to make one decision.
   */
  readonly gateList: readonly GateOutcome[];
  readonly testPlan?: ReleaseManifest['testPlan'];
  readonly artifacts: { count: number; bytes: number; apps: string[]; failed: string[] };
  readonly statics: { stack: string; files: number; bytes: number } | null;
  /** What the release carries: artifacts, statics, gate logs. Not the clones. */
  readonly bytes: number;
  /** The build's clones are still on disk — kept on purpose, or left by a failure. */
  readonly keptSource: boolean;
  /**
   * How loaded the machine was while the gates ran, when the build recorded
   * it. A red gate on a machine carrying more than its cores is evidence
   * about the machine first.
   */
  readonly machine: ReleaseManifest['machine'] | null;
  /**
   * What each stack measured about this release, in one line per stack.
   *
   * In the LIST, not only on the release's page: «has this been verified on
   * test» is the promotion question, and it is asked in front of the list
   * and of the stack, not after opening each release.
   */
  readonly verified: ReadonlyArray<{ stack: string; passed: number; total: number; at: string }>;
}

/** A release in full, for one screen: the manifest, plus what is beside it. */
export interface ReleaseDetail extends ReleaseSummary {
  readonly manifest: ReleaseManifest | null;
  /** Optional when read from an older daemon; imported sources must never fall back to the consumer. */
  readonly artifactSources?: readonly ArtifactSourceReading[];
  readonly logs: ReadonlyArray<{ name: string; bytes: number }>;
  readonly root: string;
  /** What each stack measured about this release after carrying it. */
  readonly attestations: readonly StoredAttestation[];
}

/** `sample-202609221432-81c8a074-c64963f6` → `sample`; a name may hold dashes too. */
export function projectOfId(id: string): string {
  return readReleaseId(id).project;
}

/**
 * What a release WEIGHS, without walking the build root.
 *
 * `src/` holds the two clones — with their `node_modules`, several hundred
 * thousand files — and it is transient: removed when a build ends, passed,
 * failed or stopped, unless `--keep-source` (`runReleaseBuild`). Only a build
 * whose process was killed outright leaves one, and `prune` takes it with its
 * release — saying so, since its size is not in the number. Walking it to
 * draw a table is what a list must never do: measured here, the console sat
 * on skeleton rows for the whole of a build because `dirBytes` was counting
 * the clones as they were being written.
 *
 * So the size is what the release CARRIES — artifacts, statics, logs — and
 * the presence of the clones is reported as a fact instead of a number.
 */
function releaseBytes(dir: string): { bytes: number; keptSource: boolean } {
  let keptSource = false;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return { bytes: 0, keptSource: false };
  }
  let bytes = 0;
  for (const entry of entries) {
    if (entry.name === 'src') {
      keptSource = true;
      continue;
    }
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) bytes += dirBytes(full);
    else if (entry.isFile()) {
      try {
        bytes += fs.statSync(full).size;
      } catch {
        // Removed while we read; it is not in the total either way.
      }
    }
  }
  return { bytes, keptSource };
}

/** Bytes under a directory. Unreadable or absent counts as zero, not as a failure. */
export function dirBytes(dir: string): number {
  let bytes = 0;
  const walk = (d: string) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(d, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) {
        try {
          bytes += fs.statSync(full).size;
        } catch {
          // Removed while we walked; it is not in the total either way.
        }
      }
    }
  };
  walk(dir);
  return bytes;
}

function summarise(id: string, dir: string, manifest: ReleaseManifest | null, manifestError?: string): ReleaseSummary {
  const gates = manifest?.gates ?? [];
  const weight = releaseBytes(dir);
  return {
    id,
    project: projectOfId(id),
    complete: manifest !== null && !archivesDetached(dir),
    ...(manifestError && { manifestError }),
    builtAt: manifest?.builtAt ?? null,
    builtBy: manifest?.builtBy ?? null,
    builtWith: manifest?.builtWith?.omnitron ?? null,
    projectCommit: manifest?.project.commit ?? null,
    ...(manifest?.testPlan && { testPlan: manifest.testPlan }),
    omniCommit: manifest?.omni.commit ?? null,
    projectRepo: manifest?.project.repo ?? null,
    omniRepo: manifest?.omni.repo ?? null,
    onRemote: { project: manifest?.project.onRemote ?? null, omni: manifest?.omni.onRemote ?? null },
    gates: {
      total: gates.length,
      passed: gates.filter((g) => g.status === 'passed').length,
      failed: gates.filter((g) => g.status === 'failed').length,
      // Only a gate that did not run. `notRun` counted everything that was
      // neither passed nor failed, so a gate that RAN and did not answer in
      // time was reported as one that never started: sample-202609230557's
      // `unit:payments` timed out («ETIMEDOUT», 0 tests failed) and the list
      // said `notRun: 1`. `manifest.ts` keeps the three apart on purpose — a
      // timeout and a kill are the machine's verdict, an absence is nobody's —
      // and a count that merges them undoes that for every reader of JSON.
      notRun: gates.filter((g) => g.status === 'not-run').length,
      timedOut: gates.filter((g) => g.status === 'timed-out').length,
      killed: gates.filter((g) => g.status === 'killed').length,
    },
    gateList: gates,
    artifacts: {
      count: manifest?.artifacts.length ?? 0,
      bytes: (manifest?.artifacts ?? []).reduce((sum, a) => sum + a.bytes, 0),
      apps: (manifest?.artifacts ?? []).map((a) => `${a.app}@${a.version}`),
      failed: (manifest?.artifactFailures ?? []).map((f) => f.app),
    },
    statics: manifest?.statics ?? null,
    machine: manifest?.machine ?? null,
    verified: loadAttestations(id, path.dirname(dir)).map((a) => ({
      stack: a.stack,
      passed: a.gates.filter((g) => g.status === 'passed').length,
      total: a.gates.length,
      at: a.at,
    })),
    bytes: weight.bytes,
    keptSource: weight.keptSource,
  };
}

type ManifestReading = { manifest: ReleaseManifest | null; sha256: string | null; manifestError?: string };
const INVALID_MANIFEST = 'Release metadata is invalid or unsafe; admission is refused';

function readManifestRecord(dir: string, strict = false): ManifestReading {
  const file = path.join(dir, 'manifest.json');
  let descriptor: number | undefined;
  try {
    if (fs.realpathSync(file) !== path.join(fs.realpathSync(path.dirname(dir)), path.basename(dir), 'manifest.json')) throw Error(INVALID_MANIFEST);
    descriptor = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const stat = fs.fstatSync(descriptor);
    if (!stat.isFile() || stat.size > MAX_RELEASE_MANIFEST_BYTES) throw Error(INVALID_MANIFEST);
    const raw = fs.readFileSync(descriptor);
    if (raw.length > MAX_RELEASE_MANIFEST_BYTES) throw Error(INVALID_MANIFEST);
    const manifest: unknown = strict ? parseStrict(raw) : JSON.parse(raw.toString('utf8'));
    assertReleaseRepositoryIdentities(manifest);
    if (!isReadableReleaseManifest(manifest) || manifest.id !== path.basename(dir)) throw Error(INVALID_MANIFEST);
    // Detail returns exact embedded JSON too. Check every producer before serializing any
    // record, even one unused by the selected stack; per-artifact error handling is too late.
    validateReleaseOrigins(manifest);
    return { manifest, sha256: createHash('sha256').update(raw).digest('hex') };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      try { fs.lstatSync(file); } // A dangling manifest link is unsafe metadata, not an absent build result.
      catch (missing) { if ((missing as NodeJS.ErrnoException).code === 'ENOENT') return { manifest: null, sha256: null }; }
    }
    return { manifest: null, sha256: null, manifestError: error instanceof RepositoryIdentityError ? error.message : INVALID_MANIFEST };
  } finally {
    if (descriptor !== undefined) fs.closeSync(descriptor);
  }
}

function readManifest(dir: string): ReleaseManifest | null {
  return readManifestRecord(dir).manifest;
}

/** Check the recorded bytes without walking the release tree or opening its logs. */
export function readReleaseManifestRecord(id: string, root: string, strict = false): ManifestReading {
  if (!isReleaseId(id)) throw Error('Invalid release ID');
  return readManifestRecord(path.join(root, id), strict);
}

/** One bounded interpretation shared by CLI JSON/text and Console detail. Archive verification
 * remains part of loadRelease at admission; this view does not claim a process is running it. */
export function readArtifactSources(manifest: ReleaseManifest): readonly ArtifactSourceReading[] {
  try {
    return artifactReleaseContexts(manifest).map(({ app, manifest: producer, artifact, chain }) => ({
      app, state: 'recorded' as const, releaseId: producer.id, producerApp: artifact.app,
      project: producer.project, framework: producer.omni, via: chain,
      ...(producer.builtWith?.target && { target: producer.builtWith.target }),
      ...(artifact.packageSource && { packageDirectory: artifact.packageSource.directory }),
    }));
  } catch (error) {
    const reason = error instanceof Error ? error.message : 'Release provenance could not be resolved';
    return manifest.artifacts.map(({ app }) => ({ app, state: 'invalid' as const, reason }));
  }
}

/** Directory identities can be captured before asking the daemon which builds are active. */
export function listReleaseIds(root: string = releasesRoot(), project?: string): string[] {
  if (project !== undefined && !isReleaseId(project)) throw Error('A release project must be a single nonempty name');
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter(entry => entry.isDirectory() && releaseInScope(entry.name, project) && !archivesDetached(path.join(root, entry.name)))
    .map(entry => entry.name);
}

/** Every release on this machine, newest build first; unfinished ones last. */
export function listReleases(root: string = releasesRoot(), project?: string): ReleaseSummary[] {
  return listReleaseIds(root, project)
    .map(id => {
      const dir = path.join(root, id), record = readManifestRecord(dir);
      return { ...summarise(id, dir, record.manifest, record.manifestError), manifestSha256: record.sha256 };
    })
    .sort((a, b) => (a.builtAt ?? '') < (b.builtAt ?? '') ? 1 : (a.builtAt ?? '') > (b.builtAt ?? '') ? -1 : a.id < b.id ? 1 : -1);
}

/**
 * One release's manifest, structurally checked — or null when absent or unsafe.
 *
 * For comparing what a release says with what another one says, which needs
 * neither the sizes of the directory nor a sha256 of its tarballs.
 */
export function readReleaseManifest(id: string, root: string = releasesRoot()): ReleaseManifest | null {
  return isReleaseId(id) ? readManifest(path.join(root, id)) : null;
}

/** One release, with its manifest and the logs its build left. */
export function readReleaseDetail(id: string, root: string = releasesRoot()): ReleaseDetail {
  if (!isReleaseId(id)) throw new Error(`'${id}' is not a release id`);
  const dir = path.join(root, id);
  if (!fs.existsSync(dir)) throw new Error(`No release '${id}' on this machine — ${dir} does not exist`);
  const record = readManifestRecord(dir);
  const manifest = record.manifest;
  const logs = listReleaseLogs(id, root);
  return { ...summarise(id, dir, manifest, record.manifestError), manifest, manifestSha256: record.sha256, artifactSources: manifest ? readArtifactSources(manifest) : [], logs, root: dir, attestations: loadAttestations(id, root) };
}

/** Ordinary build logs keep their original names. Gate logs include their directory. */
export function listReleaseLogs(id: string, root: string): Array<{ name: string; bytes: number }> {
  if (!isReleaseId(id)) throw Error('Invalid release ID');
  const dir = path.join(fs.realpathSync(root), id);
  const result: Array<{ name: string; bytes: number }> = [];
  for (const group of ['logs', 'gate-logs']) {
    const folder = path.join(dir, group);
    try {
      if (fs.realpathSync(folder) !== folder) continue;
      for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
        if (!entry.isFile()) continue;
        const stat = fs.lstatSync(path.join(folder, entry.name), { throwIfNoEntry: false });
        if (stat?.isFile()) result.push({ name: group === 'logs' ? entry.name : group + '/' + entry.name, bytes: stat.size });
      }
    } catch (error) {
      if (!['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
    }
  }
  return result.sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * The tail of one of a release's logs.
 *
 * The console shows these while a build runs and after it fails, so the name
 * is checked against the directory rather than joined blind: a log name is a
 * file name, never a path.
 */
export function readReleaseLog(
  id: string,
  name: string,
  lines = 200,
  root: string = releasesRoot(),
  page?: { beforeByte?: number; version?: string },
): { name: string; bytes: number; tail: string; previousByte?: number; version?: string } {
  if (!isReleaseId(id) || typeof name !== 'string' || !Number.isFinite(lines)) throw Error('Invalid release log request');
  const gate = name.startsWith('gate-logs/');
  const basename = gate ? name.slice('gate-logs/'.length) : name;
  if (!basename || basename === '.' || basename === '..' || basename.includes('\0') || /[/\\]/.test(basename))
    throw Error('Invalid release log name');
  const file = path.join(fs.realpathSync(root), id, gate ? 'gate-logs' : 'logs', basename);
  if (fs.realpathSync(file) !== file) throw Error('Release log must be a physical file');
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | fs.constants.O_NOFOLLOW);
  try {
    const stat = fs.fstatSync(fd);
    const current = fs.lstatSync(file);
    if (!stat.isFile() || stat.ino !== current.ino || stat.dev !== current.dev || fs.realpathSync(file) !== file)
      throw Error('Release log changed during opening');
    // The browser can tail several gigabytes of test output without scanning them on each poll.
    const version = [stat.dev, stat.ino, stat.size, stat.mtimeMs].join(':');
    const end = page?.beforeByte ?? stat.size;
    if (!Number.isSafeInteger(end) || end < 0 || end > stat.size || (page?.beforeByte !== undefined && page.version !== version))
      throw Error('Release log cursor is stale or invalid. Reopen the log.');
    const length = Math.min(end, 128 * 1024);
    const offset = end - length;
    const buffer = Buffer.alloc(length);
    const read = fs.readSync(fd, buffer, 0, length, offset);
    let start = 0;
    while (offset && start < read && (buffer[start]! & 0xc0) === 0x80) start++;
    const capped = Math.min(5000, Math.max(1, Math.floor(lines)));
    if (page) {
      let separators = 0;
      for (let pos = read - 2; pos >= start; pos--) {
        if (buffer[pos] === 10 && ++separators === capped) { start = pos + 1; break; }
      }
      return { name, bytes: stat.size, tail: buffer.toString('utf8', start, read), version,
        ...(offset + start > 0 && { previousByte: offset + start }) };
    }
    const rows = buffer.toString('utf8', start, read).trimEnd().split('\n');
    return { name, bytes: stat.size, tail: rows.slice(-capped).join('\n') };
  } finally { fs.closeSync(fd); }
}

// Refs may have moved since the build. A full pin is never an abbreviation
// in another object format, even when the short release ID also matches.
export function matchesCommit(actual: string | null, resolved: string | null, requested?: string): boolean {
  if (!isGitOid(actual) || resolved !== actual.slice(0, 8)) return false;
  if (!requested || !/^[a-f0-9]{4,64}$/i.test(requested)) return true;
  const pin = requested.toLowerCase();
  return isGitOid(pin) ? actual === pin : actual.startsWith(pin);
}

export interface PruneResult {
  readonly review: string;
  /**
   * What would go, oldest first. `bytes` is what the release carries;
   * `keptSource` says it also holds a build root (two clones with their
   * `node_modules`) whose size is NOT in `bytes` — measured 2026-09-25, six
   * such roots were 12 of the 14 GB a prune reported as «2001.9 MB freed».
   */
  readonly doomed: ReadonlyArray<{ id: string; bytes: number; keptSource: boolean }>;
  /** Removed for real, or empty when this was a dry run. */
  readonly removed: readonly string[];
  readonly kept: number;
  /** Logical size of the selected release files. Shared extents and retained build roots affect disk reclamation. */
  readonly freedBytes: number;
  /**
   * Old enough to go, and kept because the caller protected it. Said apart
   * from `kept` so the one who pruned sees WHY the release a stack runs is
   * still here — and sees it at all.
   */
  readonly spared: readonly string[];
}

/**
 * Remove all but the newest `keep` releases.
 *
 * Deliberately blunt and deliberately explicit: it does not know which
 * release a stack is running — the `stack.start` rows do — so it never
 * decides that for itself, and it deletes nothing unless told to
 * (`apply`). `protect` is how a caller that DOES know keeps one: the console
 * and `omnitron release prune` pass the releases their stacks last deployed.
 */
export function pruneReleases(
  options: {
    keep?: number; apply?: boolean; protect?: readonly string[]; root?: string;
    project?: string; reviewedIds?: ReadonlySet<string>; review?: string; protectionEvidence?: readonly string[];
  } = {},
): PruneResult {
  const keep = options.keep ?? 5;
  if (!Number.isInteger(keep) || keep < 0) throw new Error(`keep takes a whole number of releases, not ${String(options.keep)}`);
  const root = options.root ?? releasesRoot();
  const protect = new Set(options.protect ?? []);
  const all = listReleases(root, options.project);
  const old = all.slice(keep);
  const { reviewedIds } = options;
  const reviewed = reviewedIds ? old.filter(r => reviewedIds.has(r.id)) : old;
  // A project review may only remove a release whose manifest confirms
  // both recorded revisions. Unfinished/invalid directories stay visible.
  if (options.project && options.protectionEvidence) {
    for (const r of reviewed) {
      const id = readReleaseId(r.id);
      if (!matchesCommit(r.projectCommit, id.projectCommit) || !matchesCommit(r.omniCommit, id.omniCommit)) protect.add(r.id);
    }
  }
  const spared = reviewed.filter((r) => protect.has(r.id)).map((r) => r.id);
  const doomed = reviewed.filter((r) => !protect.has(r.id)).map((r) => ({ id: r.id, bytes: r.bytes, keptSource: r.keptSource }));
  const removed: string[] = [];
  // Bind the exact plan in this synchronous pass. A second list after
  // validation could include a release that was never shown to the operator.
  const review = createHash('sha256').update(JSON.stringify([
    'release.prune.v1', root, options.project ?? null, keep,
    all.map(r => [r.id, r.manifestSha256, r.manifestError]), [...protect].sort(),
    options.protectionEvidence, spared,
    doomed.map(item => {
      const dir = fs.lstatSync(path.join(root, item.id), { bigint: true });
      if (!dir.isDirectory()) throw Error('Release directory changed during review');
      return [item, String(dir.dev), String(dir.ino), String(dir.ctimeNs)];
    }),
  ])).digest('hex');
  if (options.review !== undefined && options.review !== review)
    throw Error('Release inventory or retention changed. Review the current plan before pruning.');
  if (options.apply) {
    for (const d of doomed) {
      fs.rmSync(path.join(root, d.id), { recursive: true, force: true });
      removed.push(d.id);
    }
  }
  return {
    review,
    doomed,
    removed,
    kept: all.length - doomed.length,
    freedBytes: doomed.reduce((sum, d) => sum + d.bytes, 0),
    spared,
  };
}
