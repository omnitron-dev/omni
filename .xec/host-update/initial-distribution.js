import fs from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { releaseCommand } from '@xec-sh/ops/release';
import { githubQualification } from '../github-qualification.mjs';
import { retainNativeRuntime } from '../native-delivery.mjs';
import policy from '../release-policy.mjs';
import { publishedPlatform } from '../release/published.js';
import { verifyRuntimeArtifact } from '../../apps/omnitron/src/shared/runtime-artifact.ts';
import { readInput } from './tree-verifier.js';

const sha = value => typeof value === 'string' && /^[0-9a-f]{40}$/.test(value);
const read = async (file, signal) => JSON.parse(await readInput(file, 16_384, signal));

// Write once. A crash before the directory sync may leave an unreadable
// request, but can never cause the provider to submit an unrecorded dispatch.
async function remember(file, value) {
  const fd = await fs.open(file, 'wx', 0o600);
  try { await fd.writeFile(JSON.stringify(value)); await fd.sync(); }
  finally { await fd.close(); }
  const parent = await fs.open(path.dirname(file), 'r');
  try { await parent.sync(); } finally { await parent.close(); }
}

async function existing(file, signal) {
  try { await fs.lstat(file); }
  catch (error) { if (error.code === 'ENOENT') return; throw error; }
  return read(file, signal);
}

// Persist the intent before dispatch, and the exact successful attempt before
// transfer. Never reuse a different attempt under an existing qualification.
export async function qualifyInitial({ commit, previous, work, readerArtifact, localRuntime, signal, root },
  { provider = githubQualification({ root, policy, run: releaseCommand, progress: console.error }),
    retain = retainNativeRuntime, published = publishedPlatform, verify = verifyRuntimeArtifact } = {}) {
  if (!sha(commit) || !sha(previous) || previous === commit ||
      !/^[a-f0-9]{64}$/.test(readerArtifact)) throw Error('Expected distinct full commits and a native reader digest');
  signal?.throwIfAborted();
  const node = '24.10.0';
  const key = { commit, previous, node, readerArtifact };
  const request = path.join(work, 'request.json'), selected = path.join(work, 'qualified.json');
  const run = path.join(work, 'run.json');
  const saved = await existing(request, signal), pinned = await existing(selected, signal);
  const receipt = await existing(run, signal);
  if ((saved !== undefined && (!isDeepStrictEqual(saved?.key, key) ||
        !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(saved?.dispatch?.intent) ||
        saved.dispatch.workflowCommit !== commit)) ||
      (receipt !== undefined && (!saved || receipt?.intent !== saved.dispatch.intent ||
        !Number.isSafeInteger(receipt.id) || receipt.id <= 0)) ||
      (pinned !== undefined && (!receipt || !isDeepStrictEqual(pinned?.key, key) ||
        pinned.intent !== receipt.intent || pinned.id !== receipt.id)))
    throw Error('Initial distribution request differs from the selected revisions or reader');
  const reader = await verify(localRuntime, readerArtifact);
  const stamp = await read(path.join(localRuntime, 'packages/0/dist/BUILD.json'), signal);
  if (reader.platform !== process.platform || reader.arch !== process.arch || reader.nodeVersion !== process.version ||
      !sha(stamp.commit) || stamp.dirty !== false) throw Error('Expected an independently verified native SDK');
  const context = { commit, previous, node, signal, name: 'Initial Linux distribution' };
  let intent = saved?.dispatch?.intent;
  const evidence = await provider.native(context, saved && {
    ...saved.dispatch, ...(receipt && { runId: receipt.id }),
  }, async dispatch => {
    if (!intent) {
      await remember(request, { key, dispatch });
      intent = dispatch.intent;
    } else {
      if (intent !== dispatch.intent || !Number.isSafeInteger(dispatch.runId) || dispatch.runId < 1)
        throw Error('Native qualification dispatch changed');
      await remember(run, { intent, id: dispatch.runId });
    }
  });
  const { id, attempt } = evidence;
  if (!intent || !Number.isSafeInteger(id) || id < 1 || !Number.isSafeInteger(attempt) || attempt < 1 ||
      evidence.commit !== commit || evidence.workflowCommit !== commit ||
      !isDeepStrictEqual(await existing(run, signal), { intent, id }))
    throw Error('Unexpected native qualification identity');
  const selection = { key, intent, id, attempt };
  if (!pinned) await remember(selected, selection);
  else if (!isDeepStrictEqual(pinned, selection)) throw Error('Native qualification attempt changed');
  const directory = path.join(work, 'distribution');
  const source = await retain({ directory, localRuntime, readerArtifact, readerCommit: stamp.commit,
    context, evidence, download: destination => provider.downloadNative(context, evidence, destination) });
  const proof = await read(path.join(directory, 'NATIVE.json'), signal);
  if (proof.commit !== commit || proof.previous !== previous || proof.node !== 'v' + node ||
      proof.platform !== 'linux' || proof.arch !== 'x64' || proof.runId !== id || proof.attempt !== attempt ||
      !/^[a-f0-9]{64}$/.test(proof.runtime)) throw Error('Inconsistent initial distribution proof');
  await provider.ci({ ...context, name: 'Source CI' });
  const { version } = JSON.parse(await fs.readFile(path.join(root, 'apps/omnitron/package.json'), 'utf8'));
  const release = await published(root, version);
  if (release.commit !== commit) throw Error('Published release differs from the native qualification');
  signal?.throwIfAborted();
  return { source, artifact: proof.runtime };
}
