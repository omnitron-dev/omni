import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CLI_VERSION } from '../config/defaults.js';
import { ownBuildAt, type BuildStamp } from '../shared/build-stamp.js';
import { processVersion } from '../shared/dto/backend.js';

/** Identify the code making the request, even when the daemon cannot answer. */
export async function requestingCli(moduleUrl = import.meta.url) {
  const filename = fileURLToPath(moduleUrl);
  if (!filename.endsWith('.ts')) {
    return { origin: 'build' as const, ...processVersion(process.pid, CLI_VERSION, ownBuildAt(moduleUrl)) };
  }

  // Only a source invocation can report a checkout. An unstamped dist inside
  // a repository may have been compiled long before its current HEAD.
  const root = path.resolve(path.dirname(filename), '../../../..');
  let stamp: BuildStamp | undefined;
  if (existsSync(path.join(root, '.git')) && filename === path.join(root, 'apps/omnitron/src/cli/identity.ts')) {
    const { describeTree } = await import('../services/bundle-builder.js');
    // A caller can be standing in another repo, including inside its Git hooks.
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
    const tree = await describeTree(root, { ...env, GIT_OPTIONAL_LOCKS: '0' });
    if (tree.commit && tree.sourceTime) {
      stamp = { commit: tree.commit, dirty: tree.dirty, builtAt: tree.sourceTime, timeBasis: 'source' };
    }
  }
  return { origin: 'source' as const, ...processVersion(process.pid, CLI_VERSION, stamp) };
}

export type RequestingCli = Awaited<ReturnType<typeof requestingCli>>;
