import fs from 'node:fs';
import path from 'node:path';
import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import type { Duplex } from 'node:stream';
import { isDeepStrictEqual as same } from 'node:util';
import { recordDelivery } from '../services/fleet-delivery-inputs.js';
import { checkExecution, holdUserPair, superviseUserWorker } from '../services/user-pair-holder.js';
import { userPairInvocation, userPairPurpose, userPairTimeout,
  type UserPairBinding, type UserPairInvocation } from '../services/user-pair-binding.js';
import { approvalBytes, importPurpose, importSelector, preparationInvocation, preparationPurpose,
  privateDirectory, readApprovalFile, readUserPairInput, type PreparationInvocation,
  readUserPairBinding, readUserPairOperator, userOperatorEvidence, userOperatorRoot, userPairInbox } from '../services/user-pair-files.js';
import { fleetTransitionTiming } from '../shared/fleet-transition-timing.js';
import { readRetention, retentionPurpose, type RuntimeRetention } from '../shared/runtime-retention.js';
import { requireUnusedRuntime } from './controller-runtime-users.js';
import { openMachineLeaseDirectory, readStageMachineIdentity } from './legacy-stage-fence.js';
import { adminDirectory, checkHostPin, sha256 } from './system-delivery-site.js';
import { verifyOperatorRuntime } from './system-delivery-runtime.js';
import { withUserPairMaintenance, withUserPairPreparationMaintenance } from './user-pair-maintenance.js';
import { reviewedUserPair, userPairProposal, userPairPreparationReview, type UserPairProposal } from './user-pair-preparation.js';

export function installedUserOperator() {
  if (process.platform !== 'linux' || process.getuid?.() !== 0 || process.geteuid?.() !== 0)
    throw Error('Expected a Linux host administrator');
  const qualification = path.basename(path.dirname(process.execPath)).slice('operator-'.length);
  const dir = userOperatorRoot(qualification);
  adminDirectory(dir, 0o755);
  const entry = path.join(dir, 'runtime/packages/0/dist/cli/omnitron.js');
  if (process.execPath !== path.join(dir, 'node') || process.argv[1] !== entry ||
      fs.realpathSync(entry) !== entry || fs.realpathSync(process.execPath) !== process.execPath)
    throw Error('Expected the independently installed user pair operator');
  return { dir, metadata: path.join(dir, 'receipts'), qualification };
}

function enrolled(binding: UserPairBinding | UserPairProposal) {
  if (readStageMachineIdentity().bootId !== binding.maintenance.bootId) throw Error('Different host boot');
  verifyUserEnrollment(binding);
}

export function verifyUserEnrollment(binding: Pick<UserPairBinding, 'account' | 'recipient' | 'machineIdSha256'>) {
  const { uid, homeSha256 } = binding.account;
  const machine = readStageMachineIdentity();
  if (machine.machineIdSha256 !== binding.machineIdSha256) throw Error('Different machine');
  checkHostPin(binding.recipient.sshFingerprint);
  // The worker repeats the complete enrollment and group checks at credential drop.
  adminDirectory('/root/.omnitron');
  const alias = '/root/.omnitron/config.json';
  const st = fs.lstatSync(alias);
  if (st.uid !== 0 || !st.isSymbolicLink()) throw Error('Missing enrolled service account');
  const target = fs.readlinkSync(alias);
  const home = path.dirname(target);
  if (!path.isAbsolute(target) || fs.realpathSync(target) !== target || target !== path.join(home, 'config.json') ||
      sha256(home) !== homeSha256 || fs.lstatSync(home).uid !== uid)
    throw Error('Different service enrollment');
  const config = fs.lstatSync(target);
  if (config.uid !== uid || !config.isFile() || (config.mode & 0o077)) throw Error('Invalid service enrollment');
}

export async function guarded<T>(purpose: string, timeout: number, work: (check: () => void) => Promise<T>) {
  const root = openMachineLeaseDirectory();
  try {
    const original = checkExecution(root.directory, purpose, timeout);
    const check = () => {
      root.check();
      if (!same(original.identity, checkExecution(root.directory, purpose, timeout).identity))
        throw Error('The deployment fence changed');
    };
    const result = await work(check);
    check();
    return result;
  } finally { root.close(); }
}

const approved = (commandId: string) => commandId + '.approved.json';
const inbox = (commandId: string) => path.join(userPairInbox, 'inbox-' + commandId);

/** The inbox is private, single-use and bound to one digest before upload.
 * Inspection never creates an inbox or completes a missing host acceptance. */
export async function receiveUserPair(options: { commandId: string; review: string; inbox?: boolean; inspect?: boolean }) {
  if (options.inbox && options.inspect) throw Error('Ambiguous user pair import');
  const q = importSelector.parse({ operation: options.inspect ? 'inspect' : 'import',
    commandId: options.commandId, review: options.review });
  const { commandId, review } = q;
  const { dir, metadata, qualification } = installedUserOperator();
  const receipt = { commandId, review };
  return guarded(importPurpose(q), fleetTransitionTiming.inspection, async check => {
    const operator = userOperatorEvidence(metadata, qualification);
    await verifyOperatorRuntime(dir, operator);
    check();
    adminDirectory(path.dirname(userPairInbox));
    privateDirectory(userPairInbox, !!options.inbox);
    const incoming = inbox(commandId);
    if (options.inbox) {
      if (fs.lstatSync(path.join(userPairInbox, approved(commandId)), { throwIfNoEntry: false }))
        throw Error('User pair approval already exists');
      fs.mkdirSync(incoming, { mode: 0o700 });
      recordDelivery(incoming, 'review.json', Buffer.from(JSON.stringify(receipt)));
      return { ...receipt, imported: false };
    }
    const saved = path.join(userPairInbox, approved(commandId));
    const original = () => {
      const binding = readUserPairBinding(saved, review, commandId);
      if (binding.qualification !== qualification || !same(readUserPairOperator(metadata, binding, true), operator))
        throw Error('Unconfirmed user pair approval');
      enrolled(binding);
      return binding;
    };
    if (!options.inspect) {
      privateDirectory(incoming);
      if (!readApprovalFile(path.join(incoming, 'review.json')).equals(Buffer.from(JSON.stringify(receipt))))
        throw Error('Unexpected user manager inbox');
      const binding = readUserPairBinding(path.join(incoming, 'binding.json'), review, commandId);
      if (binding.qualification !== qualification || !same(readUserPairOperator(metadata, binding, true), operator))
        throw Error('Different user manager installation');
      enrolled(binding);
      check();
      recordDelivery(userPairInbox, approved(commandId), approvalBytes(binding));
    }
    original();
    return { ...receipt, imported: true };
  });
}

function launch(input: UserPairInvocation | PreparationInvocation | { operation: 'retire'; history: RuntimeRetention },
  binding: UserPairBinding | UserPairProposal, signal: AbortSignal) {
  signal.throwIfAborted();
  const module = fileURLToPath(new URL('./user-pair-runner.js', import.meta.url));
  const child = fork(module, [], { cwd: '/', execPath: process.execPath, execArgv: [],
    env: { HOME: '/root', PATH: '/usr/bin:/bin', LC_ALL: 'C' }, stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'ipc'] });
  const revoke = () => { if (child.connected) child.disconnect(); };
  const exited = new Promise<unknown>((resolve, reject) => {
    let result: unknown, failed = false;
    signal.addEventListener('abort', revoke, { once: true });
    child.on('message', reply => { if (result !== undefined) failed = true; result = reply; });
    child.on('error', () => { failed = true; });
    child.once('close', code => {
      signal.removeEventListener('abort', revoke);
      if (code === 0 && !failed && result && !signal.aborted) resolve(result);
      else reject(Error('Unconfirmed user pair worker exit'));
    });
    if (child.connected) child.send({ input, binding }, error => { if (error) revoke(); });
  });
  return { channel: child.stdio[3] as Duplex, exited };
}

/** No execution identity or approval exists at this point. A proposal is
 * consumed only by its own nonce's inspection lease, never by execute. */
export async function prepareUserPairOperator(raw: unknown, reserve: boolean) {
  const input = preparationInvocation.parse(raw);
  const { nonce, commandId } = input;
  const purpose = preparationPurpose(input), timeout = fleetTransitionTiming.inspection;
  const { dir, metadata, qualification } = installedUserOperator();
  return guarded(purpose, timeout, async check => {
    const operator = userOperatorEvidence(metadata, qualification);
    await verifyOperatorRuntime(dir, operator);
    check();
    adminDirectory(path.dirname(userPairInbox));
    privateDirectory(userPairInbox, reserve);
    const incoming = path.join(userPairInbox, 'review-' + nonce);
    const bytes = Buffer.from(JSON.stringify(input));
    if (reserve) {
      fs.mkdirSync(incoming, { mode: 0o700 });
      recordDelivery(incoming, 'review.json', bytes);
      return { nonce, commandId };
    }
    const current = () => {
      privateDirectory(userPairInbox);
      privateDirectory(incoming);
      const proposal = userPairProposal.parse(readUserPairInput(path.join(incoming, 'proposal.json')));
      if (!readApprovalFile(path.join(incoming, 'review.json')).equals(bytes) ||
          commandId !== userPairPreparationReview(proposal) || proposal.qualification !== qualification ||
          !same(readUserPairOperator(metadata, proposal, true), operator)) throw Error('Different user pair preparation');
      enrolled(proposal);
      return proposal;
    };
    const proposal = current();
    return withUserPairPreparationMaintenance(proposal, async maintenance => {
      check();
      const result = await superviseUserWorker(proposal, {
        signal: maintenance.signal, confirm: () => maintenance.confirm(),
        current() { maintenance.check(); return current(); },
      }, purpose, timeout, (scope, signal) => launch(input, scope, signal));
      return { nonce, data: reviewedUserPair(proposal, result) };
    });
  });
}

export async function operateUserPair(raw: unknown) {
  const input = userPairInvocation.parse(raw);
  const { dir, metadata, qualification } = installedUserOperator();
  const current = () => {
    adminDirectory(userPairInbox, 0o700);
    const binding = readUserPairBinding(path.join(userPairInbox, approved(input.commandId)), undefined, input.commandId);
    if (binding.qualification !== qualification) throw Error('Different operator review');
    enrolled(binding);
    return binding;
  };
  const binding = current();
  const operator = readUserPairOperator(metadata, binding, true);
  return guarded(userPairPurpose(input, binding), userPairTimeout(input), async check => {
    await verifyOperatorRuntime(dir, operator);
    check();
    if (!same(binding, current())) throw Error('Changed user pair registration');
    return withUserPairMaintenance(binding, input.operation, async maintenance => {
      check();
      return holdUserPair(input, {
        signal: maintenance.signal, confirm: () => maintenance.confirm(),
        current() {
          maintenance.check();
          const active = current();
          if (!same(active, binding) || !same(readUserPairOperator(metadata, active, true), operator))
            throw Error('The reviewed user pair or operator changed');
          return active;
        },
      }, (scope, signal) => launch(input, scope, signal));
    });
  });
}

export async function retireUserRuntime(hex: string) {
  const history = readRetention(hex);
  const { commandId, after } = history;
  if (history.scope !== 'user' || !commandId) throw Error('Missing user pair acceptance');
  const { dir, metadata, qualification } = installedUserOperator();
  const purpose = retentionPurpose(history), timeout = fleetTransitionTiming.inspection;
  return guarded(purpose, timeout, async check => {
    const current = () => {
      check();
      adminDirectory(userPairInbox, 0o700);
      const b = readUserPairBinding(path.join(userPairInbox, approved(commandId)), undefined, commandId);
      if (b.qualification !== qualification || b.intent.action !== 'apply' || b.intent.ownerId !== after.ownerId ||
          b.intent.coldReview !== history.review || b.intent.hostReview !== history.hostReview ||
          b.request.target !== after.candidate || b.request.owner !== after.previous || b.request.revision !== after.selectionRevision + 1)
        throw Error('Unconfirmed runtime predecessor');
      enrolled(b);
      return b;
    };
    const binding = current();
    const operator = readUserPairOperator(metadata, binding, true);
    await verifyOperatorRuntime(dir, operator);
    return withUserPairMaintenance(binding, 'observe', async maintenance =>
      superviseUserWorker(binding, {
        signal: maintenance.signal,
        async confirm() {
          await maintenance.confirm();
          requireUnusedRuntime(binding.account.uid, history.before.previous);
        },
        current() {
          maintenance.check();
          if (!same(operator, readUserPairOperator(metadata, binding, true))) throw Error('Operator delivery changed');
          return current();
        },
      }, purpose, timeout, (scope, signal) => launch({ operation: 'retire', history }, scope, signal)));
  });
}
