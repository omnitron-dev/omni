/**
 * A migration that ran is history, not source.
 *
 * Once a migration has run on a stack, its file is a record of what that
 * stack's schema went through, and the migrator on the node refuses one whose
 * checksum moved — at the migration step of a deployment, after the build,
 * the gates and the artifact transfer. On 2026-09-24 a function body a new
 * migration recreated came within a commit of changing what an applied one
 * had installed, and the only thing that would have said so was that step.
 *
 * So a release records the sha256 of every migration file it carries, and
 * admission compares them with the release already running on the stack:
 * a file that ran there and changed since is refused by name, before any node
 * is touched. New files are what a release is for, and pass.
 *
 * Stricter than the node, on purpose: its migrator hashes the compiled text of
 * `up` and `down`, this hashes the file — an edited comment the node would let
 * through is refused here too. An applied file is history either way.
 *
 * «Ran there» is the stack's last start that succeeded (`stack.start`). A
 * start that failed (`stack.start.failed`) may have applied the migrations it
 * added before it failed; those are not compared here, and the node's
 * migrator stays their judge.
 */

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import type { ReleaseManifest, ReleasePackageSource } from './manifest.js';
import { artifactReleaseContexts } from './origin.js';
import { migrationEntryPath } from '../services/migration-target.js';
import type { PackedMigrationProgram } from './migration-programs.js';
import { matchesGitBlob } from './source-data.js';
import { migrationGraphLimits, verifyMigrationGraph } from './migration-graph.js';

const exec = promisify(execFile);
type Program = PackedMigrationProgram & { directory: string };
type Entry = { mode: string; oid: string };
type Inventory = { migrations: Record<string, string>; packages: Map<string, ReleasePackageSource> };
const MAX_BATCH = 64 * 1024 * 1024;
const MAX_BLOB = 16 * 1024 * 1024;
const SHA = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/** Always use the explicit repository, without redirects, replacement objects or lazy fetching. */
async function localGit(cwd: string, args: string[], input?: string): Promise<Buffer> {
  const pending = exec('git', ['--no-replace-objects', '--literal-pathspecs', ...args], {
    cwd, encoding: 'buffer', maxBuffer: MAX_BATCH, timeout: 30_000, shell: false,
    env: { PATH: process.env['PATH'] ?? '', GIT_CONFIG_NOSYSTEM: '1', GIT_ALLOW_PROTOCOL: '',
      GIT_NO_LAZY_FETCH: '1', GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' },
  });
  let inputError: Error | undefined;
  if (input !== undefined) {
    pending.child.stdin!.on('error', error => { inputError = error; });
    pending.child.stdin!.end(input);
  }
  const { stdout } = await pending;
  if (inputError) throw inputError;
  return stdout;
}

async function repositoryAt(directory: string): Promise<string> {
  const root = utf8.decode(await localGit(directory, ['rev-parse', '--show-toplevel'])).replace(/\r?\n$/, '');
  return fs.realpathSync(root);
}

/** Check sizes before expanding historical blobs. The second pass consumes exactly
 * the advertised byte count, including any embedded NULs or line breaks. */
async function committedDigests(root: string, files: Map<string, Entry>): Promise<Map<string, string>> {
  const ids = [...new Set([...files.values()].map(entry => entry.oid))];
  const sums = new Map<string, string>();
  if (!ids.length) return sums;
  const input = ids.join('\n') + '\n';
  const headers = utf8.decode(await localGit(root, ['cat-file', '--batch-check'], input)).split('\n');
  if (headers.pop() !== '' || headers.length !== ids.length) throw Error('Incomplete migration object inventory');
  let total = 0;
  const sizes = headers.map((header, i) => {
    const [oid, kind, rawSize] = header.split(' ');
    const size = Number(rawSize);
    if (oid !== ids[i] || kind !== 'blob' || !Number.isSafeInteger(size) || size < 0 ||
        header !== oid + ' blob ' + size) throw Error('Missing or invalid migration source object');
    total += header.length + 2 + size;
    if (size > MAX_BLOB || total > MAX_BATCH) throw Error('Committed migration sources exceed the read budget');
    return size;
  });
  const batch = await localGit(root, ['cat-file', '--batch'], input);
  if (batch.length !== total) throw Error('Incomplete migration object data');
  let cursor = 0;
  for (const [i, oid] of ids.entries()) {
    const start = cursor + headers[i]!.length + 1, end = start + sizes[i]!;
    const bytes = batch.subarray(start, end);
    if (batch.toString('utf8', cursor, start) !== headers[i] + '\n' || batch[end] !== 10 || !matchesGitBlob(bytes, oid))
      throw Error('Migration source differs from the requested Git object');
    sums.set(oid, createHash('sha256').update(bytes).digest('hex'));
    cursor = end + 1;
  }
  return sums;
}

function canonicalPath(value: string): boolean {
  return typeof value === 'string' && value.length <= 4096 && !/[\\:\p{Cc}]/u.test(value) &&
    value.split('/').every(part => part && part !== '.' && part !== '..' && part.toLowerCase() !== '.git');
}

/** Migration filenames the existing stack admission policy recognizes. */
const MIGRATION = /(?:^|\/)migrations\/[^/]+\.(?:ts|mts|js|mjs|sql)$/;

/** Read a tracked regular file as it exists in the checked-out package, and prove
 * its bytes against the named Git object. Gates and builds can change a checkout. */
function checkedBlob(root: string, file: string, mode: string, object: string): Buffer {
  const full = path.join(root, file);
  if (!/^100(?:644|755)$/.test(mode) || fs.realpathSync(full) !== full || !fs.lstatSync(full).isFile())
    throw Error('Release source must be a physical tracked file: ' + file);
  const bytes = fs.readFileSync(full);
  if (!matchesGitBlob(bytes, object)) throw Error('Release source differs from its Git commit: ' + file);
  return bytes;
}

export async function releaseMigrationSources(workspace: string, commit: string, packageDirectories: readonly string[],
  programs: readonly Program[] = [], scope: 'release' | 'whole-workspace' = 'release'): Promise<Inventory> {
  const root = await repositoryAt(workspace);
  const physicalWorkspace = fs.realpathSync(workspace);
  const prefix = path.relative(root, physicalWorkspace).split(path.sep).join('/');
  return migrationSources(root, prefix, commit, packageDirectories, programs, scope, 'checkout');
}

/** A pinned producer can precede the consumer checkout. Read its immutable tree
 * without switching revisions or substituting files from the current checkout. */
export async function committedMigrationSources(repositoryRoot: string, workspace: string, commit: string,
  packageDirectories: readonly string[], programs: readonly Program[] = [],
  scope: 'release' | 'whole-workspace' = 'whole-workspace'): Promise<Inventory> {
  if (typeof commit !== 'string' || !SHA.test(commit)) throw Error('Expected the full release source commit');
  const root = await repositoryAt(repositoryRoot);
  if (root !== fs.realpathSync(repositoryRoot) ||
      utf8.decode(await localGit(root, ['rev-parse', '--verify', commit + '^{commit}'])) !== commit + '\n')
    throw Error('Expected a repository root and an exact producer commit');
  if (new Set(packageDirectories).size !== packageDirectories.length) throw Error('Ambiguous application package ownership');
  return migrationSources(root, workspace === '.' ? '' : workspace, commit, packageDirectories, programs, scope, 'objects');
}

async function migrationSources(root: string, prefix: string, commit: string, packageDirectories: readonly string[],
  programs: readonly Program[], scope: 'release' | 'whole-workspace', read: 'checkout' | 'objects'): Promise<Inventory> {
  if (typeof commit !== 'string' || !SHA.test(commit)) throw Error('Expected the full release source commit');
  if (prefix !== '' && !canonicalPath(prefix)) throw Error('Invalid release workspace directory');
  // Builder inputs come from path.relative on this host. Sealed paths always use Git separators.
  const directories = new Map<string, string>();
  for (const input of packageDirectories) {
    const directory = read === 'checkout' ? input.split(path.sep).join('/') : input;
    if (directory !== '.' && !canonicalPath(directory)) throw Error('Invalid release package directory: ' + input);
    directories.set(input, directory);
  }
  const declared = new Set<string>();
  for (const program of programs) {
    const directory = directories.get(program.directory);
    if (!directory || !['config', 'script'].includes(program.mode) ||
        typeof program.releaseSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(program.releaseSha256))
      throw Error('Invalid packed migration program');
    migrationEntryPath(program.source, 'source'); migrationEntryPath(program.release, 'release');
    if (!canonicalPath(program.source) || !canonicalPath(program.release)) throw Error('Invalid migration program path');
    if (!/\.[cm]?js$/.test(program.release)) throw Error('A released migration must name a compiled JavaScript module');
    declared.add(path.posix.join(prefix, directory, program.source));
  }
  const stdout = await localGit(root, ['ls-tree', '-r', '-z', '--full-tree', commit, '--', prefix || '.']);
  if (read === 'objects' && !stdout.length) throw Error('Missing committed producer workspace');
  const files = new Map<string, Entry>();
  const graphFiles = programs.some(p => p.graph) ? new Map<string, Entry>() : undefined;
  const graphSpellings = new Map<string, string>();
  for (const record of utf8.decode(stdout).split('\0').filter(Boolean)) {
    const tab = record.indexOf('\t'), [mode, kind, oid] = record.slice(0, tab).split(' ');
    const file = record.slice(tab + 1);
    if (tab < 0 || !mode || !oid || !SHA.test(oid) || (prefix && !file.startsWith(prefix + '/')))
      throw Error('Invalid release Git tree entry');
    if (read === 'objects' && (kind !== 'blob' || (mode === '120000' && path.posix.basename(file) === 'migrations')))
      throw Error('Incomplete producer tree at ' + file);
    if (graphFiles) {
      graphFiles.set(file, { mode, oid });
      const folded = file.normalize('NFC').toLowerCase();
      graphSpellings.set(folded, graphSpellings.has(folded) ? '' : file);
    }
    if (path.posix.basename(file) !== 'package.json' && !MIGRATION.test(file) && !declared.has(file)) continue;
    if (kind !== 'blob' || !canonicalPath(file) || files.has(file) || !/^100(?:644|755)$/.test(mode))
      throw Error('Release source must be a unique physical tracked file: ' + file);
    files.set(file, { mode, oid });
  }
  const sums = read === 'objects' ? await committedDigests(root, files) : undefined;
  const digestFor = (file: string, entry: Entry) => {
    if (sums) return sums.get(entry.oid)!;
    return createHash('sha256').update(checkedBlob(root, file, entry.mode, entry.oid)).digest('hex');
  };
  const packages = new Map<string, ReleasePackageSource>();
  const owned = new Map<string, Record<string, string>>();
  for (const [input, directory] of directories) {
    const pkg = path.posix.join(prefix, directory), file = path.posix.join(pkg, 'package.json'), tracked = files.get(file);
    if (!tracked) throw Error('Compiled package has no tracked package.json: ' + file);
    if (!sums) checkedBlob(root, file, tracked.mode, tracked.oid);
    const migrations: Record<string, string> = {};
    owned.set(pkg, migrations);
    packages.set(input, { directory: pkg, manifestBlob: tracked.oid, migrations });
  }
  const migrations: Record<string, string> = {};
  const packageOf = (file: string) => {
    let owner = path.posix.dirname(file);
    while (owner !== '.' && !files.has(path.posix.join(owner, 'package.json'))) owner = path.posix.dirname(owner);
    return owner;
  };
  for (const [file, blob] of files) {
    if (!MIGRATION.test(file)) continue;
    // Attribute a file to its nearest tracked package, even if that nested
    // package is not among the applications selected for this release.
    const owner = packageOf(file);
    const scoped = owned.get(owner);
    const workspaceFile = prefix ? file.slice(prefix.length + 1) : file;
    const stackFile = /^apps\/[^/]+\/(?:.+\/)?migrations\//.test(workspaceFile);
    if (!scoped && !stackFile && scope === 'release') continue;
    const digest = digestFor(file, blob);
    if (scoped) scoped[path.posix.relative(owner, file)] = digest;
    migrations[workspaceFile] = digest;
  }
  for (const program of programs) {
    const source = packages.get(program.directory)!;
    const file = path.posix.join(source.directory, program.source), blob = files.get(file);
    if (!blob || packageOf(file) !== source.directory)
      throw Error('Declared migration source is not tracked by its owning package: ' + file);
    const sourceSha256 = digestFor(file, blob);
    if (program.graph) {
      await verifyMigrationGraph('source', program.source, async member => {
        const name = path.posix.join(source.directory, member);
        const spelling = graphSpellings.get(name.normalize('NFC').toLowerCase());
        if (spelling !== undefined && spelling !== name) throw Error('Ambiguous migration graph source');
        for (let dir = path.posix.dirname(name); dir !== '.'; dir = path.posix.dirname(dir)) {
          if (graphSpellings.has(dir.normalize('NFC').toLowerCase())) throw Error('Invalid migration graph parent');
        }
        const entry = graphFiles!.get(name);
        if (!entry) return undefined;
        if (!/^100(?:644|755)$/.test(entry.mode) || packageOf(name) !== source.directory)
          throw Error('The migration graph leaves its package');
        const length = Number(utf8.decode(await localGit(root, ['cat-file', '-s', entry.oid])));
        if (!Number.isSafeInteger(length) || length < 0 || length > migrationGraphLimits.fileBytes)
          throw Error('Invalid migration graph object size');
        const bytes = read === 'objects' ? await localGit(root, ['cat-file', 'blob', entry.oid])
          : checkedBlob(root, name, entry.mode, entry.oid);
        if (bytes.length !== length || !matchesGitBlob(bytes, entry.oid)) throw Error('Migration graph source changed');
        return bytes;
      }, program.graph.source);
    }
    const entry = { mode: program.mode, source: program.source, sourceBlob: blob.oid, sourceSha256,
      release: program.release, releaseSha256: program.releaseSha256,
      ...(program.graph !== undefined && { graph: program.graph }) };
    const previous = source.migrationPrograms?.find(p => p.release === entry.release);
    if (previous && JSON.stringify(previous) !== JSON.stringify(entry)) throw Error('Conflicting migration program provenance: ' + file);
    if (!previous) packages.set(program.directory, { ...source, migrationPrograms: [...(source.migrationPrograms ?? []), entry] });
  }
  return { migrations, packages };
}

/** Existing workspace inventory, also used by release admission for older releases. */
export async function migrationDigests(dir: string): Promise<Record<string, string>> {
  const head = utf8.decode(await localGit(dir, ['rev-parse', 'HEAD'])).trim();
  return (await releaseMigrationSources(dir, head, [])).migrations;
}

/**
 * The migrations that ran with `deployed` and are not the same in
 * `candidate`: edited, or gone. Added ones are not listed.
 */
export function changedReleasedMigrations(
  deployed: Readonly<Record<string, string>>,
  candidate: Readonly<Record<string, string>>,
): string[] {
  return Object.keys(deployed)
    .filter((file) => candidate[file] !== deployed[file])
    .sort();
}

/** A consumer's workspace migration map cannot describe another producer's
 * schema history. Compare the physical package that supplied each retained app. */
export function importedMigrationDifferences(deployed: ReleaseManifest, candidate: ReleaseManifest, apps: readonly string[]) {
  const changes: Array<{ kind: 'file' | 'provenance'; detail: string }> = [];
  const oldSources = new Map(artifactReleaseContexts(deployed).map(source => [source.app, source]));
  const newSources = new Map(artifactReleaseContexts(candidate).map(source => [source.app, source]));
  for (const app of apps) {
    const previous = deployed.artifacts.find(artifact => artifact.app === app);
    const next = candidate.artifacts.find(artifact => artifact.app === app);
    if (!previous || !next || (!previous.origin && !next.origin)) continue;
    const before = oldSources.get(app)!, after = newSources.get(app)!;
    const oldPackage = before.artifact.packageSource, newPackage = after.artifact.packageSource;
    if (!oldPackage || !newPackage) {
      changes.push({ kind: 'provenance', detail: app + ': migration provenance is unavailable for one of the producer packages' });
      continue;
    }
    if (Object.keys(oldPackage.migrations).length && (before.manifest.project.repo !== after.manifest.project.repo || oldPackage.directory !== newPackage.directory)) {
      changes.push({ kind: 'provenance', detail: app + ': the package that owns existing migrations changed' });
      continue;
    }
    for (const file of changedReleasedMigrations(oldPackage.migrations, newPackage.migrations))
      changes.push({ kind: 'file', detail: app + '/' + file });
  }
  return changes;
}

export function changedImportedMigrations(deployed: ReleaseManifest, candidate: ReleaseManifest, apps: readonly string[]): string[] {
  return importedMigrationDifferences(deployed, candidate, apps).map(change => change.detail);
}
