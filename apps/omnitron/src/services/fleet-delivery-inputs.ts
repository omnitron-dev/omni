import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { z } from 'zod';
import { readOwnedServiceBytes, serviceReadFlags } from '../commands/service-record.js';
import { verifyOperatorInputs, verifyPlanInputs } from '../commands/system-delivery-inputs.js';
import { checkDeliveryRequest } from '../commands/system-delivery-site.js';
import { OMNITRON_HOME } from '../config/defaults.js';
import { sha256File } from '../release/portable-archive.js';

const digest = z.string().regex(/^[0-9a-f]{64}$/);
const uuid = z.string().regex(/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
const site = z.strictObject({
  schema: z.literal(1), inboxId: uuid, receiverArtifact: digest, operatorReview: digest, planReview: digest.optional(),
  nodeId: z.string(), sshFingerprint: z.string(), endpointSha256: digest,
  account: z.string(), instance: z.string(), state: z.string(),
});
export const deliveryRequest = z.strictObject({
  operation: z.enum(['review', 'operator', 'plan', 'inspect', 'inbox-status']),
  inboxId: uuid, manifest: digest, review: digest.optional(),
}).refine(x => (x.operation === 'review') === (x.review === undefined));
export type DeliveryRequest = z.infer<typeof deliveryRequest>;
export type FleetSite = z.infer<typeof site>;
export const sha = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');
const metadata = ['operator.json', 'NATIVE.json', 'system-transition-proof.json'];
const plans = ['plan.json', 'host.json'];
const archive = 'runtime.tgz';
const uid = () => process.getuid!();
const read = (file: string) => readOwnedServiceBytes(file, uid(), 1024 ** 2, true);
const root = (home: string) => path.join(home, 'system-delivery-inputs');

function physical(file: string) {
  if (!path.isAbsolute(file) || fs.realpathSync(file) !== file) throw Error('Expected a physical absolute input');
  return fs.lstatSync(file);
}

function directory(file: string) {
  const st = physical(file);
  if (!st.isDirectory() || st.uid !== uid() || (st.mode & 0o7777) !== 0o700)
    throw Error('Expected a private delivery directory');
}

function parseSite(bytes: Buffer) {
  const b = site.parse(JSON.parse(bytes.toString('utf8')));
  checkDeliveryRequest('review', { nodeId: b.nodeId, fingerprint: b.sshFingerprint, endpoint: b.endpointSha256,
    account: b.account, instance: b.instance, state: b.state, operatorReview: b.operatorReview });
  return b;
}

function verify(dir: string, b: FleetSite) {
  const data = (name: string) => read(path.join(dir, name));
  const operator = verifyOperatorInputs(data('operator.json'), b.operatorReview, data('NATIVE.json'),
    data('system-transition-proof.json'));
  if (b.receiverArtifact === operator.operatorDigest) throw Error('Receiver must be independent of the operator');
  const plan = b.planReview && verifyPlanInputs(data('plan.json'), b.planReview, data('host.json'), b.nodeId, operator);
  return { operator, plan: plan || undefined };
}

async function checkArchive(file: string, operator: ReturnType<typeof verifyOperatorInputs>) {
  const st = physical(file);
  if (!st.isFile() || st.uid !== uid() || st.nlink !== 1 || (st.mode & 0o7777) !== 0o600 ||
      st.size !== operator.bytes || await sha256File(file) !== operator.archiveSha256)
    throw Error('Unexpected private delivery archive');
}

export function recordDelivery(dir: string, file: string, bytes: Buffer) {
  fs.writeFileSync(path.join(dir, file), bytes, { mode: 0o600, flag: 'wx', flush: true });
  const fd = fs.openSync(dir, serviceReadFlags | fs.constants.O_DIRECTORY);
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

// Only the local CLI imports physical paths. Remote administrators select the
// immutable controller copy by UUID and digest, never a host or a file path.
export async function importDelivery(binding: string, source: string, options: {
  planDescriptor?: string; hostPlan?: string;
}, home = OMNITRON_HOME) {
  physical(binding);
  const bytes = read(binding);
  const b = parseSite(bytes);
  if (b.planReview ? !(options.hostPlan && options.planDescriptor) : !!(options.hostPlan || options.planDescriptor))
    throw Error('Use the descriptor and raw plan only for a separate plan delivery');
  directory(source);
  const inputs = new Map(metadata.map(name => [name, path.join(source, name)]));
  if (b.planReview) {
    inputs.set('host.json', options.hostPlan!);
    inputs.set('plan.json', options.planDescriptor!);
  }
  const catalog = root(home);
  if (!fs.existsSync(catalog)) fs.mkdirSync(catalog, { mode: 0o700 });
  directory(catalog);
  const dir = path.join(catalog, b.inboxId);
  fs.mkdirSync(dir, { mode: 0o700 });
  try {
    for (const [name, file] of inputs) {
      physical(file);
      recordDelivery(dir, name, readOwnedServiceBytes(file, uid(), 1024 ** 2, !metadata.includes(name)));
    }
    const { operator } = verify(dir, b);
    if (!b.planReview) {
      const input = path.join(source, archive);
      const out = path.join(dir, archive);
      const stat = physical(input);
      if (stat.uid !== uid() || !stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o022) || stat.size !== operator.bytes)
        throw Error('Invalid operator archive');
      const handle = await fs.promises.open(input, serviceReadFlags);
      try {
        const current = await handle.stat();
        if (!current.isFile() || current.dev !== stat.dev || current.ino !== stat.ino || current.size !== stat.size)
          throw Error('Operator archive changed during import');
        await pipeline(handle.createReadStream({ autoClose: false, end: operator.bytes - 1 }),
          fs.createWriteStream(out, { flags: 'wx', mode: 0o600, flush: true }));
      } finally { await handle.close(); }
      await checkArchive(out, operator);
    }
    // Publish only after every byte has been verified. A duplicate ID cannot replace an input.
    recordDelivery(dir, 'manifest.json', bytes);
    return { inboxId: b.inboxId, manifest: sha(bytes), activationAuthorized: false };
  } catch (error) {
    if (!fs.existsSync(path.join(dir, 'manifest.json'))) fs.rmSync(dir, { recursive: true });
    throw error;
  }
}

export async function loadDelivery(request: DeliveryRequest, home = OMNITRON_HOME) {
  const q = deliveryRequest.parse(request);
  directory(root(home));
  const dir = path.join(root(home), q.inboxId);
  directory(dir);
  const bytes = read(path.join(dir, 'manifest.json'));
  if (sha(bytes) !== q.manifest) throw Error('Local delivery binding changed');
  const b = parseSite(bytes);
  if (q.inboxId !== b.inboxId || (q.operation === 'operator' && b.planReview) || (q.operation === 'plan' && !b.planReview))
    throw Error('Wrong delivery operation for this binding');
  const { operator, plan } = verify(dir, b);
  if (q.operation === 'operator') await checkArchive(path.join(dir, archive), operator);
  const files = b.planReview ? plans : [...metadata, archive];
  for (const name of files) {
    const st = physical(path.join(dir, name));
    if (!st.isFile() || st.nlink !== 1 || st.uid !== uid() || (st.mode & 0o7777) !== 0o600)
      throw Error('Unexpected private delivery input');
  }
  return { q, dir, b, operator, plan, files };
}
