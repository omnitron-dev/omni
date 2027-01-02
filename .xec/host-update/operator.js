import { createHash, randomUUID } from 'node:crypto';
import { constants, readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { getExecutionSignal } from '@xec-sh/core';
import { releaseCommand } from '@xec-sh/ops/release';
import policy from '../release-policy.mjs';
import { githubQualification } from '../github-qualification.mjs';
import { digest, uuid } from './inventory.js';
import { checkRoundTrip, reviewInputs } from './system-transition.js';
import { checkForwardProof } from './forward-proof.js';
import { userStep } from './user-rehearsal.js';
import { OMNITRON_HOME } from '../../apps/omnitron/src/config/defaults.ts';
import legacyBuilds from './system-transition-builds.json' with { type: 'json' };
import receiverBuilds from './receiver-builds.json' with { type: 'json' };
import qualified from '../../apps/omnitron/src/shared/qualified-system-operator.json' with { type: 'json' };

// A passive Fleet stage does not qualify a native system-pair replacement.
// Detect unsupported builds before the expensive host and archive reviews.
export function operatorCoverage(owner, backend, candidate) {
  const builds = legacyBuilds;
  const state = !owner ? 'missing-handoff-chain'
    : !isDeepStrictEqual([owner, backend], builds.slice(0, 2)) ? 'unrehearsed-predecessors'
      : candidate.commit !== builds[2].commit ? 'unrehearsed-target'
        : !isDeepStrictEqual(candidate, builds[2]) ? 'unrehearsed-artifact' : 'matched';
  return { state, target: builds[2].commit };
}

export function requireOperatorCoverage(coverage) {
  if (coverage.state !== 'matched')
    throw Error('HOST_OPERATOR_UNQUALIFIED: ' + coverage.state + '. The independent operator was rehearsed through ' +
      coverage.target + '. Retain the serving installation and qualify this exact transition before dispatch.');
}

const proofName = 'system-transition-proof.json';
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const encode = value => Buffer.from(JSON.stringify(value, null, 2) + '\n');
const revision = value => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);
const natural = n => Number.isSafeInteger(n) && n > 0;
const matches = (s, n) => natural(n) && s === String(n);

async function readFile(file, archive = false, signal) {
  if (!path.isAbsolute(file) || await fs.realpath(file) !== file) throw Error('Expected a physical input path');
  const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await handle.stat();
    if (!before.isFile() || before.nlink !== 1 || before.size <= 0 || before.size > (archive ? 2 * 1024 ** 3 : 1024 ** 2))
      throw Error('Invalid transition input file');
    if (!archive) return await handle.readFile({ signal });
    const h = createHash('sha256');
    let bytes = 0;
    for await (const chunk of handle.createReadStream({ signal, autoClose: false })) {
      h.update(chunk);
      bytes += chunk.length;
    }
    if (bytes !== before.size || (await handle.stat()).ctimeMs !== before.ctimeMs) throw Error('Operator archive changed');
    return { bytes, archive: h.digest('hex') };
  } finally { await handle.close(); }
}

function transitionProof(bytes, operator, runId, attempt, intent, builds) {
  const proof = JSON.parse(bytes.toString('utf8'));
  if (!revision(operator) || !uuid(intent) || proof.operator !== operator || proof.workflow !== operator ||
      !matches(proof.run, runId) || !matches(proof.attempt, attempt) || proof.intent !== intent ||
      !isDeepStrictEqual(proof.builds, builds) || !digest(proof.resultSha256) || !bytes.equals(encode(proof)))
    throw Error('Transition proof differs from the reviewed workflow, attempt or builds');
  const direct = builds.length === 2;
  reviewInputs(builds, operator, builds.at(-1).node.slice(1), direct);
  checkRoundTrip({ ...proof, operator: proof.operatorDigest, owner: builds[0].runtime,
    backend: builds.at(-2).runtime, target: builds.at(-1).runtime }, builds, proof.operatorDigest);
  if (builds.some(pin => pin.runtime === proof.operatorDigest)) throw Error('Expected an independent operator');
  return proof;
}

// This directory contains the two *original* native files and the proof obtained from
// the separate systemd rehearsal. No downloaded executable is invoked on the controller.
async function inspectOperator(directory, expected, signal) {
  const bytes = await readFile(path.join(directory, proofName), false, signal);
  const proof = transitionProof(bytes, expected.operator, expected.runId, expected.attempt, expected.intent, expected.builds);
  const native = await readFile(path.join(directory, 'NATIVE.json'), false, signal);
  const receipt = JSON.parse(native.toString('utf8'));
  const target = expected.builds.at(-1);
  const archive = await readFile(path.join(directory, 'runtime.tgz'), true, signal);
  if (!natural(expected.nativeRun) || !natural(expected.nativeAttempt) || !isDeepStrictEqual(receipt, {
    schema: 1, commit: proof.operator, previous: target.commit, platform: target.platform, arch: target.arch,
    node: target.node, runtime: proof.operatorDigest, runId: expected.nativeRun, attempt: expected.nativeAttempt, ...archive,
  })) throw Error('The sealed native archive and the rehearsed operator differ');
  return { schema: 1, kind: 'system-transition-operator', activationAuthorized: false, operator: proof.operator,
    operatorDigest: proof.operatorDigest, nativeSha256: hash(native), archiveSha256: archive.archive, bytes: archive.bytes,
    proofSha256: hash(bytes) };
}

// Use the same read-only admission check as fleet rollout import-receiver-catalog.
// Stage beside the final proof so the check also covers its physical parent.
async function saveReceiver(file, bytes, result, signal) {
  const { tsImport } = await import('tsx/esm/api');
  const { receiverCatalogReview } = await tsImport(
    '../../apps/omnitron/src/services/fleet-receiver-inputs.ts', import.meta.url);
  const pending = path.join(path.dirname(file), '.' + randomUUID() + '.tmp');
  const handle = await fs.open(pending, 'wx', 0o600);
  try {
    try {
      await handle.writeFile(bytes, { signal });
      await handle.sync();
    } finally { await handle.close(); }
    receiverCatalogReview(result.directory, result.sha256, pending, hash(bytes));
    signal?.throwIfAborted();
    // Never replace an existing file, directory or dangling symlink.
    await fs.link(pending, file);
  } finally { await fs.unlink(pending); }
}

// Resolve only completed historical runs. There is no workflow dispatch, host
// connection, operator installation or service request in this command.
export async function prepareOperator(operator, values, options = {}) {
  const root = options.root ?? process.cwd(), run = options.run ?? releaseCommand;
  const signal = getExecutionSignal();
  const direct = values.directBuilds !== undefined;
  const user = values.userPair === true;
  if (user && (!direct || values.receiverOperator)) throw Error('User operation requires an independent direct build pair');
  const pair = direct ? JSON.parse(await readFile(values.directBuilds, false, signal)) : undefined;
  if (direct) {
    if (values.requireForward) throw Error('Direct transition proofs have their own rollback rehearsal');
    reviewInputs(pair, operator, pair?.[1]?.node?.slice(1), true);
  }
  const nativeRun = Number(values.nativeRun), runId = Number(values.proofRun);
  const pinned = operator === qualified.commit;
  if (pinned && (nativeRun !== qualified.nativeRun || runId !== qualified.proofRun || direct || values.requireForward))
    throw Error('Use the original independent operator qualification');
  const output = values.output;
  if (!revision(operator) || !matches(values.nativeRun, nativeRun) || !matches(values.proofRun, runId) ||
      nativeRun === runId || !path.isAbsolute(output) || path.resolve(output) !== output ||
      (await fs.realpath(path.dirname(output))) !== path.dirname(output))
    throw Error('Use an exact operator commit, two run IDs and a new physical directory');
  const provider = options.provider ?? githubQualification({
    root, policy, run, nativeFullGet: true, progress: options.onProgress ?? console.error,
  });
  const api = async endpoint => JSON.parse(await run(root, 'gh',
    ['api', 'repos/' + policy.repository + '/actions/runs/' + runId + endpoint], { signal, timeoutMs: 60_000 }));
  const status = await api('');
  const attempt = status.run_attempt;
  const title = 'System transition · ' + operator + ' · ';
  const intent = status.display_title?.slice(title.length);
  if (!natural(attempt) || !uuid(intent) || status.display_title !== title + intent || status.id !== runId ||
      status.head_sha !== operator || status.head_branch !== policy.branch || status.event !== 'workflow_dispatch' ||
      status.path !== '.github/workflows/qualify-system-transition.yml' ||
      status.status !== 'completed' || status.conclusion !== 'success')
    throw Error('Expected a successful isolated system transition at the exact operator revision');
  const jobs = await api('/attempts/' + attempt + '/jobs?per_page=100');
  const forward = values.requireForward === true;
  const required = forward ? 2 : 1;
  const successful = (name, steps) => {
    const matching = jobs.jobs?.filter(item => item.name === name);
    const job = matching?.[0];
    return matching?.length === 1 && job?.run_id === runId && job.run_attempt === attempt && job.head_sha === operator &&
      job.status === 'completed' && job.conclusion === 'success' &&
      steps.every(label => {
        const named = job.steps?.filter(step => step.name === label);
        return named?.length === 1 && named[0].conclusion === 'success';
      });
  };
  if (jobs.total_count !== required || jobs.jobs?.length !== required ||
      !successful('systemd', [direct ? 'Exercise the direct replacement and return to the source pair' :
        'Exercise the installed operator and return to the mixed service pair',
        'Recheck native trees and the transition result']) ||
      forward && !successful('forward', ['Exercise forward recovery after both service generations change',
        'Recheck native trees and forward recovery evidence', 'Preserve independent forward recovery evidence']))
    throw Error('Missing successful systemd rehearsal and independent verification');
  // The independent operator and any receiver that actually exercised it
  // share one immutable rehearsal chain. Choose it before downloading or
  // interpreting any artifact. Never fall back to another predecessor.
  const deliveryStep = 'Fetch the independent operator and compare both qualification receipts';
  const userRun = direct && successful('systemd', [userStep]);
  if (user && !userRun) throw Error('Missing successful native user-manager rehearsal');
  const markers = jobs.jobs.find(job => job.name === 'systemd').steps.filter(step => step.name === deliveryStep);
  if (markers.length > 1 || markers.some(step => !['success', 'skipped'].includes(step.conclusion)))
    throw Error('Ambiguous passive receiver qualification');
  const delivery = successful('systemd', [deliveryStep]);
  const independent = successful('systemd', ['Verify the independent operator on the receiver chain']);
  if (independent !== (values.receiverOperator === true) ||
      independent && (delivery || direct || forward || !successful('systemd', ['Preserve the independently verified receiver identity'])))
    throw Error('Expected a separate independent receiver operator qualification');
  if (delivery && (pinned || direct || forward || !successful('systemd', ['Preserve the independently verified receiver identity'])))
    throw Error('Expected an independent passive receiver qualification');
  const builds = direct ? pair : pinned || delivery || independent ? receiverBuilds : legacyBuilds;
  const target = builds.at(-1);
  const context = { name: 'Native handoff', commit: operator, previous: target.commit, node: target.node.slice(1),
    observeOnly: true, signal, ...(values.nativeArchive !== undefined && { nativeArchive: values.nativeArchive }) };
  await provider.ci({ ...context, name: 'Source CI' });
  const evidence = await provider.native(context, { runId: nativeRun, workflowCommit: operator });
  if (evidence.id !== nativeRun || !natural(evidence.attempt) || evidence.commit !== operator || evidence.workflowCommit !== operator)
    throw Error('Native handoff differs from the requested operator');
  const name = 'system-transition-' + intent + '-' + attempt;
  const kind = delivery ? 'receiver' : forward ? 'forward' : undefined;
  const extraName = kind && (delivery ? 'receiver-inventory-' : 'forward-recovery-') + intent + '-' + attempt;
  const artifacts = async () => {
    const list = await api('/artifacts?per_page=100');
    const select = expectedName => {
      const rows = list.artifacts?.filter(row => row.name === expectedName);
      const row = rows?.[0];
      if (list.total_count !== list.artifacts?.length || rows?.length !== 1 || !natural(row.id) || row.expired !== false ||
          row.workflow_run?.head_sha !== operator || row.workflow_run.id !== runId ||
          row.workflow_run.run_attempt !== undefined && row.workflow_run.run_attempt !== attempt ||
          row.workflow_run.head_branch !== undefined && row.workflow_run.head_branch !== policy.branch ||
          !natural(row.size_in_bytes) || row.size_in_bytes > 1024 ** 2 ||
          typeof row.digest !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(row.digest))
        throw Error('Missing or ambiguous transition proof artifact');
      return { id: row.id, digest: row.digest, size: row.size_in_bytes };
    };
    const primary = select(name), secondary = extraName && select(extraName);
    if (secondary && (secondary.digest === primary.digest || secondary.id === primary.id))
      throw Error('Expected separate artifact identities');
    return { primary, secondary };
  };
  const reviewed = await artifacts();
  const expected = { operator, runId, attempt, intent, builds, nativeRun, nativeAttempt: evidence.attempt };
  await fs.mkdir(output, { mode: 0o700 });
  try {
    await run(root, 'gh', ['run', 'download', String(runId), '--repo', policy.repository, '--name', name, '--dir', output],
      { timeoutMs: 60_000, signal });
    const proof = await readFile(path.join(output, proofName));
    const binding = transitionProof(proof, operator, runId, attempt, intent, builds);
    if (userRun !== Object.hasOwn(binding, 'userPair')) throw Error('User-manager proof differs from the successful workflow steps');
    if (!isDeepStrictEqual(await fs.readdir(output), [proofName])) throw Error('Unexpected transition proof files');
    let extra;
    if (extraName) {
      const scratch = await fs.mkdtemp(path.join(output, kind + '-'));
      const filename = kind + '-proof.json';
      await run(root, 'gh', ['run', 'download', String(runId), '--repo', policy.repository, '--name', extraName, '--dir', scratch],
        { timeoutMs: 60_000, signal });
      if (!isDeepStrictEqual(await fs.readdir(scratch), [filename])) throw Error('Unexpected ' + kind + ' proof files');
      extra = await readFile(path.join(scratch, filename), false, signal);
      if (forward) checkForwardProof(extra, binding);
      await fs.rm(scratch, { recursive: true });
    }
    await provider.downloadNative(context, evidence, output);
    if (!isDeepStrictEqual((await fs.readdir(output)).sort(), ['NATIVE.json', 'runtime.tgz', proofName]) ||
        !(await readFile(path.join(output, proofName))).equals(proof)) throw Error('Operator file inventory changed');
    const descriptor = await inspectOperator(output, expected, signal);
    const latest = await provider.native(context, { runId: nativeRun, workflowCommit: operator });
    if (latest.id !== nativeRun || latest.commit !== operator || latest.workflowCommit !== operator ||
        latest.attempt !== evidence.attempt) throw Error('Native qualification changed during preparation');
    const observed = await artifacts();
    const current = await api('');
    if (['id', 'run_attempt', 'status', 'conclusion', 'head_sha', 'display_title', 'path', 'event', 'head_branch']
      .some(key => current[key] !== status[key]) || !isDeepStrictEqual(reviewed, observed))
      throw Error('Transition proof changed during preparation');
    signal?.throwIfAborted();
    const bytes = JSON.stringify(descriptor);
    if (pinned && (hash(bytes) !== qualified.review || descriptor.operatorDigest !== qualified.artifact))
      throw Error('The independent delivery operator differs from its pinned review');
    await fs.writeFile(path.join(output, 'operator.json'), bytes, { mode: 0o600, flag: 'wx' });
    const { id, digest } = reviewed.primary;
    const result = { directory: output, sha256: hash(bytes), descriptor, rehearsal: { runId, attempt, id, digest } };
    if (user) {
      const native = await readFile(path.join(output, 'NATIVE.json'), false, signal);
      const { tsImport } = await import('tsx/esm/api');
      const { verifyOperatorInputs } = await tsImport(
        '../../apps/omnitron/src/commands/system-delivery-inputs.ts', import.meta.url);
      const checked = verifyOperatorInputs(Buffer.from(bytes), result.sha256, native, proof);
      if (!checked.userPair || !isDeepStrictEqual(checked.userPair, binding.userPair))
        throw Error('Missing authenticated user-manager evidence');
      signal?.throwIfAborted();
      const verified = { schema: 1, scope: 'user', operatorReview: result.sha256, operator,
        operatorDigest: descriptor.operatorDigest, activationAuthorized: false };
      // Publish exactly the native gzip from the rehearsal. Repacking it
      // would produce a different immutable build even for identical files.
      const home = options.home ?? OMNITRON_HOME;
      const expected = { commit: operator, platform: 'linux', arch: 'x64', nodeVersion: checked.builds[0].node,
        artifact: checked.operatorDigest, archive: checked.archiveSha256, bytes: checked.bytes };
      const archive = path.join(output, 'runtime.tgz');
      const ensureReviewed = () => {
        signal?.throwIfAborted();
        for (const [file, original] of [['operator.json', Buffer.from(bytes)], ['NATIVE.json', native], [proofName, proof]]) {
          if (!readFileSync(path.join(output, file), { flag: constants.O_RDONLY | constants.O_NOFOLLOW }).equals(original))
            throw Error('Reviewed native operator inputs changed');
        }
      };
      const register = options.importArchive ?? (await tsImport(
        '../../apps/omnitron/src/services/kernel-catalog.ts', import.meta.url)).importKernelArchive;
      ensureReviewed();
      const { entry } = await register(archive, expected, ensureReviewed, home);
      ensureReviewed();
      if (!isDeepStrictEqual(entry, expected)) throw Error('Different native operator catalog entry');
      await retainUserProof(home, result.sha256, {
        'operator.json': Buffer.from(bytes), 'NATIVE.json': native, [proofName]: proof,
        'verified.json': Buffer.from(JSON.stringify(verified)),
      });
      return { ...result, userPair: verified, entry };
    }
    if (!extra) return result;
    // The base installer requires exactly four files. Keep the additional
    // receipt beside that directory, with its own non-overwriting publication.
    const file = output + '.' + kind + '.json';
    if (delivery) await saveReceiver(file, extra, result, signal);
    else await fs.writeFile(file, extra, { mode: 0o600, flag: 'wx', flush: true });
    return { ...result, [kind]: { file, sha256: hash(extra), id: reviewed.secondary.id, digest: reviewed.secondary.digest } };
  } catch (error) {
    await fs.rm(output, { recursive: true, force: true });
    throw error;
  }
}

// One private publication of the verified bytes. No executable or host
// authorization is installed on the controller by this step.
async function retainUserProof(home, review, files) {
  const trusted = async folder => {
    const st = await fs.lstat(folder);
    if (!st.isDirectory() || st.uid !== process.getuid() || (st.mode & 0o022) || await fs.realpath(folder) !== folder)
      throw Error('Use a trusted physical controller directory');
    return st;
  };
  await trusted(home);
  const base = path.join(home, 'user-pair-operators');
  await fs.mkdir(base, { mode: 0o700 }).catch(e => { if (e.code !== 'EEXIST') throw e; });
  if ((await trusted(base)).mode & 0o077) throw Error('Operator registry must be private');
  const destination = path.join(base, review);
  const verify = async () => {
    if ((await trusted(destination)).mode & 0o077 ||
        !isDeepStrictEqual((await fs.readdir(destination)).sort(), Object.keys(files).sort()))
      throw Error('Conflicting user operator inventory');
    for (const [name, bytes] of Object.entries(files)) {
      const file = path.join(destination, name);
      const st = await fs.lstat(file);
      if (st.uid !== process.getuid() || (st.mode & 0o7777) !== 0o600 || !(await readFile(file)).equals(bytes))
        throw Error('Conflicting user operator receipt');
    }
  };
  if (await fs.lstat(destination).catch(e => { if (e.code !== 'ENOENT') throw e; })) return verify();
  const pending = await fs.mkdtemp(path.join(base, '.pending-'));
  let published = false;
  try {
    for (const [name, bytes] of Object.entries(files))
      await fs.writeFile(path.join(pending, name), bytes, { mode: 0o600, flag: 'wx', flush: true });
    await fs.rename(pending, destination);
    published = true;
    await verify();
  } finally {
    if (!published) await fs.rm(pending, { recursive: true, force: true });
  }
}

export async function verifyOperator(directory, operatorReview, builds) {
  const operatorBytes = await readFile(path.join(directory, 'operator.json'));
  if (hash(operatorBytes) !== operatorReview) throw Error('Operator descriptor digest differs');
  const descriptor = JSON.parse(operatorBytes.toString('utf8'));
  const proof = JSON.parse((await readFile(path.join(directory, proofName))).toString('utf8'));
  const receipt = JSON.parse((await readFile(path.join(directory, 'NATIVE.json'))).toString('utf8'));
  const actual = await inspectOperator(directory, { builds, operator: descriptor.operator, runId: Number(proof.run),
    attempt: Number(proof.attempt), intent: proof.intent, nativeRun: receipt.runId, nativeAttempt: receipt.attempt },
  getExecutionSignal());
  if (!operatorBytes.equals(Buffer.from(JSON.stringify(actual)))) throw Error('Retained operator inputs differ from the reviewed descriptor');
  return actual;
}

// The caller has just repeated the complete --check against both live Fleet
// receipts. The byte hash covers the existing saved file, not a re-encoding.
export async function describePlan(file, report, directory, operatorReview) {
  if (!digest(operatorReview) || !digest(report.digest) || report.mode !== 'rechecked')
    throw Error('A fresh checked plan and an independent operator review are required');
  const direct = report.plan?.schema === 5;
  const builds = direct ? [report.plan.baseline, report.plan.candidate]
    : operatorReview === qualified.review ? receiverBuilds : legacyBuilds;
  const actual = await verifyOperator(directory, operatorReview, builds);
  const bytes = await readFile(file);
  const plan = JSON.parse(bytes.toString('utf8'));
  if (!isDeepStrictEqual(plan, report.plan) || !bytes.equals(encode(plan)) || hash(JSON.stringify(plan)) !== report.digest ||
      plan.kind !== 'linux-host-readiness' || plan.activationAuthorized !== false || plan.requestedScope !== 'system' ||
      (direct ? !plan.pair?.stage || plan.pair.stage.id !== plan.rollout || plan.pair.fleet || plan.pair.handoff || plan.ownerBaseline :
        plan.schema !== 4 || !plan.pair?.handoff || plan.pair.handoff.id !== plan.rollout ||
        !isDeepStrictEqual([plan.ownerBaseline, plan.baseline, plan.candidate], builds)))
    throw Error('Saved plan differs from the rechecked transition or the rehearsed builds');
  const result = { schema: 1, kind: 'system-transition-plan', activationAuthorized: false, operator: actual.operator,
    operatorDigest: actual.operatorDigest, planSha256: hash(bytes), hostReview: report.digest };
  return { descriptor: result, sha256: hash(JSON.stringify(result)) };
}

export async function savePlanDescriptor(file, delivery) {
  const bytes = Buffer.from(JSON.stringify(delivery.descriptor));
  if (hash(bytes) !== delivery.sha256) throw Error('Plan descriptor digest differs');
  try {
    await fs.writeFile(file, bytes, { mode: 0o600, flag: 'wx' });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    if (!(await readFile(file)).equals(bytes)) throw Error('Conflicting retained plan descriptor');
  }
}
