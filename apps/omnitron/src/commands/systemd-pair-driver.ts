import { pairCompilers } from '../shared/system-pair-compilers.js';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { compareProcessLifetimes, readProcessLifetime } from '@omnitron-dev/common/process-identity';
import { observeServiceFence, guardianControlGroup, guardianGroupIdentity, checkGuardianStopFence, checkPairBackendFence,
  verifyStoppedServiceGroup } from '../daemon/system-guardian-cgroup.js';
import type { RuntimeUpdateIdentity } from '../shared/dto/runtime-update.js';
import { OWNER_SYSTEMD_UNIT, SYSTEMD_UNIT } from './service-units.js';
import { attestApplicationChild, attestPairCompiler } from './systemd-pair-compiler.js';
import type { ResidentPairReview } from './service-resident-pair.js';
import { inspectSystemPair, systemPairHost, type SystemPairRequest } from './systemd-pair.js';

type Direction = 'target' | 'previous';
type Role = 'owner' | 'backend';
const names = { owner: OWNER_SYSTEMD_UNIT, backend: SYSTEMD_UNIT };
export type NativePairSite = Pick<SystemPairRequest, 'account' | 'home' | 'state'>;
export type PairHost = typeof systemPairHost;
type Seen = ReturnType<typeof inspectSystemPair>;

function kernelFence(os: PairHost, current: RuntimeUpdateIdentity, onlyOwner: boolean, home: string) {
  const { ownerPid, ownerLifetime, guardianPid, backendPid, retiredPids } = current;
  const owner = guardianControlGroup(names.owner, ownerPid, os.facts('owner'));
  const group = onlyOwner ? null : guardianControlGroup(names.backend, guardianPid, os.facts('backend'));
  const workers = retiredPids.filter(pid => ![guardianPid, backendPid].includes(pid));
  const life = readProcessLifetime(ownerPid);
  if (life.state !== 'alive' || life.identity !== ownerLifetime ||
      !retiredPids.includes(guardianPid) || !retiredPids.includes(backendPid) ||
      ![...retiredPids, ownerPid].every(pid => Number.isSafeInteger(pid) && pid > 0) ||
      new Set([...retiredPids, ownerPid]).size !== retiredPids.length + 1)
    throw Error('The system pair owner lifetime or process set changed');
  const members = [ownerPid, ...workers];
  pairCompilers(current);
  const { ownerCompilers, backendCompilers } = current;
  for (const child of current.applicationChildren ?? []) {
    attestApplicationChild(home, ownerPid, owner, child);
    members.push(child.pid);
  }
  for (const compiler of ownerCompilers ?? []) {
    attestPairCompiler(home, ownerPid, current.owner, owner, compiler);
    members.push(compiler.pid);
  }
  const lifetimes = workers.map(pid => {
    const currentWorker = readProcessLifetime(pid);
    if (currentWorker.state !== 'alive') throw Error('Reviewed owner child disappeared');
    return currentWorker.identity;
  });
  const identity = guardianGroupIdentity(path.join('/sys/fs/cgroup', owner), members);
  const backendFence = () => {
    if (!group) return null;
    if (!backendCompilers) return checkGuardianStopFence(group, guardianPid, backendPid);
    const proof = checkPairBackendFence(group, guardianPid, backendPid, backendCompilers.map(compiler => ({
      pid: compiler.pid, lifetime: compiler.lifetime,
      attest: () => attestPairCompiler(home, backendPid, current.backend, group, compiler, 'backend'),
    })));
    return { ...proof, compilers: backendCompilers };
  };
  return {
    owner: { group: owner, identity, lifetimes, ...(ownerCompilers && { compilers: ownerCompilers }) },
    backend: backendFence(),
  };
}

export type NativeFence = typeof kernelFence;
type Groups = ReturnType<NativeFence>;
type NativeAction = 'retire-empty' | 'stop' | 'replace' | 'reload' | 'start';
type Effect = { action: NativeAction; role: Role; direction: Direction };
export type PairJournal = (intent: Effect, completed: boolean) => void;
export type CheckEmpty = typeof verifyStoppedServiceGroup;

export interface IdleTarget {
  ownerPid: number;
  ownerLifetime: string;
  guardianPid: number;
  guardianLifetime: string;
  fenceSha256: string;
}

function liveBirth(pid: number): string {
  if (!Number.isSafeInteger(pid) || pid < 2) throw Error('Invalid native service PID');
  const value = readProcessLifetime(pid);
  if (value.state !== 'alive' || value.identity[36] !== ':' || compareProcessLifetimes(value.identity, value.identity) !== 'same')
    throw Error('Unconfirmed Linux service lifetime');
  return value.identity;
}

/** A new controller may appear, but neither of its two reviewed native services may change. */
export function assertTargetGeneration(idle: Omit<IdleTarget, 'fenceSha256'>, current: RuntimeUpdateIdentity) {
  if (current.scope !== 'system' || current.ownerPid === current.guardianPid ||
      current.ownerPid !== idle.ownerPid || current.guardianPid !== idle.guardianPid ||
      current.ownerLifetime !== idle.ownerLifetime || liveBirth(current.ownerPid) !== idle.ownerLifetime ||
      liveBirth(current.guardianPid) !== idle.guardianLifetime)
    throw Error('The reviewed system pair generation changed');
}

function singletonGroup(group: string, pid: number) {
  const directory = path.join('/sys/fs/cgroup', group);
  if (fs.statfsSync(directory).type !== 0x63677270) throw Error('The idle system pair requires cgroup v2');
  return guardianGroupIdentity(directory, [pid]);
}

const active = (roles: ResidentPairReview['from']) => ({ record: roles.record, pair: { owner: roles.owner, backend: roles.guardian } });

export function inspectTransition(site: NativePairSite, resident: ResidentPairReview, os: PairHost = systemPairHost) {
  const source = active(resident.from), target = active(resident.to);
  const request = { ...site, from: source.pair, to: target.pair, record: target.record };
  const seen = inspectSystemPair(request, os, source, false);
  if (!isDeepStrictEqual(resident.active, resident.from) || resident.revision !== resident.selectionRevision ||
      !seen.jobs.every(job => job.pid && job.body === job.before))
    throw Error('A transition review requires both original services and their exact selection');
  return seen;
}

/** The native digest binds the physical instance and both unit policies. The resident review separately binds
 * the serving backend, selection revision and private record bytes. Neither substitutes for the other. */
export function nativePairDigest(token: string, resident: ResidentPairReview, hostReview: string) {
  return createHash('sha256').update(JSON.stringify([1, token, resident.review, resident.from.record,
    resident.to.record, resident.revision, hostReview])).digest('hex');
}

export function pairDriver(site: NativePairSite, resident: ResidentPairReview, token: string, journal: PairJournal,
  os: PairHost = systemPairHost, fence: NativeFence = kernelFence, empty: CheckEmpty = verifyStoppedServiceGroup,
  singleton = singletonGroup) {
  const source = active(resident.from), target = active(resident.to);
  const request: SystemPairRequest = { ...site, from: source.pair, to: target.pair, record: target.record };
  if (!/^[0-9a-f]{64}$/.test(token)) throw Error('Missing physical system pair binding');
  const inspect = (direction: Direction, installing = false) => inspectSystemPair(request, os,
    direction === 'target' ? target : source, installing && (direction === 'previous' ? 'reverse' : true), true, token);
  const requireExact = (seen: Seen, direction: Direction) => {
    if (seen.jobs.some(job => job.body !== (direction === 'target' ? job.after : job.before)))
      throw Error('Systemd units differ from the expected direction');
  };
  const verifyDead = (role: Role, groups?: Groups) => {
    empty(names[role], groups?.[role] ?? undefined, os.facts(role));
  };
  const requireCold = (seen: Seen) => {
    for (const job of seen.jobs) {
      if (!job.stopped) throw Error('Both services must be inactive before publication');
      verifyDead(job.role);
    }
  };
  const issueOnce = (effect: Effect, issue: () => void, verify: () => void) => {
    try { issue(); } catch (cause) {
      // A late systemd acknowledgement may be lost. Observe once, never issue a duplicate job.
      try { verify(); } catch (error) { throw new AggregateError([cause, error], 'Service operation is unconfirmed', { cause: error }); }
      journal(effect, true);
      return;
    }
    verify();
    journal(effect, true);
  };
  const operation = (effect: Effect, check: () => void, issue: () => void, verify: () => void) => {
    journal(effect, false);
    check();
    issueOnce(effect, issue, verify);
  };
  const attest = (current: RuntimeUpdateIdentity) => {
    const direction = current.owner === resident.to.owner ? 'target' : 'previous';
    const expected = direction === 'target' ? resident.to : resident.from;
    if (current.scope !== 'system' || current.owner !== expected.owner || current.guardian !== expected.guardian ||
        current.backend !== expected.backend) throw Error('Resident role hashes differ from the reviewed direction');
    const seen = inspect(direction);
    requireExact(seen, direction);
    if (seen.jobs[0]!.pid !== current.ownerPid || seen.jobs[1]!.pid !== current.guardianPid)
      throw Error('Resident process identity changed');
    return fence(os, current, false, site.home);
  };
  return {
    attest,
    /** Observe a later, empty pair on the same boot without replaying a native effect. */
    idleTarget(previous: { pid: number; lifetime: string }): IdleTarget {
      const sample = () => {
        const seen = inspect('target');
        requireExact(seen, 'target');
        const ownerPid = seen.jobs[0]!.pid, guardianPid = seen.jobs[1]!.pid;
        if (!ownerPid || !guardianPid || !Number.isSafeInteger(previous.pid) || previous.pid < 2 ||
            new Set([ownerPid, guardianPid, previous.pid]).size !== 3 || readProcessLifetime(previous.pid).state !== 'dead')
          throw Error('Unconfirmed retirement of the original replacement owner');
        const ownerLifetime = liveBirth(ownerPid), guardianLifetime = liveBirth(guardianPid);
        for (const current of [ownerLifetime, guardianLifetime]) {
          if (typeof previous.lifetime !== 'string' || previous.lifetime.slice(0, 37) !== current.slice(0, 37) ||
              compareProcessLifetimes(previous.lifetime, current) !== 'different' ||
              BigInt(previous.lifetime.slice(37)) >= BigInt(current.slice(37)))
            throw Error('Expected a later system pair on the reviewed boot');
        }
        const groups = seen.jobs.map(({ role }) => {
          const pid = role === 'owner' ? ownerPid : guardianPid;
          const group = guardianControlGroup(names[role], pid, os.facts(role));
          return [role, group, singleton(group, pid)];
        });
        if (liveBirth(ownerPid) !== ownerLifetime || liveBirth(guardianPid) !== guardianLifetime)
          throw Error('Native service lifetime changed during idle observation');
        const generation = { ownerPid, ownerLifetime, guardianPid, guardianLifetime };
        const fenceSha256 = createHash('sha256').update(JSON.stringify([1, token, generation, groups])).digest('hex');
        return { ...generation, fenceSha256 };
      };
      const first = sample();
      if (!isDeepStrictEqual(first, sample())) throw Error('The idle system pair changed during observation');
      return first;
    },
    stopped() {
      const facts = (['owner', 'backend'] as const).map(role => os.facts(role));
      if (facts.some(f => f['ActiveState'] !== 'inactive')) return false;
      verifyDead('backend');
      verifyDead('owner');
      return true;
    },
    async stop(current: RuntimeUpdateIdentity, revalidate: () => void = () => {}) {
      const direction = current.owner === resident.to.owner ? 'target' : 'previous';
      const surviving = [current.ownerPid, ...current.retiredPids.filter(pid =>
        pid !== current.guardianPid && pid !== current.backendPid)];
      pairCompilers(current);
      for (const item of current.applicationChildren ?? []) surviving.push(item.pid);
      for (const item of current.ownerCompilers ?? []) surviving.push(item.pid);
      const both = [...surviving, current.guardianPid, current.backendPid];
      for (const item of current.backendCompilers ?? []) both.push(item.pid);
      const before = await observeServiceFence(both, () => attest(current));
      const full = () => {
        revalidate();
        const live = attest(current);
        if (!isDeepStrictEqual(before, live)) throw Error('Service cgroup changed during shutdown admission');
        return live;
      };
      const remainingOwner = () => {
        revalidate();
        verifyDead('backend', before);
        const remaining = inspect(direction);
        requireExact(remaining, direction);
        const live = fence(os, current, true, site.home).owner;
        if (remaining.jobs[0]!.pid !== current.ownerPid || !isDeepStrictEqual(before.owner, live))
          throw Error('The surviving owner changed before shutdown');
        return live;
      };
      await observeServiceFence(both, full);
      for (const role of ['backend', 'owner'] as const) {
        const effect: Effect = { action: 'stop', role, direction };
        journal(effect, false);
        // A short-lived child may finish while the original processes are still
        // intact. Only repeat evidence gathering. Never replay an intent or stop.
        if (role === 'backend') await observeServiceFence(both, full);
        else await observeServiceFence(surviving, remainingOwner);
        revalidate();
        issueOnce(effect, () => os.stop(role), () => verifyDead(role, before));
      }
      requireCold(inspect(direction));
    },
    startOwner(direction: Direction) {
      const desired = (job: Seen['jobs'][number]) => direction === 'target' ? job.after : job.before;
      const readCold = () => {
        const seen = inspect(direction, true);
        requireCold(seen);
        return seen;
      };
      let changed = false;
      for (const role of ['owner', 'backend'] as const) {
        const job = readCold().jobs.find(item => item.role === role)!;
        if (job.body === desired(job)) continue;
        operation({ action: 'replace', role, direction }, () => { readCold(); }, () => os.replace(role, job.body, desired(job)), () => {
          if (readCold().jobs.find(item => item.role === role)!.body !== desired(job)) throw Error('Unit publication incomplete');
        });
        changed = true;
      }
      const written = readCold();
      requireExact(written, direction);
      if (changed || written.jobs.some(job => job.dirty)) {
        operation({ action: 'reload', role: 'owner', direction }, () => requireExact(readCold(), direction), () => os.reload(), () => {
          const loaded = inspect(direction);
          requireCold(loaded);
          requireExact(loaded, direction);
        });
      }
      let owner = 0;
      operation({ action: 'start', role: 'owner', direction }, () => {
        const seen = inspect(direction);
        requireExact(seen, direction);
        requireCold(seen);
      }, () => os.start('owner'), () => {
        const after = inspect(direction);
        requireExact(after, direction);
        if (!after.jobs[0]!.pid || !after.jobs[1]!.stopped) throw Error('Systemd startup has no confirmed result');
        owner = after.jobs[0]!.pid;
      });
      return owner;
    },
    startGuardian(direction: Direction, owner: number) {
      operation({ action: 'start', role: 'backend', direction }, () => {
        const seen = inspect(direction);
        requireExact(seen, direction);
        if (!owner || seen.jobs[0]!.pid !== owner || !seen.jobs[1]!.stopped)
          throw Error('Unexpected systemd startup before dispatch');
        verifyDead('backend');
      }, () => os.start('backend'), () => {
        const after = inspect(direction);
        requireExact(after, direction);
        if (after.jobs[0]!.pid !== owner || !after.jobs[1]!.pid) throw Error('Systemd startup has no confirmed result');
      });
    },
    retireEmpty(pid: number, lifetime: string) {
      const proof = () => {
        const seen = inspect('target');
        requireExact(seen, 'target');
        if (seen.jobs[0]!.pid !== pid || !seen.jobs[1]!.stopped)
          throw Error('The candidate owner is not alone');
        verifyDead('backend');
        const group = guardianControlGroup(names.owner, pid, os.facts('owner'));
        const directory = guardianGroupIdentity(path.join('/sys/fs/cgroup', group), [pid]);
        const live = readProcessLifetime(pid);
        if (live.state !== 'alive' || live.identity !== lifetime) throw Error('The candidate owner changed');
        return { group, directory };
      };
      const before = proof();
      operation({ action: 'retire-empty', role: 'owner', direction: 'target' }, () => {
        if (!isDeepStrictEqual(before, proof())) throw Error('The unclaimed owner moved');
      }, () => os.stop('owner'), () => {
        empty(names.owner, before, os.facts('owner'));
        requireCold(inspect('target'));
      });
    },
  };
}
