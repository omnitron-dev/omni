import { createHash } from 'node:crypto';
import path from 'node:path';
import { isDeepStrictEqual as same } from 'node:util';
import { releaseCommand } from '@xec-sh/ops/release';
import { OMNITRON_HOME } from '../config/defaults.js';
import { DEPLOY_KEY, MANUAL_HOLD_MAX_MINUTES, NOTICE_KEY } from '../services/maintenance-lock.js';
import { userPairBinding, userPairProposal, type UserPairBinding, type UserPairProposal } from '../services/user-pair-binding.js';
import type { UserPairMaintenance } from '../services/user-pair-maintenance-schema.js';
import { stackExecutionKey } from '../shared/dto/stack-execution.js';
import { fleetTransitionTiming } from '../shared/fleet-transition-timing.js';
import { readStageMachineIdentity } from './legacy-stage-fence.js';

type Site = UserPairMaintenance['sites'][number];
type Docker = (...args: string[]) => Promise<string>;
interface Authority {
  readonly signal: AbortSignal;
  check(): void;
  confirm(): Promise<void>;
}
const hash = (value: string) => createHash('sha256').update(value).digest('hex');

// Only the service-account worker may open its private cold plan. The digest
// already binds the complete retained launch and its original stop approvals.
export async function checkUserMaintenanceWorkload(input: UserPairBinding) {
  const { account, request, intent, maintenance } = userPairBinding.parse(input);
  if (process.platform !== 'linux' || process.getuid?.() !== account.uid || process.geteuid?.() !== account.uid ||
      process.getgid?.() !== account.gid || process.getegid?.() !== account.gid || hash(OMNITRON_HOME) !== account.homeSha256)
    throw Error('Wrong service account for the reviewed workload');
  const { readPreparedRuntimeUpdate, readRuntimeUpdateReceipt, runtimeUpdatePlanDigest } =
    await import('../daemon/runtime-update.js');
  const directory = path.join(OMNITRON_HOME, 'runtime/local-updates');
  const current = await readRuntimeUpdateReceipt(directory);
  const source = intent.action === 'apply' && !(current?.digest === intent.coldReview && current.phase === 'accepted')
    ? await readPreparedRuntimeUpdate(directory) : current;
  if (!source || source.digest !== intent.coldReview || runtimeUpdatePlanDigest(source.plan) !== intent.coldReview)
    throw Error('No reviewed maintenance workload');
  const { instance, before, systemPair, target, stacks, infrastructure } = source.plan;
  const { sites } = maintenance;
  const scopes = sites.map(stackExecutionKey);
  if (instance !== OMNITRON_HOME || before.scope !== 'user' || before.revision !== request.revision ||
      before.owner !== request.owner || before.guardian !== request.guardian || before.backend !== request.backend ||
      target.artifact !== request.target || systemPair?.hostReview !== request.hostReview ||
      systemPair.residentReview !== intent.review || systemPair.direct || systemPair.projects || systemPair.forwardBoot ||
      !same(systemPair.userStops?.map(stop => stop.stack).sort(), scopes) ||
      !same(stacks.map(stack => stackExecutionKey(stack.runtimeScope)).sort(), scopes) ||
      stacks.some(stack => !stack.enabled || !stack.apps.length || stack.selection.kind !== 'release' ||
        stack.preservationRenewal || stackExecutionKey(stack) !== stackExecutionKey(stack.runtimeScope)))
    throw Error('Incomplete maintenance coverage of the reviewed user releases');
  // A previously reconciled release also supports the platform's reviewed
  // one-time cold admission. Its saved mode is not the new launch authority.
  const { assertReviewedBoot } = await import('../daemon/runtime-update-host.js');
  for (const stack of stacks) assertReviewedBoot(stack, stack.startReview, infrastructure.coldStackAdmissionProtocol);
  const expected = sites.flatMap(site => (['gateway', 'redis'] as const)
    .map(role => ({ name: site.prefix + '-' + role, id: site[role].id })));
  const actual = infrastructure.containers;
  if (new Set(actual.map(item => item.id)).size !== actual.length ||
      new Set(actual.map(item => item.name)).size !== actual.length ||
      expected.some(item => !actual.some(entry => same(entry, item))) ||
      actual.some(entry => entry.name.endsWith('-gateway') && !expected.some(item => same(entry, item))))
    throw Error('Unconfirmed user release gateway or Redis inventory');
}

// Never export Config.Env, the URI of a remote Docker server, or Redis
// credentials. Compare the three nonsecret routing fields inside Docker.
export const maintenanceProjection = [
  '{{.Id}} {{.Name}} {{.State.StartedAt}} {{.State.Running}} {{.State.Restarting}} {{.State.Paused}}',
  ' {{index .Config.Labels "omnitron.managed"}} {{index .Config.Labels "omnitron.service"}}',
  '{{if eq (index .Config.Labels "omnitron.service") "gateway"}}',
  '{{range .Config.Env}}{{$key := index (split . "=") 0}}',
  '{{if or (eq $key "REDIS_HOST") (eq $key "REDIS_PORT") (eq $key "REDIS_DB")}} {{.}}{{end}}{{end}}{{end}}',
].join('');

export async function assertGenerations(sites: Omit<Site, 'holdReview'>[], docker: Docker) {
  const roles = sites.flatMap(site => (['gateway', 'redis'] as const).map(role => ({ site, role })));
  const lines = (await docker('inspect', '--type', 'container', '--format', maintenanceProjection,
    ...roles.map(({ site, role }) => site[role].id))).trim().split('\n');
  if (lines.length !== roles.length) throw Error('Incomplete gateway observations');
  for (const [i, { site, role }] of roles.entries()) {
    const { id, startedAt } = site[role];
    const fields = lines[i]!.split(' ');
    const routing = role === 'redis' ? [] : ['REDIS_HOST=' + site.prefix + '-redis', 'REDIS_PORT=6379', 'REDIS_DB=' + site.db];
    if (!same(fields.slice(0, 8), [id, '/' + site.prefix + '-' + role, startedAt, 'true', 'false', 'false', 'true', role]) ||
        !same(fields.slice(8).sort(), routing.sort()) || Date.parse(startedAt) > Date.now())
      throw Error('A maintenance generation or route changed');
  }
}

export async function observeSite(site: Site, expiresAt: number, docker: Docker) {
  const redis = async (...args: string[]): Promise<unknown> => JSON.parse(await docker(
    'exec', site.redis.id, 'redis-cli', '--no-auth-warning', '--json', '-n', String(site.db), ...args));
  async function held() {
    const values = await redis('MGET', DEPLOY_KEY, NOTICE_KEY);
    if (!Array.isArray(values) || values.length !== 2 || values[1] !== null ||
        typeof values[0] !== 'string' || hash(values[0]) !== site.holdReview)
      throw Error('Foreign or missing gateway hold');
    const { reason, release, since, eta, probe } = JSON.parse(values[0]);
    if (reason !== 'deploy' || release !== 'by-hand' || typeof probe !== 'string' || !/^[a-f0-9]{48}$/.test(probe) ||
        !Number.isSafeInteger(since) || !Number.isSafeInteger(eta) || since * 1000 + 3500 > Date.now() ||
        eta * 1000 < expiresAt || eta <= since || eta - since > 60 * MANUAL_HOLD_MAX_MINUTES || (eta - since) % 60 ||
        JSON.stringify({ reason, release, since, eta, probe }) !== values[0])
      throw Error('Not a settled manual deployment hold');
  }
  await held();
  const state = JSON.parse(await docker('exec', site.gateway.id, 'wget', '-q', '-T', '2', '-O', '-', 'http://127.0.0.1/_/maintenance'));
  if (state.active !== true || state.reason !== 'deploy' || state.notice != null)
    throw Error('Gateway does not confirm the deployment hold');
  const now = Date.now();
  const remaining = await redis('PTTL', DEPLOY_KEY);
  if (typeof remaining !== 'number' || !Number.isSafeInteger(remaining) || remaining <= 0 ||
      remaining > MANUAL_HOLD_MAX_MINUTES * 60_000 || now + remaining < expiresAt)
    throw Error('Insufficient remaining deployment hold');
  await held();
}

export function maintenanceDocker(signal: AbortSignal): Docker {
  return (...args) => releaseCommand('/', '/usr/bin/docker',
    ['--host', 'unix:///run/docker.sock', ...args], {
      signal, timeoutMs: 2500, outputLimit: 16_384, envMode: 'replace',
      env: { PATH: '/usr/bin:/bin', HOME: '/nonexistent', DOCKER_CONFIG: '/nonexistent', LC_ALL: 'C' },
    });
}

async function observe(maintenance: UserPairMaintenance, signal: AbortSignal) {
  const bounded = AbortSignal.any([signal, AbortSignal.timeout(5000)]);
  const docker = maintenanceDocker(bounded);
  const { sites, expiresAt } = maintenance;
  await assertGenerations(sites, docker);
  const results = await Promise.allSettled(sites.map(site => observeSite(site, expiresAt, docker)));
  if (results.some(result => result.status === 'rejected')) throw Error('Missing deployment hold');
  await assertGenerations(sites, docker);
  bounded.throwIfAborted();
}

/** Installed machine supervisor only. Observe an existing bounded manual
 * hold, never acquire, extend or release it (especially after a lost reply).
 * The holder checks the machine lease on both sides of a phase confirmation. */
export async function withUserPairMaintenance<T>(input: UserPairBinding, operation: 'execute' | 'observe',
  work: (maintenance: Authority) => Promise<T>): Promise<T> {
  if (operation !== 'execute' && operation !== 'observe') throw Error('Invalid user pair maintenance request');
  return withWindow(input, userPairBinding.parse(input),
    operation === 'execute' ? fleetTransitionTiming.operator : fleetTransitionTiming.inspection, work);
}

// Preparing the private application plan requires a real, settled hold even
// though the review does not yet have (and cannot supply) a command grant.
export async function withUserPairPreparationMaintenance<T>(input: UserPairProposal,
  work: (maintenance: Authority) => Promise<T>): Promise<T> {
  const proposal = userPairProposal.parse(input);
  const result = await withWindow(input, proposal, fleetTransitionTiming.operator, work);
  if (proposal.maintenance.expiresAt - Date.now() < fleetTransitionTiming.operator)
    throw Error('The prepared user pair has insufficient remaining maintenance time');
  return result;
}

async function withWindow<T>(input: UserPairBinding | UserPairProposal, binding: UserPairBinding | UserPairProposal,
  minimum: number, work: (maintenance: Authority) => Promise<T>): Promise<T> {
  const { maintenance } = binding;
  const { bootId, notBefore, expiresAt } = maintenance;
  if (process.platform !== 'linux' || process.getuid?.() !== 0 || process.geteuid?.() !== 0 ||
      expiresAt - Date.now() < minimum)
    throw Error('No sufficient local user pair maintenance window');
  const stop = new AbortController();
  const { signal } = stop;
  let validUntil = Infinity;
  let timer: NodeJS.Timeout | undefined;
  let pending: Promise<void> | undefined;
  function revoke(): never {
    // Invocation errors may contain Docker output or a Redis probe.
    const error = Error('User pair maintenance is unconfirmed');
    stop.abort(error);
    throw error;
  }
  function check() {
    signal.throwIfAborted();
    if (!same(input, binding) || Date.now() < notBefore || Date.now() >= expiresAt || performance.now() >= validUntil)
      revoke();
  }
  function machine() {
    const actual = readStageMachineIdentity();
    if (actual.bootId !== bootId || actual.machineIdSha256 !== binding.machineIdSha256) revoke();
  }
  async function refresh() {
    const sampled = performance.now();
    try {
      check();
      machine();
      await observe(maintenance, signal);
      machine();
      check();
      validUntil = sampled + 10_000;
      check();
    } catch { revoke(); }
  }
  async function confirm() {
    if (timer) clearTimeout(timer);
    // A pass started before this phase must not authorize this phase.
    while (pending) await pending;
    check();
    if (timer) clearTimeout(timer);
    pending = refresh();
    try { await pending; }
    finally {
      pending = undefined;
      if (!signal.aborted) {
        timer = setTimeout(() => { void confirm().catch(() => {}); }, 3000);
        timer.unref();
      }
    }
  }
  try {
    await confirm();
    const result = await work(Object.freeze({ signal, check, confirm }));
    await confirm();
    return result;
  } finally {
    stop.abort();
    if (timer) clearTimeout(timer);
    await pending?.catch(() => {});
  }
}
