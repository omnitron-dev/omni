import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { isDeepStrictEqual } from 'node:util';
import { deliveryRecipient } from '../shared/host-deployment-policy.js';
import { readOwnedServiceBytes, serviceReadFlags } from './service-record.js';
import { lockSystemPair, SystemPairBusy } from './systemd-pair.js';
import { verifyOperatorInputs, verifyPlanInputs } from './system-delivery-inputs.js';
import { installOperatorRuntime, verifyOperatorArchive, verifyOperatorRuntime } from './system-delivery-runtime.js';
import { adminDirectory, checkDeliveryRequest, checkDeliveryUnits, deliveryRoot, deliverySite, inboxIdPattern, inboxRoot,
  type DeliveryOptions } from './system-delivery-site.js';

const operatorFiles = ['NATIVE.json', 'operator.json', 'system-transition-proof.json'];
const planFiles = ['host.json', 'plan.json'];
const read = (directory: string, name: string) => readOwnedServiceBytes(path.join(directory, name), 0, 1024 ** 2, true);
type Site = ReturnType<typeof deliverySite>;
type Operator = ReturnType<typeof verifyOperatorInputs>;

function inventory(directory: string, files: string[], mode = 0o700) {
  adminDirectory(directory, mode);
  if (!isDeepStrictEqual(fs.readdirSync(directory).sort(), [...files].sort())) throw Error('Unexpected delivery file inventory');
  if (mode === 0o700) for (const file of files) {
    const st = fs.lstatSync(path.join(directory, file));
    if (!st.isFile() || st.uid !== 0 || st.nlink !== 1 || (st.mode & 0o7777) !== 0o600)
      throw Error('Expected private administrator files');
  }
}

function store(directory: string, name: string, bytes: Buffer) {
  fs.writeFileSync(path.join(directory, name), bytes, { flag: 'wx', mode: 0o600, flush: true });
}

// A second inbox may target the same immutable destination. Inspection must
// identify the request that actually published the files, even after cleanup.
function provenance(site: Site, id: string, planReview?: string) {
  return Buffer.from(JSON.stringify({ schema: 1, recipient: site.binding, inboxId: id, planReview }));
}

function checkSite(directory: string, site: Site, planReview?: string): string {
  const receipt = read(directory, 'recipient.json');
  const id = JSON.parse(receipt.toString('utf8'))?.inboxId;
  if (typeof id !== 'string' || !inboxIdPattern.test(id) || !provenance(site, id, planReview).equals(receipt))
    throw Error('Stored recipient binding differs');
  return id;
}

function operatorInputs(directory: string, site: Site, returnReview?: string) {
  const operator = verifyOperatorInputs(read(directory, 'operator.json'), site.binding.operatorReview,
    read(directory, 'NATIVE.json'), read(directory, 'system-transition-proof.json'));
  const recipient = checkDeliveryUnits(site, operator.builds[0].runtime, operator.builds.at(-1)!.runtime, returnReview);
  return { operator, recipient };
}

function planInputs(directory: string, site: Site, review: string, operator: Operator) {
  return verifyPlanInputs(read(directory, 'plan.json'), review, read(directory, 'host.json'), site.binding.nodeId, operator);
}

function checkUnchanged(site: Site, options: DeliveryOptions) {
  if (!deliverySite(options).bytes.equals(site.bytes)) throw Error('Administrative binding changed during delivery');
}

function syncDirectory(directory: string) {
  const fd = fs.openSync(directory, serviceReadFlags | fs.constants.O_DIRECTORY);
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

// A request ID is chosen and journaled by the sender before dispatch. Keep
// the receiving record outside the upload directory. A partial allocation
// never permits the caller to adopt an unrelated or replaced directory.
function inbox(site: Site, id: string, planReview: string | undefined, issue = false) {
  const directory = path.join(inboxRoot, id);
  const record = id + '.json';
  if (issue) {
    adminDirectory(path.dirname(inboxRoot));
    if (!fs.lstatSync(inboxRoot, { throwIfNoEntry: false })) {
      fs.mkdirSync(inboxRoot, { mode: 0o700 });
      syncDirectory(path.dirname(inboxRoot));
    }
  }
  adminDirectory(inboxRoot, 0o700);
  if (issue) {
    if (fs.lstatSync(directory, { throwIfNoEntry: false }) ||
        fs.lstatSync(path.join(inboxRoot, record), { throwIfNoEntry: false }))
      throw Error('Administrative inbox already issued. Inspect the original request');
    fs.mkdirSync(directory, { mode: 0o700 });
    syncDirectory(directory);
  }
  adminDirectory(directory, 0o700);
  const stat = fs.lstatSync(directory, { bigint: true });
  const binding = Buffer.from(JSON.stringify({ schema: 1, inboxId: id, review: site.review, planReview,
    directory: stat.dev + ':' + stat.ino }));
  if (issue) {
    store(inboxRoot, record, binding);
    syncDirectory(inboxRoot);
  }
  if (!binding.equals(read(inboxRoot, record))) throw Error('Administrative inbox binding changed');
}

// The same native lock protects all writers. Never adopt, merge, replace or
// delete an existing receipt. An interrupted publisher can only be inspected.
export async function publishOperatorDirectory(destination: string, mode: number, prepare: (stage: string) => Promise<void>) {
  if (path.dirname(destination) !== deliveryRoot || ![0o700, 0o755].includes(mode))
    throw Error('Invalid passive delivery destination');
  adminDirectory(path.dirname(deliveryRoot));
  if (!fs.lstatSync(deliveryRoot, { throwIfNoEntry: false })) {
    fs.mkdirSync(deliveryRoot, { mode: 0o755 });
    fs.chmodSync(deliveryRoot, 0o755);
    syncDirectory(path.dirname(deliveryRoot));
  }
  adminDirectory(deliveryRoot, 0o755);
  if (fs.lstatSync(destination, { throwIfNoEntry: false })) throw Error('Delivery already exists. Inspect the original receipt');
  const stage = fs.mkdtempSync(path.join(deliveryRoot, '.receiving-'));
  let published = false;
  try {
    await prepare(stage);
    fs.chmodSync(stage, mode);
    syncDirectory(stage);
    if (fs.lstatSync(destination, { throwIfNoEntry: false })) throw Error('Delivery destination already occupied');
    fs.renameSync(stage, destination);
    published = true;
    syncDirectory(deliveryRoot);
  } finally {
    if (!published) fs.rmSync(stage, { recursive: true, force: true });
  }
}

async function receiveRuntime(input: string, stage: string, site: Site) {
  inventory(input, [...operatorFiles, 'runtime.tgz']);
  const metadata = path.join(stage, 'receipts');
  fs.mkdirSync(metadata, { mode: 0o700 });
  for (const name of operatorFiles) store(metadata, name, read(input, name));
  const { operator } = operatorInputs(metadata, site);
  store(metadata, 'recipient.json', provenance(site, path.basename(input)));
  const archive = path.join(stage, 'runtime.tgz');
  const source = await fs.promises.open(path.join(input, 'runtime.tgz'), serviceReadFlags);
  try {
    const before = await source.stat({ bigint: true });
    if (!before.isFile() || before.uid !== 0n || before.nlink !== 1n || before.mode & 0o077n ||
        before.size !== BigInt(operator.bytes)) throw Error('Unsafe administrative archive');
    await pipeline(source.createReadStream({ autoClose: false, end: operator.bytes - 1 }),
      fs.createWriteStream(archive, { flags: 'wx', mode: 0o600 }));
    if ((await source.stat({ bigint: true })).ctimeNs !== before.ctimeNs) throw Error('Operator archive changed during delivery');
  } finally { await source.close(); }
  await installOperatorRuntime(stage, archive, operator);
  fs.unlinkSync(archive);
  syncDirectory(metadata);
}

async function inspectRuntime(directory: string, live: Site, returnReview?: string) {
  inventory(directory, ['receipts', 'node', 'runtime'], 0o755);
  const metadata = path.join(directory, 'receipts');
  inventory(metadata, [...operatorFiles, 'recipient.json']);
  const { operator, recipient } = operatorInputs(metadata, live, returnReview);
  const inboxId = checkSite(metadata, recipient);
  await verifyOperatorRuntime(directory, operator);
  return { operator, inboxId, recipient };
}

/** After a durable direct acceptance, the system operator and its plan support
 * inspection and return independently of the upload. Never retire the inbox,
 * its identity, either publication, or any file in the service account. */
export async function retireAcceptedUpload(invocation: string[], site: { account: string; home: string; state: string },
  hostReview: string, confirmAccepted: () => void) {
  const [node, script, host] = invocation;
  const plan = path.dirname(host!);
  const match = /^plan-([0-9a-f]{64})-([0-9a-f]{64})$/.exec(path.basename(plan));
  if (!match || path.dirname(plan) !== deliveryRoot || host !== path.join(plan, 'host.json')) return;
  const review = match[1]!, planReview = match[2]!;
  const directory = path.join(deliveryRoot, 'operator-' + review);
  if (node !== path.join(directory, 'node') ||
      script !== path.join(directory, 'runtime/packages/0/dist/commands/systemd-pair-transition.js')) return;
  inventory(plan, [...planFiles, 'recipient.json']);
  const saved = deliveryRecipient.parse(JSON.parse(read(plan, 'recipient.json').toString('utf8')).recipient);
  if (saved.review !== review) throw Error('Unconfirmed delivery for retention');
  const { nodeId, sshFingerprint: fingerprint, endpointSha256: endpoint, account, instance, state, operatorReview } = saved.recipient;
  if (site.account !== account || site.home !== instance || site.state !== state) throw Error('Different delivery instance');
  const options = { nodeId, fingerprint, endpoint, account, instance, state, operatorReview };
  checkDeliveryRequest('inspect-return', { ...options, review, planReview });
  const live = deliverySite(options);
  const { operator, inboxId, recipient } = await inspectRuntime(directory, live, review);
  if (operator.builds.length !== 2 || live.owner === recipient.owner || live.guardian === recipient.guardian)
    throw Error('Both direct target units required for retention');
  const metadata = path.join(directory, 'receipts');
  const input = path.join(inboxRoot, inboxId);
  const archive = path.join(input, 'runtime.tgz');
  function confirm() {
    checkUnchanged(live, options);
    inventory(plan, [...planFiles, 'recipient.json']);
    checkSite(plan, recipient, planReview);
    if (planInputs(plan, recipient, planReview, operator).hostReview !== hostReview)
      throw Error('Unexpected accepted host plan');
    inbox(recipient, inboxId, undefined);
    inventory(input, [...operatorFiles, 'runtime.tgz']);
    inventory(metadata, [...operatorFiles, 'recipient.json']);
    if (checkSite(metadata, recipient) !== inboxId ||
        !isDeepStrictEqual(operatorInputs(metadata, live, review).operator, operator) ||
        operatorFiles.some(name => !read(metadata, name).equals(read(input, name))))
      throw Error('Changed original operator delivery');
    confirmAccepted();
  }
  confirm();
  const unchanged = await verifyOperatorArchive(archive, operator, 0);
  confirm();
  unchanged();
  fs.unlinkSync(archive);
  syncDirectory(input);
}

/** A passive local administrator operation. No controller or instance RPC and no service start, stop or selection. */
export async function systemDeliveryCommand(operation: string, options: DeliveryOptions) {
  checkDeliveryRequest(operation, options);
  let unlock;
  try { unlock = lockSystemPair(options.account); }
  catch (error) {
    // The original direct operation may still hold the native lock after
    // disconnect. Only a pinned plan inspection can report this as pending.
    if ((operation === 'inspect-return' || (operation === 'inspect' && options.planReview && options.review)) &&
        error instanceof SystemPairBusy)
      return { phase: 'pending' as const, review: options.review!, planReview: options.planReview! };
    throw error;
  }
  try {
    // Only a return may observe a different pair. Its original review is
    // checked against the qualified A/C reconstruction in inspectRuntime.
    const returning = operation === 'inspect-return';
    const { review: requested, ...observation } = options;
    const liveOptions = returning ? observation : options;
    const site = deliverySite(liveOptions);
    const review = returning ? requested! : site.review;
    const result = { review, activationAuthorized: false, recipient: site.binding };
    if (operation === 'review') return { ...result, phase: 'reviewed' };
    const directory = path.join(deliveryRoot, 'operator-' + review);
    const { planReview } = options;
    if (operation === 'inbox' || operation === 'inbox-status') {
      const inboxId = options.inboxId!;
      if (operation === 'inbox' && planReview) await inspectRuntime(directory, site);
      checkUnchanged(site, options);
      inbox(site, inboxId, planReview, operation === 'inbox');
      checkUnchanged(site, options);
      return { ...result, phase: 'inbox-ready', inboxId, ...(planReview && { planReview }) };
    }
    const checkInbox = () => inbox(site, path.basename(options.input!), planReview);
    if (operation === 'operator') {
      checkInbox();
      await publishOperatorDirectory(directory, 0o755, async stage => {
        await receiveRuntime(options.input!, stage, site);
        checkInbox();
        checkUnchanged(site, options);
      });
    }
    const { operator, inboxId, recipient } = await inspectRuntime(directory, site, returning ? review : undefined);
    const receipt = { ...result, recipient: recipient.binding, node: path.join(directory, 'node'),
      cli: path.join(directory, 'runtime/packages/0/dist/cli/omnitron.js'),
      operator: operator.operator, operatorDigest: operator.operatorDigest };
    checkUnchanged(site, liveOptions);
    if (!planReview) return { ...receipt, inboxId, phase: 'operator-verified' };
    const delivery = path.join(deliveryRoot, 'plan-' + review + '-' + planReview);
    if (operation === 'plan') {
      checkInbox();
      await publishOperatorDirectory(delivery, 0o700, async stage => {
        inventory(options.input!, planFiles);
        for (const name of planFiles) store(stage, name, read(options.input!, name));
        planInputs(stage, site, planReview, operator);
        store(stage, 'recipient.json', provenance(site, path.basename(options.input!), planReview));
        checkInbox();
        checkUnchanged(site, options);
      });
    }
    inventory(delivery, [...planFiles, 'recipient.json']);
    const planInbox = checkSite(delivery, recipient, planReview);
    const plan = planInputs(delivery, recipient, planReview, operator);
    checkUnchanged(site, liveOptions);
    return { ...receipt, phase: returning ? 'return-verified' : 'plan-verified', inboxId: planInbox, planReview,
      ...plan, planFile: path.join(delivery, 'host.json') };
  } finally { unlock(); }
}
