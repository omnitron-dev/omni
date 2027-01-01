import { createHash, randomBytes } from 'node:crypto';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual as same } from 'node:util';
import { ExecutionEngine } from '@xec-sh/core';
import { DEPLOY_KEY, MANUAL_HOLD_MAX_MINUTES, NOTICE_KEY, maintenanceUpdateArgs } from '../services/maintenance-lock.js';
import { recordDelivery } from '../services/fleet-delivery-inputs.js';
import { privateDirectory, readApprovalFile, readUserPairOperator, userPairInbox } from '../services/user-pair-files.js';
import { observedSite, readUserHold, userHoldInvocation, userHoldPurpose, userHoldReply, userHoldReview,
  type UserHoldInvocation, type UserHoldReply } from '../services/user-pair-hold-schema.js';
import { userPairMaintenanceSchema } from '../services/user-pair-maintenance-schema.js';
import { fleetTransitionTiming } from '../shared/fleet-transition-timing.js';
import { readStageMachineIdentity } from './legacy-stage-fence.js';
import { adminDirectory } from './system-delivery-site.js';
import { verifyOperatorRuntime } from './system-delivery-runtime.js';
import { assertGenerations, maintenanceDocker, maintenanceProjection, observeSite } from './user-pair-maintenance.js';
import { guarded, installedUserOperator, verifyUserEnrollment } from './user-pair-operator.js';

const hash = (value: string) => createHash('sha256').update(value).digest('hex');
type Docker = ReturnType<typeof maintenanceDocker>;

// redis-cli -X replaces one placeholder with stdin. Never expose the
// private probe in host or container argv, including on release.
async function change(site: UserHoldReply['baseline']['site'], operation: 'claim' | 'release', value: string,
  signal: AbortSignal, ttl = 0) {
  const tag = 'PRIVATE_HOLD_VALUE';
  const args = operation === 'claim' ? maintenanceUpdateArgs('claim', '', '', tag, ttl) :
    maintenanceUpdateArgs('release', tag);
  const engine = new ExecutionEngine({ adapters: { local: { killSignal: 'SIGKILL' } } });
  try {
    const result = await engine.execute({ cwd: '/', command: '/usr/bin/docker', adapter: 'local', shell: false,
      args: ['--host', 'unix:///run/docker.sock', 'exec', '-i', site.redis.id, 'redis-cli', '--no-auth-warning',
        '--json', '-n', String(site.db), '-X', tag, ...args],
      env: { PATH: '/usr/bin:/bin', HOME: '/nonexistent', DOCKER_CONFIG: '/nonexistent', LC_ALL: 'C' },
      envMode: 'replace', stdin: value, signal, timeout: 2500, maxBuffer: 16_384, nothrow: true });
    if (result.exitCode !== 0 || result.stdout.trim() !== '1') throw Error('Unconfirmed Redis effect');
  } finally { await engine.dispose(); }
}

async function identify(q: UserHoldInvocation, docker: Docker) {
  const { prefix, input: { origin } } = q;
  const lines = (await docker('inspect', '--type', 'container', '--format', maintenanceProjection,
    prefix + '-gateway', prefix + '-redis')).trim().split('\n');
  const generation = (line: string) => {
    const [id, , startedAt] = line.split(' ');
    return { id, startedAt };
  };
  const db = lines[0]?.split(' ').find(field => /^REDIS_DB=(0|[1-9]\d*)$/.test(field));
  if (lines.length !== 2 || !db) throw Error('Missing gateway identity');
  const site = observedSite.parse({ ...origin.runtime, prefix, db: Number(db.slice(9)),
    gateway: generation(lines[0]!), redis: generation(lines[1]!) });
  await assertGenerations([site], docker);
  const { bootId, machineIdSha256 } = readStageMachineIdentity();
  if (machineIdSha256 !== origin.machineIdSha256) throw Error('Different gateway host');
  return { bootId, site };
}

/** The two pre-dispatch records are durable and exclusive. Neither contains
 * the Redis value. Even a crash after the first byte of a write only permits
 * observation of that same hold, never another claim or an unconditional DEL. */
async function perform(q: UserHoldInvocation, check: () => void, signal: AbortSignal): Promise<UserHoldReply> {
  const docker = maintenanceDocker(signal);
  const { input: { operation, origin } } = q;
  const baseline = await identify(q, docker);
  const { site, bootId } = baseline;
  const review = userHoldReview(origin, baseline);
  if (operation !== 'review' && q.input.review !== review) throw Error('Gateway changed before dispatch');
  const redis = async (...args: string[]): Promise<unknown> => JSON.parse(await docker(
    'exec', site.redis.id, 'redis-cli', '--no-auth-warning', '--json', '-n', String(site.db), ...args));
  const open = async () => {
    const state = JSON.parse(await docker('exec', site.gateway.id, 'wget', '-q', '-T', '2', '-O', '-', 'http://127.0.0.1/_/maintenance'));
    if (state.active !== false || state.reason != null || state.notice != null ||
        await redis('EXISTS', DEPLOY_KEY, NOTICE_KEY) !== 0)
      throw Error('The gateway is not open');
  };
  const stable = async () => {
    await assertGenerations([site], docker);
    if (readStageMachineIdentity().bootId !== bootId) throw Error('Changed gateway host boot');
    check();
  };
  if (operation === 'review') {
    await open();
    await stable();
    return { baseline, review, state: 'ready' };
  }

  adminDirectory(path.dirname(userPairInbox));
  const dir = privateDirectory(userPairInbox, operation === 'hold');
  const id = 'maintenance-' + origin.requestId;
  const name = id + '.hold.json';
  const read = () => {
    const proof = readApprovalFile(path.join(dir, name));
    const saved = JSON.parse(proof.toString());
    const maintenance = userPairMaintenanceSchema.parse(saved.maintenance);
    const approved = maintenance.sites[0]!;
    if (!proof.equals(Buffer.from(JSON.stringify({ review, maintenance }))) || maintenance.bootId !== bootId ||
        maintenance.sites.length !== 1 || !same(approved, { ...site, holdReview: approved.holdReview }))
      throw Error('Different recorded gateway hold');
    return maintenance;
  };
  if (operation === 'hold') {
    await open();
    await stable();
    const since = Math.floor(Date.now() / 1000);
    const ttl = MANUAL_HOLD_MAX_MINUTES * 60;
    const value = JSON.stringify({ reason: 'deploy', release: 'by-hand', since, eta: since + ttl,
      probe: randomBytes(24).toString('hex') });
    const maintenance = userPairMaintenanceSchema.parse({ protocol: 1, bootId, notBefore: since * 1000,
      expiresAt: (since + ttl - 10) * 1000, sites: [{ ...site, holdReview: hash(value) }] });
    recordDelivery(dir, name, Buffer.from(JSON.stringify({ review, maintenance })));
    if (!same(maintenance, read())) throw Error('Missing hold dispatch record');
    check();
    await change(site, 'claim', value, signal, ttl);
    await delay(3600);
  }
  const maintenance = read();
  const approved = maintenance.sites[0]!;
  const release = id + '.release.json';
  const proof = Buffer.from(JSON.stringify({ review, holdReview: approved.holdReview }));
  const released = () => {
    try {
      if (!proof.equals(readApprovalFile(path.join(dir, release)))) throw Error('Different release approval');
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      return false;
    }
  };
  if (!released()) {
    await observeSite(approved, maintenance.expiresAt, docker);
    if (operation === 'release') {
      if (q.input.holdReview !== approved.holdReview) throw Error('Different release selection');
      const value = await redis('GET', DEPLOY_KEY);
      if (typeof value !== 'string' || hash(value) !== approved.holdReview) throw Error('Different active hold');
      await stable();
      recordDelivery(dir, release, proof);
      check();
      await change(site, 'release', value, signal);
      await delay(2500);
    }
  } else if (operation !== 'verify') throw Error('A release was already requested');
  const ended = released();
  if (ended) await open();
  await stable();
  if (!same(read(), maintenance)) throw Error('The gateway record changed');
  return { baseline, review, maintenance, state: ended ? 'released' : 'held' };
}

export async function operateUserHold(encoded: string): Promise<UserHoldReply> {
  const q = readUserHold(userHoldInvocation, encoded);
  const { origin } = q.input;
  const { dir, metadata, qualification } = installedUserOperator();
  if (origin.qualification !== qualification) throw Error('Different user operator');
  return guarded(userHoldPurpose(q), fleetTransitionTiming.inspection, async check => {
    const operator = readUserPairOperator(metadata, origin, true);
    await verifyOperatorRuntime(dir, operator);
    const current = () => {
      verifyUserEnrollment(origin);
      if (!same(operator, readUserPairOperator(metadata, origin, true))) throw Error('Different installed operator');
      check();
    };
    current();
    try {
      const result = await perform(q, current, AbortSignal.timeout(30_000));
      current();
      return userHoldReply.parse(result);
    } catch {
      // Docker failures and JSON errors can include the private Redis value.
      throw Error('User gateway maintenance is unconfirmed. Verify the original request before proceeding.');
    }
  });
}
