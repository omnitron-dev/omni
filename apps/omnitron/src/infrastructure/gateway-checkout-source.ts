import { execFile } from 'node:child_process';
import { lstat, realpath } from 'node:fs/promises';
import { devNull } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { isDeepStrictEqual, promisify } from 'node:util';
import { matchesGitBlob } from '../release/source-data.js';
import { readLocalGit } from '../release/workspace-source.js';
import { isSafeRelativePath, MAX_PAYLOAD_BYTES, type ConfigFile } from './config-payload.js';
import { gatewayFiles } from './gateway-lua.js';
import { readGatewayTree } from './gateway-lua-selection.js';
import { GatewayReviewRefused } from './existing-containers.js';

const exec = promisify(execFile);
const fullId = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const gitOptions = ['--literal-pathspecs', '--no-replace-objects', '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=' + devNull];
const maxFiles = 1024;
type Entry = { path: string; mode: string; oid: string; size: number };

function safeName(name: string) {
  return isSafeRelativePath(name) && !/[\\:\p{Cc}\uFFFD]/u.test(name);
}

async function checkoutRoot(root: string, prefix: string) {
  let path = root;
  for (const segment of ['', ...prefix.split('/')]) {
    path = join(path, segment);
    const st = await lstat(path);
    if (!st.isDirectory() || st.uid !== process.getuid?.() || (st.mode & 0o022) || await realpath(path) !== path)
      throw Error('Untrusted gateway checkout directory');
  }
  const metadata = await lstat(join(root, '.git'));
  if (!(metadata.isDirectory() || metadata.isFile()) || metadata.uid !== process.getuid?.() || (metadata.mode & 0o022))
    throw Error('Untrusted gateway repository');
}

async function entries(root: string, prefix: string, commit: string): Promise<Entry[]> {
  const listing = await readLocalGit(root, [...gitOptions, 'ls-tree', '-rzl', '--full-tree', commit, '--', prefix]);
  if (!listing.endsWith('\0') || listing.length > maxFiles * 1024) throw Error('Missing or oversized gateway tree');
  const rows = listing.slice(0, -1).split('\0');
  if (rows.length > maxFiles) throw Error('Too many gateway files');
  let total = 0;
  return rows.map(row => {
    const tab = row.indexOf('\t'), name = row.slice(tab + 1);
    const [mode, kind, oid, length] = row.slice(0, tab).split(/ +/);
    const path = name.slice(prefix.length + 1), size = Number(length);
    if (!name.startsWith(prefix + '/') || !safeName(path) || (mode !== '100644' && mode !== '100755') ||
        kind !== 'blob' || !oid || !fullId.test(oid) || oid.length !== commit.length ||
        !Number.isSafeInteger(size) || size < 0 || size > 1024 * 1024 || (total += size) > MAX_PAYLOAD_BYTES)
      throw Error('Expected bounded regular files in the committed gateway tree');
    return { path, mode, oid, size };
  });
}

// Metadata reads trim whitespace. Read the actual blobs as one size-bounded binary
// batch instead, retaining the exact line endings, BOM and any trailing spaces.
async function committedFiles(root: string, files: Entry[]): Promise<ConfigFile[]> {
  const expected = files.map(({ oid, size }) => oid + ' blob ' + size + '\n');
  const limit = files.reduce((n, file, i) => n + expected[i]!.length + file.size + 1, 0);
  const pending = exec('git', [...gitOptions, 'cat-file', '--batch'], {
    cwd: root, encoding: 'buffer', maxBuffer: Math.max(4096, limit), timeout: 15_000, shell: false,
    env: { PATH: process.env['PATH'] ?? '', GIT_ALLOW_PROTOCOL: '', GIT_NO_LAZY_FETCH: '1',
      GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: devNull },
  });
  let inputFailed = false;
  pending.child.stdin!.on('error', () => { inputFailed = true; });
  pending.child.stdin!.end(files.map(file => file.oid + '\n').join(''));
  const { stdout } = await pending;
  if (inputFailed || stdout.length !== limit) throw Error('Incomplete gateway object data');
  let offset = 0;
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  return gatewayFiles(files.map(({ path, mode, size, oid }, i) => {
    const header = expected[i]!, start = offset + header.length, end = start + size;
    const bytes = stdout.subarray(start, end);
    if (stdout.toString('utf8', offset, start) !== header || stdout[end] !== 10 || !matchesGitBlob(bytes, oid))
      throw Error('Gateway bytes differ from the requested Git object');
    offset = end + 1;
    return { path, mode: mode.slice(2), content: decoder.decode(bytes) };
  }));
}

/** Only the mounted project's gateway subtree must be clean. Check the index
 * and the physical tree independently, without invoking Git clean filters or
 * trusting stat caches, ignore rules, core.fileMode or assume-unchanged bits. */
export async function readGatewayCheckout(root: string, directory: string, sourceCommit: string, targetCommit: string):
  Promise<{ source: ConfigFile[]; target: ConfigFile[] }> {
  const prefix = relative(root, directory);
  if (resolve(root) !== root || !isAbsolute(directory) || join(root, prefix) !== directory || !safeName(prefix) ||
      ![sourceCommit, targetCommit].every(id => typeof id === 'string' && fullId.test(id)) || sourceCommit === targetCommit)
    throw Error('Expected a gateway directory below the registered root and two distinct full commits');

  async function checkHead() {
    await checkoutRoot(root, prefix);
    const refs = await readLocalGit(root, [...gitOptions, 'rev-parse', '--show-toplevel', '--revs-only',
      'HEAD', sourceCommit + '^{commit}', targetCommit + '^{commit}', '--']);
    if (refs !== [root, targetCommit, sourceCommit, targetCommit].join('\n'))
      throw Error('Gateway checkout requires the registered repository at the exact target commit');
  }

  await checkHead();
  const source = await committedFiles(root, await entries(root, prefix, sourceCommit));
  const next = await entries(root, prefix, targetCommit);
  const target = await committedFiles(root, next);
  const live = await readGatewayTree(directory);
  const index = await readLocalGit(root, [...gitOptions, 'ls-files', '--stage', '-z', '--', prefix]);
  if (index !== next.map(f => f.mode + ' ' + f.oid + ' 0\t' + prefix + '/' + f.path + '\0').join(''))
    throw Error('Gateway index differs from the target commit');
  if (!isDeepStrictEqual(live, target)) {
    // Git can report a clean checkout even if umask changed 0644 to 0600.
    // Only these fixed diagnostics may cross the checkout review boundary.
    const modesOnly = live.length === target.length && live.every(({ path, content }, position) =>
      path === target[position]?.path && content === target[position]?.content);
    throw new GatewayReviewRefused(modesOnly
      ? 'Gateway checkout files or modes differ from the target commit: check physical file permissions (0644 or 0755) and umask'
      : 'Gateway checkout files or modes differ from the target commit');
  }
  await checkHead();
  return { source, target };
}
