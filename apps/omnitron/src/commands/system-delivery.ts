import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { isDeepStrictEqual } from 'node:util';
import { readOwnedServiceBytes, serviceReadFlags } from './service-record.js';
import { lockSystemPair } from './systemd-pair.js';
import { verifyOperatorInputs, verifyPlanInputs } from './system-delivery-inputs.js';
import { installOperatorRuntime, verifyOperatorRuntime } from './system-delivery-runtime.js';
import { adminDirectory, checkDeliveryRequest, checkDeliveryUnits, deliveryRoot, deliverySite,
  type DeliveryOptions } from './system-delivery-site.js';

const operatorFiles = ['NATIVE.json', 'operator.json', 'system-transition-proof.json'];
const planFiles = ['host.json', 'plan.json'];
const read = (directory: string, name: string) => readOwnedServiceBytes(path.join(directory, name), 0, 1024 ** 2, true);
type Site = ReturnType<typeof deliverySite>;
type Operator = ReturnType<typeof verifyOperatorInputs>;

function inventory(directory: string, files: string[], mode = 0o700) {
  adminDirectory(directory, mode);
  if (!isDeepStrictEqual(fs.readdirSync(directory).sort(), [...files].sort())) throw Error('Unexpected delivery file inventory');
}

function store(directory: string, name: string, bytes: Buffer) {
  fs.writeFileSync(path.join(directory, name), bytes, { flag: 'wx', mode: 0o600, flush: true });
}

function checkSite(directory: string, site: Site) {
  if (!site.bytes.equals(read(directory, 'recipient.json'))) throw Error('Stored recipient binding differs');
}

function operatorInputs(directory: string, site: Site) {
  const result = verifyOperatorInputs(read(directory, 'operator.json'), site.binding.operatorReview,
    read(directory, 'NATIVE.json'), read(directory, 'system-transition-proof.json'));
  checkDeliveryUnits(site, result.builds[0].runtime, result.builds[2].runtime);
  return result;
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

// The same native lock protects all writers. Never adopt, merge, replace or
// delete an existing receipt. An interrupted publisher can only be inspected.
async function publish(destination: string, mode: number, prepare: (stage: string) => Promise<void>) {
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
  const operator = operatorInputs(metadata, site);
  store(metadata, 'recipient.json', site.bytes);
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

async function inspectRuntime(directory: string, site: Site) {
  inventory(directory, ['receipts', 'node', 'runtime'], 0o755);
  const metadata = path.join(directory, 'receipts');
  inventory(metadata, [...operatorFiles, 'recipient.json']);
  checkSite(metadata, site);
  const operator = operatorInputs(metadata, site);
  await verifyOperatorRuntime(directory, operator);
  return operator;
}

/** A passive local administrator operation. No controller or instance RPC and no service start, stop or selection. */
export async function systemDeliveryCommand(operation: string, options: DeliveryOptions) {
  checkDeliveryRequest(operation, options);
  const unlock = lockSystemPair(options.account);
  try {
    const site = deliverySite(options);
    const { review } = site;
    const result = { review, activationAuthorized: false, recipient: site.binding };
    if (operation === 'review') return { ...result, phase: 'reviewed' };
    const directory = path.join(deliveryRoot, 'operator-' + review);
    if (operation === 'operator') {
      await publish(directory, 0o755, async stage => {
        await receiveRuntime(options.input!, stage, site);
        checkUnchanged(site, options);
      });
    }
    const operator = await inspectRuntime(directory, site);
    const receipt = { ...result, node: path.join(directory, 'node'),
      cli: path.join(directory, 'runtime/packages/0/dist/cli/omnitron.js'),
      operator: operator.operator, operatorDigest: operator.operatorDigest };
    const { planReview } = options;
    checkUnchanged(site, options);
    if (!planReview) return { ...receipt, phase: 'operator-verified' };
    const delivery = path.join(deliveryRoot, 'plan-' + review + '-' + planReview);
    if (operation === 'plan') {
      await publish(delivery, 0o700, async stage => {
        inventory(options.input!, planFiles);
        for (const name of planFiles) store(stage, name, read(options.input!, name));
        planInputs(stage, site, planReview, operator);
        store(stage, 'recipient.json', site.bytes);
        checkUnchanged(site, options);
      });
    }
    inventory(delivery, [...planFiles, 'recipient.json']);
    checkSite(delivery, site);
    const plan = planInputs(delivery, site, planReview, operator);
    checkUnchanged(site, options);
    return { ...receipt, phase: 'plan-verified', planReview, ...plan, planFile: path.join(delivery, 'host.json') };
  } finally { unlock(); }
}
