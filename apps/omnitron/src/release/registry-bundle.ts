import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { must, runStep } from './build-step.js';
import type { RegistryPackage } from './layout.js';
import { sha256File } from './portable-archive.js';

export interface RegistryBundleOptions {
  registryBundle?: string;
  registryBundleSha256?: string;
}

interface Selection {
  directory: string;
  sha256: string;
  projectCommit: string;
  frameworkCommit: string;
}

/** The path is local to this foreground issuer. It must never be sent to a controller. */
export function selectRegistryBundle(options: RegistryBundleOptions & {
  projectCommit?: string; omniCommit?: string; skipGates?: boolean; publish?: boolean; forPublication?: boolean;
  issuer?: string; previewTests?: boolean; frameworkSource?: unknown; frameworkRepository?: string; frameworkRef?: string;
}, detach = false): Selection | undefined {
  const { registryBundle: directory, registryBundleSha256: sha256, projectCommit, omniCommit: frameworkCommit } = options;
  if (directory === undefined && sha256 === undefined) return undefined;
  if (typeof directory !== 'string' || !path.isAbsolute(directory) || directory.includes('\0') ||
      typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(sha256))
    throw Error('Supply an absolute --registry-bundle directory and the exact --registry-bundle-sha256 digest');
  if (typeof projectCommit !== 'string' || !/^[a-f0-9]{40}$/.test(projectCommit) ||
      typeof frameworkCommit !== 'string' || !/^[a-f0-9]{40}$/.test(frameworkCommit))
    throw Error('--registry-bundle requires full --project-commit and --omni-commit revisions');
  if (detach || options.publish || options.forPublication || options.issuer !== undefined || options.previewTests ||
      options.skipGates || options.frameworkSource !== undefined || options.frameworkRepository !== undefined || options.frameworkRef !== undefined)
    throw Error('--registry-bundle requires a foreground build with committed framework settings and mandatory gates');
  return { directory: path.resolve(directory), sha256, projectCommit, frameworkCommit };
}

async function regularFile(file: string) {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw Error('Expected a regular registry bundle file: ' + path.basename(file));
    return { handle, size: stat.size };
  } catch (error) { await handle.close(); throw error; }
}

const archiveName = ({ integrity }: RegistryPackage) =>
  Buffer.from(integrity.slice('sha512-'.length), 'base64').toString('hex') + '.tgz';

/** Only the lockfile determines file names. The receipt cannot redirect reads or add another package. */
export async function readRegistryBundle(selection: Selection, input: {
  checkout: string; workspace: string; projectCommit: string; packageManager: unknown; packages: readonly RegistryPackage[];
}) {
  const { directory } = selection;
  const store = path.join(directory, 'store'), cache = path.join(directory, 'cache'), archives = path.join(directory, 'archives');
  for (const dir of [directory, archives, store, cache]) {
    if (!(await lstat(dir)).isDirectory()) throw Error('Expected a registry bundle directory without symlinks: ' + dir);
  }
  const { handle, size } = await regularFile(path.join(directory, 'bundle.json'));
  let bytes: Buffer;
  try {
    if (size > 1024 * 1024) throw Error('Registry bundle receipt exceeds 1 MiB');
    bytes = await handle.readFile();
  } finally { await handle.close(); }
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  if (sha256 !== selection.sha256) throw Error('Registry bundle receipt differs from --registry-bundle-sha256');
  const receipt = JSON.parse(bytes.toString('utf8'));
  if (receipt?.protocol !== 1 || receipt.projectCommit !== selection.projectCommit || receipt.projectCommit !== input.projectCommit ||
      receipt.frameworkCommit !== selection.frameworkCommit || receipt.workspace !== (input.workspace || '.'))
    throw Error('Registry bundle protocol, workspace or commits differ from the selected release');
  if (receipt.platform !== 'linux' || receipt.arch !== 'x64' || receipt.platform !== os.platform() || receipt.arch !== os.arch())
    throw Error('The registry bundle requires a matching Linux x64 issuer');
  const pnpm: unknown = receipt.pnpm;
  if (typeof pnpm !== 'string' || !/^12\.\d+\.\d+$/.test(pnpm) || input.packageManager !== 'pnpm@' + pnpm)
    throw Error('Registry bundle pnpm differs from the committed packageManager');
  if (receipt.lockSha256 !== await sha256File(path.join(input.checkout, 'pnpm-lock.yaml')))
    throw Error('Registry bundle differs from the committed pnpm-lock.yaml');
  const expected = new Map(input.packages.map(pkg => [pkg.name, pkg]));
  if (!Array.isArray(receipt.archives) || !expected.size || expected.size !== receipt.archives.length)
    throw Error('Registry bundle inventory differs from the framework lock');
  for (const entry of receipt.archives) {
    const pkg = expected.get(entry?.name);
    if (!pkg || pkg.version !== entry.version || pkg.integrity !== entry.integrity)
      throw Error('Registry bundle has an unexpected, duplicate or mismatched archive');
    expected.delete(pkg.name);
  }
  const files = new Set(await readdir(archives));
  if (files.size !== input.packages.length || input.packages.some(pkg => !files.has(archiveName(pkg))))
    throw Error('Registry bundle archive files differ from the framework lock');
  const env = { XDG_CACHE_HOME: cache, PNPM_CONFIG_CACHE_DIR: path.join(cache, 'pnpm'), PNPM_CONFIG_STORE_DIR: store,
    PNPM_CONFIG_OFFLINE: 'true', COREPACK_ENABLE_NETWORK: '0' };
  return {
    sha256, env,
    installArgs: ['install', '--offline', '--frozen-lockfile', '--store-dir', store],
    async checkPnpm(buildEnv: NodeJS.ProcessEnv, logFile: string, signal?: AbortSignal) {
      const actual = await must('pnpm version check', runStep('pnpm', ['--version'], {
        cwd: input.checkout, env: { ...buildEnv, ...env }, logFile, timeoutMs: 30_000, ...(signal && { signal }),
      }), logFile);
      if (actual.stdout.trim() !== pnpm) throw Error('Issuer pnpm differs from the registry bundle, expected ' + pnpm);
    },
    async archive(pkg: RegistryPackage) {
      const file = await regularFile(path.join(archives, archiveName(pkg)));
      return file.handle.createReadStream();
    },
  };
}

export type RegistryBundle = Awaited<ReturnType<typeof readRegistryBundle>>;
