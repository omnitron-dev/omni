import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import path from 'node:path';
import { digest, parseStrict } from '../../apps/omnitron/data/operations/recovery-observations.js';

async function readEvidence(file, limit, signal) {
  const physical = path.resolve(file);
  if (await realpath(physical) !== physical) throw Error('Expected a physical handler input path');
  const fd = await open(physical, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await fd.stat({ bigint: true });
    if (!before.isFile() || before.size < 1n || before.size > BigInt(limit))
      throw Error('Invalid handler input type or size');
    const bytes = Buffer.alloc(Number(before.size));
    for (let offset = 0; offset < bytes.length;) {
      signal?.throwIfAborted();
      const { bytesRead } = await fd.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) throw Error('Truncated handler input');
      offset += bytesRead;
    }
    const after = await lstat(physical, { bigint: true });
    if (before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size ||
        before.ctimeNs !== after.ctimeNs || await realpath(physical) !== physical)
      throw Error('Handler input changed during read');
    return bytes;
  } finally { await fd.close(); }
}

// The local request supplies only paths, membership and release pins. It cannot
// select either trusted digest, override a reviewed plan or supply a shell step.
export async function handlerInputs({ handlerRequest, approval, approvalSha256, handlerPlan, planSha256, qaHome }, signal) {
  if (![approvalSha256, planSha256].every(pin => typeof pin === 'string' && /^[a-f0-9]{64}$/.test(pin)))
    throw Error('Expected two lowercase SHA-256 pins');
  if (!path.isAbsolute(qaHome)) throw Error('An absolute QA home is required');
  const request = parseStrict(await readEvidence(handlerRequest, 128 * 1024, signal));
  const fields = ['registeredRoot', 'apps', 'incumbent', 'candidate', 'recovery'];
  if (!request || typeof request !== 'object' || Array.isArray(request) ||
      Object.keys(request).length !== fields.length || !fields.every(key => Object.hasOwn(request, key)))
    throw Error('Unexpected handler request fields');
  const review = await readEvidence(approval, 128 * 1024, signal);
  const plan = await readEvidence(handlerPlan, 512 * 1024, signal);
  if (digest(review) !== approvalSha256 || digest(plan) !== planSha256)
    throw Error('Handler evidence differs from its independent SHA-256');
  return [{ ...request, approval: review, approvalSha256 }, { plan, planSha256, qaHome }];
}
