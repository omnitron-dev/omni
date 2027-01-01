import path from 'node:path';
import { devNull } from 'node:os';
import fs from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { isDeepStrictEqual, promisify } from 'node:util';
import type { IAppDefinition, IEcosystemAppEntry, IStackConfig, IStackNode } from '../config/types.js';
import { defineEcosystem } from '../config/define-ecosystem.js';
import { readProjectStacks } from '../config/project-stacks.js';
import { resolveAppPath } from '../config/app-path.js';
import { matchesGitBlob, readCapturedSource, sourceFileDigest, type CapturedSource } from './source-data.js';
import { readLocalGit } from './workspace-source.js';
import { withDeclaredConfig, type DeclaredConfig } from '../project/declared-config.js';
import { isSshHostFingerprint } from '../services/node-host-key.js';
import type { RemoteReleaseSourceInput } from '../shared/dto/project.js';
import { loadRelease, treeEqualsCommit } from './load.js';

const exec = promisify(execFile);
const sha256 = /^[a-f0-9]{64}$/;
const validName = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;

export interface RemoteSourceRegistration { name: string; path: string; registeredAt: string }
export interface ReleaseRecipient {
  host: string; port: number; fingerprint: string; pin: string; managementIdentity: string;
  /** Used when joining an independent physical-restore observation to this fleet enrollment. */
  registeredAt?: string; sshPort?: number;
}

export function remoteReleaseSourcePrefix(project: string, stack: string): string {
  if (![project, stack].every(name => typeof name === 'string' && validName.test(name)))
    throw Error('Invalid prepared remote release identity');
  return 'release:remote-source:' + project + '/' + stack + ':';
}

export function remoteReleaseSourceKey(project: string, stack: string, digest: string): string {
  if (!sha256.test(digest)) throw Error('Invalid prepared remote release identity');
  return remoteReleaseSourcePrefix(project, stack) + digest;
}

async function physicalDirectory(directory: string): Promise<string> {
  if (typeof directory !== 'string' || !path.isAbsolute(directory) || directory.includes('\0') ||
      await fs.realpath(directory) !== directory || !(await fs.stat(directory)).isDirectory())
    throw Error('Release source and store must be physical absolute directories on the controller');
  return directory;
}

async function git(directory: string, args: string[], alternates?: string, base: NodeJS.ProcessEnv = process.env): Promise<string> {
  const env = { ...base, GIT_NO_REPLACE_OBJECTS: '1', GIT_OPTIONAL_LOCKS: '0',
    ...(alternates && { GIT_ALTERNATE_OBJECT_DIRECTORIES: alternates }) };
  return (await exec('git', ['-C', directory, ...args], { env, timeout: 30_000 })).stdout.trimEnd();
}

/** Read a historical stack declaration as data. No project code is evaluated. */
export async function registeredStackAtCommit(directory: string, commit: string, stack: string): Promise<IStackConfig> {
  if (!/^[a-f0-9]{40}$/.test(commit) || !validName.test(stack)) throw Error('An exact prior declaration commit and stack are required');
  const object = commit + ':./omnitron.stacks.json';
  if (await git(directory, ['cat-file', '-t', commit]) !== 'commit') throw Error('Prior declaration must come from a Git commit');
  const declarations = JSON.parse(await git(directory, ['cat-file', 'blob', object]));
  if (!declarations || !Object.hasOwn(declarations, stack) || declarations[stack]?.type !== 'remote')
    throw Error('Prior commit has no matching registered remote stack');
  return declarations[stack];
}

export async function cleanRegisteredCommit(directory: string): Promise<string | null> {
  const head = () => git(directory, ['rev-parse', '--verify', 'HEAD']);
  const commit = await head();
  return /^[a-f0-9]{40}$/.test(commit) && (await treeEqualsCommit(directory, commit)).equal && await head() === commit ? commit : null;
}

/** Prove the registered declaration itself against Git; unrelated workspace changes do not affect the proof. */
export async function committedStackDeclaration(directory: string, stack: string, declaration: IStackConfig): Promise<string> {
  const head = () => git(directory, ['rev-parse', '--verify', 'HEAD']);
  const commit = await head();
  if (!isDeepStrictEqual(await registeredStackAtCommit(directory, commit, stack), declaration) || await head() !== commit)
    throw Error('The current registered stack does not match its committed Git declaration');
  return commit;
}

/** Locate the exact registration in the project's committed declaration history after a move. */
export async function previousStackDeclaration(directory: string, stack: string, preferred: readonly (string | null | undefined)[],
  matches: (declaration: IStackConfig) => boolean): Promise<string> {
  const examined = new Set<string>();
  const find = async (commits: readonly (string | null | undefined)[]) => {
    for (const commit of commits) {
      if (!commit || examined.has(commit)) continue;
      examined.add(commit);
      let declaration: IStackConfig;
      try { declaration = await registeredStackAtCommit(directory, commit, stack); }
      catch { continue; } // The project file or this stack can predate its registration.
      if (matches(declaration)) return commit;
    }
    return undefined;
  };
  const known = await find(preferred);
  if (known) return known;
  const history = await git(directory, ['log', '--full-history', '--format=%H', 'HEAD', '--', './omnitron.stacks.json']);
  const found = await find(history.split('\n'));
  if (!found) throw Error('The selected stack registration could not be verified in the committed declaration history');
  return found;
}

/** Recheck a private source before importing any of its declarations. A shared immutable
 * commit establishes project lineage even when the producer used a private local mirror. */
export async function verifyRemoteSourceTree(source: string, registered: string, commit: string, directory = ''): Promise<void> {
  const original = await fs.realpath(registered);
  const fromOriginal = path.relative(original, source);
  const fromSource = path.relative(source, original);
  const outside = (relative: string) => relative === '..' || relative.startsWith('..' + path.sep);
  if (!outside(fromOriginal) || !outside(fromSource)) throw Error('A separate source checkout is required');
  if (!/^[a-f0-9]{40}$/.test(commit)) throw Error('Release source checkout or project directory differs from its manifest');
  // Missing Git objects are missing evidence. Never fetch, refresh the index, run a
  // filesystem monitor or inherit a developer's Git configuration for these reads.
  const env = { PATH: process.env['PATH'] ?? '', GIT_NO_REPLACE_OBJECTS: '1', GIT_OPTIONAL_LOCKS: '0',
    GIT_ALLOW_PROTOCOL: '', GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_0: 'core.fsmonitor', GIT_CONFIG_VALUE_0: 'false',
    GIT_CONFIG_KEY_1: 'core.hooksPath', GIT_CONFIG_VALUE_1: devNull };
  const read = (root: string, args: string[], alternates?: string) => git(root, args, alternates, env);
  const location = ['rev-parse', '--show-prefix', 'HEAD'];
  const [sourceLocation, originalLocation, objects] = await Promise.all([
    read(source, location), read(original, location), read(original, ['rev-parse', '--path-format=absolute', '--git-path', 'objects']),
  ]);
  const prefix = (directory ? directory + '/' : '') + '\n';
  const originalHead = originalLocation.slice(-40);
  if (sourceLocation !== prefix + commit || !/^[a-f0-9]{40}$/.test(originalHead) || originalLocation !== prefix + originalHead)
    throw Error('Release source checkout or project directory differs from its manifest');
  // Do not add refs, git alternates, worktrees or objects to the registered development checkout.
  try { await read(source, ['merge-base', originalHead, commit], objects); }
  catch { throw Error('Release source shares no verified history with the registered project'); }
  // Even a diff with textconv disabled can run a clean filter or recurse into another repository.
  const [keys, modes] = await Promise.all([
    read(source, ['config', '--includes', '--name-only', '--null', '--list']),
    read(source, ['ls-files', '--format=%(objectmode)', '--', ':/']),
  ]);
  if (keys.split('\0').some(key => /^filter\..+\.(?:clean|process)$/i.test(key)) || modes.split('\n').includes('160000'))
    throw Error('A release source review requires an independent checkout without filter commands or submodules');
  if (!(await treeEqualsCommit(source, commit, undefined, env)).equal) throw Error('The release source checkout differs from its immutable commit');
}

export function confirmReleaseRecipient(stack: IStackConfig | undefined, nodeId: string, recipient: ReleaseRecipient): IStackNode {
  const node = stack?.nodes?.[0];
  if (stack?.type !== 'remote' || stack.nodes?.length !== 1 || !node?.nodeId || node.nodeId !== nodeId || node.ssh?.privateKey !== undefined ||
      node.host !== recipient.host || (node.port ?? 9700) !== recipient.port ||
      !isSshHostFingerprint(recipient.fingerprint) || !sha256.test(recipient.pin) || !recipient.managementIdentity)
    throw Error('Remote release source requires one declared recipient matching its stable registration and approved SSH host key');
  return node;
}

export function confirmRegisteredReleaseNode(registered: IStackConfig, prepared: IStackConfig, nodeId: string, recipient: ReleaseRecipient): void {
  const current = confirmReleaseRecipient(registered, nodeId, recipient);
  const admitted = confirmReleaseRecipient(prepared, nodeId, recipient);
  const effectiveNode = (node: IStackNode) => ({ ...node, port: node.port ?? 9700, label: undefined });
  if (!isDeepStrictEqual(effectiveNode(current), effectiveNode(admitted)))
    throw Error('The registered node configuration does not match the admitted release node');
}

export async function openRemoteReleaseSource(registration: RemoteSourceRegistration, stack: string, id: string,
  input: RemoteReleaseSourceInput, recipient: ReleaseRecipient) {
  if (!input || Object.keys(input).length !== 5 || !sha256.test(input.manifestSha256) || !sha256.test(input.declarationsSha256) ||
      typeof input.nodeId !== 'string' || !validName.test(input.nodeId))
    throw Error('An exact source, declaration, manifest and registered node ID are required');
  const sourceRoot = await physicalDirectory(input.sourceRoot);
  const storeRoot = await physicalDirectory(input.storeRoot);
  const release = await loadRelease(id, storeRoot);
  if (release.manifestSha256 !== input.manifestSha256) throw Error('The remote release manifest differs from the selected digest');
  const verifyTree = () => verifyRemoteSourceTree(sourceRoot, registration.path, release.manifest.project.commit, release.manifest.project.directory);
  await verifyTree();
  const captured = await readCapturedSource(storeRoot, input.declarationsSha256, sourceRoot);
  if (captured?.protocol !== 1 || captured.project !== registration.name || captured.stack !== stack || captured.release !== id ||
      captured.commit !== release.manifest.project.commit || captured.manifestSha256 !== release.manifestSha256 ||
      !Array.isArray(captured.declarations) || !Array.isArray(captured.config?.apps) || Object.keys(captured.config.stacks ?? {}).length !== 1)
    throw Error('Producer declarations belong to a different project, stack, or release');
  const config = defineEcosystem(captured.config), stackConfig = config.stacks?.[stack];
  if (captured.stackOrigin === 'stacks-file') {
    const declared = readProjectStacks(path.join(sourceRoot, 'omnitron.stacks.json'), registration.name)[stack];
    if (!isDeepStrictEqual(declared, stackConfig)) throw Error('Captured placement differs from the committed stack declaration');
  } else if (captured.stackOrigin !== 'ecosystem') throw Error('Unknown producer stack source');
  confirmReleaseRecipient(stackConfig, input.nodeId, recipient);
  const names = new Set(config.apps.map(entry => entry.name));
  if (!names.size || names.size !== config.apps.length || config.apps.some(entry => typeof entry.name !== 'string' || !validName.test(entry.name) || entry.enabled === false) ||
      (Array.isArray(stackConfig?.apps) && (stackConfig.apps.length !== names.size || stackConfig.apps.some(app => !names.has(app)))))
    throw Error('Incomplete or duplicate application inventory in the selected remote stack');
  return { sourceRoot, storeRoot, release, config, stackConfig: stackConfig!, verifyTree, declarations: captured.declarations };
}

/** Reconstruct the ordinary native declaration from producer evidence and the actual
 * verified archive. Controller admission neither imports a bootstrap nor uses live metadata. */
export async function remoteSourceDeclarations(root: string, commit: string, entries: IEcosystemAppEntry[],
  archived: ReadonlyMap<string, DeclaredConfig>, captured: CapturedSource['declarations']) {
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit)) throw Error('Expected an exact release commit');
  const repository = await fs.realpath(await readLocalGit(root, ['rev-parse', '--show-toplevel']));
  const inside = (file: string) => {
    const relative = path.relative(repository, file);
    return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
  };
  const definitions = new Map<string, IAppDefinition>();
  const records = new Map(captured.map(row => [row.app, row]));
  if (records.size !== captured.length) throw Error('Duplicate captured bootstrap');
  // Only immutable Git metadata is shared. Keep argv bounded, never retain a batch of
  // source buffers and still verify the producer record for every app sharing a file.
  const pending: { name: string; bootstrap: string; physical: string; relative: string; digest: string }[] = [];
  let argumentBytes = 0;
  const verify = async () => {
    if (!pending.length) return;
    const paths = new Set(pending.map(item => item.relative));
    const listing = await readLocalGit(repository, ['--literal-pathspecs', 'ls-tree', '-z', '--full-tree', commit, '--', ...paths]);
    const blobs = new Map<string, string>();
    if (!listing.endsWith('\0')) throw Error('Incomplete committed bootstrap inventory');
    for (const row of listing.slice(0, -1).split('\0')) {
      const tab = row.indexOf('\t'), file = row.slice(tab + 1);
      const oid = /^100(?:644|755) blob ([a-f0-9]{40}|[a-f0-9]{64})$/.exec(row.slice(0, tab))?.[1];
      if (tab < 0 || !oid || oid.length !== commit.length || !paths.delete(file)) throw Error('Unexpected committed bootstrap entry');
      blobs.set(file, oid);
    }
    if (paths.size) throw Error('Incomplete committed bootstrap inventory');
    for (const { name, bootstrap, physical, relative, digest } of pending) {
      if (await fs.realpath(bootstrap) !== physical) throw Error('Bootstrap path changed for ' + name);
      const bytes = await fs.readFile(physical);
      if (sourceFileDigest(bytes) !== digest) throw Error('Incomplete or changed release source declaration for ' + name);
      if (!matchesGitBlob(bytes, blobs.get(relative)!)) throw Error('Bootstrap bytes differ from the committed source for ' + name);
    }
    pending.length = 0;
    argumentBytes = 0;
  };
  for (const entry of entries) {
    if (!entry.bootstrap) continue;
    const name = entry.name, declared = archived.get(name), record = records.get(name);
    const bootstrap = resolveAppPath(root, entry, entry.bootstrap);
    if (!inside(bootstrap)) throw Error('Bootstrap path is outside the source repository');
    const physical = await fs.realpath(bootstrap);
    if (!inside(physical) || !declared || declared.malformed || !record ||
        record.bootstrap !== bootstrap || !record.definition || typeof record.definition !== 'object' || Array.isArray(record.definition) ||
        Object.keys(record.definition).some(key => key !== 'requires' && key !== 'omnitronConfig') ||
        !sha256.test(record.sha256))
      throw Error('Incomplete or changed release source declaration for ' + name);
    const relative = path.relative(repository, physical).split(path.sep).join('/');
    const size = Buffer.byteLength(relative) + 1;
    if (argumentBytes + size > 32 * 1024) await verify();
    pending.push({ name, bootstrap, physical, relative, digest: record.sha256 });
    argumentBytes += size;
    definitions.set(name, withDeclaredConfig({ name, version: '', processes: [], ...record.definition }, declared));
  }
  await verify();
  if (records.size !== definitions.size) throw Error('Producer bootstrap inventory differs from the release source');
  return definitions;
}
