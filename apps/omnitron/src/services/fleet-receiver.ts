import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { readOwnedServiceBytes } from '../commands/service-record.js';
import type { FleetReceiverReceipt, StageFenceRecipient } from '../shared/dto/nodes.js';
import { shellEscape } from '../shared/shell-escape.js';
import { stageFenceRecipient } from './legacy-stage-fence.js';
import { recordDelivery, sha } from './fleet-delivery-inputs.js';
import { loadReceiver, type ReceiverRequest } from './fleet-receiver-inputs.js';
import { RuntimeCopyRefused } from '../shared/runtime-space.js';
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
  verifyInstallation(input.dir, { ...input.q, operation: 'install' }, receipt(input));
  const { nodeId, sshFingerprint, endpointSha256 } = input.b;
  return { recipient: { nodeId, sshFingerprint, endpointSha256 }, entry: input.descriptor.entry };
}

export function checkReceiverReply(input: Input, reply: unknown) {
  const expected = receipt(input);
  if (!isDeepStrictEqual(reply, expected)) throw Error('Wrong receiver acknowledgement');
  return expected;
}

export async function deliverReceiver(request: ReceiverRequest, authority: Authority, deployer: Channel, home?: string) {
  const input = await loadReceiver(request, home);
  const { q, b, descriptor, dir } = input;
  const result = receipt(input);
  verifyPrevious(input);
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
  try {
    const install = { ...q, operation: 'install' as const };
    const negative = bytes({ request: install, reply: RuntimeCopyRefused.reply(descriptor.entry.artifact) });
    if (q.operation === 'inspect') checkAttempt(dir, install, !!b.previous);
    step = 'node lease';
    await confirm();
    const inspected = await deployer.underLease(target, 'passive receiver ' + b.inboxId, async () => {
      const observeVacancy = q.operation === 'inspect' && !!input.previous &&
        !present(dir, refusal) && !present(dir, 'verified.json');
      const vacant = await bootstrapReceiver(q.operation, b.inboxId, descriptor, {
        observeVacancy,
        step: name => { step = name; },
        run: async args => {
          await confirm();
          const reply = await deployer.readReceiverOutput(target, args.map(shellEscape).join(' '), 300_000);
          await confirm();
          return reply;
        },
        begin: () => {
          verifyPrevious(input);
          if (['verified.json', 'install-requested.json', refusal].some(file => present(dir, file)))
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
      return undefined;
    }, undefined, confirm);
    await confirm();
    if (inspected) {
      outcome = inspected;
      throw Error('No passive installation');
    }
    await authority.audit(q, result.phase);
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
    throw Error(`${failure} Failed at ${step}.`);
  }
}
