import { createHash } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { OMNITRON_HOME, instanceLifecycleSocket } from './defaults.js';
import { readSavedDaemonConfig, withInstanceOperator, writeSavedDaemonConfig } from './saved.js';
import { hostVolume, storageRootRoles, type StorageRoots } from '../infrastructure/storage-observation.js';

type Paths = Partial<Record<keyof StorageRoots, string | undefined>>;
export interface StorageRootPolicy {
  mode: 'native' | 'virtual';
  roots: StorageRoots;
  revision: string;
  digest: string;
}

function hash(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function bind(paths: Paths, native: boolean, revision: string): StorageRootPolicy {
  if (native ? process.platform !== 'linux' || paths.vm !== undefined || paths.backing !== undefined
    : !paths.vm || !paths.backing) throw Error('Specify --vm and --backing together, or --native alone on Linux');
  const mode = native ? 'native' : 'virtual';
  const roots: StorageRoots = {};
  for (const role of storageRootRoles) {
    const path = paths[role];
    if (path === undefined) continue;
    if (!isAbsolute(path) || realpathSync(path) !== path) throw Error('Expected a canonical absolute storage directory');
    const stat = lstatSync(path, { bigint: true });
    if (!stat.isDirectory()) throw Error('Expected a storage directory');
    roots[role] = { path, dev: String(stat.dev), ino: String(stat.ino) };
  }
  return { mode, roots, revision, digest: hash(['omnitron.storage-roots.v1', OMNITRON_HOME, revision, mode, roots]) };
}

/** Read only for explicit storage requests. A changed policy fences pending tickets via the snapshot owner. */
export function storageRootReader(env = process.env): () => StorageRootPolicy | undefined {
  const initial = { vm: env['OMNITRON_STORAGE_VM_ROOT'], backing: env['OMNITRON_STORAGE_BACKING_ROOT'],
    scratch: env['OMNITRON_STORAGE_SCRATCH_ROOT'] };
  let inherited: StorageRootPolicy | undefined;
  let persisted = false;
  return () => {
    try {
      const config = readSavedDaemonConfig();
      const saved = config?.storageRoots;
      if (saved !== undefined) persisted = true;
      if (config && config.initialized !== true) return undefined;
      if (!persisted && !inherited) {
        inherited = bind(initial, process.platform === 'linux' && !initial.vm && !initial.backing, hash('environment'));
        return inherited;
      }
      const policy = persisted ? saved : inherited;
      if (!policy || !/^[0-9a-f]{64}$/.test(policy.revision)) return undefined;
      const { vm, backing, scratch } = policy.roots;
      const actual = bind({ vm: vm?.path, backing: backing?.path, scratch: scratch?.path },
        policy.mode === 'native', policy.revision);
      if (isDeepStrictEqual(actual, policy)) return actual;
    } catch { /* Never forward paths or configuration errors to remote callers. */ }
    return undefined;
  };
}

function configRevision(): string {
  const stat = lstatSync(join(OMNITRON_HOME, 'config.json'), { bigint: true });
  if (!stat.isFile()) throw Error('Expected a local configuration file');
  return hash([stat.dev, stat.ino, stat.ctimeNs, stat.mtimeNs, stat.size].map(String));
}

/** No RPC or daemon startup. --check does not even create a lock directory. */
export async function storageRootsCommand({ check, review, native = false, ...paths }:
  Paths & { native?: boolean; check?: boolean; review?: string }) {
  if (!!check === (review !== undefined)) throw Error('Choose either --check or --review <digest>');
  instanceLifecycleSocket();
  const run = async () => {
    const revision = configRevision();
    const policy = bind(paths, native, revision);
    if (review !== undefined && review !== policy.digest)
      throw Error('Storage roots or instance configuration changed. Run --check again.');
    for (const role of storageRootRoles) {
      const root = policy.roots[role];
      if (root) await hostVolume(role, root);
    }
    const saved = readSavedDaemonConfig();
    if (saved?.initialized !== true || bind(paths, native, configRevision()).digest !== policy.digest)
      throw Error('Storage roots or instance configuration changed. Run --check again.');
    if (review !== undefined) writeSavedDaemonConfig({ ...saved, storageRoots: policy });
    return { mode: policy.mode, roots: policy.roots, digest: policy.digest, applied: review !== undefined };
  };
  return check ? run() : withInstanceOperator(run);
}
