import { createHash, randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';

import { verifyOperatorInputs, verifyPlanInputs } from '../../src/commands/system-delivery-inputs.js';
import { systemPairHandoffFixture, systemPairPlanFixture } from './systemd-pair-plan.fixture.js';

const hash = (value: Buffer | string) => createHash('sha256').update(value).digest('hex');
const compact = (value: unknown) => Buffer.from(JSON.stringify(value));
const encode = (value: unknown) => Buffer.from(JSON.stringify(value, null, 2) + '\n');

function fixture() {
  const { raw } = systemPairHandoffFixture();
  const builds = structuredClone([raw.ownerBaseline, raw.baseline, raw.candidate] as const);
  const operator = hash('operator').slice(0, 40), operatorDigest = hash('operator-runtime');
  const receipt = { schema: 1, commit: operator, previous: raw.candidate.commit, runId: 42, attempt: 1,
    node: raw.candidate.node, runtime: operatorDigest, platform: 'linux', arch: 'x64', archive: hash('archive'), bytes: 1234 };
  const proof = { schema: 2, intent: randomUUID(), workflow: operator, run: '43', attempt: '2',
    mixed: { hostReview: hash('a'), review: hash('b'), stacks: 2, applications: 2, revisions: [10, 11, 12] },
    retained: { hostReview: hash('c'), review: hash('d'), stacks: 3, applications: 3, revisions: [13, 13, 13] },
    finalRevision: 14, operator, operatorDigest, builds, applied: true, restored: true, resultSha256: hash('result') };
  const operatorInputs = (native = encode(receipt), evidence = encode(proof), changes = {}) => {
    const descriptor = compact({ schema: 1, kind: 'system-transition-operator', activationAuthorized: false,
      operator: proof.operator, operatorDigest: proof.operatorDigest, nativeSha256: hash(native),
      archiveSha256: receipt.archive, bytes: receipt.bytes, proofSha256: hash(evidence), ...changes });
    return [descriptor, hash(descriptor), native, evidence] as const;
  };
  const verified = verifyOperatorInputs(...operatorInputs());
  const planInputs = (plan: unknown = raw, bytes = encode(plan), changes = {}) => {
    const descriptor = compact({ schema: 1, kind: 'system-transition-plan', activationAuthorized: false,
      operator, operatorDigest, planSha256: hash(bytes), hostReview: hash(compact(plan)), ...changes });
    return [descriptor, hash(descriptor), bytes, raw.host.nodeId, verified] as const;
  };
  return { raw, receipt, proof, operatorInputs, planInputs, verified };
}

it('binds the two separately reviewed descriptors to all build receipts and the exact saved plan', () => {
  const { receipt, proof, raw, verified, operatorInputs, planInputs } = fixture();
  expect(verified).toEqual({ operator: receipt.commit, operatorDigest: receipt.runtime,
    archiveSha256: receipt.archive, bytes: receipt.bytes, builds: proof.builds });
  expect(verifyOperatorInputs(...operatorInputs(compact(receipt)))).toEqual(verified);
  expect(verifyPlanInputs(...planInputs())).toEqual({ hostReview: hash(compact(raw)), planSha256: hash(encode(raw)) });
});

it('rejects swapped reviews, changed files, alternate encodings and an unrelated node', () => {
  const { receipt, proof, raw, operatorInputs, planInputs } = fixture();
  const [operator, first, native, evidence] = operatorInputs();
  const [plan, second, bytes, nodeId, verified] = planInputs();
  expect(() => verifyOperatorInputs(operator, second, native, evidence)).toThrow();
  expect(() => verifyOperatorInputs(operator, first, compact(receipt), evidence)).toThrow();
  expect(() => verifyOperatorInputs(operator, first, native, encode({ ...proof, attempt: '3' }))).toThrow();
  expect(() => verifyPlanInputs(plan, first, bytes, nodeId, verified)).toThrow();
  expect(() => verifyPlanInputs(plan, second, bytes, randomUUID(), verified)).toThrow();
  expect(() => verifyPlanInputs(plan, second, encode({ ...raw, rollout: randomUUID() }), nodeId, verified)).toThrow();
  expect(() => verifyPlanInputs(...planInputs(raw, compact(raw)))).toThrow();
  expect(() => verifyOperatorInputs(...operatorInputs(native, compact(proof)))).toThrow();
  const duplicate = Buffer.from(native.toString().replace('{', '{"schema":0,'));
  expect(() => verifyOperatorInputs(...operatorInputs(duplicate))).toThrow();
});

it('rejects noncanonical descriptor bytes and extra, activating or inconsistent fields even with new reviews', () => {
  const { operatorInputs, planInputs } = fixture();
  for (const drift of [{ schema: 2 }, { kind: 'other' }, { activationAuthorized: true }, { extra: true },
    { operator: 'd'.repeat(40) }, { operatorDigest: hash('other') }]) {
    expect(() => verifyOperatorInputs(...operatorInputs(undefined, undefined, drift))).toThrow();
    expect(() => verifyPlanInputs(...planInputs(undefined, undefined, drift))).toThrow();
  }
  for (const drift of [{ nativeSha256: hash('other') }, { proofSha256: hash('other') },
    { archiveSha256: hash('other') }, { bytes: 1235 }])
    expect(() => verifyOperatorInputs(...operatorInputs(undefined, undefined, drift))).toThrow();
  const [operator, , native, proof] = operatorInputs();
  const pretty = encode(JSON.parse(operator.toString()));
  expect(() => verifyOperatorInputs(pretty, hash(pretty), native, proof)).toThrow();
  const [plan, , bytes, nodeId, verified] = planInputs();
  const newline = Buffer.concat([plan, Buffer.from('\n')]);
  expect(() => verifyPlanInputs(newline, hash(newline), bytes, nodeId, verified)).toThrow();
  for (const drift of [{ hostReview: hash(bytes) }, { planSha256: hash(compact(JSON.parse(bytes.toString()))) }])
    expect(() => verifyPlanInputs(...planInputs(undefined, undefined, drift))).toThrow();
});

it('rejects malformed or inconsistent native receipts and broken build chains with recomputed descriptors', () => {
  for (const drift of [{ schema: 2 }, { previous: 'a'.repeat(40) }, { commit: 'b'.repeat(40) }, { runtime: hash('drift') },
    { runId: 43 }, { attempt: 0 }, { platform: 'darwin' }, { arch: 'arm64' }, { node: 'v22.23.4' },
    { archive: '' }, { bytes: 0 }, { bytes: 2 * 1024 ** 3 + 1 }, { extra: true }]) {
    const { receipt, operatorInputs } = fixture();
    Object.assign(receipt, drift);
    expect(() => verifyOperatorInputs(...operatorInputs())).toThrow();
  }
  const { proof, receipt, operatorInputs } = fixture();
  const [a, b] = proof.builds;
  for (const drift of [{ previous: b.commit }, { previous: 'c'.repeat(40) }, { commit: receipt.commit },
    { runtime: receipt.runtime }, { runId: a.runId }, { archive: a.archive }, { bytes: -1 }, { unknown: true }]) {
    const builds = [a, { ...b, ...drift }, proof.builds[2]];
    expect(() => verifyOperatorInputs(...operatorInputs(undefined, encode({ ...proof, builds })))).toThrow();
  }
});

it('requires independent, complete mixed and retained rehearsals and the final return', () => {
  const { proof, operatorInputs } = fixture();
  const { mixed, retained } = proof;
  for (const drift of [{ schema: 1 }, { workflow: 'e'.repeat(40) }, { run: '043' }, { attempt: 2 }, { intent: 'bad' },
    { applied: false }, { restored: false }, { resultSha256: '' }, { builds: proof.builds.slice(1) },
    { mixed: { ...mixed, stacks: 3 } }, { mixed: { ...mixed, revisions: [10, 10, 12] } },
    { retained: { ...retained, review: mixed.hostReview } }, { retained: { ...retained, applications: 2 } },
    { retained: { ...retained, revisions: [13, 14, 13] } }, { finalRevision: 13 }])
    expect(() => verifyOperatorInputs(...operatorInputs(undefined, encode({ ...proof, ...drift })))).toThrow();
});

it('rejects a staged, misbound or internally inconsistent host plan even with fresh file and host digests', () => {
  const { raw, planInputs } = fixture();
  const staged = systemPairPlanFixture().raw;
  staged.host.nodeId = raw.host.nodeId;
  expect(() => verifyPlanInputs(...planInputs(staged))).toThrow();
  for (const key of ['ownerBaseline', 'baseline', 'candidate'] as const)
    expect(() => verifyPlanInputs(...planInputs({ ...raw, [key]: { ...raw[key], attempt: raw[key].attempt + 1 } }))).toThrow();
  raw.pair.restore.backend = raw.baseline.runtime;
  expect(() => verifyPlanInputs(...planInputs())).toThrow('role bindings');
});
