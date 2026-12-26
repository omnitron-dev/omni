import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { assertReleaseHead, publicationProgress as uploadProgress, releaseTag } from '@xec-sh/ops/release';
import { verifyPreparationRequest } from '../github-qualification.mjs';
import policy from '../release-policy.mjs';
import { verifyPublicationPreparation } from './build.js';

async function optionalFile(file) {
  return readFile(file, 'utf8').catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
}

export async function preparationDispatch(root, version, commit) {
  releaseTag(version);
  if (!/^[a-f0-9]{40}$/.test(commit)) throw Error('Invalid preparation commit');
  const file = path.join(root, '.release-artifacts', version, 'dispatch-' + commit + '.json');
  const text = await optionalFile(file);
  return { file, saved: text === undefined ? undefined : verifyPreparationRequest(JSON.parse(text), { version, commit }) };
}

export { uploadProgress };

// This is a read-only local snapshot, even while the publisher holds the lock.
// Only --published attests to the current remote state.
export async function releaseProgress(root, { version, commit, packages }, registry) {
  const { saved } = await preparationDispatch(root, version, commit);
  const directory = path.join(root, '.release-artifacts', version, commit);
  const result = { version, commit, packages: packages.length, localOnly: true };
  if (saved) result.dispatch = { intent: saved.intent, runId: saved.runId,
    url: saved.runId && 'https://github.com/' + policy.repository + '/actions/runs/' + saved.runId };
  if (await optionalFile(path.join(directory, 'release.json')) === undefined) {
    const producer = await optionalFile(path.join(directory, 'producer.json'));
    return { ...result, phase: saved ? 'waiting-for-preparation' : producer ? 'awaiting-acceptance' : 'no-sealed-archives' };
  }
  const { prepared, publication } = await verifyPublicationPreparation(root, version);
  if (prepared.commit !== commit) throw Error('Release source changed during inspection');
  const tagged = Boolean(await assertReleaseHead(root, version));
  const uploads = await uploadProgress(prepared, registry);
  const phase = !tagged ? 'awaiting-tag' : uploads.confirmed === uploads.total ? 'registry-receipts-complete'
    : uploads.unattempted === uploads.total ? 'prepared' : 'partial-publication';
  return { ...result, phase, publication, uploads };
}
