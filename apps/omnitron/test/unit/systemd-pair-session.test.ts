import { afterEach, describe, expect, it, vi } from 'vitest';
import { Readable } from 'node:stream';
import { runtimeUpdatePlanDigest } from '../../src/daemon/runtime-update.js';
import * as platform from '../../src/commands/systemd-pair.js';
import * as native from '../../src/commands/systemd-pair-driver.js';
import * as groups from '../../src/daemon/system-guardian-cgroup.js';
import { checkActiveReceipt, recordPairEffect, transitionSession } from '../../src/commands/systemd-pair-session.js';
import { parsePairPlan } from '../../src/commands/systemd-pair-plan.js';
import { pairFrames, type PairTask } from '../../src/commands/systemd-pair-worker.js';
import { pairFailureSite, workerProperties } from '../../src/commands/systemd-pair-transition.js';
import { renderSystemdUnit } from '../../src/commands/service-units.js';
import { systemPairPlanFixture, systemPairProjectFixture } from './systemd-pair-plan.fixture.js';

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

function fixture(project = false) {
  const { raw, real } = project ? systemPairProjectFixture() : systemPairPlanFixture();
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
  vi.spyOn(native, 'inspectTransition').mockReturnValue({ token } as ReturnType<typeof native.inspectTransition>);
  vi.spyOn(native, 'pairDriver').mockImplementation((_site, _resident, _token, journal) => ({
    stopped: () => true, attest: vi.fn(),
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
  const open = (operation: PairTask['operation'], review = digest) => transitionSession(plan, site, {
    operation, instance: site.home, uid: 999, gid: 999, hostReview: plan.hostReview,
    request: { ...plan.request, revision: resident.revision }, stackReviews: plan.stackReviews,
    ...(operation !== 'prepare' && { review }), ...(plan.projects && { projects: plan.projects }),
  }, store, () => ({ state: 'alive', identity: 'life-821' }));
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
  };
  return { bind, open, phase, real, prepare, effects, store, digest, resident, plan };
}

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
    const properties = workerProperties(site, { ...plan.request, revision: 1 }, 'worker', unit);
    expect(properties).toContain('--property=BindPaths=/var/lib/fixture:/srv/fixture');
    expect(properties).toContain('--property=NoNewPrivileges=yes');
    expect(() => workerProperties(site, { ...plan.request, revision: 1 }, 'worker', role =>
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
