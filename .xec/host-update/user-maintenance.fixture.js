import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';
import { tsImport } from 'tsx/esm/api';
const { readUserHold, userHoldInput, userHoldReview } =
  await tsImport('../../apps/omnitron/src/services/user-pair-hold-schema.ts', import.meta.url);

export const sha = input => createHash('sha256').update(input).digest('hex');
export function fixture() {
  const startedAt = new Date(Date.now() - 120_000).toISOString();
  const runtimeScope = { project: 'sample', stack: 'deployed' };
  const baseline = { bootId: randomUUID(), site: { ...runtimeScope, prefix: 'sample-test', db: 11,
    redis: { id: sha('redis'), startedAt }, gateway: { id: sha('gateway'), startedAt } } };
  const calls = [];
  const state = { status: 'ready', lost: [], prior: false, refused: false };
  const intents = new Map();
  const resources = ['redis', 'gateway'].map(role => ({ name: 'sample-test-' + role, id: sha(role) }));
  const maintenance = { protocol: 1, bootId: baseline.bootId, notBefore: Date.now() - 4000, expiresAt: Date.now() + 3_000_000,
    sites: [{ ...baseline.site, holdReview: sha('hold') }] };
  return {
    project: 'sample', stack: 'test', runtimeScope, resources, requestId: randomUUID(),
    binding: { recipient: { nodeId: randomUUID(), endpointSha256: sha('endpoint'), sshFingerprint: 'SHA256:' + 'a'.repeat(43) },
      account: { uid: 1000, gid: 1000, homeSha256: sha('home') }, machineIdSha256: sha('machine'), qualification: sha('proof'),
      receiverArtifact: sha('runtime'), request: { owner: sha('a'), target: sha('b') } },
    state, baseline, calls, intents, effects: () => calls.filter(x => ['hold', 'release'].includes(x)),
    async verifyReady() { return true; },
    async claim(intent, create) {
      const prior = intents.get(intent.operation);
      if (prior) { assert.deepEqual(prior, intent); return 'existing'; }
      if (!create) return 'absent';
      intents.set(intent.operation, structuredClone(intent));
      return 'new';
    },
    async invoke(action, argv) {
      calls.push(action);
      assert.deepEqual(argv.slice(0, 6), ['stack', 'maintenance', 'sample', 'test', action, '--user-hold']);
      const q = readUserHold(userHoldInput, argv[6]);
      assert.equal(q.operation, action);
      const review = userHoldReview(q.origin, baseline);
      if (state.prior) return { active: true, reason: 'deploy' };
      if (state.refused) throw Error('lost authority');
      if (action === 'hold') state.status = 'held';
      if (action === 'release') {
        assert.equal(q.holdReview, maintenance.sites[0].holdReview);
        state.status = 'released';
      }
      if (state.lost.includes(action)) throw Object.assign(Error('lost reply'), { code: 'ECONNRESET' });
      const active = state.status === 'held';
      return { where: 'sample/test', active, reason: active ? 'deploy' : null, notice: null,
        userHold: { review, baseline, state: state.status, ...(state.status === 'ready' ? {} : { maintenance }) } };
    },
  };
}
