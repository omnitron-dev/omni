import { afterEach, describe, expect, it, vi } from 'vitest';
import { Readable } from 'node:stream';
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { forwardHash, forwardPlan } from '../../src/daemon/system-pair-forward.js';
import { runtimeUpdatePlanDigest } from '../../src/daemon/runtime-update.js';
import * as journal from '../../src/daemon/runtime-update.js';
import * as runtime from '../../src/daemon/runtime-update-host.js';
import * as update from '../../src/daemon/system-pair-update.js';
import * as defaults from '../../src/config/defaults.js';
import * as residentService from '../../src/commands/service-resident-pair.js';
import * as platform from '../../src/commands/systemd-pair.js';
import * as native from '../../src/commands/systemd-pair-driver.js';
import * as groups from '../../src/daemon/system-guardian-cgroup.js';
import { checkActiveReceipt, directPreparation, directTerminalRecord, recordPairEffect, transitionSession } from '../../src/commands/systemd-pair-session.js';
import * as serviceRecords from '../../src/commands/service-record.js';
import * as pairSessions from '../../src/commands/systemd-pair-session.js';
import { parsePairPlan } from '../../src/commands/systemd-pair-plan.js';
import { executePairTask, pairFrames, type PairTask, type NativeRequest } from '../../src/commands/systemd-pair-worker.js';
import { pairFailureSite } from '../../src/shared/system-pair-diagnostic.js';
import { systemTransitionCommand, workerProperties } from '../../src/commands/systemd-pair-transition.js';
import { renderSystemdUnit } from '../../src/commands/service-units.js';
import { directPairFixture, systemPairHandoffFixture, systemPairPlanFixture, systemPairProjectFixture } from './systemd-pair-plan.fixture.js';

const site = { account: 'resident', home: '/srv/fixture', state: '/var/lib/fixture' };
const token = '7'.repeat(64);
afterEach(() => { vi.restoreAllMocks(); });

it('reports only a known method and the first allowlisted source location', () => {
  const trace = 'Error: private input\n    at native (file:///private/dist/commands/systemd-pair.js:127:4)\n' +
    '    at file:///private/dist/commands/systemd-pair-session.js:222:14';
  expect(pairFailureSite('bind', trace)).toBe('bind systemd-pair:127');
  expect(pairFailureSite('attest', '    at /srv/shared/system-pair-compilers.js:45:6')).toBe('attest system-pair-compilers:45');
  expect(pairFailureSite('private request', trace)).toBe('worker systemd-pair:127');
  expect(pairFailureSite(null, '    at file:///private/daemon/system-pair-admission.ts:37:1')).toBe('worker system-pair-admission:37');
  for (const line of ['    at /private/commands/private.js:7:1', '    at /private/commands/systemd-pair.js:2:3 private',
    'Error: private/commands/systemd-pair.js:2:3', 'x'.repeat(8192) + '\n' + trace])
    expect(pairFailureSite(undefined, line)).toBe('worker');
});

it('projects only fixed observation stages from the unconfirmed worker boundary', () => {
  const trace = 'Error: Unconfirmed system pair observation [restart-snapshot]\n' +
    '    at verify (file:///private/daemon/system-pair-update.js:360:27)\n' +
    '    at file:///private/daemon/system-pair-admission.js:3:2';
  expect(pairFailureSite(null, trace)).toBe('worker system-pair-update:360 [restart-snapshot]');
  for (const invalid of [trace.replace('restart-snapshot', 'private'), trace.replace(']', '] /secret'),
    'untrusted\n' + trace, trace.replace('Error:', 'OtherError:')])
    expect(pairFailureSite(null, invalid)).toBe('worker system-pair-update:360');
  expect(pairFailureSite('attest', trace)).toBe('attest system-pair-update:360');
  expect(pairFailureSite(null, trace.replace('system-pair-update', 'system-pair-admission')))
    .toBe('worker system-pair-admission:360');
});

it('records only known stage names on worker preparation refusals', () => {
  const mkdir = vi.spyOn(fs, 'mkdirSync').mockImplementation(() => { throw Error('reached journal'); });
  try {
    const record = (suffix: string) =>
      pairSessions.recordPairRefusal('a'.repeat(64), 2, 'worker system-pair-update:360 [' + suffix + ']');
    expect(() => record('unexpected')).toThrow('Invalid system pair diagnostic');
    expect(() => record('restart-snapshot')).toThrow('reached journal');
    expect(mkdir).toHaveBeenCalledOnce();
  } finally { mkdir.mockRestore(); }
});

function fixture(project: boolean | 'retained' | 'direct' = false) {
  const { raw, real } = project === 'direct' ? directPairFixture() : project === 'retained' ? systemPairHandoffFixture()
    : project ? systemPairProjectFixture() : systemPairPlanFixture();
  const bindings = real.systemPair!;
  const plan = parsePairPlan(raw, bindings.hostReview);
  const source = { ...raw.pair.restore, record: '8'.repeat(64) };
  const resident = { from: source, to: { ...raw.pair.target, record: '9'.repeat(64) }, active: source,
    revision: real.before.revision, selectionRevision: real.before.revision, review: bindings.residentReview };
  bindings.nativeReview = native.nativePairDigest(token, resident, plan.hostReview);
  const digest = runtimeUpdatePlanDigest(real);
  const saved = new Map<string, Parameters<typeof recordPairEffect>[0]>();
  const store = {
    load: (key: string) => structuredClone(saved.get(key)),
    save: (entry: Parameters<typeof recordPairEffect>[0]) => { saved.set(entry.review, structuredClone(entry)); },
  };
  const effects: string[] = [];
  const idleTarget = vi.fn<ReturnType<typeof native.pairDriver>['idleTarget']>();
  vi.spyOn(native, 'inspectTransition').mockReturnValue({ token } as ReturnType<typeof native.inspectTransition>);
  vi.spyOn(native, 'pairDriver').mockImplementation((_site, _resident, _token, journal) => ({
    stopped: () => true, attest: vi.fn(), idleTarget,
    stop(current, revalidate) {
      const intent = { action: 'stop', role: 'backend', direction: current.owner === source.owner ? 'previous' : 'target' } as const;
      journal(intent, false);
      revalidate!();
      effects.push('stop ' + intent.direction);
      journal(intent, true);
      return Promise.resolve();
    },
    retireEmpty() {
      const intent = { action: 'retire-empty', role: 'owner', direction: 'target' } as const;
      journal(intent, false);
      effects.push('retire');
      journal(intent, true);
    },
    startGuardian(direction) {
      journal({ action: 'start', role: 'backend', direction }, false);
      effects.push('guardian ' + direction);
    },
    startOwner(direction) {
      const intent = { action: 'start', role: 'owner', direction } as const;
      journal(intent, false);
      effects.push('start ' + direction);
      journal(intent, true);
      return 821;
    },
  }));
  const receipt = vi.spyOn(platform, 'readPairReceipt');
  const phase = (current: string, extra: object = {}) =>
    receipt.mockReturnValue({ protocol: 1, digest, plan: real, phase: current, ...extra });
  const task = (operation: PairTask['operation'], review = digest): PairTask => ({
    operation, instance: site.home, uid: 999, gid: 999, hostReview: plan.hostReview,
    request: { ...plan.request, revision: resident.revision, ...(plan.previousBackend && { previousBackend: plan.previousBackend }) },
    stackReviews: plan.stackReviews,
    ...(operation !== 'prepare' && { review }), ...(plan.projects && { projects: plan.projects }),
  });
  const open = (operation: PairTask['operation'], review = digest) =>
    transitionSession(plan, site, task(operation, review), store, () => ({ state: 'alive', identity: 'life-821' }));
  const bind = (session: ReturnType<typeof open>) => {
    expect(session.handle({ method: 'bind', resident })).toBe(bindings.nativeReview);
    session.handle({ method: 'validate', plan: real });
    return session.handle;
  };
  const prepare = () => {
    const session = open('prepare');
    const handle = bind(session);
    expect(() => handle({ method: 'stop', current: real.before })).toThrow('admission');
    handle({ method: 'result', digest, phase: 'prepared', plan: real });
    expect(session.result()).toMatchObject({ phase: 'prepared', review: digest, applications: 2 });
    expect(effects).toEqual([]);
    return session.result()!;
  };
  return { bind, open, task, phase, raw, real, prepare, effects, store, digest, resident, plan, idleTarget };
}

function completedFixture() {
  const f = fixture('retained');
  f.prepare();
  const journal = f.store.load(f.digest)!;
  journal.started = { target: { pid: 821, lifetime: 'life-821' } };
  const record = recordPairEffect(journal, f.store.save);
  for (const [action, role, direction] of [
    ['stop', 'backend', 'previous'], ['stop', 'owner', 'previous'],
    ['replace', 'owner', 'target'], ['replace', 'backend', 'target'],
    ['reload', 'owner', 'target'], ['start', 'owner', 'target'], ['start', 'backend', 'target'],
  ] as const) {
    record({ action, role, direction }, false);
    record({ action, role, direction }, true);
  }
  const { owner, backend, guardian } = f.resident.to;
  const current = { ...f.real.before, owner, backend, guardian, ownerId: 'replacement', ownerPid: 821, ownerLifetime: 'life-821',
    ownerCommit: f.real.target.commit, backendCommit: f.real.target.commit };
  const acceptance = {
    owner, backend, guardian, ownerId: current.ownerId, console: { artifact: null, commit: null }, watches: [],
    stacks: f.real.stacks.map(({ project, stack, selection, apps }) => ({ project, stack, selection,
      apps: apps.map(({ handleKey, release, health }) => ({ handleKey, release, generation: 'new-' + handleKey, health })) })),
  };
  const phases = ['draining', 'stopping', 'starting', 'verifying', 'failed', 'recovery-required'];
  const at = (index: number) => new Date(index * 1000).toISOString();
  const phaseEnteredAt = Object.fromEntries(phases.map((phase, index) => [phase, at(index)]));
  const error = 'Retained infrastructure changed during replacement';
  const before = { phaseEnteredAt, error, updatedAt: at(5), recoveryError: 'Infrastructure changed while preparing to retire the system pair' };
  const after = { phaseEnteredAt: { ...phaseEnteredAt, accepted: at(6) }, error, updatedAt: at(6), acceptance };
  const result = { method: 'result', digest: f.digest, phase: 'accepted', plan: f.real } as const;
  const attest = { method: 'attest', current } as const;
  f.phase('recovery-required', before);
  return { ...f, journal, before, after, result, attest };
}

describe('Independent review of a subsequent forward boot', () => {
  const setup = () => {
    const f = completedFixture();
    const generation = { ownerPid: 831, ownerLifetime: 'life-831', guardianPid: 832, guardianLifetime: 'life-832',
      fenceSha256: 'a'.repeat(64) };
    f.idleTarget.mockReturnValue(generation);
    vi.spyOn(native, 'assertTargetGeneration').mockImplementation(() => {});
    const original = { protocol: 1 as const, digest: f.digest, plan: f.real, phase: 'recovery-required' as const, ...f.before };
    const ownerId = randomUUID();
    const plan = forwardPlan(original, { ...generation, ownerId, predecessor: f.digest,
      operatorSha256: forwardHash(f.journal), receiptSha256: forwardHash(original),
      unclaimedEpoch: f.real.before.processInventory!.epoch + 3, lifecycleSha256: token, registrySha256: token,
      priorOwner: { ownerId: randomUUID(), ownerPid: 821, ownerLifetime: 'life-821' } });
    const digest = runtimeUpdatePlanDigest(plan);
    const records = new Map<string, string>();
    const marker = vi.fn((id: string, stage: string, value: string, write: boolean) => {
      const key = id + '/' + stage;
      if (write && records.has(key) && stage === 'authorized') throw Error('Already issued');
      if (write && !records.has(key)) records.set(key, value);
      if (records.get(key) !== value) throw Error('Missing administrator record');
    });
    let currentRecord: unknown = original;
    vi.mocked(platform.readPairReceipt).mockImplementation((_request, _uid, archive) =>
      archive === f.digest ? original : currentRecord);
    const session = (operation: 'review-forward' | 'resume-forward' | 'verify-forward', expected = digest) => {
      const task = { ...f.task(operation), ...(operation === 'review-forward' ? {} : { recoveryReview: expected }) };
      const opened = transitionSession(f.plan, site, task, f.store, undefined, marker);
      opened.handle({ method: 'bind', resident: f.resident });
      if (operation !== 'verify-forward') opened.handle({ method: 'idle' });
      return opened;
    };
    const prepare = () => {
      const review = session('review-forward');
      expect(review.handle({ method: 'forward', plan })).toBe(digest);
      review.handle({ method: 'result', phase: 'forward-prepared', digest, plan });
      expect(review.result()?.review).toBe(digest);
    };
    const serving = { ...f.attest.current, ownerId, ownerPid: 831, ownerLifetime: 'life-831', guardianPid: 832,
      retiredPids: [832, ...f.attest.current.retiredPids.filter(pid => pid !== f.attest.current.guardianPid)],
      processInventory: { epoch: plan.systemPair!.forwardBoot!.unclaimedEpoch + 1, digest: token } };
    const starting = new Date(7000).toISOString();
    const accepted = new Date(8000).toISOString();
    const publish = (done: boolean) => {
      currentRecord = { protocol: 1, digest, plan, phase: done ? 'accepted' : 'starting', updatedAt: done ? accepted : starting,
        phaseEnteredAt: { starting, ...(done && { accepted }) }, ...(done && { acceptance: { ...f.after.acceptance, ownerId } }) };
    };
    return { ...f, session, prepare, records, publish, generation, serving, next: plan, nextDigest: digest };
  };

  it('authorizes one successor, keeps the original and verifies the live generation without another start', async () => {
    const f = setup();
    f.prepare();
    const request = { method: 'forward', plan: f.next } as const;
    const resume = f.session('resume-forward');
    expect(resume.handle(request)).toBe(f.nextDigest);
    expect(() => f.session('resume-forward').handle(request)).toThrow('Already issued');
    f.publish(false);
    for (const session of [resume, f.session('verify-forward')]) {
      if (session !== resume) session.handle(request);
      const finish = { method: 'result', phase: 'accepted', digest: f.nextDigest, plan: f.next } as const;
      const attest = { method: 'attest', current: f.serving } as const;
      await session.handle(attest);
      expect(() => session.handle(finish)).toThrow('stable membership');
      await session.handle(attest);
      f.publish(true);
      session.handle(finish);
      expect(session.result()).toMatchObject({ review: f.nextDigest, phase: 'accepted' });
    }
    expect(f.store.load(f.digest)).toEqual(f.journal);
    expect(f.effects).toEqual([]);
    expect(f.records.size).toBe(3);
  });

  it('rejects forged or missing authorization, changed intent and changed empty pair', () => {
    const f = setup();
    const request = { method: 'forward', plan: f.next } as const;
    expect(() => f.session('resume-forward').handle(request)).toThrow('administrator record');
    f.prepare();
    expect(() => f.session('resume-forward', token).handle(request)).toThrow('reviewed successor');
    const start = f.session('resume-forward');
    expect(() => start.handle({ method: 'startOwner', direction: 'target' })).toThrow('native effect');
    expect(() => start.handle({ ...request, plan: { ...f.next, stacks: [] } })).toThrow('reviewed successor');
    f.idleTarget.mockReturnValue({ ...f.generation, guardianLifetime: 'different' });
    expect(() => start.handle(request)).toThrow('empty service pair');
    expect(f.records.size).toBe(1);
    expect(f.effects).toEqual([]);
  });
});

describe('Observation of a completed retained transition', () => {
  it.each(['confirmed', 'changed plan', 'changed selection'])('checks the original resident through the worker (%s)', async variant => {
    const f = completedFixture();
    const task = f.task('reconcile');
    const session = transitionSession(f.plan, site, task, f.store);
    const invoke = vi.fn(async (request: NativeRequest) => await session.handle(request));
    const prepared = { protocol: 1 as const, plan: f.real, digest: f.digest };
    const plan = variant === 'changed plan' ? { ...f.real, instance: '/other' } : f.real;
    vi.spyOn(journal, 'readPreparedRuntimeUpdate').mockResolvedValue({ ...prepared, plan });
    vi.spyOn(journal, 'readRuntimeUpdateReceipt').mockResolvedValue({ ...prepared, phase: 'recovery-required', ...f.before });
    vi.spyOn(runtime, 'verifyRuntimeUpdateTarget').mockResolvedValue({
      ...f.real.target, directory: '/fixture', node: '/fixture/node', cli: '/fixture/cli', nodeVersion: '24.10.0', platform: 'linux', arch: 'x64',
    });
    const resident = vi.spyOn(residentService, 'residentPairCommand').mockResolvedValue({
      ...f.resident, active: f.resident.to, selectionRevision: f.resident.revision + Number(variant === 'changed selection'),
    });
    const observe = vi.spyOn(update, 'runSystemPairUpdate').mockImplementation(async ({ native, operation, digest }) => {
      expect([operation, digest]).toEqual(['reconcile', f.digest]);
      await native.attest(f.attest.current);
      await native.attest(f.attest.current);
      f.phase('accepted', f.after);
      return { ...prepared, phase: 'accepted', ...f.after };
    });
    vi.spyOn(defaults, 'OMNITRON_HOME', 'get').mockReturnValue(site.home);
    vi.spyOn(process, 'getuid').mockReturnValue(task.uid);
    vi.spyOn(process, 'getgid').mockReturnValue(task.gid);
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    try {
      Object.defineProperty(process, 'platform', { ...platform, value: 'linux' });
      const run = executePairTask(task, invoke);
      if (variant === 'changed plan') {
        await expect(run).rejects.toThrow('original retained plan');
        expect(observe).not.toHaveBeenCalled();
        expect(resident).not.toHaveBeenCalled();
      } else if (variant === 'changed selection') {
        await expect(run).rejects.toThrow('Incorrect resident selection');
        expect(session.result()).toBeUndefined();
      } else {
        await run;
        expect(invoke.mock.calls.map(([q]) => q.method)).toEqual(['bind', 'validate', 'attest', 'attest', 'result']);
        expect(resident.mock.calls.map(([method, , review]) => [method, review])).toEqual([
          ['verify', f.resident.review], ['verify', f.resident.review],
        ]);
        expect(session.result()?.phase).toBe('accepted');
      }
    } finally { Object.defineProperty(process, 'platform', platform); }
    expect(f.effects).toEqual([]);
  });

  it('requires the exact CLI review before taking the native lock', async () => {
    const lock = vi.spyOn(platform, 'lockSystemPair').mockImplementation(() => { throw Error('test lock'); });
    const args = { account: site.account, instance: site.home, state: site.state, revision: '20', plan: '/admin/host.json', hostReview: token };
    await expect(systemTransitionCommand('reconcile', args)).rejects.toThrow('exact review');
    await expect(systemTransitionCommand('reconcile', { ...args, review: 'abc' })).rejects.toThrow('exact review');
    expect(lock).not.toHaveBeenCalled();
    await expect(systemTransitionCommand('reconcile', { ...args, review: token })).rejects.toThrow('test lock');
  });

  it('reuses the original token through two live confirmations, including an accepted recheck', async () => {
    const f = completedFixture();
    const inspect = vi.mocked(native.inspectTransition);
    inspect.mockClear();
    for (let round = 0; round < 2; round++) {
      const session = f.open('reconcile');
      const call = f.bind(session);
      await call(f.attest);
      await call(f.attest);
      f.phase('accepted', f.after);
      call(f.result);
      expect(session.result()).toMatchObject({ phase: 'accepted', review: f.digest, applications: 2 });
      expect(f.store.load(f.digest)).toEqual(f.journal);
    }
    expect(inspect).not.toHaveBeenCalled();
    expect(f.effects).toEqual([]);
  });

  it('only rechecks a clean acceptance if its original history and receipt stay intact', async () => {
    const f = completedFixture();
    const { draining, stopping, starting, verifying } = f.before.phaseEnteredAt;
    const { updatedAt, acceptance } = f.after;
    const clean = { updatedAt, acceptance, phaseEnteredAt: { draining, stopping, starting, verifying, accepted: updatedAt } };
    f.phase('accepted', { ...clean, recoveryError: f.before.recoveryError });
    expect(() => f.bind(f.open('reconcile'))).toThrow('infrastructure reconciliation');
    f.phase('accepted', clean);
    const session = f.open('reconcile');
    const call = f.bind(session);
    await call(f.attest);
    await call(f.attest);
    f.phase('accepted', f.after);
    expect(() => call(f.result)).toThrow('replacement acceptance');
    f.phase('accepted', clean);
    call(f.result);
    expect(session.result()?.phase).toBe('accepted');
    expect(f.store.load(f.digest)).toEqual(f.journal);
    expect(f.effects).toEqual([]);
  });

  it('rejects missing, unconfirmed, duplicated, reordered and reverse actions', () => {
    const f = completedFixture();
    const { effects } = f.journal;
    for (const changed of [effects.slice(1), effects.slice(0, -1), [...effects].reverse(), [...effects, effects[0]!],
      [...effects, { intent: { action: 'stop', role: 'backend', direction: 'target' } as const, completed: false }],
      ...effects.map((_, index) => effects.map((step, i) => ({ ...step, completed: index !== i })))]) {
      f.store.save({ ...f.journal, effects: changed });
      expect(() => f.open('reconcile')).toThrow('completed forward');
    }
    f.store.save({ ...f.journal, started: { ...f.journal.started, previous: f.journal.started!.target! } });
    expect(() => f.open('reconcile')).toThrow('completed forward');
  });

  it('rejects a different error, missing or extra phases and any restoration evidence', () => {
    const f = completedFixture();
    const { phaseEnteredAt } = f.before;
    for (const change of [{ error: 'another error' }, { recoveryError: '' }, { phaseEnteredAt: {} },
      { phaseEnteredAt: { ...phaseEnteredAt, failed: f.before.updatedAt + '0' } },
      { phaseEnteredAt: { ...phaseEnteredAt, 'stopping-candidate': f.before.updatedAt } },
      { restoreAttempted: true }, { rollbackOwner: f.attest.current }, { acceptance: f.after.acceptance }]) {
      f.phase('recovery-required', { ...f.before, ...change });
      expect(() => f.bind(f.open('reconcile'))).toThrow('infrastructure reconciliation');
    }
  });

  it('never dispatches native operations or accepts a result before both observations', async () => {
    const f = completedFixture();
    const call = f.bind(f.open('reconcile'));
    for (const method of ['stop', 'stopped', 'unclaimed', 'retireEmpty', 'cold', 'startOwner', 'startGuardian'] as const)
      expect(() => call({ method, direction: 'target', current: f.attest.current, pid: 821, lifetime: 'life-821' })).toThrow('only permits');
    await call(f.attest);
    expect(() => call(f.result)).toThrow('only permits');
    expect(f.store.load(f.digest)).toEqual(f.journal);
    expect(f.effects).toEqual([]);
  });

  it('refuses a changed owner, live inventory, journal or generation', async () => {
    const f = completedFixture();
    const call = f.bind(f.open('reconcile'));
    const { current } = f.attest;
    expect(() => call({ ...f.attest, current: { ...current, ownerLifetime: 'other' } })).toThrow('replacement owner');
    await call(f.attest);
    expect(() => call({ ...f.attest, current: { ...current, retiredPids: [...current.retiredPids, 73] } })).toThrow('inventory');
    f.phase('recovery-required', { ...f.before, rollbackOwner: current });
    expect(() => call(f.attest)).toThrow('changed');
    f.phase('recovery-required', f.before);
    await call(f.attest);
    f.phase('accepted', f.after);
    f.store.save({ ...f.journal, token: '0'.repeat(64) });
    expect(() => call(f.result)).toThrow('final reconciliation');
    f.store.save(f.journal);
    f.after.acceptance.stacks[0]!.apps[0]!.generation = f.real.stacks[0]!.apps[0]!.generation!;
    expect(() => call(f.result)).toThrow('replacement generations');
  });
});

describe('Independent operator and instance protocol', () => {
  it('reobserves attestation but dispatches the journaled stop only once', async () => {
    const f = fixture();
    f.prepare();
    const handle = f.bind(f.open('apply'));
    const current = f.real.before;
    const wait = vi.spyOn(groups, 'observeServiceFence');
    expect(() => handle({ method: 'attest', current: { ...current, retiredPids: [current.guardianPid] } })).toThrow('Incomplete');
    expect(wait).not.toHaveBeenCalled();
    await expect(handle({ method: 'attest', current })).resolves.toBe(true);
    expect(wait).toHaveBeenCalledWith([current.ownerPid, ...current.retiredPids], expect.any(Function));
    f.phase('stopping');
    await handle({ method: 'stop', current });
    expect(f.effects).toEqual(['stop previous']);
    expect(wait).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])('binds both sides of the host plan to the instance and durable operator intent (project=%s)', async project => {
    const f = fixture(project);
    f.prepare();
    const session = f.open('apply');
    const call = f.bind(session);
    f.phase('draining');
    expect(() => call({ method: 'stop', current: f.real.before })).toThrow('receipt');
    f.phase('stopping');
    expect(() => call({ method: 'stop', current: { ...f.real.before, ownerPid: 123 } })).toThrow('retirement');
    await call({ method: 'stop', current: f.real.before });
    expect(() => call({ method: 'stop', current: f.real.before })).toThrow('already issued');
    f.phase('starting');
    expect(() => call({ method: 'startOwner', direction: 'previous' })).toThrow('receipt');
    call({ method: 'cold', direction: 'target' });
    call({ method: 'startOwner', direction: 'target' });
    call({ method: 'startGuardian', direction: 'target' });
    f.phase('accepted', { acceptance: { ...f.resident.to, ownerId: 'replacement' } });
    call({ method: 'result', digest: f.digest, phase: 'accepted', plan: f.real });
    expect(session.result()?.phase).toBe('accepted');
    expect(f.effects).toEqual(['stop previous', 'start target', 'guardian target']);
    expect(() => f.open('apply')).toThrow('unconsumed');
    expect(() => call({ method: 'stopped', current: f.real.before })).toThrow('complete');
  });

  it('recovers a stopped pair under the original journal, never repeating forward dispatch', async () => {
    const f = fixture();
    f.prepare();
    f.phase('stopping');
    await f.bind(f.open('apply'))({ method: 'stop', current: f.real.before });
    const recovery = f.open('recover');
    const call = f.bind(recovery);
    expect(() => call({ method: 'stop', current: f.real.before })).toThrow('admission');
    f.phase('restoring');
    call({ method: 'startOwner', direction: 'previous' });
    const report = { method: 'result', digest: f.digest, phase: 'rolled-back', plan: f.real } as const;
    f.phase('rolled-back', { acceptance: { ...f.resident.to, ownerId: 'other' } });
    expect(() => call(report)).toThrow('acceptance');
    f.phase('rolled-back', { acceptance: { ...f.resident.from, ownerId: 'restored' } });
    call(report);
    expect(recovery.result()?.phase).toBe('rolled-back');
    expect(f.effects).toEqual(['stop previous', 'start previous']);
  });

  it('refuses changed selection, artifact, source instance and PID evidence before any effect', () => {
    const f = fixture();
    expect(() => f.open('apply')).toThrow('original');
    f.prepare();
    expect(() => f.open('apply', 'a'.repeat(64))).toThrow('original');
    for (const alteration of [{ selectionRevision: 0 }, { active: f.resident.to },
      { from: { ...f.resident.from, backend: f.resident.to.backend } }]) {
      const session = f.open('apply');
      expect(() => session.handle({ method: 'bind', resident: { ...f.resident, ...alteration } })).toThrow();
    }
    const call = f.bind(f.open('apply'));
    const changed = structuredClone(f.real);
    changed.before.ownerPid++;
    expect(() => call({ method: 'validate', plan: changed })).toThrow();
    expect(f.effects).toHaveLength(0);
  });

  it('can retire the exact proven empty owner once, before any guardian dispatch', () => {
    const f = fixture();
    f.prepare();
    const call = f.bind(f.open('apply'));
    f.phase('starting');
    expect(call({ method: 'unclaimed' })).toBe(false);
    expect(call({ method: 'startOwner', direction: 'target' })).toBe(821);
    expect(call({ method: 'unclaimed' })).toMatchObject({ pid: 821, retired: false });
    const retire = { method: 'retireEmpty', pid: 821, lifetime: 'life-821' } as const;
    f.phase('failed', { phaseEnteredAt: { stopping: '1', starting: '2', verifying: '3' } });
    expect(() => call(retire)).toThrow('incomplete');
    f.phase('failed', { phaseEnteredAt: { stopping: '1', starting: '2' } });
    expect(() => call({ ...retire, pid: 822 })).toThrow();
    call(retire);
    expect(call({ method: 'unclaimed' })).toMatchObject({ pid: 821, retired: true });
    expect(() => call(retire)).toThrow();
    expect(f.effects).toEqual(['start target', 'retire']);
  });

  it('does not infer an idle owner after an unacknowledged guardian start', () => {
    const f = fixture();
    f.prepare();
    const call = f.bind(f.open('apply'));
    f.phase('starting');
    call({ method: 'startOwner', direction: 'target' });
    call({ method: 'startGuardian', direction: 'target' });
    expect(call({ method: 'unclaimed' })).toBe(false);
  });

  it('pins the acquisition phase and will not authorize a second effect after a lost response', () => {
    const f = fixture();
    f.prepare();
    const entry = f.store.load(f.digest)!;
    const intent = { action: 'start', role: 'backend', direction: 'target' } as const;
    recordPairEffect(entry, f.store.save)(intent, false);
    const recovered = recordPairEffect(f.store.load(f.digest)!, f.store.save);
    expect(() => recovered(intent, false)).toThrow('already issued');
    expect(() => recovered({ ...intent, direction: 'previous' }, true)).toThrow('outcome');
    expect(() => checkActiveReceipt({ protocol: 1, digest: f.digest, plan: f.real, phase: 'starting',
      preflightHealth: [{}] }, f.digest, 'starting')).toThrow('receipt');
  });

  it('passes only the reviewed service account mount policy to the isolated helper', () => {
    const { plan } = fixture();
    const base = site.home + '/runtime/releases/' + plan.request.owner;
    const unit = (role: 'owner' | 'backend') => renderSystemdUnit({ scope: 'system', execPath: base + '/node',
      entryPath: base + '/packages/0/dist/daemon/managed-entry.js', workdir: base + '/packages/0', path: '/usr/bin:/bin',
      args: [role], nodeArgs: [], stderrLog: '/tmp/test', identity: { user: site.account, home: '/var/lib/sample' },
      environment: { OMNITRON_HOME: site.home }, ...(role === 'owner' && { restart: false, forceKill: false }) })
      .replace('[Service]\n', '[Service]\nTemporaryFileSystem=/srv:mode=0755\nBindPaths=/var/lib/fixture:/srv/fixture\n');
    const properties = workerProperties(site, plan.request, 'worker', unit);
    expect(properties).toContain('--property=BindPaths=/var/lib/fixture:/srv/fixture');
    expect(properties).toContain('--property=NoNewPrivileges=yes');
    expect(() => workerProperties(site, plan.request, 'worker', role =>
      role === 'backend' ? unit(role).replace('/var/lib/sample', '/var/lib/other') : unit(role))).toThrow();
  });

  it('reassembles split multibyte frames, rejects excess and interrupted input', async () => {
    const bytes = Buffer.from('{"tag":"例"}\n{}\n');
    const read = async (items: Buffer[]) => {
      const values = [];
      for await (const value of pairFrames(Readable.from(items))) values.push(value);
      return values;
    };
    await expect(read([bytes.subarray(0, 9), bytes.subarray(9)])).resolves.toEqual([{ tag: '例' }, {}]);
    await expect(read([bytes.subarray(0, -1)])).rejects.toThrow('Incomplete');
    await expect(read([Buffer.alloc(4194305)])).rejects.toThrow('Oversize');
  });
});

describe('independent direct preparation acknowledgement', () => {
  function prepared() {
    const f = fixture('direct');
    const result = f.prepare();
    const task = f.task('prepare');
    const operator = ['node', 'operator', 'plan'];
    const snapshot = { identity: token, prepared: { protocol: 1 as const, digest: f.digest, plan: f.real } };
    const read = vi.spyOn(platform, 'readPairPreparation').mockImplementation(() => structuredClone(snapshot));
    let proof: Buffer | undefined;
    const storage = {
      read: () => proof,
      append: vi.fn((_id: string, body: Buffer) => { proof = body; }),
      load: f.store.load,
    };
    const fence = { owner: 'original', backend: 'original' };
    const wait = vi.spyOn(groups, 'observeServiceFence').mockImplementation(async (_, inspect) => {
      await inspect();
      return structuredClone(fence);
    });
    const observe = () => directPreparation(f.plan, site, task, operator, undefined, storage);
    const confirm = () => directPreparation(f.plan, site, task, operator, result, storage);
    return { ...f, observe, confirm, result, task, operator, storage, read, wait, snapshot, fence };
  }

  it('refuses operator recovery over an unacknowledged native preparation or a confirmed one', async () => {
    const f = prepared();
    const files = ['refusal-' + f.task.hostReview + '-id.json', 'completed-' + f.digest + '.json', f.digest + '.json'];
    const load = vi.fn(f.store.load);
    const check = () => pairSessions.requireUnusedDirectPreparation(f.task, f.storage, () => ({ files, load }));
    expect(check).toThrow('native preparation already exists');
    expect(load).toHaveBeenCalledExactlyOnceWith(f.digest);
    const entry = f.store.load(f.digest)!;
    load.mockReturnValueOnce({ ...entry, hostReview: '0'.repeat(64) });
    expect(check).not.toThrow();
    load.mockReturnValueOnce({ ...entry, resident: { ...entry.resident, revision: entry.resident.revision + 1 } });
    expect(check).not.toThrow();
    load.mockReturnValueOnce(undefined);
    expect(check).toThrow('Unconfirmed native preparation');
    await f.confirm();
    load.mockClear();
    expect(check).toThrow('already acknowledged');
    expect(load).not.toHaveBeenCalled();
  });

  it('never acknowledges a native entry alone, then recovers the exact result without dispatch or writing', async () => {
    const f = prepared();
    await expect(f.observe()).rejects.toThrow('No confirmed preparation');
    expect(f.read).not.toHaveBeenCalled();
    expect(f.wait).not.toHaveBeenCalled();
    expect(f.storage.append).not.toHaveBeenCalled();
    expect(() => pairSessions.requireFreshDirectPreparation(f.task, f.storage)).not.toThrow();
    await expect(f.confirm()).resolves.toStrictEqual(f.result);
    expect(() => pairSessions.requireFreshDirectPreparation(f.task, f.storage)).toThrow('already acknowledged');
    await expect(f.observe()).resolves.toStrictEqual(f.result);
    await expect(f.observe()).resolves.toStrictEqual(f.result);
    await expect(f.confirm()).rejects.toThrow('already acknowledged');
    expect(f.storage.append).toHaveBeenCalledTimes(1);
    expect(f.wait).toHaveBeenCalledTimes(3);
    expect(f.wait).toHaveBeenCalledWith([f.real.before.ownerPid, ...f.real.before.retiredPids], expect.any(Function));
    expect(f.effects).toEqual([]);
  });

  it.each(['operator', 'account', 'revision', 'entry', 'started', 'summary', 'resident', 'replaced', 'plan', 'live', 'during'])
  ('rejects replay after %s drift', async variant => {
    const f = prepared();
    await f.confirm();
    const entry = f.store.load(f.digest)!;
    if (variant === 'operator') f.operator[2] = 'other';
    if (variant === 'account') f.task.uid++;
    if (variant === 'revision') f.task.request.revision++;
    if (variant === 'entry') recordPairEffect(entry, f.store.save)({ action: 'stop', role: 'backend', direction: 'previous' }, false);
    if (variant === 'started') f.store.save({ ...entry, started: {} });
    if (variant === 'resident') f.store.save({ ...entry, resident: { ...entry.resident, review: 'a'.repeat(64) } });
    if (variant === 'summary') {
      const saved = JSON.parse(f.storage.read()!.toString('utf8'));
      saved.result.containers++;
      f.storage.read = () => Buffer.from(JSON.stringify(saved));
    }
    if (variant === 'replaced') f.snapshot.identity = 'a'.repeat(64);
    if (variant === 'plan') f.snapshot.prepared.plan.before.backendPid++;
    if (variant === 'live') f.fence.backend = 'restarted';
    if (variant === 'during') f.read.mockReturnValueOnce(structuredClone(f.snapshot)).mockReturnValueOnce({ ...f.snapshot, identity: 'changed' });
    await expect(f.observe()).rejects.toThrow();
    expect(f.storage.append).toHaveBeenCalledTimes(1);
    expect(f.effects).toEqual([]);
  });

  it('accepts no review or legacy path and only reads under the original lock', async () => {
    const f = fixture('direct');
    const options = { account: site.account, instance: site.home, state: site.state, revision: '20',
      plan: '/admin/host.json', hostReview: f.plan.hostReview };
    const release = vi.fn();
    const lock = vi.spyOn(platform, 'lockSystemPair').mockReturnValue(release);
    await expect(systemTransitionCommand('observe-prepare', { ...options, review: token })).rejects.toThrow('exact review');
    await expect(systemTransitionCommand('observe-prepare', { ...options, recoveryReview: token })).rejects.toThrow('exact review');
    expect(lock).not.toHaveBeenCalled();
    const legacy = systemPairPlanFixture();
    const files = vi.spyOn(serviceRecords, 'readOwnedServiceBytes').mockReturnValue(Buffer.from(JSON.stringify(legacy.raw)));
    await expect(systemTransitionCommand('observe-prepare', { ...options, hostReview: legacy.real.systemPair!.hostReview }))
      .rejects.toThrow('Only a direct publication');
    files.mockReturnValue(Buffer.from(JSON.stringify(f.raw)));
    const base = site.home + '/runtime/releases/' + f.plan.request.owner;
    vi.spyOn(platform.systemPairHost, 'identity').mockReturnValue({ uid: 999, gid: 999, group: 'worker', machine: 'machine' });
    vi.spyOn(platform.systemPairHost, 'unit').mockImplementation(role => renderSystemdUnit({ scope: 'system', execPath: base + '/node',
      entryPath: base + '/packages/0/dist/daemon/managed-entry.js', workdir: base + '/packages/0', path: '/usr/bin:/bin',
      args: [role], nodeArgs: [], stderrLog: '/tmp/test', identity: { user: site.account, home: '/var/lib/sample' },
      environment: { OMNITRON_HOME: site.home }, ...(role === 'owner' && { restart: false, forceKill: false }) })
      .replace('[Service]\n', '[Service]\nTemporaryFileSystem=/srv:mode=0755\nBindPaths=/var/lib/fixture:/srv/fixture\n'));
    const observe = vi.spyOn(pairSessions, 'directPreparation').mockImplementation(async () => {
      await Promise.resolve();
      expect(release).toHaveBeenCalledTimes(1);
      throw Error('No confirmed preparation');
    });
    const start = vi.spyOn(pairSessions, 'transitionSession').mockImplementation(() => { throw Error('No worker'); });
    await expect(systemTransitionCommand('observe-prepare', options)).rejects.toThrow('No confirmed preparation');
    expect(lock).toHaveBeenLastCalledWith(site.account, true);
    expect(release).toHaveBeenCalledTimes(2);
    expect(observe).toHaveBeenCalledWith(f.plan, site, expect.objectContaining(f.task('prepare')), expect.arrayContaining([options.plan]));
    expect(start).not.toHaveBeenCalled();
  });
});

it.each(['accepted', 'rolled-back', 'aborted'])('ties the direct %s receipt to the exact native and instance journals', phase => {
  const f = fixture('direct');
  f.prepare();
  const task = f.task('apply');
  const entry = f.store.load(f.digest)!;
  const session = f.open('apply');
  const handle = f.bind(session);
  const acceptance = { ...(phase === 'accepted' ? f.resident.to : f.resident.from), ownerId: 'next' };
  const current = { protocol: 1, digest: f.digest, plan: f.real, phase, acceptance };
  f.phase(phase, { acceptance });
  handle({ method: 'result', digest: f.digest, plan: f.real, phase });
  const result = session.result()!;
  const check = (receipt = current, record = entry) =>
    directTerminalRecord(site, task, ['node', 'operator', 'plan'], record, receipt, result);
  const saved = check();
  expect(check()).toStrictEqual(saved);
  expect(check({ ...current, acceptance: { ...acceptance, ownerId: 'other' } })).not.toStrictEqual(saved);
  expect(() => check(current, { ...entry, token: '1'.repeat(64) })).toThrow();
  if (phase !== 'aborted') expect(() => check({ ...current, acceptance: { ...acceptance, owner: 'foreign' } })).toThrow();
  expect(() => check({ ...current, phase: 'recovery-required' })).toThrow();
  expect(() => check({ ...current, digest: '2'.repeat(64) })).toThrow();
  expect(() => check(current, { ...entry, hostReview: '3'.repeat(64) })).toThrow();
  expect(() => check(current, { ...entry, site: { ...site, account: 'other' } })).toThrow();
  task.request.revision++;
  expect(() => check()).toThrow();
});

it('reports only the explicit flock collision as pending and never permits dispatch on that signal', async () => {
  const options = { account: site.account, instance: site.home, state: site.state, revision: '20',
    plan: '/admin/host.json', hostReview: token, review: token };
  const run = vi.fn().mockImplementation(() => { throw Object.assign(Error('busy'), { status: 79, signal: null }); });
  vi.spyOn(platform, 'lockSystemPair').mockImplementation(() => {
    platform.claimSystemPairLock(17, run);
    throw Error('No successful acquisition expected');
  });
  await expect(systemTransitionCommand('observe', options)).resolves.toEqual({ phase: 'pending' });
  expect(run).toHaveBeenCalledExactlyOnceWith(['--exclusive', '--nonblock', '--conflict-exit-code=79', '3'], 17);
  const { review: _review, ...prepare } = options;
  await expect(systemTransitionCommand('observe-prepare', prepare)).resolves.toEqual({ phase: 'pending' });
  await expect(systemTransitionCommand('apply', options)).rejects.toBeInstanceOf(platform.SystemPairBusy);
  for (const problem of [{ status: 1 }, { status: 79, signal: 'SIGTERM' }, { status: 79, signal: null, code: 'EIO' }]) {
    run.mockImplementationOnce(() => { throw Object.assign(Error('broken lock'), problem); });
    await expect(systemTransitionCommand('observe', options)).rejects.toThrow('broken lock');
  }
});
