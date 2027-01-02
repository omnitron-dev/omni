import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { releaseCommand } from '@xec-sh/ops/release';
import { githubQualification } from '../github-qualification.mjs';
import { retainNativeRuntime } from '../native-delivery.mjs';
import policy from '../release-policy.mjs';
import qualified from '../../apps/omnitron/src/shared/qualified-system-operator.json' with { type: 'json' };
import { verifyRuntimeArtifact } from '../../apps/omnitron/src/shared/runtime-artifact.ts';
import { directSequence } from '../../apps/omnitron/src/shared/direct-rehearsal.ts';
import { digest, uuid } from './inventory.js';
import { readInventory, rehearsalBuilds, rehearsalInputs, stageInventory, usesReceiverChain } from './receiver-rehearsal.js';
import { readInput, sha256 } from './tree-verifier.js';
import { forwardProof } from './forward-proof.js';
import { userEvidence } from './user-rehearsal.js';

const revision = value => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);
const positive = value => Number.isSafeInteger(value) && value > 0;
const read = async file => JSON.parse(await fs.readFile(file, 'utf8'));
const runtimeRoot = (dir, commit) => path.join(dir, 'omnitron-handoff-' + commit);

export function reviewInputs(builds, operator, node, direct = false) {
  const count = direct ? 2 : 3;
  if (!Array.isArray(builds) || builds.length !== count || !revision(operator) ||
      !policy.qualification.nodes.includes(node) ||
      builds.some((pin, i) => pin?.schema !== 1 || !revision(pin.commit) || !revision(pin.previous) ||
        pin.previous === pin.commit || pin.commit === operator || pin.platform !== 'linux' ||
        pin.arch !== 'x64' || pin.node !== 'v' + node || !digest(pin.archive) || !digest(pin.runtime) ||
        !positive(pin.bytes) || pin.bytes > 2 * 1024 ** 3 || Object.keys(pin).length !== 11 ||
        !positive(pin.runId) || !positive(pin.attempt) ||
        (i > 0 && pin.previous !== builds[i - 1].commit)) ||
      ['runtime', 'commit', 'archive', 'runId'].some(key => new Set(builds.map(pin => pin[key])).size !== count))
    throw Error('Expected consecutive, independently qualified Linux builds and a separate operator');
}

export function checkRoundTrip(result, builds, operatorDigest) {
  const proof = (record, count, step) => record?.stacks === count && record.applications === count &&
    digest(record.hostReview) && digest(record.review) &&
    Array.isArray(record.revisions) && record.revisions.length === 3 &&
    record.revisions.every((value, i) => Number.isSafeInteger(value) && value > 0 && value === record.revisions[0] + i * step);
  if (builds.length === 2) {
    if (result?.schema !== 3 || result.applied !== true || result.restored !== true ||
        !directSequence.safeParse(result).success ||
        result.owner !== builds[0].runtime || result.backend !== builds[0].runtime || result.target !== builds[1].runtime ||
        !digest(operatorDigest) || result.operator !== operatorDigest || builds.some(item => item.runtime === operatorDigest))
      throw Error('Expected a direct replacement and a verified return of all three roles and stacks');
    return;
  }
  if (result?.schema !== 2 || result.applied !== true || result.restored !== true ||
      !proof(result.mixed, 2, 1) || !proof(result.retained, 3, 0) ||
      new Set([result.mixed.hostReview, result.mixed.review, result.retained.hostReview, result.retained.review]).size !== 4 ||
      result.retained.revisions[0] !== result.mixed.revisions[2] + 1 ||
      !Number.isSafeInteger(result.finalRevision) || result.finalRevision !== result.retained.revisions[2] + 1 ||
      result.owner !== builds[0].runtime || result.backend !== builds[1].runtime ||
      result.target !== builds[2].runtime || !digest(operatorDigest) || result.operator !== operatorDigest)
    throw Error('Expected a verified system transition and return with the same four builds');
}

async function reviewedBuild(pin, operator, provider) {
  const context = { previous: pin.previous, commit: pin.commit, node: pin.node.slice(1), name: 'Qualified system runtime',
    observeOnly: true, receiver: { runId: pin.runId, digest: pin.runtime, candidate: operator } };
  const evidence = await provider.native(context, { runId: pin.runId, workflowCommit: pin.commit });
  if (evidence.id !== pin.runId || evidence.attempt !== pin.attempt ||
      evidence.commit !== pin.commit || evidence.workflowCommit !== pin.commit)
    throw Error('Pinned workflow revision or qualification attempt changed');
  return { context, evidence };
}

// A rerun can leave a previous attempt's archive downloadable. Validate
// the authoritative run before compiling, then read it again at restore.
export async function preflightBuilds(inputs, operator, provider) {
  if (inputs.some(({ pin }) => pin.commit === operator))
    throw Error('The operator cannot be its own inventory reader');
  await Promise.all(inputs.map(async ({ pin }) => {
    await reviewedBuild(pin, operator, provider);
    await provider.preflightNative(pin);
  }));
}

export async function restoreBuild(pin, operator, localRuntime, directory, provider, retain = retainNativeRuntime) {
  const { context, evidence } = await reviewedBuild(pin, operator, provider);
  // Never use a cached runtime as a substitute for a newly downloaded artifact.
  const scratch = await fs.mkdtemp(path.join(directory, 'qualified-'));
  const runtime = await retain({ directory: path.join(scratch, 'native'), localRuntime, readerCommit: operator, checkoutReader: true,
    context, evidence, download: async destination => {
      await provider.downloadNative(context, evidence, destination);
      const receipt = await read(path.join(destination, 'NATIVE.json'));
      if (!isDeepStrictEqual(receipt, pin)) throw Error('Downloaded NATIVE.json differs from the reviewed build');
    } });
  const root = runtimeRoot(directory, pin.commit);
  await fs.rename(runtime, root);
  await fs.copyFile(path.join(scratch, 'native/NATIVE.json'), root + '.json', fs.constants.COPYFILE_EXCL);
}

// Only the checked-in identity is trusted. Neither CI inputs nor downloaded
// receipts can nominate a different operator for the delivery rehearsal.
export function checkDeliveryIdentity(actual, receiver) {
  const { commit, artifact, nativeRun, proofRun, review } = qualified;
  if (!revision(commit) || !digest(artifact) || !positive(nativeRun) || !positive(proofRun) ||
      nativeRun === proofRun || !digest(review) || !isDeepStrictEqual(actual, qualified) ||
      !revision(receiver.commit) || !digest(receiver.artifact) || !positive(receiver.run) ||
      receiver.commit === commit || receiver.artifact === artifact || [nativeRun, proofRun].includes(receiver.run))
    throw Error('Expected the pinned independent delivery operator');
  return review;
}

export async function readDeliveryReview(temp, receiverRoot, receiver) {
  const input = file => readInput(path.join(temp, 'delivery-source', file), 16_384);
  const bytes = await input('operator.json');
  const descriptor = JSON.parse(bytes.toString('utf8'));
  const native = await input('NATIVE.json');
  const proof = await input('system-transition-proof.json');
  const frozen = await readInput(path.join(receiverRoot, 'packages/0/dist/shared/qualified-system-operator.json'), 4096);
  if (!isDeepStrictEqual(JSON.parse(frozen.toString('utf8')), qualified) ||
      descriptor.nativeSha256 !== sha256(native) || descriptor.proofSha256 !== sha256(proof))
    throw Error('Frozen receiver or independent delivery inputs differ from the qualification');
  const run = JSON.parse(proof.toString('utf8')).run;
  if (String(Number(run)) !== run) throw Error('Invalid operator rehearsal run');
  return checkDeliveryIdentity({ commit: descriptor.operator, artifact: descriptor.operatorDigest,
    nativeRun: JSON.parse(native.toString('utf8')).runId, proofRun: Number(run), review: sha256(bytes) }, receiver);
}

export function receiverEvidence(result, mode) {
  const full = mode === 'true';
  const expected = full ? ['source', 'source', 'installed'] : ['source'];
  if ((!full && mode !== 'false') || !isDeepStrictEqual(result.confirmations, expected) ||
      !Array.isArray(result.additional) || result.additional.length !== (full ? 2 : 0) ||
      result.delivery !== (full ? qualified.review : undefined) || full && !digest(result.delivery))
    throw Error('Missing matching first execution or installation confirmation');
  const seen = new Set([result.mixed.hostReview, result.mixed.review, result.retained.hostReview, result.retained.review]);
  for (const record of result.additional) {
    if (!digest(record?.review) || !digest(record.hostReview) || seen.has(record.review) || seen.has(record.hostReview) ||
        record.hostReview === record.review || record.stacks !== 3 || record.applications !== 3 ||
        !isDeepStrictEqual(record.revisions, result.retained.revisions))
      throw Error('Additional system returns must be independently reviewed');
    seen.add(record.review);
    seen.add(record.hostReview);
  }
  return { mode: full ? 'passive-install' : 'first-execution', confirmations: expected,
    ...(full && { selected: false, operatorReview: result.delivery, repeat: result.additional[0], delivered: result.additional[1] }) };
}

export async function qualifySystemTransition(operation, env = process.env) {
  const { RUNNER_TEMP: temp, OPERATOR: operator, TARGET_NODE: node, QUALIFICATION: intent } = env;
  if (!['preflight', 'restore', 'inventory', 'verify'].includes(operation) || process.platform !== 'linux' || process.arch !== 'x64' ||
      process.getuid() === 0 || !path.isAbsolute(temp) || !uuid(intent) || node !== process.versions.node ||
      env.GITHUB_ACTIONS !== 'true' || env.GITHUB_REPOSITORY !== policy.repository ||
      env.GITHUB_REF !== 'refs/heads/' + policy.branch || !revision(env.GITHUB_SHA))
    throw Error('Use the isolated system transition workflow on the primary branch');
  const direct = Boolean(env.DIRECT_BUILDS);
  if (direct && (env.GITHUB_SHA !== operator || env.CHECK_FORWARD !== 'false' || env.CHECK_DELIVERY !== 'false'))
    throw Error('Use a separate direct system transition job at the exact operator revision');
  const receiverChain = usesReceiverChain(env);
  if (receiverChain && (env.GITHUB_SHA !== operator || env.CHECK_FORWARD !== 'false'))
    throw Error('Use a separate receiver qualification with its independently pinned operator');
  const builds = direct ? JSON.parse(env.DIRECT_BUILDS) : rehearsalBuilds(receiverChain);
  if (env.CHECK_USER_PAIR === 'true' && !direct) throw Error('A user rehearsal requires the exact direct builds');
  reviewInputs(builds, operator, node, direct);
  const { inputs, readerDirectory } = rehearsalInputs(temp, builds, receiverChain);
  const root = process.cwd();
  if (operation === 'preflight') {
    const provider = githubQualification({ root, policy, run: releaseCommand, nativeFullGet: true });
    await preflightBuilds(inputs, operator, provider);
    return;
  }
  const operatorRoot = runtimeRoot(temp, operator);
  const reader = await verifyRuntimeArtifact(operatorRoot);
  const stamp = await read(path.join(operatorRoot, 'packages/0/dist/BUILD.json'));
  if (stamp.commit !== operator || stamp.dirty !== false || reader.platform !== 'linux' || reader.arch !== 'x64' ||
      reader.nodeVersion !== process.version || inputs.some(({ pin }) => pin.runtime === reader.sha256 || pin.commit === operator))
    throw Error('Expected a clean, distinct operator built from the requested commit');
  if (operation === 'restore') {
    const provider = githubQualification({ root, policy, run: releaseCommand, nativeFullGet: true, progress: console.log });
    if (readerDirectory !== temp) await fs.mkdir(readerDirectory, { mode: 0o700 });
    for (const { pin, directory } of inputs) await restoreBuild(pin, operator, operatorRoot, directory, provider);
    return;
  }
  for (const { pin, directory } of inputs) {
    const runtime = runtimeRoot(directory, pin.commit);
    await verifyRuntimeArtifact(runtime, pin.runtime);
    if (!isDeepStrictEqual(await read(runtime + '.json'), pin)) throw Error('Retained runtime receipt changed');
  }
  if (operation === 'inventory') return stageInventory(temp, operatorRoot, operator, reader.sha256, readerDirectory, receiverChain);
  if (env.CHECK_FORWARD === 'true') {
    if (env.GITHUB_SHA !== operator || env.CHECK_DELIVERY !== 'false')
      throw Error('Use an independent forward host at the exact operator revision');
    await readInventory(temp, operator, reader.sha256, env.RECEIVER_REVIEW);
    const raw = await readInput(path.join(temp, 'forward-result.json'), 16_384);
    const outcome = JSON.parse(raw.toString('utf8'));
    const proof = forwardProof(outcome, { workflow: env.GITHUB_SHA, operator, operatorDigest: reader.sha256,
      builds, run: env.GITHUB_RUN_ID, attempt: env.GITHUB_RUN_ATTEMPT, intent });
    if (sha256(raw) !== proof.resultSha256) throw Error('Unexpected forward recovery result bytes');
    await fs.writeFile(path.join(temp, 'forward-proof.json'), JSON.stringify(proof, null, 2) + '\n',
      { flag: 'wx', mode: 0o600 });
    return;
  }
  const file = path.join(temp, 'system-transition.json');
  const stat = await fs.lstat(file);
  if (!stat.isFile() || stat.size > 1024 * 1024) throw Error('Invalid system transition result file');
  const bytes = await fs.readFile(file);
  const result = JSON.parse(bytes.toString('utf8'));
  checkRoundTrip(result, builds, reader.sha256);
  if (env.CHECK_DELIVERY === 'true') await readDeliveryReview(temp, operatorRoot,
    { commit: operator, artifact: reader.sha256, run: Number(env.GITHUB_RUN_ID) });
  const { descriptor } = await readInventory(temp, operator, reader.sha256, env.RECEIVER_REVIEW, receiverChain);
  if (result.receiverReview !== env.RECEIVER_REVIEW || !digest(result.receiverReview))
    throw Error('The privileged rehearsal lacks the reviewed receiver inventory');
  const summary = { schema: direct ? 3 : 2, intent, workflow: env.GITHUB_SHA, run: env.GITHUB_RUN_ID, attempt: env.GITHUB_RUN_ATTEMPT,
    ...(env.CHECK_USER_PAIR === 'true' && {
      userPair: userEvidence(await readInput(path.join(temp, 'user-roundtrip.json'), 1024 * 1024), builds, reader.sha256),
    }),
    ...(direct ? { automaticReturn: result.automaticReturn, direct: result.direct }
      : { mixed: result.mixed, retained: result.retained }), finalRevision: result.finalRevision,
    operator, operatorDigest: reader.sha256, builds, applied: true, restored: true,
    resultSha256: createHash('sha256').update(bytes).digest('hex') };
  const proof = JSON.stringify(summary, null, 2) + '\n';
  if (direct && !isDeepStrictEqual(result.confirmations, ['source'])) throw Error('Missing independent direct operator check');
  if (!direct) await fs.writeFile(path.join(temp, 'receiver-proof.json'), JSON.stringify({
    schema: 1, activationAuthorized: false, review: result.receiverReview, descriptor,
    evidence: receiverEvidence(result, env.CHECK_DELIVERY),
    systemProofSha256: createHash('sha256').update(proof).digest('hex'),
  }, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  await fs.writeFile(path.join(temp, 'system-transition-proof.json'), proof,
    { flag: 'wx', mode: 0o600 });
}
