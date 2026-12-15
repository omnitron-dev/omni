import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { assertReleaseHead, registryArtifactMatches, releaseTag } from '@xec-sh/ops/release';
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

// Xec journals the intent before npm and a result afterwards. Only a known
// authorization refusal permits another upload without observing the first.
const rejected = new Set(['E401', 'ENEEDAUTH', 'E403', 'EOTP']);
export async function uploadProgress(prepared, registry) {
  const entries = new Map(prepared.artifacts.map(a => [a.name, a]));
  const file = path.join(path.dirname(prepared.artifacts[0].file), 'publication.jsonl');
  const journal = await optionalFile(file);
  const states = new Map();
  for (const line of journal?.split('\n') ?? []) {
    if (!line.trim()) continue;
    const record = JSON.parse(line);
    if (record.registry !== registry) continue;
    const artifact = entries.get(record.name);
    if (!artifact || !['dispatching', 'awaiting-registry', 'registry-confirmed', 'unconfirmed'].includes(record.state) ||
        (record.state !== 'unconfirmed' || record.integrity !== undefined) && record.integrity !== artifact.integrity)
      throw Error('Publication journal differs from the accepted archives');
    states.set(record.name, record);
  }
  const result = { registry, total: entries.size, confirmed: 0, waiting: [], uncertain: [], rejected: [], unattempted: 0 };
  for (const name of entries.keys()) {
    const record = states.get(name);
    if (!record) result.unattempted++;
    else if (record.state === 'registry-confirmed') result.confirmed++;
    else if (record.state === 'awaiting-registry') result.waiting.push(name);
    else if (record.state === 'unconfirmed' && rejected.has(record.code)) result.rejected.push({ name, code: record.code });
    else result.uncertain.push(name);
  }
  return result;
}

// The shared driver already recognizes confirmed/staged uploads. If the
// publisher died mid-request, an eventual-consistency 404 must not cause a
// second PUT, including if the registry changes between preflight and submit.
export async function reconcileUploads(root, prepared, registry, run) {
  const { uncertain } = await uploadProgress(prepared, registry);
  if (!uncertain.length) return run;
  const blocked = new Set();
  for (const artifact of prepared.artifacts) {
    if (!uncertain.includes(artifact.name)) continue;
    if (!await registryArtifactMatches(root, artifact, { registry, run }))
      throw Error('Upload outcome unknown for ' + artifact.name + '@' + artifact.version +
        '. No new upload sent. Inspect the registry and retry this release after visibility is restored.');
    blocked.add(artifact.file);
  }
  return (cwd, executable, args, options) => {
    if (executable === 'npm' && args[0] === 'publish' && blocked.has(args[1]))
      throw Error('Refusing to repeat an interrupted upload');
    return run(cwd, executable, args, options);
  };
}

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
