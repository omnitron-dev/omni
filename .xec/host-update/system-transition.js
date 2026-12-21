import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { releaseCommand } from '@xec-sh/ops/release';
import { githubQualification } from '../github-qualification.mjs';
import { retainNativeRuntime } from '../native-delivery.mjs';
import policy from '../release-policy.mjs';
import { verifyRuntimeArtifact } from '../../apps/omnitron/src/shared/runtime-artifact.ts';
import { digest, uuid } from './inventory.js';

const revision = value => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);
const positive = value => Number.isSafeInteger(value) && value > 0;
const read = async file => JSON.parse(await fs.readFile(file, 'utf8'));
const runtimeRoot = (dir, commit) => path.join(dir, 'omnitron-handoff-' + commit);

export function reviewInputs(builds, operator, node) {
  if (!Array.isArray(builds) || builds.length !== 3 || !revision(operator) ||
      !policy.qualification.nodes.includes(node) ||
      builds.some((pin, i) => pin?.schema !== 1 || !revision(pin.commit) || !revision(pin.previous) ||
        pin.previous === pin.commit || pin.commit === operator || pin.platform !== 'linux' ||
        pin.arch !== 'x64' || pin.node !== 'v' + node || !digest(pin.archive) || !digest(pin.runtime) ||
        !positive(pin.bytes) || !positive(pin.runId) || !positive(pin.attempt) ||
        (i > 0 && pin.previous !== builds[i - 1].commit)) ||
      ['runtime', 'commit', 'archive', 'runId'].some(key => new Set(builds.map(pin => pin[key])).size !== 3))
    throw Error('Expected consecutive, independently qualified Linux builds and a separate operator');
}

export function checkRoundTrip(result, builds, operatorDigest) {
  const proof = (record, count, step) => record?.stacks === count && record.applications === count &&
    digest(record.hostReview) && digest(record.review) &&
    Array.isArray(record.revisions) && record.revisions.length === 3 &&
    record.revisions.every((value, i) => Number.isSafeInteger(value) && value > 0 && value === record.revisions[0] + i * step);
  if (result?.schema !== 2 || result.applied !== true || result.restored !== true ||
      !proof(result.mixed, 2, 1) || !proof(result.retained, 3, 0) ||
      new Set([result.mixed.hostReview, result.mixed.review, result.retained.hostReview, result.retained.review]).size !== 4 ||
      result.retained.revisions[0] !== result.mixed.revisions[2] + 1 ||
      !Number.isSafeInteger(result.finalRevision) || result.finalRevision !== result.retained.revisions[2] + 1 ||
      result.owner !== builds[0].runtime || result.backend !== builds[1].runtime ||
      result.target !== builds[2].runtime || !digest(operatorDigest) || result.operator !== operatorDigest)
    throw Error('Expected a verified system transition and return with the same four builds');
}

export async function restoreBuild(pin, operator, localRuntime, directory, provider, retain = retainNativeRuntime) {
  const context = { previous: pin.previous, commit: pin.commit, node: pin.node.slice(1), name: 'Qualified system runtime',
    observeOnly: true, receiver: { runId: pin.runId, digest: pin.runtime, candidate: operator } };
  const evidence = await provider.native(context, { runId: pin.runId, workflowCommit: pin.commit });
  if (evidence.id !== pin.runId || evidence.attempt !== pin.attempt ||
      evidence.commit !== pin.commit || evidence.workflowCommit !== pin.commit)
    throw Error('Pinned workflow revision or qualification attempt changed');
  // Never use a cached runtime as a substitute for a newly downloaded artifact.
  const scratch = await fs.mkdtemp(path.join(directory, 'qualified-'));
  const runtime = await retain({ directory: path.join(scratch, 'native'), localRuntime, readerCommit: operator,
    context, evidence, download: async destination => {
      await provider.downloadNative(context, evidence, destination);
      const receipt = await read(path.join(destination, 'NATIVE.json'));
      if (!isDeepStrictEqual(receipt, pin)) throw Error('Downloaded NATIVE.json differs from the reviewed build');
    } });
  const root = runtimeRoot(directory, pin.commit);
  await fs.rename(runtime, root);
  await fs.copyFile(path.join(scratch, 'native/NATIVE.json'), root + '.json', fs.constants.COPYFILE_EXCL);
}

export async function qualifySystemTransition(operation, env = process.env) {
  const { RUNNER_TEMP: temp, OPERATOR: operator, TARGET_NODE: node, QUALIFICATION: intent } = env;
  if (!['restore', 'verify'].includes(operation) || process.platform !== 'linux' || process.arch !== 'x64' ||
      process.getuid() === 0 || !path.isAbsolute(temp) || !uuid(intent) || node !== process.versions.node ||
      env.GITHUB_ACTIONS !== 'true' || env.GITHUB_REPOSITORY !== policy.repository ||
      env.GITHUB_REF !== 'refs/heads/' + policy.branch || !revision(env.GITHUB_SHA))
    throw Error('Use the isolated system transition workflow on the primary branch');
  const builds = await read(new URL('./system-transition-builds.json', import.meta.url));
  reviewInputs(builds, operator, node);
  const root = process.cwd();
  const operatorRoot = runtimeRoot(temp, operator);
  const reader = await verifyRuntimeArtifact(operatorRoot);
  const stamp = await read(path.join(operatorRoot, 'packages/0/dist/BUILD.json'));
  if (stamp.commit !== operator || stamp.dirty !== false || reader.platform !== 'linux' || reader.arch !== 'x64' ||
      reader.nodeVersion !== process.version || builds.some(pin => pin.runtime === reader.sha256))
    throw Error('Expected a clean, distinct operator built from the requested commit');
  if (operation === 'restore') {
    const provider = githubQualification({ root, policy, run: releaseCommand });
    for (const pin of builds) await restoreBuild(pin, operator, operatorRoot, temp, provider);
    return;
  }
  for (const pin of builds) {
    const runtime = runtimeRoot(temp, pin.commit);
    await verifyRuntimeArtifact(runtime, pin.runtime);
    if (!isDeepStrictEqual(await read(runtime + '.json'), pin)) throw Error('Retained runtime receipt changed');
  }
  const file = path.join(temp, 'system-transition.json');
  const stat = await fs.lstat(file);
  if (!stat.isFile() || stat.size > 1024 * 1024) throw Error('Invalid system transition result file');
  const bytes = await fs.readFile(file);
  const result = JSON.parse(bytes.toString('utf8'));
  checkRoundTrip(result, builds, reader.sha256);
  const summary = { schema: 2, intent, workflow: env.GITHUB_SHA, run: env.GITHUB_RUN_ID, attempt: env.GITHUB_RUN_ATTEMPT,
    mixed: result.mixed, retained: result.retained, finalRevision: result.finalRevision,
    operator, operatorDigest: reader.sha256, builds, applied: true, restored: true,
    resultSha256: createHash('sha256').update(bytes).digest('hex') };
  await fs.writeFile(path.join(temp, 'system-transition-proof.json'), JSON.stringify(summary, null, 2) + '\n',
    { flag: 'wx', mode: 0o600 });
}
