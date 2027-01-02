import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';

import { directPairFixture } from './systemd-pair-plan.fixture.js';
import { previewFixture } from './systemd-preview.fixture.js';
import { checkSealHistory, checkSealPreview, checkSealRoles, sealSlot, sealSource,
  underSealLocks } from '../../src/commands/systemd-pair-seal.js';
import { directPreparation, directTerminalRecord, preparationKey, requireFreshDirectPreparation,
  requireNoNativePreparation, requireUnusedDirectPreparation } from '../../src/commands/systemd-pair-session.js';
import { nativePairDigest } from '../../src/commands/systemd-pair-driver.js';
import { evidenceHash as hash, checkedPairPreview, preservedObservation, revalidateRequest, sealEvidence, sealRequest,
  type RevalidateRequest } from '../../src/shared/system-preview.js';
import { revalidatePair } from '../../src/commands/systemd-pair-revalidate.js';
import { BACKEND_ACTIVITY_COUNTERS } from '../../src/shared/dto/backend.js';

function fixture() {
  const { data, stack } = previewFixture();
  const { raw } = directPairFixture();
  const { projects: _projects, ...pair } = raw.pair;
  const scope = 'store/live';
  const plan = { ...raw, pair, host: { ...raw.host, stacks: [scope], apps: [
    { ...raw.host.apps[0], name: scope + '/api', generation: stack.apps[0]!.generation, origin: {
      state: 'confirmed', releaseId: 'producer', manifestSha256: '5'.repeat(64), artifactSha256: '1'.repeat(64),
      treeSha256: '2'.repeat(64), consumer: stack.apps[0]!.release.consumer,
    } },
  ] } };
  const report = data.reports[0]!;
  const target = report.targets[0]!;
  const infrastructure = report.backupWindow.infrastructure;
  pair.stackReviews.resources = { schemaScope: 'node', database: infrastructure.database, containers: infrastructure.containers };
  pair.stackReviews.stacks = [{ stack: scope, revision: target.runtime!.revision!,
    digest: report.digest!, definitionSha256: target.definitionSha256! }];
  for (const item of data.reports) {
    item.backupWindow.infrastructure.schemaScope = 'node';
    item.backupWindow.infrastructure.digest = pair.stackReviews.runtimes[0]!.intent;
  }
  data.boot.currentStart = hash('changed');
  const q = sealRequest.parse({ operation: 'review', hostReview: hash(plan), revision: data.revision,
    inboxId: randomUUID(), manifest: hash(1), recipientReview: hash(2), operatorInbox: randomUUID(),
    operatorManifest: hash(3), operatorRecipient: hash(4) });
  const source = sealSource(plan, q);
  const { binding, pin } = source;
  const evidence = sealEvidence.parse({ ...pin, priorReview: hash(5), priorHostReview: hash(6),
    priorNativeReview: hash(7), priorResidentReview: hash(8), stateSha256: hash(9),
    sourceUnits: { ownerUnitSha256: hash(10), guardianUnitSha256: hash(11) }, boot: checkSealPreview(source, data) });
  const site = { home: '/srv/private', state: '/srv/state', account: 'worker' };
  const task = { operation: 'prepare' as const, request: { ...binding.request, revision: q.revision },
    instance: site.home, uid: 1001, gid: 1001, hostReview: q.hostReview, stackReviews: binding.stackReviews };
  const slots = new Map<string, Buffer>();
  const journal = { read: (id: string) => slots.get(id), load: vi.fn(), append: vi.fn((id: string, bytes: Buffer) => {
    if (slots.has(id)) throw Error('EEXIST');
    slots.set(id, bytes);
  }) };
  return { q, plan, site, source, task, slots, journal, evidence, data };
}

describe('unconfirmed direct preparation', () => {
  it.each(['root', 'worker', 'observation', 'ok'])('retains both writer locks through the final observation (%s)', async fault => {
    const { site } = fixture();
    const steps: string[] = [];
    const platform = {
      lockSystemPair(account: string, existingOnly = false) {
        expect([account, existingOnly]).toEqual([site.account, true]);
        steps.push('root');
        if (fault === 'root') throw Error('busy');
        return () => { steps.push('unlock-root'); };
      },
      identity: () => ({ uid: 1001, gid: 1001, group: 'worker', machine: 'test' }),
      lockUpdates(instance: typeof site, uid: number) {
        expect([instance, uid]).toEqual([site, 1001]);
        steps.push('worker');
        if (fault === 'worker') throw Error('busy');
        return { check: () => 'lock-id', release: () => { steps.push('unlock-worker'); } };
      },
    };
    const run = underSealLocks(site, async check => {
      await Promise.resolve();
      steps.push(check());
      if (fault === 'observation') throw Error('changed');
      return true;
    }, platform);
    if (fault === 'ok') await expect(run).resolves.toBe(true);
    else await expect(run).rejects.toThrow();
    expect(steps).toEqual(fault === 'root' ? ['root'] : fault === 'worker' ? ['root', 'worker', 'unlock-root']
      : ['root', 'worker', 'lock-id', 'unlock-worker', 'unlock-root']);
  });
  it('requires the original, accepted and native receipts for the same service account and still running release', () => {
    const { q, site, task, source: { binding } } = fixture();
    const { real } = directPairFixture();
    const { hostReview, residentReview } = real.systemPair!;
    const target = binding.request.owner;
    const request = { owner: hash(101), backend: hash(101), guardian: hash(101), revision: q.revision - 1, target };
    const from = { owner: request.owner, backend: request.backend, guardian: request.guardian, record: hash('old') };
    const to = { owner: target, backend: target, guardian: target, record: hash('active') };
    const resident = { from, to, active: from, review: residentReview, revision: request.revision, selectionRevision: request.revision };
    const token = hash('token');
    const nativeReview = nativePairDigest(token, resident, hostReview);
    real.instance = site.home;
    real.before.revision = request.revision;
    real.target = { artifact: target, commit: binding.ownerCommit };
    real.systemPair!.nativeReview = nativeReview;
    const review = hash(real);
    const priorTask = { ...task, request, review, hostReview, operation: 'apply' as const };
    const result = { review, hostReview, nativeReview, residentReview, phase: 'accepted', stacks: binding.stacks, applications: 1, containers: 1 };
    const entry = { protocol: 1 as const, site, hostReview, review, resident, token, effects: [] };
    const prepared = { protocol: 1 as const, digest: review, plan: real };
    const current = { ...prepared, phase: 'accepted' as const, updatedAt: '2026-03-12T08:00:00.000Z',
      acceptance: { owner: target, backend: target, guardian: target, ownerId: binding.ownerId,
        stacks: [{ project: 'store', stack: 'live', selection: real.stacks[0]!.selection, apps: [
          { ...binding.apps[0]!, health: 'healthy' as const },
        ] }], console: { artifact: null, commit: null }, watches: [] } };
    const operator = ['node', 'cli', 'plan'];
    const prior = { schema: 1, operator, site, result: { ...result, phase: 'prepared' },
      nativeSha256: hash(entry), instanceSha256: hash(1), taskSha256: hash(2), liveSha256: hash(3) };
    const terminal = directTerminalRecord(site, priorTask, operator, entry, current, result);
    const publication = { protocol: 1, phase: 'applied', review: residentReview, record: to.record,
      initial: { current: request.backend, revision: request.revision }, selection: { current: target, revision: q.revision } };
    const records = { current, entry, terminal, prior, prepared, resident: publication };
    const read = (next: typeof records) => checkSealHistory(site, binding, q.revision, task, next);
    expect(read(records).priorReview).toBe(review);
    for (const change of [
      (x: typeof records) => { x.terminal.uid++; },
      (x: typeof records) => { x.prior.nativeSha256 = hash('substituted'); },
      (x: typeof records) => { x.prepared.digest = hash('new preparation'); },
      (x: typeof records) => { x.entry.token = hash('changed'); },
      (x: typeof records) => { x.resident.selection.revision++; },
      (x: typeof records) => { x.current.acceptance.ownerId = randomUUID(); },
      (x: typeof records) => { x.terminal.instanceSha256 = hash('changed'); },
    ]) {
      const copy = structuredClone(records);
      change(copy);
      expect(() => read(copy)).toThrow();
    }
  });
  it('binds the current and saved starts, resource intent, registration and generations to the original review', () => {
    const { data, source, evidence, plan, q } = fixture();
    expect(evidence.boot.source).toEqual(source.source);
    expect(() => sealSource({ ...plan, rollout: randomUUID() }, q)).toThrow();
    for (const change of [
      (x: typeof data) => { x.boot.currentStart = x.boot.savedStart; },
      (x: typeof data) => { x.boot.mode = 'reconcile'; },
      (x: typeof data) => { x.boot.source = hash('new generation'); },
      (x: typeof data) => { x.revision++; },
      (x: typeof data) => { for (const row of x.reports) row.targets[0]!.runtime!.revision = 55; },
      (x: typeof data) => { for (const row of x.reports) row.backupWindow.infrastructure.digest = hash('changed'); },
      (x: typeof data) => { for (const row of x.reports) row.backupWindow.infrastructure.database = hash('new'); },
    ]) {
      const copy = structuredClone(data);
      change(copy);
      expect(() => checkSealPreview(source, copy)).toThrow();
    }
    expect(() => sealEvidence.parse({ ...evidence, revision: q.revision + 1 })).toThrow();
  });

  it('rejects stale observations, changed identities, active work and a missing application inventory', () => {
    const { source: { binding: b } } = fixture();
    const build = { commit: b.ownerCommit, dirty: false };
    const execution = { mode: 'resident', phase: 'active', handoffSupported: true, ownerBuild: build,
      owner: { id: b.ownerId, pid: b.ownerPid }, recovery: { status: 'ready' }, observedAgeMs: 50, epoch: b.epoch,
      connection: { status: 'connected' }, supervision: { type: 'independent', guardianPid: b.guardianPid, guardianBuild: build,
        ownerUnit: 'omnitron-owner.service', backendUnit: 'omnitron-daemon.service' },
      blockers: Object.fromEntries([...BACKEND_ACTIVITY_COUNTERS, 'backupOperations'].map(key => [key, 0])) };
    const input = { build, pid: b.backendPid, execution };
    checkSealRoles(b, input);
    for (const invalid of [{ observedAgeMs: -1 }, { observedAgeMs: 5001 }, { epoch: b.epoch + 1 },
      { owner: { ...execution.owner, id: randomUUID() } }, { blockers: {} }, { blockers: { ...execution.blockers, future: 1 } },
      { supervision: { ...execution.supervision, guardianPid: 701 } }, { ownerBuild: { ...build, dirty: true } }])
      expect(() => checkSealRoles(b, { ...input, execution: { ...execution, ...invalid } })).toThrow();
    expect(() => checkSealRoles(b, { ...input, inventoryError: 'missing' })).toThrow();
  });

  it('persists once at the original key even if the reply is lost and cannot be read as a preparation', async () => {
    const { q, journal, task, site, evidence, source, slots } = fixture();
    const { sealReview } = sealSlot(q, evidence, journal);
    expect(slots.size).toBe(0);
    const seal = { ...q, operation: 'seal' as const, sealReview };
    const observe = { ...seal, operation: 'observe' as const };
    expect(() => sealSlot(observe, evidence, journal)).toThrow();
    expect(() => sealSlot(seal, { ...evidence, stateSha256: hash('changed') }, journal)).toThrow();
    const append = journal.append.getMockImplementation()!;
    journal.append.mockImplementationOnce((...args) => { append(...args); throw Error('reply lost'); });
    expect(() => sealSlot(seal, evidence, journal)).toThrow('reply lost');
    expect(() => sealSlot(seal, evidence, journal)).toThrow('occupied');
    expect(sealSlot(observe, evidence, journal).phase).toEqual('sealed');
    expect(journal.append).toHaveBeenCalledOnce();
    expect([...slots.keys()]).toEqual([preparationKey(task)]);
    expect(() => requireFreshDirectPreparation(task, journal)).toThrow();
    expect(() => requireUnusedDirectPreparation(task, journal)).toThrow();
    await expect(directPreparation(source.binding, site, task, [], undefined, journal)).rejects.toThrow('Invalid direct');
    expect(journal.load).not.toHaveBeenCalled();
  });

  it('refuses native or late preparation and never overwrites an occupied or incomplete record', () => {
    const { q, journal, task, evidence, slots } = fixture();
    const { sealReview } = sealSlot(q, evidence, journal);
    const id = hash('late');
    const entry = { protocol: 1 as const, review: id, hostReview: q.hostReview, resident: { revision: q.revision } };
    expect(() => requireNoNativePreparation(q.hostReview, q.revision,
      { load: vi.fn(() => entry), files: [id + '.json'] })).toThrow('already exists');
    const key = preparationKey(task);
    const bytes = Buffer.from('{"result":');
    const original = journal.append.getMockImplementation()!;
    journal.append.mockImplementationOnce((...args) => { slots.set(key, bytes); original(...args); });
    expect(() => sealSlot({ ...q, operation: 'seal', sealReview }, evidence, journal)).toThrow('EEXIST');
    expect(() => sealSlot({ ...q, operation: 'observe', sealReview }, evidence, journal)).toThrow();
    expect(slots.get(key)).toBe(bytes);
  });
});

function sealedFixture() {
  const { q, task, source, data, slots, journal, evidence } = fixture();
  const { sealReview } = sealSlot(q, evidence, journal);
  const seal = sealSlot({ ...q, operation: 'seal', sealReview }, evidence, journal);
  const request = revalidateRequest.parse({ ...q, sealReview, renewalInbox: randomUUID(),
    renewalManifest: hash(12), renewalRecipient: hash(13) });
  const boundary = { source, evidence, verify: vi.fn() };
  const preview = checkedPairPreview(data, source.scope);
  const { savedStart, currentStart } = data.boot;
  const renewal = preservedObservation.parse({ protocol: 1, scope: source.scope, runtime: source.scope,
    previous: hash('before'), current: hash('after'), savedStart, currentStart, launch: 'renew', applied: false,
    digest: hash(14), containers: source.binding.resources.containers.map(item => ({ ...item, changed: true })) });
  const before = { preview, renewal };
  const after = structuredClone(before);
  for (const report of after.preview.reports) report.backupWindow.infrastructure.digest = hash('renewed intent');
  after.preview.boot!.savedStart = currentStart;
  Object.assign(after.renewal, { savedStart: currentStart, previous: renewal.current, digest: hash(15), launch: 'unchanged' });
  after.renewal.containers[0]!.changed = false;
  let changed = false;
  const worker = {
    inspect: vi.fn(async () => structuredClone(changed ? after : before)),
    apply: vi.fn(async (digest: string) => {
      expect(slots.size).toBe(2);
      expect(digest).toBe(renewal.digest);
      changed = true;
      return { ...renewal, applied: true };
    }),
  };
  const invoke = (input: RevalidateRequest) => revalidatePair(input, boundary, worker, journal);
  const commands = async () => {
    const reviewed = await invoke(request);
    expect(reviewed.phase).toBe('reviewed');
    expect(reviewed.evidence).toMatchObject({ seal, renewal });
    expect(slots.size).toBe(1);
    const approved = { ...request, revalidationReview: reviewed.revalidationReview };
    return { apply: { ...approved, operation: 'apply' as const }, observe: { ...approved, operation: 'observe' as const } };
  };
  return { worker, request, before, after, slots, task, journal, boundary, invoke, commands };
}

describe('single preservation renewal after sealing a direct preparation', () => {
  it('keeps the original slot closed, confirms on a new pair inspection and only observes after a lost reply', async () => {
    const { commands, invoke, request, task, slots, worker, journal } = sealedFixture();
    const original = Buffer.from(slots.get(preparationKey(task))!);
    const { apply, observe } = await commands();
    await expect(invoke(observe)).rejects.toThrow('No revalidation');
    const result = await invoke(apply);
    expect(result.phase).toBe('confirmed');
    expect(worker.inspect).toHaveBeenCalledTimes(3);
    await expect(invoke(request)).rejects.toThrow('already dispatched');
    await expect(invoke(apply)).rejects.toThrow('already dispatched');
    await expect(invoke(observe)).resolves.toEqual(result);
    await expect(invoke({ ...observe, renewalRecipient: hash('different') })).rejects.toThrow();
    expect(worker.apply).toHaveBeenCalledOnce();
    expect(journal.append).toHaveBeenCalledTimes(4);
    expect(slots.get(preparationKey(task))).toEqual(original);
    expect(() => requireFreshDirectPreparation(task, journal)).toThrow();
  });
  it('allows a later observation after local acknowledgement but before a successful final inspection', async () => {
    const { commands, invoke, worker } = sealedFixture();
    const { apply, observe } = await commands();
    worker.inspect.mockImplementationOnce(worker.inspect.getMockImplementation()!).mockRejectedValueOnce(Error('timeout'));
    await expect(invoke(apply)).rejects.toThrow('timeout');
    await expect(invoke(observe)).resolves.toMatchObject({ phase: 'confirmed' });
    expect(worker.apply).toHaveBeenCalledOnce();
  });
  it.each(['timeout', 'inexact', 'journal'])('never infers an acknowledgement from matching state after %s', async fault => {
    const { commands, invoke, worker, journal, slots } = sealedFixture();
    const { apply, observe } = await commands();
    const effect = worker.apply.getMockImplementation()!;
    if (fault === 'journal') {
      journal.append.mockImplementationOnce(journal.append.getMockImplementation()!).mockImplementationOnce(() => { throw Error('full'); });
    } else worker.apply.mockImplementationOnce(async digest => {
      const result = await effect(digest);
      if (fault === 'timeout') throw Error('lost');
      return { ...result, digest: hash('not applied') };
    });
    await expect(invoke(apply)).rejects.toThrow();
    expect(slots.size).toBe(2);
    await expect(invoke(observe)).rejects.toThrow('acknowledgement');
    await expect(invoke(apply)).rejects.toThrow('already dispatched');
    expect(worker.apply).toHaveBeenCalledOnce();
  });
  it.each(['seal', 'approval', 'operator', 'source', 'intent', 'nonce', 'scope', 'name', 'id', 'extra', 'state', 'applied'])(
    'refuses %s drift before dispatch', async fault => {
      const { commands, invoke, worker, task, slots, before: { renewal, preview }, boundary } = sealedFixture();
      const { apply } = await commands();
      if (fault === 'seal') slots.set(preparationKey(task), Buffer.from('{}'));
      if (fault === 'approval') apply.revalidationReview = hash('another approval');
      if (fault === 'operator') apply.renewalManifest = hash('new operator');
      if (fault === 'source') preview.boot!.source = hash('generation');
      if (fault === 'intent') preview.reports[1].backupWindow.infrastructure.digest = hash('different intent');
      if (fault === 'nonce') renewal.digest = hash('another revalidation');
      if (fault === 'scope') renewal.scope.stack = 'wrong';
      if (fault === 'name') renewal.containers[0]!.name = 'unrelated';
      if (fault === 'id') renewal.containers[0]!.id = hash('replacement');
      if (fault === 'extra') renewal.containers.push({ name: 'extra', id: hash('extra'), changed: false });
      if (fault === 'applied') renewal.applied = true;
      if (fault === 'state') boundary.verify.mockImplementationOnce(() => {}).mockImplementationOnce(() => { throw Error('replacement'); });
      await expect(invoke(apply)).rejects.toThrow();
      expect(worker.apply).not.toHaveBeenCalled();
      expect(slots.size).toBe(1);
    });
  it.each(['revision', 'aggregate', 'both intents', 'registration', 'native', 'saved', 'observed', 'ack', 'attempt'])(
    'does not confirm a divergent %s after revalidation', async fault => {
      const { commands, invoke, worker, slots, after: { renewal, preview } } = sealedFixture();
      const { apply, observe } = await commands();
      await invoke(apply);
      if (fault === 'revision') preview.revision++;
      if (fault === 'aggregate') preview.reports[1].backupWindow.infrastructure.digest = hash('another intent');
      if (fault === 'both intents') for (const row of preview.reports) row.backupWindow.infrastructure.digest = hash('later');
      if (fault === 'registration') renewal.digest = hash('different registration');
      if (fault === 'native') renewal.current = hash('other');
      if (fault === 'saved') preview.boot!.savedStart = hash('old');
      if (fault === 'observed') renewal.containers[0]!.changed = true;
      if (fault === 'ack' || fault === 'attempt') slots.set([...slots.keys()][fault === 'ack' ? 2 : 1]!, Buffer.from('{}'));
      await expect(invoke(observe)).rejects.toThrow();
      expect(worker.apply).toHaveBeenCalledOnce();
    });
  it('cannot accept commands, replacement scope, fake operators or an unreviewed apply', () => {
    const { request } = sealedFixture();
    for (const drift of [{ operation: 'apply' }, { operation: 'observe' }, { scope: {} }, { argv: ['stop'] },
      { renewalRecipient: request.operatorRecipient }, { renewalInbox: request.inboxId }, { renewalManifest: request.manifest }])
      expect(() => revalidateRequest.parse({ ...request, ...drift })).toThrow();
  });
});
