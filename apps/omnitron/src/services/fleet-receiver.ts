import fs from 'node:fs';
import { parseStrict } from '../../data/operations/recovery-observations.js';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { readOwnedServiceBytes } from '../commands/service-record.js';
import type { FleetReceiverReceipt, StageFenceRecipient } from '../shared/dto/nodes.js';
import { shellEscape } from '../shared/shell-escape.js';
import { adminStageCommand, stageFenceRecipient } from './legacy-stage-fence.js';
import { archiveTiming, fleetTransitionTiming } from '../shared/fleet-transition-timing.js';
import { receiverRetention, retentionPurpose, type ReceiverRetention } from '../shared/receiver-retention.js';
import { recordDelivery, sha } from './fleet-delivery-inputs.js';
import { loadReceiver, receiverRequest, type ReceiverRequest } from './fleet-receiver-inputs.js';
import { RuntimeCopyRefused } from '../shared/runtime-space.js';
import { completionDigest, completionPurpose, completionReceipt, decodeCompletion, encodeCompletion, receiverCompletionRequest,
  type ReceiverCompletionCommand, type ReceiverCompletionRequest } from '../shared/dto/receiver-completion.js';
import { bootstrapReceiver, VacantReceiverSlot, type ReceiverStep } from './receiver-bootstrap.js';
import type { DeployTarget, RemoteDeployer } from './remote-deployer.service.js';

type Input = Awaited<ReturnType<typeof loadReceiver>>;
type Channel = Pick<RemoteDeployer, 'admitMaintenanceRuntime' | 'underLease' | 'confirmLease' | 'readReceiverOutput' | 'uploadToNode'>;
interface Authority {
  confirm(id: string): Promise<StageFenceRecipient>;
  resolve(id: string): Promise<DeployTarget>;
  audit(request: ReceiverRequest, phase: string, observation?: ReceiverVacancyObservation): Promise<void>;
}
const bytes = (data: unknown) => Buffer.from(JSON.stringify(data));

function receipt({ q, b, descriptor }: Pick<Input, 'q' | 'b' | 'descriptor'>): FleetReceiverReceipt {
  const receiverArtifact = descriptor.entry.artifact;
  const review = sha(bytes({ schema: 1, kind: 'passive-receiver-install', binding: b, manifest: q.manifest,
    receiverArtifact, activationAuthorized: false }));
  if (q.operation !== 'review' && review !== q.review) throw Error('Receiver review does not match the approved inputs');
  return { phase: q.operation === 'review' ? 'reviewed' : 'installed', activationAuthorized: false, selected: false,
    inboxId: b.inboxId, receiverArtifact, review, ...(b.previous && { previousArtifact: b.previous.artifact }) };
}

function checkAttempt(dir: string, request: ReceiverRequest, extension = false) {
  // Upload intent alone does not prove that the release slot was still
  // vacant once the archive arrived. Refuse to claim a competing install.
  for (const file of extension ? ['attempt.json', 'install-requested.json'] : ['attempt.json']) {
    const original = readOwnedServiceBytes(path.join(dir, file), process.getuid!(), 4096, true);
    if (!original.equals(bytes(request))) throw Error('Different receiver attempt');
  }
}

const refusal = 'copy-refused.json';
const issued = 'completion-requested.json', published = 'completion.json';
const present = (dir: string, name: string) => !!fs.lstatSync(path.join(dir, name), { throwIfNoEntry: false });

// A controller observation is not an installation receipt. It describes
// only a completed, leased inspection, never the old process's exit status.
function vacancyObservation({ b, descriptor }: Input, install: ReceiverRequest, observedAt: string) {
  if (!b.previous) throw Error('Expected an issued receiver extension');
  return {
    schema: 1, kind: 'passive-receiver-vacancy', observedAt,
    nodeId: b.nodeId, endpointSha256: b.endpointSha256, attemptSha256: sha(bytes(install)),
    receiverArtifact: descriptor.entry.artifact, previousArtifact: b.previous.artifact,
    archiveSha256: descriptor.entry.archive, sourceTreeSha256: descriptor.tree.sha256,
    slot: 'vacant', installStaging: 'absent', selection: null, activation: null,
    originalOutcome: 'unknown', replayAuthorized: false, activationAuthorized: false,
  } as const;
}
export type ReceiverVacancyObservation = ReturnType<typeof vacancyObservation>;

// A missing install reply can be reconciled only by a positive inspection of
// both runtime trees under the same lease. Never replace an existing receipt.
function verifyInstallation(dir: string, request: ReceiverRequest, result: FleetReceiverReceipt, recordMissing = false) {
  checkAttempt(dir, request, result.previousArtifact !== undefined);
  if (present(dir, refusal)) throw Error('Conflicting receiver refusal');
  if (present(dir, issued) || present(dir, published)) {
    if (!result.previousArtifact || present(dir, 'verified.json')) throw Error('Conflicting installation histories');
    const intent = readCompletion(dir);
    const { selector } = intent.plan;
    if (selector.inboxId !== request.inboxId || selector.review !== request.review || selector.manifest !== request.manifest ||
        intent.plan.receiverArtifact !== result.receiverArtifact || intent.plan.previousArtifact !== result.previousArtifact)
      throw Error('Different receiver completion');
    confirmPublication(dir, intent, false);
    return;
  }
  const expected = bytes({ request, result });
  const file = path.join(dir, 'verified.json');
  if (recordMissing && !fs.lstatSync(file, { throwIfNoEntry: false })) recordDelivery(dir, 'verified.json', expected);
  if (!readOwnedServiceBytes(file, process.getuid!(), 4096, true).equals(expected))
    throw Error('Different verified receiver installation');
}

function verifyPrevious({ previous, b }: Input) {
  if (!previous && !b.previous) return;
  if (!previous || !b.previous || b.previous.inboxId !== previous.b.inboxId ||
      b.previous.artifact !== previous.descriptor.entry.artifact ||
      previous.b.nodeId !== b.nodeId || previous.b.endpointSha256 !== b.endpointSha256 ||
      previous.b.sshFingerprint !== b.sshFingerprint) throw Error('Previous receiver registration differs');
  const { inboxId, manifest, review } = b.previous;
  const q: ReceiverRequest = { operation: 'install', inboxId, manifest, review };
  verifyInstallation(previous.dir, q, receipt({ q, b: previous.b, descriptor: previous.descriptor }));
}

/** Select a previously inspected passive receiver. This cannot create its receipt. */
export async function verifiedReceiver(request: { inboxId: string; manifest: string; review: string }, home: string) {
  const input = await loadReceiver({ ...request, operation: 'inspect' }, home);
  verifyPrevious(input);
  await recheckInspector(input, home);
  verifyInstallation(input.dir, { ...input.q, operation: 'install' }, receipt(input));
  const { nodeId, sshFingerprint, endpointSha256 } = input.b;
  return { recipient: { nodeId, sshFingerprint, endpointSha256 }, entry: input.descriptor.entry };
}

const retirement = 'upload-retired.json';
function retentionCommand({ previous, b }: Input, result: FleetReceiverReceipt) {
  return previous && present(previous.dir, 'verified.json')
    ? receiverRetention.parse({ inboxId: b.inboxId, review: result.review, artifact: result.receiverArtifact,
      sshFingerprint: b.sshFingerprint, prior: { inboxId: previous.inboxId, review: previous.review,
        artifact: previous.artifact, archive: previous.descriptor.entry.archive, bytes: previous.descriptor.entry.bytes,
        verifier: previous.descriptor.verifier.sha256, manifest: previous.descriptor.manifestSha256 } }) : undefined;
}

function retirementReceipt(manifest: string, command: ReceiverRetention) {
  const { inboxId, review, prior } = command;
  return { schema: 1, kind: 'passive-receiver-upload-retired', successor: { inboxId, manifest, review },
    purpose: retentionPurpose(command), reply: { ok: true, data: { retired: prior.inboxId, retained: prior.artifact } } };
}

// A retired upload is not an absent install. Authenticate both ordinary
// receipts and the exact command acknowledged under their shared node lease.
export async function receiverUploadRetirement(request: { inboxId: string; manifest: string; review: string },
  artifact: string, home: string) {
  const { inboxId } = receiverRequest.parse({ ...request, operation: 'inspect' });
  const dir = path.join(home, 'system-receiver-inputs', inboxId);
  if (!present(dir, retirement)) return undefined;
  const read = () => readOwnedServiceBytes(path.join(dir, retirement), process.getuid!(), 4096, true);
  const proof = read();
  const next = await loadReceiver({ ...JSON.parse(proof.toString()).successor, operation: 'inspect' }, home);
  const result = receipt(next);
  const command = retentionCommand(next, result);
  if (!command || next.previous?.dir !== dir || !isDeepStrictEqual(next.b.previous, { ...request, artifact }) ||
      !proof.equals(bytes(retirementReceipt(next.q.manifest, command)))) throw Error('Different receiver upload retirement');
  const confirm = () => {
    verifyPrevious(next);
    verifyInstallation(next.dir, { ...next.q, operation: 'install' }, result);
    if (!present(dir, 'verified.json') || !present(next.dir, 'verified.json') || !proof.equals(read()))
      throw Error('Unconfirmed receiver upload retirement');
  };
  confirm();
  return { verifier: command.prior.verifier, confirm };
}

export function checkReceiverReply(input: Input, reply: unknown) {
  const expected = receipt(input);
  if (!isDeepStrictEqual(reply, expected)) throw Error('Wrong receiver acknowledgement');
  return expected;
}

export async function deliverReceiver(request: ReceiverRequest, authority: Authority, deployer: Channel, home?: string) {
  const started = performance.now();
  let retention: 'prior-upload-retired' | 'prior-upload-unconfirmed' | 'prior-upload-deferred' | undefined;
  const input = await loadReceiver(request, home);
  const { q, b, descriptor, dir } = input;
  const result = receipt(input);
  verifyPrevious(input);
  await recheckInspector(input, home);
  const expected = { nodeId: b.nodeId, sshFingerprint: b.sshFingerprint, endpointSha256: b.endpointSha256 };
  const confirm = async () => {
    if (!isDeepStrictEqual(await authority.confirm(b.nodeId), expected)) throw Error('Receiver registration changed');
  };
  await confirm();
  const target = Object.freeze({ ...await authority.resolve(b.nodeId) });
  if (target.username !== 'root' || !isDeepStrictEqual(stageFenceRecipient(target), expected))
    throw Error('Unconfirmed receiver endpoint');
  await deployer.admitMaintenanceRuntime(target, descriptor.entry.artifact);
  if (b.previous) await deployer.admitMaintenanceRuntime(target, b.previous.artifact);
  await confirm();
  await authority.audit(q, 'requested');
  let outcome: 'refused' | 'vacant' | undefined;
  let observation: ReceiverVacancyObservation | undefined;
  let step: ReceiverStep | 'installation record' | 'node lease' | 'final confirmation' = 'installation record';
  let capacityDetail = '';
  try {
    const install = { ...q, operation: 'install' as const };
    const negative = bytes({ request: install, reply: RuntimeCopyRefused.reply(descriptor.entry.artifact) });
    if (q.operation === 'inspect') checkAttempt(dir, install, !!b.previous);
    step = 'node lease';
    const previous = input.previous;
    const retire = q.operation === 'install' ? retentionCommand(input, result) : undefined;
    const purpose = retire ? retentionPurpose(retire) : 'passive receiver ' + b.inboxId;
    await confirm();
    const inspected = await deployer.underLease(target, purpose, async () => {
      let supportsRetention = false;
      const observeVacancy = q.operation === 'inspect' && !!input.previous &&
        !present(dir, refusal) && !present(dir, 'verified.json');
      const vacant = await bootstrapReceiver(q.operation, b.inboxId, descriptor, {
        observeVacancy,
        supportsRetention() { supportsRetention = true; },
        step: name => { step = name; },
        shortfall(role, available, required, reserve) {
          capacityDetail = ` ${role} volume needs ${required - available} more bytes` +
            ` (${available} available, ${required} required including ${reserve} reserved).`;
        },
        run: async args => {
          await confirm();
          const reply = await deployer.readReceiverOutput(target, args.map(shellEscape).join(' '), 300_000);
          await confirm();
          return reply;
        },
        begin: () => {
          verifyPrevious(input);
          if (['verified.json', 'install-requested.json', refusal, issued, published].some(file => present(dir, file)))
            throw Error('Receiver receipt already exists');
          recordDelivery(dir, 'attempt.json', bytes(q));
        },
        authorizeExtension: () => {
          verifyPrevious(input);
          checkAttempt(dir, q);
          recordDelivery(dir, 'install-requested.json', bytes(q));
        },
        refusedBeforeCopy: () => {
          verifyPrevious(input);
          checkAttempt(dir, install, true);
          if (present(dir, 'verified.json')) throw Error('Conflicting receiver acceptance');
          recordDelivery(dir, refusal, negative);
        },
        upload: async (file, remote) => {
          await confirm();
          await deployer.uploadToNode(target, input[file], remote);
          await confirm();
        },
      }, input.previous).catch(error => {
        if (error instanceof VacantReceiverSlot) return error;
        throw error;
      });
      step = 'final confirmation';
      await confirm();
      verifyPrevious(input);
      if (vacant) {
        if (observeVacancy) {
          if (!vacant.observedAt) throw Error('Incomplete receiver inspection');
          const fresh = await loadReceiver(q, home);
          await deployer.confirmLease(target, 'confirm the passive receiver vacancy observation');
          await confirm();
          if (!isDeepStrictEqual(fresh, input) || present(dir, refusal))
            throw Error('Receiver inputs changed during observation');
          verifyPrevious(fresh);
          observation = vacancyObservation(input, install, vacant.observedAt);
        }
        if (q.operation !== 'inspect' || !input.previous || present(dir, 'verified.json'))
          throw Error('Inconsistent receiver observation');
        checkAttempt(dir, install, true);
        if (!present(dir, refusal)) return 'vacant' as const;
        if (!readOwnedServiceBytes(path.join(dir, refusal), process.getuid!(), 4096, true).equals(negative))
          throw Error('Conflicting receiver refusal');
        return 'refused' as const;
      }
      if (q.operation !== 'review') verifyInstallation(dir, install, result, true);
      // Only this ordinary, positively acknowledged install can retire the
      // earlier upload. An inspection never resumes cleanup after a lost reply.
      if (retire && supportsRetention) {
        // Optional work cannot borrow the delivery's final confirmation
        // budget. Reserve the guard's 45 s, lease checks, release and audit.
        const deadline = started + archiveTiming('receiver', descriptor.entry.bytes).rpc;
        const hasTime = () => deadline - performance.now() > fleetTransitionTiming.inspection + 180_000;
        retention = 'prior-upload-deferred';
        if (!hasTime()) return undefined;
        try {
          await confirm();
          await deployer.confirmLease(target, 'confirm the successor receiver installation');
          verifyPrevious(input);
          verifyInstallation(dir, install, result);
          if (!present(previous!.dir, 'verified.json')) throw Error('Missing ordinary prior installation');
          if (!hasTime()) return undefined;
          const payload = bytes(retire).toString('base64url');
          const command = adminStageCommand(retire.artifact, 'receiver-retention --request ' + payload);
          const reply = await deployer.readReceiverOutput(target, command, fleetTransitionTiming.inspection);
          const proof = retirementReceipt(q.manifest, retire);
          if (reply.code !== 0 || reply.stderr || !isDeepStrictEqual(JSON.parse(reply.stdout), proof.reply))
            throw Error('Unexpected receiver retention acknowledgement');
          await confirm();
          await deployer.confirmLease(target, 'confirm receiver upload retirement');
          verifyPrevious(input);
          verifyInstallation(dir, install, result);
          if (!present(previous!.dir, 'verified.json') || !present(dir, 'verified.json')) throw Error('Missing ordinary installation');
          recordDelivery(previous!.dir, retirement, bytes(proof));
          retention = 'prior-upload-retired';
        } catch { retention = 'prior-upload-unconfirmed'; }
      }
      return undefined;
    }, undefined, confirm);
    await confirm();
    if (inspected) {
      outcome = inspected;
      throw Error('No passive installation');
    }
    await authority.audit(q, result.phase);
    if (retention) {
      try { await authority.audit(q, retention); }
      catch { /* The required installation audit and receipt already succeeded. */ }
    }
    return result;
  } catch {
    if (outcome === 'vacant' && observation) await authority.audit(q, 'unconfirmed', observation);
    else await authority.audit(q, outcome === 'refused' ? 'refused-before-copy' : 'unconfirmed');
    if (outcome === 'refused')
      throw Error('Runtime reserve refusal confirmed before copy. Release slot vacant. Do not repeat install.');
    if (outcome === 'vacant')
      throw Error('Release slot vacant. Original installation outcome unknown. Do not repeat install.');
    const failure = q.operation === 'install' ? 'Installation unconfirmed. Inspect the original ID. Do not repeat install.'
      : 'No verified passive receiver observation.';
    throw Error(`${failure} Failed at ${step}.${capacityDetail}`);
  }
}

function readCompletion(dir: string) {
  const raw = readOwnedServiceBytes(path.join(dir, issued), process.getuid!(), 4096, true);
  const command = decodeCompletion(raw.toString('base64url'));
  if (command.operation !== 'complete') throw Error('Invalid original completion intent');
  return command;
}

async function recheckInspector(input: Input, home?: string) {
  if (!present(input.dir, issued)) return;
  const { plan, completion } = readCompletion(input.dir);
  const current = await receiverCompletionInputs({ ...plan.selector, operation: 'inspect', completion }, home);
  if (!isDeepStrictEqual(current.original, input)) throw Error('Receiver completion no longer matches the inspected import');
}

function confirmPublication(dir: string, c: ReceiverCompletionCommand, record: boolean) {
  if (!isDeepStrictEqual(readCompletion(dir), { ...c, operation: 'complete' }) ||
      present(dir, 'verified.json') || present(dir, refusal)) throw Error('Conflicting receiver completion');
  const proof = bytes(completionReceipt(c));
  if (record && !present(dir, published)) recordDelivery(dir, published, proof);
  if (!readOwnedServiceBytes(path.join(dir, published), process.getuid!(), 4096, true).equals(proof))
    throw Error('Unconfirmed receiver completion');
}

/** The independent inspector must already be installed via the ordinary
 * three-build bootstrap on this recipient, with the same verified predecessor. */
export async function receiverCompletionInputs(data: ReceiverCompletionRequest, home?: string) {
  const { operation, completion, ...selector } = receiverCompletionRequest.parse(data);
  const { inboxId, manifest, review, inspector, inspectorManifest, inspectorReview } = selector;
  const original = await loadReceiver({ operation: 'inspect', inboxId, manifest, review }, home);
  const other = await loadReceiver({ operation: 'inspect', inboxId: inspector, manifest: inspectorManifest, review: inspectorReview }, home);
  const { b, descriptor: { entry, manifestSha256 }, dir } = original;
  if (!b.previous || !isDeepStrictEqual(b.previous, other.b.previous) || entry.commit === other.descriptor.entry.commit ||
      present(other.dir, issued) || present(other.dir, published) || present(dir, refusal) || present(dir, 'verified.json'))
    throw Error('Expected a separate original inspector and an unresolved extension');
  verifyPrevious(original);
  verifyPrevious(other);
  receipt(original);
  checkAttempt(dir, { ...original.q, operation: 'install' }, true);
  verifyInstallation(other.dir, { ...other.q, operation: 'install' }, receipt(other));
  const { nodeId, endpointSha256, sshFingerprint } = b;
  const recipient = { nodeId, endpointSha256, sshFingerprint };
  const plan = { schema: 1, kind: 'passive-receiver-completion', activationAuthorized: false, selector, ...recipient,
    receiverArtifact: entry.artifact, previousArtifact: b.previous.artifact, inspectorArtifact: other.descriptor.entry.artifact,
    manifestSha256, archive: entry.archive, bytes: entry.bytes } as const;
  const command = { operation, plan, completion: completionDigest(plan) };
  if (operation !== 'review' && completion !== command.completion) throw Error('Wrong receiver completion approval');
  if (operation === 'inspect') {
    if (!isDeepStrictEqual(readCompletion(dir), { ...command, operation: 'complete' })) throw Error('Different completion intent');
  } else if (present(dir, issued) || present(dir, published)) throw Error('Use completion inspect; do not repeat');
  return { command, recipient, original, other };
}

interface CompletionAuthority extends Pick<Authority, 'confirm' | 'resolve'> {
  audit(q: ReceiverCompletionRequest, phase: string): Promise<void>;
}

export async function completeFleetReceiver(data: ReceiverCompletionRequest, authority: CompletionAuthority,
  deployer: Omit<Channel, 'uploadToNode'>, home?: string) {
  const q = receiverCompletionRequest.parse(data);
  const inputs = await receiverCompletionInputs(q, home);
  const { command, recipient, original, other } = inputs;
  const reply = completionReceipt(command);
  const confirm = async () => {
    if (!isDeepStrictEqual(await authority.confirm(recipient.nodeId), recipient)) throw Error('Receiver registration changed');
  };
  await confirm();
  const target = Object.freeze({ ...await authority.resolve(recipient.nodeId) });
  if (target.username !== 'root' || !isDeepStrictEqual(stageFenceRecipient(target), recipient))
    throw Error('Unconfirmed completion recipient');
  for (const artifact of [reply.inspectorArtifact, reply.receiverArtifact, reply.previousArtifact])
    await deployer.admitMaintenanceRuntime(target, artifact);
  await confirm();
  await authority.audit(q, 'requested');
  try {
    await deployer.underLease(target, completionPurpose(command), async () => {
      const fresh = async (operation: 'review' | 'complete' | 'inspect') => {
        const checked = await receiverCompletionInputs({ ...q, operation }, home);
        if (!isDeepStrictEqual(checked, { ...inputs, command: { ...command, operation } }))
          throw Error('Completion inputs changed');
        await deployer.confirmLease(target, 'recheck receiver completion');
        await confirm();
      };
      const inspect = async (input: Input, vacant: boolean) => {
        const forbidden = (): never => { throw Error('Inspection cannot stage a receiver'); };
        try {
          await bootstrapReceiver('inspect', input.b.inboxId, input.descriptor, {
            observeVacancy: vacant, requireCopySpace: vacant, begin: forbidden, upload: forbidden,
            run: async args => {
              await confirm();
              const answer = await deployer.readReceiverOutput(target, args.map(shellEscape).join(' '), fleetTransitionTiming.inspection);
              await confirm();
              return answer;
            },
          }, input.previous);
        } catch (error) {
          if (vacant && error instanceof VacantReceiverSlot && error.observedAt) return;
          throw error;
        }
        if (vacant) throw Error('Receiver slot occupied');
      };
      await inspect(other, false);
      if (q.operation !== 'inspect') await inspect(original, true);
      const invoke = async (input: ReceiverCompletionCommand) => {
        const encoded = encodeCompletion(input);
        const cmd = adminStageCommand(reply.inspectorArtifact, 'receiver-completion --request ' + encoded);
        if (input.operation === 'complete') recordDelivery(original.dir, issued, Buffer.from(encoded, 'base64url'));
        const result = await deployer.readReceiverOutput(target, cmd, fleetTransitionTiming.inspection);
        await deployer.confirmLease(target, 'confirm receiver completion');
        await confirm();
        if (result.code !== 0 || result.stderr !== '' || Buffer.byteLength(result.stdout) > 4096 ||
            !isDeepStrictEqual(parseStrict(result.stdout), { ok: true, data: completionReceipt(input) }))
          throw Error('Missing completion response');
      };
      if (q.operation === 'complete') {
        await confirm();
        await invoke({ ...command, operation: 'preflight' });
      }
      await fresh(q.operation);
      await invoke(command);
      if (q.operation !== 'review') {
        await inspect(original, false);
        await fresh('inspect');
        confirmPublication(original.dir, command, true);
      }
    }, undefined, confirm);
    await confirm();
    await authority.audit(q, reply.phase);
    return reply;
  } catch {
    await authority.audit(q, 'unconfirmed');
    throw Error('Receiver completion unconfirmed. Inspect the original completion before any further action.');
  }
}
