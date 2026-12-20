import { createHash } from 'node:crypto';
import { constants, type BigIntStats } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { CONFIG_FILE_NAMES } from '../config/loader.js';
import type { RuntimeUpdatePlan, SystemPairProject } from '../shared/dto/runtime-update.js';
import { executionScopeKey, stackExecutionKey } from '../shared/dto/stack-execution.js';
import { RuntimeObservationConflict, RuntimeObservationUnconfirmed } from './runtime-observation.js';

const hash = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
function safePath(value: string) {
  for (const char of value) if (char < ' ' || char === '\\') return false;
  return true;
}
const canonical = (value: string) => typeof value === 'string' && safePath(value) &&
  path.isAbsolute(value) && path.resolve(value) === value && value !== '/';
function conflict(reason: string): never { throw new RuntimeObservationConflict(reason); }
const projectFields = ['acceptanceSha256', 'artifact', 'definitionSha256', 'deliverySha256', 'directory',
  'manifestSha256', 'path', 'registeredDirectory', 'stack'];

/** Xec verifies the external acceptance receipt and binds it to the delivery in
 * hostReview. Never infer project provenance from a missing native release. */
export function pairProjectBindings(plan: RuntimeUpdatePlan): Map<string, SystemPairProject> {
  const { projects = [] } = plan.systemPair ?? {};
  if (!plan.systemPair || !Array.isArray(projects) || projects.length > plan.stacks.length)
    conflict('Invalid system pair project evidence');
  const bindings = new Map<string, SystemPairProject>();
  for (const project of projects) {
    if (!project || !isDeepStrictEqual(Object.keys(project).sort(), projectFields) || bindings.has(project.stack) ||
        ![project.artifact, project.manifestSha256, project.deliverySha256, project.definitionSha256, project.acceptanceSha256].every(hash) ||
        ![project.path, project.directory, project.registeredDirectory].every(canonical) ||
        (project.registeredDirectory !== project.directory && !project.registeredDirectory.startsWith(project.directory + path.sep)))
      conflict('Invalid or duplicate immutable project binding');
    bindings.set(project.stack, project);
  }
  const seen = new Set<string>();
  for (const stack of plan.stacks) {
    const key = stackExecutionKey(stack), binding = bindings.get(key);
    if (!binding && stack.selection.kind === 'release' && stack.savedSelection.kind === 'release') continue;
    if (!binding || seen.has(key) || key !== stackExecutionKey(stack.runtimeScope) || stack.path !== binding.path ||
        !stack.enabled || stack.status !== 'running' || stack.preservationRenewal ||
        !isDeepStrictEqual(stack.selection, { kind: 'working-tree' }) || !isDeepStrictEqual(stack.savedSelection, stack.selection) ||
        !stack.apps.length || new Set(stack.apps.map(app => app.handleKey)).size !== stack.apps.length ||
        stack.apps.some(app => app.release !== null || app.status !== 'online' || !app.generation || !app.name ||
          app.handleKey !== executionScopeKey({ ...stack.runtimeScope, application: app.name })))
      conflict('Immutable project evidence must cover a complete working-tree stack');
    seen.add(key);
  }
  if (seen.size !== bindings.size) conflict('Immutable project outside the reviewed stack inventory');
  return bindings;
}

const identity = (s: BigIntStats) => [s.dev, s.ino, s.size, s.ctimeNs, s.mtimeNs, s.mode, s.nlink];
type Snapshot = Map<string, bigint[]>;

async function verifyFile(snapshot: Snapshot, file: string, expected: string, metadata = false) {
  const stat = await fs.lstat(file, { bigint: true });
  if (!stat.isFile() || stat.nlink !== 1n || (metadata && stat.size > 32n * 1024n * 1024n) || await fs.realpath(file) !== file)
    conflict('Expected a physical immutable project file');
  const before = identity(stat);
  const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!isDeepStrictEqual(before, identity(await handle.stat({ bigint: true }))) || await fs.realpath(file) !== file)
      conflict('Immutable project file changed before verification');
    const digest = createHash('sha256');
    const buffer = Buffer.allocUnsafe(Number(stat.size > 256n * 1024n ? 256n * 1024n : stat.size));
    const chunks: Buffer[] = [];
    for (let remaining = stat.size; remaining > 0n;) {
      const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, Number(remaining)), null);
      if (!bytesRead) conflict('Truncated immutable project file');
      const part = buffer.subarray(0, bytesRead);
      digest.update(part);
      if (metadata) chunks.push(Buffer.from(part));
      remaining -= BigInt(bytesRead);
    }
    if (digest.digest('hex') !== expected || !isDeepStrictEqual(before, identity(await handle.stat({ bigint: true }))))
      conflict('Immutable project content changed');
    snapshot.set(file, before);
    return metadata ? Buffer.concat(chunks) : undefined;
  } finally { await handle.close(); }
}

async function readMetadata(snapshot: Snapshot, file: string, digest: string): Promise<Record<string, unknown>> {
  const bytes = await verifyFile(snapshot, file, digest, true);
  try {
    const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
  } catch { /* Never report private paths or document contents. */ }
  return conflict('Invalid immutable project metadata');
}

async function bounded<T>(entries: T[], process: (item: T) => Promise<void>) {
  for (let offset = 0; offset < entries.length; offset += 16) {
    const results = await Promise.allSettled(entries.slice(offset, offset + 16).map(process));
    for (const result of results) if (result.status === 'rejected') throw result.reason;
  }
}

async function registration(project: SystemPairProject) {
  const { directory, registeredDirectory } = project;
  if (await fs.realpath(project.path) !== registeredDirectory || await fs.realpath(directory) !== directory)
    conflict('Immutable project registration moved');
  const root = await fs.lstat(directory, { bigint: true });
  const registered = await fs.lstat(registeredDirectory, { bigint: true });
  if (!root.isDirectory() || !registered.isDirectory()) conflict('Expected a physical project directory');
  const configs: string[] = [];
  for (const name of CONFIG_FILE_NAMES) {
    try {
      await fs.lstat(path.join(registeredDirectory, name));
      configs.push(name);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  if (configs.length !== 1) conflict('Expected one unambiguous project configuration');
  return { root: identity(root), registered: identity(registered),
    config: path.relative(directory, path.join(registeredDirectory, configs[0]!)) };
}

async function checkProject(project: SystemPairProject) {
  const before = await registration(project);
  const snapshot: Snapshot = new Map();
  const root = project.directory;
  const manifest = await readMetadata(snapshot, path.join(root, 'release.json'), project.manifestSha256);
  const delivery = await readMetadata(snapshot, path.join(root, 'delivery.json'), project.deliverySha256);
  const { revision, files } = manifest;
  if (typeof revision !== 'string' || !/^[a-f0-9]{40}$/.test(revision) || delivery['revision'] !== revision ||
      delivery['artifact'] !== project.artifact || delivery['schema'] !== 2 ||
      path.basename(root) !== revision + '-' + project.artifact.slice(0, 12) ||
      !files || typeof files !== 'object' || Array.isArray(files) || !Object.hasOwn(files, before.config))
    conflict('The immutable project does not match its accepted delivery');

  // Only read the explicit release projection. Never walk or import a live
  // checkout, dependency directory or private environment to infer a binding.
  const entries = Object.entries(files);
  if (entries.length > 200_000 || entries.some(([name, digest]) =>
    !hash(digest) || name === 'delivery.json' || name === 'release.json' || !safePath(name) ||
    name.split('/').some(part => !part || part === '.' || part === '..' ||
      /^(?:\.env(?:\..*)?|\.npmrc|\.git|\.ssh|\.aws|\.gnupg|\.omnitron|private|credentials|node_modules)$/.test(part))))
    conflict('Invalid immutable release file inventory');
  await bounded(entries, async ([name, digest]) => { await verifyFile(snapshot, path.join(root, name), digest); });
  await bounded([...snapshot], async ([file, previous]) => {
    if (!isDeepStrictEqual(previous, identity(await fs.lstat(file, { bigint: true }))) || await fs.realpath(file) !== file)
      conflict('Immutable project changed during verification');
  });
  if (!isDeepStrictEqual(before, await registration(project))) conflict('Immutable project registration changed during verification');
}

/** Re-open the files in the service account's mount view at every boundary. */
export async function checkPairProjects(plan: RuntimeUpdatePlan): Promise<void> {
  try {
    for (const project of pairProjectBindings(plan).values()) await checkProject(project);
  } catch (error) {
    if (error instanceof RuntimeObservationConflict) throw error;
    throw new RuntimeObservationUnconfirmed('Unable to confirm the immutable project in the service mount');
  }
}
