import path from 'node:path';
import { assertOperationId, getExecutionSignal } from '@xec-sh/core';
import { digest, parseStrict } from '../../apps/omnitron/data/operations/recovery-observations.js';
import { readInput } from '../host-update/tree-verifier.js';

const methods = {
  plan: 'planPreservedMigration',
  enrollment: 'preservedMigrationEnrollment',
  review: 'reviewPreservedMigration',
  apply: 'applyPreservedMigration',
  status: 'preservedMigrationStatus',
};
const sha = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const label = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(value);
const releaseId = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,254}$/.test(value) && !value.includes('..');

function once(value, previous) {
  if (previous !== undefined || !value) throw Error('Supply each migration option exactly once');
  return value;
}

async function requestFor(mode, values, signal) {
  const { project, stack, operationId, release, recoveryRelease, probe: probeCommit, qaNode, runId, review,
    approval, approvalSha256 } = values;
  if (!label(project) || !label(stack)) throw Error('Invalid project or stack');
  if (mode === 'apply' || mode === 'status') {
    assertOperationId(operationId);
    if (operationId !== operationId.toLowerCase()) throw Error('Expected a lowercase operation UUID');
    if (mode === 'status') return { project, stack, operationId };
    if (!sha(review)) throw Error('Expected the exact reviewed SHA-256');
  }
  if (!releaseId(release) || !releaseId(recoveryRelease) || release === recoveryRelease)
    throw Error('Expected distinct immutable candidate and recovery release IDs');
  if (!/^[a-f0-9]{40}$/.test(probeCommit)) throw Error('Expected a full probe commit');
  const request = { project, stack, release, recoveryRelease, probeCommit };
  if (mode === 'plan') {
    if (!label(qaNode) || qaNode === 'local') throw Error('Expected a separate enrolled Linux QA node');
    request.qaNodeId = qaNode;
  } else {
    if (!/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(runId))
      throw Error('Expected a Pipeline run UUID v4');
    request.runId = runId;
    if (mode === 'apply') Object.assign(request, { operationId, review });
  }
  if (approval !== undefined || approvalSha256 !== undefined) {
    if (!approval || !sha(approvalSha256)) throw Error('Supply both --approval and --approval-sha256');
    const bytes = await readInput(path.resolve(approval), 128 * 1024, signal);
    if (digest(bytes) !== approvalSha256) throw Error('Handler approval SHA-256 mismatch');
    const record = parseStrict(bytes);
    if (record?.project !== project || record.stack !== stack || record.probeCommit !== probeCommit)
      throw Error('Handler approval is for a different project, stack or probe');
    // The registered controller reopens the stores and checks all manifest and handler pins.
    Object.assign(request, { approval: bytes.toString('utf8'), approvalSha256 });
  }
  return request;
}

function checkDefinition(request, definition) {
  const step = definition?.steps?.[0];
  const match = /^omnitron pipeline qualify-recovery --json [0-9a-f]{64} ([A-Za-z0-9_-]+)$/.exec(step?.run);
  if (!match || definition.steps.length !== 1 || step.name !== 'qualify-recovery' || step.nodeId !== request.qaNodeId ||
      step.kind !== 'shell' || step.retries !== 0 || definition.triggers?.length !== 1 || definition.triggers[0]?.type !== 'manual')
    throw Error('Unexpected native qualification Pipeline');
  const bytes = Buffer.from(match[1], 'base64url');
  const expected = parseStrict(bytes);
  if (definition.name !== 'recovery-qualification-' + digest(bytes) || expected?.project !== request.project ||
      expected.stack !== request.stack || expected.nodeId === request.qaNodeId ||
      expected.candidate?.id !== request.release || expected.recovery?.id !== request.recoveryRelease ||
      expected.probe?.commit !== request.probeCommit || expected.probe.runner !== 'xec' || !expected.probe.replayRecordSet)
    throw Error('Unexpected qualification inputs');
}

function validEnrollment(request, result) {
  const object = value => !!value && typeof value === 'object' && !Array.isArray(value);
  const exact = (value, keys) => object(value) && Object.keys(value).length === keys.length &&
    keys.every(key => Object.hasOwn(value, key));
  const list = (values, limit, valid) => Array.isArray(values) && values.length > 0 && values.length <= limit &&
    new Set(values).size === values.length && [...values].every(valid);
  const physicalPath = value => typeof value === 'string' && value.length <= 1024 && !/[\\:]/.test(value) &&
    !Array.from(value).some(c => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127) &&
    value.split('/').every(part => part && part !== '.' && part !== '..');
  if (!exact(result, ['kind', 'deploymentAuthorized', 'owner', 'qualification', 'digest']) ||
      result.kind !== 'preserved-migration-enrollment' || result.deploymentAuthorized !== false ||
      !sha(result.owner) || !sha(result.digest)) return false;
  const q = result.qualification;
  const bindings = ['project', 'stack', 'probeCommit', 'runId', ...(request.approvalSha256 ? ['approvalSha256'] : [])];
  const roles = ['incumbent', 'candidate', 'recovery'];
  if (!exact(q, [...bindings, ...roles, 'nodeId', 'sshFingerprint', 'selection', 'revision', 'generations',
    'addedMigrations', 'recordSets', 'replayRecordSet', 'proofDigest', 'inputDigest']) ||
      bindings.some(name => q[name] !== request[name]) || !label(q.nodeId) || q.nodeId === 'local' ||
      typeof q.sshFingerprint !== 'string' || !/^SHA256:[A-Za-z0-9+/]{43}$/.test(q.sshFingerprint) ||
      ![q.selection, q.proofDigest, q.inputDigest].every(sha) || !Number.isSafeInteger(q.revision) || q.revision < 1 ||
      !list(q.addedMigrations, 64, physicalPath) || !list(q.recordSets, 32, label) || !q.recordSets.includes(q.replayRecordSet) ||
      !object(q.generations) || !list(Object.keys(q.generations), 256, key => /^[a-zA-Z0-9][a-zA-Z0-9_.:/-]{0,255}$/.test(key) &&
        typeof q.generations[key] === 'string' && q.generations[key].length > 0 && q.generations[key].length <= 256)) return false;
  const pins = roles.map(role => q[role]);
  if (!pins.every(pin => exact(pin, ['id', 'manifestSha256', 'prepared']) &&
        releaseId(pin.id) && sha(pin.manifestSha256) && sha(pin.prepared)) ||
      ['id', 'manifestSha256', 'prepared'].some(key => new Set(pins.map(pin => pin[key])).size !== 3) ||
      q.candidate.id !== request.release || q.recovery.id !== request.recoveryRelease) return false;
  // Match the controller's stableJson, including JSON's handling of numeric application keys.
  const canonical = JSON.stringify(q, (_key, value) => object(value)
    ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])) : value);
  return digest(canonical) === result.digest;
}

function checkReceipt(mode, request, result) {
  if (mode === 'plan') return checkDefinition(request, result);
  if (mode === 'enrollment') {
    if (!validEnrollment(request, result)) throw Error('Unexpected migration enrollment');
    return;
  }
  if (mode === 'review') {
    if (!sha(result?.digest) || Object.hasOwn(result, 'approval') ||
        ['project', 'stack', 'release', 'recoveryRelease', 'probeCommit', 'runId', 'approvalSha256']
          .some(key => result[key] !== request[key]))
      throw Error('Unexpected migration review');
    return;
  }
  if (mode === 'status' && result === null) return;
  if (result?.operationId !== request.operationId || !sha(result.review))
    throw Error('Unexpected migration operation receipt');
  if (mode === 'status') {
    if (!Array.isArray(result.events) || result.revision !== result.events.length + 1)
      throw Error('Unexpected migration journal revision');
    return;
  }
  if (result.review !== request.review || !['accepted', 'returned', 'cancelled', 'held'].includes(result.state) ||
      (result.state === 'accepted' && (result.step !== 'check-candidate' || result.release !== request.release)) ||
      (result.state === 'returned' && !(result.step === 'check-recovery' && result.release === request.recoveryRelease ||
        result.step === 'check-incumbent' && releaseId(result.release) && ![request.release, request.recoveryRelease].includes(result.release))))
    throw Error('Unexpected migration disposition');
}

async function createClient() {
  const { createDaemonClient } = await import('../../apps/omnitron/dist/daemon/daemon-client.js');
  return createDaemonClient(undefined, 60 * 60_000);
}

async function execute(mode, values, options) {
  const signal = options.signal ?? getExecutionSignal();
  signal?.throwIfAborted();
  const request = await requestFor(mode, values, signal);
  signal?.throwIfAborted();
  const client = await (options.createClient ?? createClient)();
  try {
    const service = await client.service('OmnitronProject');
    signal?.throwIfAborted();
    const status = 'migrate-release status --project ' + request.project + ' --stack ' + request.stack +
      ' --operation-id ' + request.operationId;
    let result;
    try {
      result = await service[methods[mode]](request);
      checkReceipt(mode, request, result);
    } catch (cause) {
      if (mode !== 'apply') throw cause;
      throw Error('No verified migration disposition. Inspect ' + status + ' before any further action', { cause });
    }
    (options.progress ?? console.log)(JSON.stringify(result));
    if (mode === 'apply' && result.state !== 'accepted')
      throw Error('Migration ' + result.state + '. Inspect ' + status);
  } finally { await client.disconnect(); }
}

/** The registered OmnitronProject service owns authorization, admission and the operation journal. */
export function command(program, options = {}) {
  const root = program.command('migrate-release').description('Qualify and explicitly apply an additive migration with a prepared return release');
  for (const mode of Object.keys(methods)) {
    const action = root.command(mode).allowExcessArguments(false)
      .requiredOption('--project <name>', 'Registered project', once)
      .requiredOption('--stack <name>', 'Registered stack', once);
    if (mode !== 'status') action
      .requiredOption('--release <id>', 'Prepared candidate release', once)
      .requiredOption('--recovery-release <id>', 'Prepared release that can serve the advanced schema', once)
      .requiredOption('--probe <commit>', 'Full reviewed Git commit for the Xec probe', once)
      .option('--approval <file>', 'Exact handler approval JSON', once)
      .option('--approval-sha256 <hex>', 'Independent SHA-256 of the handler approval', once);
    if (mode === 'plan') action.requiredOption('--qa-node <id>', 'Separate enrolled Linux QA node', once);
    if (mode === 'enrollment' || mode === 'review' || mode === 'apply')
      action.requiredOption('--run-id <uuid>', 'Successful approved native Pipeline run', once);
    if (mode === 'apply' || mode === 'status') action.requiredOption('--operation-id <uuid>', 'Stable migration operation UUID', once);
    if (mode === 'apply') action.requiredOption('--review <sha256>', 'Exact digest from the reviewed preview', once);
    action.action(values => execute(mode, values, options));
  }
}
