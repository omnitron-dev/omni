import { releaseCommand } from '@xec-sh/ops/release';
import { createHash } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { isGitOid } from '../shared/git-oid.js';

/** Metadata reads must not lazily fetch objects, execute text converters or update the index. */
export function readLocalGit(repository: string, args: string[]): Promise<string> {
  return releaseCommand(repository, 'git', args, {
    envMode: 'replace',
    env: { PATH: process.env['PATH'] ?? '', GIT_NO_LAZY_FETCH: '1', GIT_NO_REPLACE_OBJECTS: '1',
      GIT_ALLOW_PROTOCOL: '', GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' },
    timeoutMs: 120_000, outputLimit: 64 * 1024 * 1024,
    onEvent(event) {
      if (event.type === 'command-complete' && event.outputTruncated)
        throw Error('Incomplete Git output during release selection');
    },
  });
}

export async function releaseLocation(projectPath: string): Promise<{ root: string; configuration: string }> {
  const directory = await realpath(projectPath);
  const root = await realpath(await readLocalGit(directory, ['rev-parse', '--show-toplevel']));
  return { root, configuration: path.relative(root, directory).split(path.sep).join('/') };
}

/** Git-relative names are stable across machines. Never put the controller's physical path in a run. */
export function releaseTestScope(configuration: string, workspace: string): string {
  return createHash('sha256').update(JSON.stringify([configuration, workspace])).digest('hex');
}

/** The registration selects a config; its nearest committed pnpm lock selects the build workspace. */
export async function releaseWorkspaceDirectory(repository: string, commit: string, configuration: string): Promise<string> {
  if (!isGitOid(commit) || (configuration && (configuration.includes('\\') ||
    configuration.split('/').some(s => !s || s === '.' || s === '..')))) throw Error('Invalid release source location');
  // Git accepts a unique SHA-256 prefix of SHA-1 length and peels annotated tags.
  if (await readLocalGit(repository, ['rev-parse', '--verify', commit + '^{commit}']) !== commit)
    throw Error('Expected the exact full project commit for the release workspace');
  const candidates = [];
  for (let dir = configuration; ; dir = path.posix.dirname(dir) === '.' ? '' : path.posix.dirname(dir)) {
    candidates.push(path.posix.join(dir, 'pnpm-lock.yaml'));
    if (!dir) break;
  }
  const stdout = await readLocalGit(repository, ['--literal-pathspecs', 'ls-tree', '-z', '--full-tree', commit, '--', ...candidates]);
  const blobs = stdout.split('\0').filter(Boolean).map(line => {
    const tab = line.indexOf('\t'); return [line.slice(tab + 1), line.slice(0, tab)] as const;
  });
  const files = new Map(blobs);
  for (const file of candidates) {
    const object = files.get(file);
    if (object === undefined) continue;
    const blob = /^100(?:644|755) blob (.+)$/.exec(object)?.[1];
    if (!isGitOid(blob) || blob.length !== commit.length) throw Error('Release lock must be a regular committed file: ' + file);
    const dir = path.posix.dirname(file);
    return dir === '.' ? '' : dir;
  }
  throw Error('No committed pnpm-lock.yaml for configuration ' + (configuration || '.') + ' at ' + commit);
}
