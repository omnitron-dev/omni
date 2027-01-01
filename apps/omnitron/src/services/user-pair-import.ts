import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { isDeepStrictEqual as same } from 'node:util';
import { OMNITRON_HOME } from '../config/defaults.js';
import type { FleetUserPairImport, FleetUserPairPreparation } from '../shared/dto/nodes.js';
import { userPairPreparationReview, userPairProposal, reviewedUserPair } from '../commands/user-pair-preparation.js';
import { fleetTransitionTiming } from '../shared/fleet-transition-timing.js';
import type { DeliveryAuthority } from './fleet-delivery.js';
import { recordDelivery } from './fleet-delivery-inputs.js';
import { stageFenceRecipient } from './legacy-stage-fence.js';
import type { RemoteDeployer } from './remote-deployer.service.js';
import { userPairSelector } from './user-pair-binding.js';
import {
  approvalBytes, importPurpose, importReview, importSelector, privateDirectory, readApprovalFile,
  preparationInvocation, preparationPurpose, preparationSelector, readUserPairInput,
  readUserPairBinding, readUserPairOperator, userOperatorCommand, userPairInbox,
} from './user-pair-files.js';

type Channel = Pick<RemoteDeployer, 'admitMaintenanceRuntime' | 'underLease' | 'readReceiverOutput' | 'uploadToNode'>;
interface Authority extends Pick<DeliveryAuthority, 'confirm' | 'resolve'> {
  audit(request: FleetUserPairImport | FleetUserPairPreparation, phase: 'requested' | 'confirmed' | 'unconfirmed'): Promise<void>;
}

function directory(home: string, create = false) {
  return privateDirectory(path.join(privateDirectory(home), 'user-pair-transitions'), create);
}

function load(home: string, commandId: string, review?: string) {
  const dir = directory(home);
  const file = path.join(dir, commandId + '.binding.json');
  const binding = readUserPairBinding(file, review, commandId);
  const catalog = privateDirectory(path.join(home, 'user-pair-operators'));
  readUserPairOperator(path.join(catalog, binding.qualification), binding);
  const receipt = { commandId, review: importReview(binding), imported: true as const };
  return { dir, file, binding, receipt };
}

/** Only the local operator supplies a filename. Netron receives an immutable
 * selector and cannot request an arbitrary file transfer. */
export function stageUserPair(file: string, review: string, inspect: boolean, home = OMNITRON_HOME) {
  const binding = readUserPairBinding(file, review);
  const { commandId } = binding.intent;
  const request = importSelector.parse({ commandId, review, operation: inspect ? 'inspect' : 'import' });
  readUserPairOperator(path.join(privateDirectory(path.join(home, 'user-pair-operators')), binding.qualification), binding);
  const dir = directory(home, !inspect);
  if (!inspect) recordDelivery(dir, commandId + '.binding.json', approvalBytes(binding));
  if (!same(load(home, commandId, review).binding, binding)) throw Error('Different local user pair request');
  return request;
}

export function approvedUserPair(command: string, home = OMNITRON_HOME) {
  const { commandId } = userPairSelector.parse({ operation: 'observe', commandId: command });
  const { dir, binding, receipt } = load(home, commandId);
  if (!readApprovalFile(path.join(dir, commandId + '.requested.json')).equals(importAttempt(receipt)) ||
      !readApprovalFile(path.join(dir, commandId + '.imported.json')).equals(Buffer.from(JSON.stringify(receipt))))
    throw Error('Missing verified recipient acceptance');
  return binding;
}

function importAttempt({ commandId, review }: { commandId: string; review: string }) {
  return Buffer.from(JSON.stringify({ operation: 'import', commandId, review }));
}

function readProposal(file: string, commandId: string, home: string) {
  const proposal = userPairProposal.parse(readUserPairInput(file));
  if (userPairPreparationReview(proposal) !== commandId) throw Error('Different user pair proposal');
  const catalog = privateDirectory(path.join(home, 'user-pair-operators'));
  readUserPairOperator(path.join(catalog, proposal.qualification), proposal);
  return proposal;
}

/** Preparing never writes a binding or an import receipt. */
export function stageUserPairProposal(file: string, commandId: string, home = OMNITRON_HOME) {
  const request = preparationSelector.parse({ operation: 'prepare', commandId });
  const proposal = readProposal(file, commandId, home);
  const dir = directory(home, true);
  const name = commandId + '.proposal.json';
  if (!fs.lstatSync(path.join(dir, name), { throwIfNoEntry: false }))
    recordDelivery(dir, name, Buffer.from(JSON.stringify(proposal)));
  if (!same(readProposal(path.join(dir, name), commandId, home), proposal)) throw Error('Different retained proposal');
  return { request, proposal };
}

async function admission(request: FleetUserPairImport | FleetUserPairPreparation, authority: Authority, deployer: Channel,
  read: () => ReturnType<typeof readProposal> | ReturnType<typeof readUserPairBinding>) {
  const binding = read();
  const { recipient, receiverArtifact, qualification } = binding;
  const confirm = async () => {
    if (!same(recipient, await authority.confirm(recipient.nodeId)) || !same(binding, read()))
      throw Error('Changed user pair input or registration');
  };
  await confirm();
  const target = Object.freeze({ ...await authority.resolve(recipient.nodeId) });
  if (target.username !== 'root' || !same(stageFenceRecipient(target), recipient)) throw Error('Unconfirmed receiver');
  await deployer.admitMaintenanceRuntime(target, receiverArtifact);
  await confirm();
  await authority.audit(request, 'requested');
  return { target, confirm, qualification };
}

export async function prepareUserPair(input: FleetUserPairPreparation, authority: Authority,
  deployer: Channel, home = OMNITRON_HOME) {
  const request = Object.freeze(preparationSelector.parse(input));
  const { commandId } = request;
  const file = path.join(directory(home), commandId + '.proposal.json');
  const read = () => readProposal(file, commandId, home);
  const { target, confirm, qualification } = await admission(request, authority, deployer, read);
  const invocation = preparationInvocation.parse({ ...request, nonce: randomUUID() });
  const { nonce } = invocation;
  try {
    const binding = await deployer.underLease(target, preparationPurpose(invocation), async () => {
      const invoke = async (inbox: boolean) => {
        await confirm();
        const command = userOperatorCommand(qualification, ['user-pair-prepare', '--review', commandId, '--nonce', nonce,
          ...(inbox ? ['--inbox'] : [])]);
        const reply = await deployer.readReceiverOutput(target, command, fleetTransitionTiming.inspection);
        if (reply.code !== 0 || Buffer.byteLength(reply.stdout) > 65536) throw Error('Unconfirmed preparation');
        const envelope = JSON.parse(reply.stdout);
        if (envelope?.ok !== true || envelope.data?.nonce !== nonce) throw Error('Unbound proposal reply');
        await confirm();
        return envelope.data;
      };
      if (!same(await invoke(true), { nonce, commandId })) throw Error('Different preparation inbox');
      await deployer.uploadToNode(target, file, userPairInbox + '/review-' + nonce + '/proposal.json');
      const result = await invoke(false);
      return reviewedUserPair(read(), result.data);
    }, undefined, confirm);
    await confirm();
    await authority.audit(request, 'confirmed');
    return { binding, review: importReview(binding) };
  } catch {
    await authority.audit(request, 'unconfirmed');
    throw Error('User pair preparation unconfirmed. No command was approved.');
  }
}

export async function importUserPair(input: FleetUserPairImport, authority: Authority, deployer: Channel, home = OMNITRON_HOME) {
  const request = Object.freeze(importSelector.parse(input));
  const { commandId, review } = request;
  const { dir, file, binding, receipt } = load(home, commandId, review);
  const { target, confirm, qualification } = await admission(request, authority, deployer, () => load(home, commandId, review).binding);
  try {
    const committing = request.operation === 'import';
    await deployer.underLease(target, importPurpose(request), async () => {
      const invoke = async (stage: 'inbox' | 'import' | 'inspect') => {
        await confirm();
        const command = userOperatorCommand(qualification, ['user-pair-import', '--command-id', commandId, '--review', review,
          ...(stage === 'import' ? [] : ['--' + stage])]);
        const reply = await deployer.readReceiverOutput(target, command, fleetTransitionTiming.inspection);
        if (reply.code !== 0 || Buffer.byteLength(reply.stdout) > 4096) throw Error('No confirmed user pair import');
        const envelope = JSON.parse(reply.stdout);
        if (envelope?.ok !== true || !same(envelope.data, { ...receipt, imported: stage !== 'inbox' }))
          throw Error('Different import confirmation');
        await confirm();
      };
      await confirm();
      const proof = importAttempt(receipt);
      const attempted = commandId + '.requested.json';
      if (committing) recordDelivery(dir, attempted, proof);
      if (!readApprovalFile(path.join(dir, attempted)).equals(proof)) throw Error('No matching import attempt');
      if (committing) {
        await invoke('inbox');
        await deployer.uploadToNode(target, file, userPairInbox + '/inbox-' + commandId + '/binding.json');
      }
      await invoke(request.operation);
      const saved = commandId + '.imported.json';
      if (!fs.lstatSync(path.join(dir, saved), { throwIfNoEntry: false })) recordDelivery(dir, saved, Buffer.from(JSON.stringify(receipt)));
      if (!same(approvedUserPair(commandId, home), binding)) throw Error('Different verified command');
    }, undefined, confirm);
    await confirm();
    await authority.audit(request, 'confirmed');
    return receipt;
  } catch {
    await authority.audit(request, 'unconfirmed');
    throw Error('User pair import unconfirmed. Inspect the original command with --inspect. Do not resend.');
  }
}
