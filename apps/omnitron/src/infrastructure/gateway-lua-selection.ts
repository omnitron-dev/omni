import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { withKernelFileLock } from '@xec-sh/ops/utils/file-lock';
import { readPrivateRecord, writePrivateRecord } from '../daemon/execution-journal.js';
import { homeDir } from '../shared/env-config.js';
import { nodeConfigRoot, readConfigDirectory, type ConfigFile } from './config-payload.js';
import { containerSpecHash } from './container-runtime.js';
import { gatewayDelta, gatewayFiles, gatewayMount, luaFingerprint } from './gateway-lua.js';
import { validLuaPair, type GatewayLuaPair } from './gateway-lua-pair.js';
import { observeGateway, reloadGateway, GatewayValidationRefused, type GatewayWorkers } from './gateway-reload.js';
import type { ResolvedContainer } from './types.js';

type Scope = { project: string; stack: string };
type Receipt = {
  protocol: 1;
  phase: 'writing' | 'reloading' | 'confirmed' | 'refused';
  operation: string;
  pair: GatewayLuaPair;
  created: string;
  source: ConfigFile[];
  target: ConfigFile[];
  group: GatewayWorkers;
};

function location(scope: Scope, id: string) {
  if (![scope.project, scope.stack].every(s => /^[a-z0-9][a-z0-9-]{0,63}$/i.test(s)) || !/^[a-f0-9]{64}$/.test(id))
    throw Error('Invalid gateway receiver identity');
  const root = nodeConfigRoot(homeDir(), scope.project, scope.stack, 'gateway');
  const state = join(homeDir(), '.omnitron', 'gateway-reloads', id);
  return { root, state, record: join(state, 'selection.json') };
}

async function directory(path: string, privateDir = false) {
  const st = await fs.lstat(path);
  if (!st.isDirectory() || await fs.realpath(path) !== path || st.uid !== process.getuid?.() ||
      st.mode & (privateDir ? 0o077 : 0o022)) throw Error('Untrusted gateway directory');
  return st;
}

async function writableDirectory(path: string, privateDir = false) {
  const st = await directory(path, privateDir);
  // A privileged daemon can pass access(2) even on an owner-read-only directory.
  if ((st.mode & 0o300) !== 0o300) throw Error('Gateway directory must be writable and searchable');
  await fs.access(path, fs.constants.W_OK | fs.constants.X_OK);
}

async function checkJournalParent(state: string) {
  // A first review must not create the receipt directory. Check the nearest
  // existing parent, stopping at the daemon home that holds the config tree.
  for (const path of [state, dirname(state)]) {
    const exists = await fs.lstat(path).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (exists) return writableDirectory(path, path === state);
  }
  return writableDirectory(dirname(dirname(state)));
}

async function checkPublicationParents(root: string, paths: string[]) {
  for (const parent of new Set(paths.map(file => dirname(join(root, file))))) await writableDirectory(parent);
}

async function readTree(root: string) {
  const tree = await readConfigDirectory(root, {
    readdir: async dir => { await directory(dir); return fs.readdir(dir, { withFileTypes: true }); },
    stat: async path => {
      const st = await fs.lstat(path);
      if (!st.isFile() || st.nlink !== 1 || st.uid !== process.getuid?.() || (st.mode & 0o7022) || st.size > 1024 * 1024)
        throw Error('Unsafe gateway file');
      return st;
    },
    readFile: async path => {
      const bytes = await fs.readFile(path);
      const content = bytes.toString();
      if (!Buffer.from(content).equals(bytes)) throw Error('Non-text gateway configuration');
      return content;
    },
  });
  if (tree.skipped.length) throw Error('Incomplete gateway configuration');
  return gatewayFiles(tree.files);
}

const sum = (content: string) => createHash('sha256').update(content).digest('hex');
const moduleHash = (files: ConfigFile[], file: string) => sum(files.find(entry => entry.path === file)!.content);

async function accepted(scope: Scope, id: string, files: ConfigFile[], native: string) {
  const { record, state } = location(scope, id);
  const current = await readPrivateRecord<Receipt>(record);
  if (!current) return null;
  await directory(state, true);
  const { phase, pair, group, source, target, created } = current;
  const delta = gatewayDelta(source, target);
  if (current.protocol !== 1 || !['confirmed', 'refused'].includes(phase) ||
      !/^[0-9a-f]{64}$/.test(current.operation) || !/^[0-9a-f]{16}$/.test(created) ||
      !validLuaPair(pair) || pair.native !== native || pair.container !== id || group.id !== id ||
      pair.from !== delta.from || pair.to !== delta.to || pair.file !== delta.file || group.file !== pair.file ||
      !isDeepStrictEqual(files, phase === 'confirmed' ? target : source) || group.sha256 !== moduleHash(files, pair.file))
    throw Error('Gateway transition requires reconciliation');
  return current;
}

/** A creation label is immutable. Only a durable reload for this exact native
 * lifetime can attest a later module. All other native checks still apply. */
export async function attestGatewayModule(scope: Scope, declaration: ResolvedContainer, id: string, native: string,
  label: string | undefined) {
  const { root, record } = location(scope, id);
  if (!await readPrivateRecord<Receipt>(record)) return false;
  const files = await readTree(root);
  const receipt = await accepted(scope, id, files, native);
  if (!receipt || gatewayMount(files) !== declaration.configDigest ||
      containerSpecHash({ ...declaration, configDigest: receipt.created }) !== label ||
      !isDeepStrictEqual(receipt.group, await observeGateway(id, receipt.group.file, receipt.group.sha256)))
    throw Error('Gateway does not match the recorded creation and reload receipts');
  return true;
}

export async function previewGatewayModule(scope: Scope, declaration: ResolvedContainer,
  member: { id: string; fingerprint: string }, source: ConfigFile[], target: ConfigFile[]) {
  const delta = gatewayDelta(source, target);
  const { root, state } = location(scope, member.id);
  const mounts = declaration.volumes.filter(v => v.source === root || v.source.startsWith(root + '/') ||
    v.target === '/etc/nginx/lua' || v.target.startsWith('/etc/nginx/lua/'));
  const names = [['nginx.conf', '/etc/nginx/templates/nginx.conf'], ['docker-entrypoint.sh', '/docker-entrypoint.sh'],
    ['maintenance.html', '/etc/nginx/html/maintenance.html'], ['lua', '/etc/nginx/lua']] as const;
  if (mounts.length !== names.length || names.some(([name, path]) => !mounts.some(v => v.readonly && v.target === path &&
      (v.source === root + '/' + name || v.source === root + '/./' + name))) ||
      declaration.configDigest !== delta.before || !isDeepStrictEqual(await readTree(root), delta.previous))
    throw Error('Gateway mounts or current configuration changed');
  await checkJournalParent(state);
  await checkPublicationParents(root, delta.paths);
  const prior = await accepted(scope, member.id, delta.previous, member.fingerprint);
  const group = await observeGateway(member.id, delta.file, moduleHash(delta.previous, delta.file));
  const generation = luaFingerprint([scope, group, prior?.operation ?? null]);
  return { file: delta.file, container: member.id, native: member.fingerprint,
    generation, from: delta.from, to: delta.to, projected: { ...declaration, configDigest: delta.after } };
}

async function flush(dir: string) {
  const handle = await fs.open(dir, 'r');
  try { await handle.sync(); } finally { await handle.close(); }
}

async function install(root: string, source: ConfigFile[], target: ConfigFile[]) {
  const delta = gatewayDelta(source, target);
  let expected = delta.previous;
  // Publish the sole mounted file last. Never replace the bind directory.
  for (const path of [...delta.paths.filter(p => p !== delta.file), delta.file]) {
    const destination = join(root, path), parent = dirname(destination);
    await writableDirectory(parent);
    const next = target.find(f => f.path === path);
    const temp = join(parent, '.gateway-' + randomUUID());
    if (next) {
      const h = await fs.open(temp, 'wx', 0o600);
      try { await h.writeFile(next.content); await h.chmod(parseInt(next.mode, 8)); await h.sync(); }
      finally { await h.close(); }
    }
    try {
      const live = (await readTree(root)).filter(f => join(root, f.path) !== temp);
      if (!isDeepStrictEqual(live, expected)) throw Error('Gateway changed before publication');
      if (next) await fs.rename(temp, destination);
      else await fs.unlink(destination);
      await flush(parent);
    } finally {
      if (next) await fs.unlink(temp).catch(e => { if (e.code !== 'ENOENT') throw e; });
    }
    expected = gatewayFiles([...expected.filter(f => f.path !== path), ...(next ? [next] : [])]);
  }
  if (!isDeepStrictEqual(await readTree(root), delta.next)) throw Error('Gateway config publication unconfirmed');
}

export interface GatewayModuleRequest extends GatewayModuleInput {
  stop: string;
  inventory: string;
}

export interface GatewayModuleInput extends Scope {
  pair: GatewayLuaPair;
  operation: string;
  target: ConfigFile[];
}

/** The caller has a live stop lease and a reviewed, immutable pair. Neither a
 * timeout nor an interrupted journal is authority to dispatch a second HUP. */
export async function selectGatewayModule(input: GatewayModuleInput, verify: () => Promise<void>) {
  const { pair, operation } = input, scope = { project: input.project, stack: input.stack };
  if (!validLuaPair(pair) || !/^[a-f0-9]{64}$/.test(operation)) throw Error('Invalid gateway review');
  const { root, record, state } = location(scope, pair.container);
  await checkJournalParent(state);
  await fs.mkdir(state, { recursive: true, mode: 0o700 });
  await writableDirectory(state, true);
  return withKernelFileLock(join(state, 'lock'), async () => {
    const source = await readTree(root), target = gatewayFiles(input.target);
    if (luaFingerprint(target) !== pair.to) throw Error('Expected the reviewed gateway files');
    const prior = await accepted(scope, pair.container, source, pair.native);
    if (prior?.operation === operation) {
      await verify();
      if (!isDeepStrictEqual(prior.pair, pair) ||
          !isDeepStrictEqual(prior.group, await observeGateway(pair.container, pair.file, prior.group.sha256)))
        throw Error('Previous gateway reply cannot be confirmed');
      return { operation, phase: prior.phase };
    }
    const delta = gatewayDelta(source, target);
    if (delta.from !== pair.from || delta.file !== pair.file) throw Error('Gateway source changed');
    await verify();
    const group = await observeGateway(pair.container, pair.file, moduleHash(source, pair.file));
    const actual = await readTree(root);
    if (!isDeepStrictEqual(actual, source) || luaFingerprint([scope, group, prior?.operation ?? null]) !== pair.generation ||
        !isDeepStrictEqual(await accepted(scope, pair.container, actual, pair.native), prior))
      throw Error('Gateway review superseded');
    await checkPublicationParents(root, delta.paths);
    await writableDirectory(state, true);
    const next: Receipt = { protocol: 1, phase: 'writing', operation, pair, created: prior?.created ?? delta.before, source, target, group };
    await writePrivateRecord(record, next);
    await install(root, source, target);
    next.phase = 'reloading';
    await writePrivateRecord(record, next);
    try {
      next.group = await reloadGateway(pair.container, pair.file, moduleHash(target, pair.file), group);
      next.phase = 'confirmed';
    } catch (error) {
      if (!(error instanceof GatewayValidationRefused)) throw error;
      await install(root, target, source);
      if (!isDeepStrictEqual(group, await observeGateway(pair.container, pair.file, group.sha256)))
        throw Error('Gateway restoration unconfirmed', { cause: error });
      next.phase = 'refused';
    }
    if (!isDeepStrictEqual(await readTree(root), next.phase === 'confirmed' ? target : source))
      throw Error('Gateway selection drifted before confirmation');
    await writePrivateRecord(record, next);
    return { operation, phase: next.phase };
  });
}
