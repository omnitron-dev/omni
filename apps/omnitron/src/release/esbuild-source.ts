import { execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import { posix } from 'node:path';
import { promisify } from 'node:util';
import { realpath } from 'node:fs/promises';
import { digest, encoded } from '../../data/operations/recovery-observations.js';
import { sha256File } from './portable-archive.js';
import { matchesGitBlob } from './source-data.js';
import { readLocalGit } from './workspace-source.js';

const exec = promisify(execFile);
const limit = 4 * 1024 * 1024;
const objects = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

export function relativeName(file: string) {
  return typeof file === 'string' && file.length <= 512 && file.split('/').every(p =>
    /^[\w@-][\w@.-]*$/.test(p) && !p.endsWith('.') && p.toLowerCase() !== 'node_modules');
}

export interface EsbuildSource {
  /** Absolute registered Git root. No files are loaded from its working tree. */
  readonly repository: string;
  readonly commit: string;
  /** Git-relative pnpm root and workspace-relative application package. */
  readonly workspace: string;
  readonly directory: string;
}

/** Keep the lookup confined to regular files of one immutable tree. In
 * particular, a sibling package may be imported without following a symlink
 * or letting a deleted module resolve through the operator's checkout. */
export async function committedInputs({ repository, commit, workspace, directory }: EsbuildSource) {
  if (typeof commit !== 'string' || !objects.test(commit) || (workspace !== '.' && !relativeName(workspace)) ||
      (directory !== '.' && !relativeName(directory)) || await realpath(repository) !== repository ||
      await readLocalGit(repository, ['rev-parse', '--show-toplevel']) !== repository ||
      await readLocalGit(repository, ['cat-file', '-t', commit]) !== 'commit')
    throw Error('Expected an exact local esbuild source');
  const listing = await readLocalGit(repository, ['--literal-pathspecs', 'ls-tree', '--full-tree', '-rzl', commit, '--', workspace]);
  const prefix = workspace === '.' ? '' : workspace + '/';
  const table = new Map<string, { mode: string; oid: string; size: number }>();
  const spellings = new Map<string, string>();
  for (const line of listing.split('\0')) {
    if (!line) continue;
    const tab = line.indexOf('\t'), file = line.slice(tab + 1);
    const [mode, , oid, length] = line.slice(0, tab).split(/ +/);
    if (!mode || !oid || !objects.test(oid) || !file.startsWith(prefix)) throw Error('Invalid Git tree');
    const name = file.slice(prefix.length);
    if (!name || name.startsWith('/') || table.has(name)) throw Error('Ambiguous Git entry');
    for (let key = name; key !== '.'; key = posix.dirname(key)) {
      const folded = key.normalize('NFC').toLowerCase();
      const previous = spellings.get(folded);
      if (previous !== undefined && previous !== key) throw Error('Ambiguous Git source spelling');
      if (previous) break;
      spellings.set(folded, key);
    }
    table.set(name, { mode, oid, size: Number(length) });
  }
  const cache = new Map<string, Promise<Buffer>>();
  let total = 0;
  const read = async (file: string) => {
    const ref = table.get(file);
    if (!relativeName(file) || !ref || ref.mode !== '100644' || !Number.isSafeInteger(ref.size) || ref.size < 0 || ref.size > limit)
      throw Error('Expected a bounded, tracked regular input: ' + file);
    const previous = cache.get(file);
    if (previous) return previous;
    if (cache.size >= 1024 || (total += ref.size) > 32 * 1024 * 1024) throw Error('Too many esbuild inputs');
    const value = exec('git', ['--no-replace-objects', 'cat-file', 'blob', ref.oid], {
      cwd: repository, encoding: 'buffer', maxBuffer: limit, timeout: 15_000,
      env: { PATH: process.env['PATH'] ?? '', GIT_ALLOW_PROTOCOL: '', GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1' },
    }).then(({ stdout }) => {
      if (stdout.length !== ref.size || !matchesGitBlob(stdout, ref.oid)) throw Error('Different Git object bytes');
      return stdout;
    });
    cache.set(file, value);
    return value;
  };
  // Aliases on case-insensitive hosts, nested code-generation settings and
  // implicit compiler configuration must not change the replay.
  const config = new Set<string>();
  for (const name of table.keys()) {
    if (/^(?:.*\/)?(?:tsconfig|jsconfig)\.json$/i.test(name) && name !== 'tsconfig.json') config.add(name.toLowerCase());
  }
  const readModule = async (file: string) => {
    if (!relativeName(file)) throw Error('Invalid esbuild input name');
    for (let d = posix.dirname(file); d !== '.'; d = posix.dirname(d)) {
      if (config.has(d.toLowerCase() + '/tsconfig.json') || config.has(d.toLowerCase() + '/jsconfig.json'))
        throw Error('Nested esbuild configuration');
    }
    return read(file);
  };
  return { read, readModule, has: (file: string) => table.has(file) };
}

/** Pin the verifier's own compiler, not a command, resolver or plugin supplied by an application. */
export async function compilerIdentity() {
  if (process.env['ESBUILD_BINARY_PATH']) throw Error('No esbuild binary override is permitted');
  const { version } = await import('esbuild');
  const resolve = createRequire(import.meta.url).resolve;
  const api = resolve('esbuild');
  const binary = createRequire(api).resolve('@esbuild/' + process.platform + '-' + process.arch + '/bin/esbuild');
  const toolchain = {
    platform: process.platform, arch: process.arch, node: process.version, abi: process.versions.modules,
    nodeSha256: await sha256File(process.execPath), esbuild: version, apiSha256: await sha256File(api),
    binarySha256: await sha256File(binary),
  };
  return { toolchain, toolchainSha256: digest(encoded(toolchain)) };
}
