/**
 * The deployer's maintenance lock on a stack's gateway.
 *
 * A deployment stops and starts every app, swaps the frontend and runs the
 * migrations — and it did all of that under whoever was using the platform.
 * Nothing told them: a request that landed mid-restart failed as an outage
 * would, a form sent into it was lost, and a tester's report described the
 * deployment rather than the product. The gateway is the one component that
 * stays up through all of it, so it holds the platform (sample
 * `infra/nginx/lua/maintenance_check.lua`) while a key it reads exists:
 *
 *   omnitron:maintenance:notice  the warning, `noticeSeconds` ahead: open
 *                                pages say «an update in N s»
 *   omnitron:maintenance:deploy  the lock: every page, call and socket gets
 *                                503 «being updated», administrators included
 *
 * It must never outlive the deployment by more than minutes. So the key is
 * written with an expiry and RENEWED while this process lives: a deployer that
 * dies — a laptop closed, a crash — stops renewing, and the gateway lets the
 * platform go within `ttlSeconds`. Past `capSeconds` it is lifted even while
 * the deployment runs: a stuck deployment is not a reason to keep everyone
 * out for hours.
 *
 * Before lifting, the platform is asked THROUGH the gateway — the path a
 * person's request takes — with a probe token only the lock's own key holds,
 * rotated on every renewal; the gateway lets that token past only from its own
 * loopback, only for GET `/` and `/api/<service>/health`. A platform that does
 * not answer there keeps the lock, which then expires by itself.
 *
 * Everything runs on the node by `docker exec` over the deployer's SSH: the
 * stack's Redis and gateway containers, named `<prefix>-redis` and
 * `<prefix>-gateway`. A node without them — a first deployment — has nobody
 * to hold, and the deployment goes on without the lock.
 */

import crypto from 'node:crypto';

import type { ILogger } from '@omnitron-dev/titan/module/logger';

import { shellEscape } from '../shared/shell-escape.js';
import { withTimeout } from '@omnitron-dev/titan/utils';

export const DEPLOY_KEY = 'omnitron:maintenance:deploy';
export const NOTICE_KEY = 'omnitron:maintenance:notice';

// Both host upgrades and application deployments verify the public page and
// Titan listener. Application readiness is checked separately by the rollout.
const LISTENER_PATH = '/api/main/health';
export const MAINTENANCE_PROBE_PATHS = ['/', LISTENER_PATH] as const;

export interface MaintenanceTiming {
  /** The warning before the lock. 0 holds at once. */
  noticeSeconds: number;
  /** What the deployment is expected to take, for Retry-After and the page. */
  etaSeconds: number;
  /** The key's expiry: how long the lock outlives a dead deployer. */
  ttlSeconds: number;
  /** How often a live deployer renews it (and rotates the probe token). */
  renewSeconds: number;
  /** Never held longer than this, deployment or not. */
  capSeconds: number;
  /** How long to wait for the gateway to see a change (it caches 2 s). */
  seenWithinMs: number;
  /** How long a platform that does not answer through the gateway is asked again. */
  probeWithinMs: number;
}

export const DEFAULT_MAINTENANCE_TIMING: MaintenanceTiming = {
  noticeSeconds: 60,
  etaSeconds: 180,
  ttlSeconds: 600,
  renewSeconds: 60,
  capSeconds: 1800,
  seenWithinMs: 8_000,
  probeWithinMs: 60_000,
};

/** Runs a script on the node; resolves stdout, rejects on a non-zero exit. */
export type NodeRunner = (script: string) => Promise<string>;

export interface MaintenanceSite {
  run: NodeRunner;
  /** Stack deployment holds its node lease outside the deployer's own context. */
  guardedWrite?: NodeRunner;
  /** The stack's container prefix on the node, e.g. `sample-test`. */
  prefix: string;
  /** The gateway's Redis database (`gateway-redis-db.ts`). */
  db: number;
  /** What is being deployed, for the key and the log. */
  release: string;
}

export type LiftOutcome = 'deployed' | 'failed' | 'capped';

const sleepFor = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const token = () => crypto.randomBytes(24).toString('hex');
const epoch = (ms: number) => Math.floor(ms / 1000);

/**
 * redis-cli in the stack's Redis container, in the gateway's database. A
 * password, when the container has one, is read INSIDE the container — never
 * put on a command line that `ps` on the node, or a log here, would show.
 */
export function redisCommand(site: Pick<MaintenanceSite, 'prefix' | 'db'>, args: readonly string[]): string {
  const inner =
    '[ -n "${REDIS_PASSWORD:-}" ] && export REDISCLI_AUTH="$REDIS_PASSWORD"; ' +
    `exec redis-cli --no-auth-warning -n ${site.db} ${args.map(shellEscape).join(' ')}`;
  return `docker exec ${shellEscape(`${site.prefix}-redis`)} sh -c ${shellEscape(inner)}`;
}

/**
 * A GET through the gateway, from inside its own container — the gateway's
 * loopback, which is not the onion's socket, so a probe token is honoured;
 * busybox wget exits non-zero on anything but 2xx.
 */
export function gatewayCommand(site: Pick<MaintenanceSite, 'prefix'>, path: string, probe?: string, id?: string): string {
  const header = probe ? ` --header ${shellEscape(`X-Maintenance-Probe: ${probe}`)}` : '';
  return `docker exec ${shellEscape(id ?? `${site.prefix}-gateway`)} wget -q -T 10 -O -${header} ${shellEscape(`http://127.0.0.1${path}`)}`;
}

// The serialized value includes a unique notice nonce or the current random
// probe. Compare the entire pair in Redis so delayed commands cannot renew an
// expired lock, delete a successor, or promote somebody else's notice.
const UPDATE = `
local deploy = redis.call('GET', KEYS[1])
local notice = redis.call('GET', KEYS[2])
if ARGV[1] == 'release' and not deploy and not notice then return 0 end
local function matches(i, value)
  if not value then return ARGV[1+i] == '' end
  return value ~= '' and value == ARGV[1+i] and redis.call('PTTL', KEYS[i]) > 0
end
if not matches(1, deploy) or not matches(2, notice) then return -1 end
if ARGV[1] == 'release' then return redis.call('DEL', KEYS[1], KEYS[2]) end
if ARGV[1] == 'check' then return 1 end
local target = ARGV[1] == 'announce' and KEYS[2] or KEYS[1]
redis.call('SET', target, ARGV[4], 'EX', ARGV[5])
if notice then redis.call('DEL', KEYS[2]) end
return 1`;

export function maintenanceUpdateArgs(action: 'announce' | 'claim' | 'renew' | 'release' | 'check',
  deploy = '', notice = '', value = '', ttl = 0) {
  return ['EVAL', UPDATE, '2', DEPLOY_KEY, NOTICE_KEY, action, deploy, notice, value, String(ttl)];
}

async function update(site: MaintenanceSite, action: 'announce' | 'claim' | 'renew' | 'release' | 'check',
  deploy = '', notice = '', value = '', ttl = 0): Promise<void> {
  const command = redisCommand(site, maintenanceUpdateArgs(action, deploy, notice, value, ttl));
  const reply = (await (site.guardedWrite ?? site.run)(command)).trim();
  if (reply !== '1' && !(action === 'release' && reply === '0'))
    throw Error('Maintenance ownership or Redis acknowledgement was not confirmed');
}

async function generation(site: MaintenanceSite): Promise<string> {
  const state = (await site.run(`docker inspect -f '{{.Id}} {{.State.StartedAt}} {{.State.Running}}' ${shellEscape(site.prefix + '-gateway')}`)).trim();
  const match = /^[a-f0-9]{64} (\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z) true$/.exec(state);
  if (!match || !(Date.parse(match[1]!) > 0)) throw Error('Cannot confirm the running gateway generation');
  return state;
}

export type MaintenanceRelease = { heldMs: number; failed: string[] } & (
  | { lifted: true }
  | { lifted: false; reason: 'probe-failed' | 'release-unconfirmed' }
);

export function maintenanceFailure(result: Extract<MaintenanceRelease, { lifted: false }>): string {
  return result.reason === 'probe-failed'
    ? `the platform did not answer through the gateway (${result.failed.join(', ')}) — ` +
      'it stays in maintenance until the lock expires, or `omnitron stack maintenance … off`'
    : 'maintenance release is unconfirmed — check the gateway before continuing';
}

export class MaintenanceReleaseError extends Error {
  constructor(failures: readonly string[]) {
    super(failures.join('; '));
    this.name = 'MaintenanceReleaseError';
  }
}

export class MaintenanceLock {
  private probeToken = token();
  private timer: NodeJS.Timeout | null = null;
  private renewal: Promise<void> | null = null;
  private lifting: Promise<{ confirmed: string | undefined; heldMs: number }> | null = null;
  private readonly heldSince: number;

  private constructor(
    private readonly site: MaintenanceSite,
    private readonly timing: MaintenanceTiming,
    private readonly logger: ILogger,
    private readonly sleep: (ms: number) => Promise<void>,
    now: number,
  ) {
    this.heldSince = now;
  }

  /** A first deployment can lack a gateway. An unconfirmed claim is never
   * permission to continue under a running gateway. */
  static async open(
    site: MaintenanceSite,
    logger: ILogger,
    timing: MaintenanceTiming = DEFAULT_MAINTENANCE_TIMING,
    sleep: (ms: number) => Promise<void> = sleepFor,
  ): Promise<MaintenanceLock | null> {
    const running = await site.run(
      `docker ps --format '{{.Names}}' --filter ${shellEscape('name=' + site.prefix + '-')}`,
    );
    const names = new Set(running.trim().split(/\r?\n/));
    if (!names.has(site.prefix + '-gateway')) return null;
    if (!names.has(site.prefix + '-redis')) throw Error('Running gateway has no available maintenance store');

    let notice = '';
    if (timing.noticeSeconds > 0) {
      notice = JSON.stringify({ startsAt: epoch(Date.now()) + timing.noticeSeconds, release: site.release, owner: token() });
      await update(site, 'announce', '', '', notice, timing.noticeSeconds + 120);
      logger.info({ release: site.release, inSeconds: timing.noticeSeconds }, 'Maintenance announced to the platform');
      await sleep(timing.noticeSeconds * 1000);
    }
    const lock = new MaintenanceLock(site, timing, logger, sleep, Date.now());
    await update(site, 'claim', '', notice, lock.value(), timing.ttlSeconds);
    if (!(await lock.seen(true))) {
      await lock.lift('failed');
      throw Error('The gateway does not see the maintenance lock');
    }
    // The gateway reports "deploy" for manual holds as well. Check the exact
    // owner again after waiting for the gateway cache, before entering rollout.
    await update(site, 'check', lock.value());
    logger.info({ release: site.release, db: site.db }, 'Maintenance: the platform is held');
    lock.timer = setInterval(() => void lock.renew(), timing.renewSeconds * 1000);
    lock.timer.unref?.();
    return lock;
  }

  private value(probe = this.probeToken): string {
    return JSON.stringify({
      reason: 'deploy',
      release: this.site.release,
      since: epoch(this.heldSince),
      eta: epoch(this.heldSince) + this.timing.etaSeconds,
      probe,
    });
  }

  /**
   * Keep holding while the deployment lives — with a new probe token — up to
   * the cap. For up to 2 s after a renewal the gateway still holds the old
   * key in its cache, so a probe then carries a token it has not read yet and
   * is refused; `liftWhenAnswering` asks again, which is why it asks in a loop.
   */
  async renew(): Promise<void> {
    if (!this.timer) return;
    if (Date.now() - this.heldSince >= this.timing.capSeconds * 1000) {
      this.logger.error(
        { heldSeconds: Math.round((Date.now() - this.heldSince) / 1000) },
        'Maintenance held past its cap — lifting it while the deployment runs',
      );
      await this.lift('capped');
      return;
    }
    if (!this.renewal) {
      const next = token();
      this.renewal = update(this.site, 'renew', this.value(), '', this.value(next), this.timing.ttlSeconds)
        .then(() => { this.probeToken = next; })
        .catch(() => {
          this.stopRenewing();
          this.logger.warn({}, 'Could not confirm maintenance renewal; the prior key will expire');
        })
        .finally(() => { this.renewal = null; });
    }
    await this.renewal;
  }

  /** Does the gateway say what we expect? Polled, since it caches for 2 s. */
  private async seen(active: boolean, id?: string): Promise<boolean> {
    const deadline = Date.now() + this.timing.seenWithinMs;
    for (;;) {
      try {
        const state = JSON.parse(await this.site.run(gatewayCommand(this.site, '/_/maintenance', undefined, id))) as {
          active?: boolean;
          reason?: string;
          notice?: unknown;
        };
        if (state.active === active && (active ? state.reason === 'deploy' : state.reason == null && state.notice == null)) return true;
      } catch {
        // A gateway mid-recreation answers nothing for a moment.
      }
      if (Date.now() >= deadline) return false;
      await this.sleep(500);
    }
  }

  /** The pre-activation check also spans exactly one gateway generation. */
  async probe(paths: readonly string[]): Promise<string[]> {
    const gateway = await generation(this.site);
    const probe = this.probeToken;
    const failed = await this.probePass(paths, gateway.slice(0, 64), probe);
    if (gateway !== await generation(this.site) || this.renewal || probe !== this.probeToken) return [...paths];
    return failed;
  }

  private async probePass(paths: readonly string[], id: string, probe: string): Promise<string[]> {
    if (!paths.length) throw Error('At least one maintenance route is required');
    const failed: string[] = [];
    for (const path of paths) {
      if (probe !== this.probeToken) return [...paths];
      try {
        const body = await this.site.run(gatewayCommand(this.site, path, probe, id));
        // A successful SPA fallback is not the response from Titan /health.
        if (path === LISTENER_PATH && JSON.parse(body)?.status !== 'online') failed.push(path);
      } catch {
        failed.push(path);
      }
    }
    return failed;
  }

  /**
   * Lift when the platform answers through the gateway. A platform that does
   * not, within `probeWithinMs`, KEEPS the lock — it stops being renewed and
   * expires by itself within `ttlSeconds`, and the caller is told why.
   * A false result with no failed paths means release itself is unconfirmed.
   */
  async liftWhenAnswering(paths: readonly string[]): Promise<MaintenanceRelease> {
    const gateway = await generation(this.site).catch(() => null);
    if (!gateway) {
      this.stopRenewing();
      return { lifted: false, reason: 'release-unconfirmed', heldMs: Date.now() - this.heldSince, failed: [] };
    }
    const id = gateway.slice(0, 64);
    const deadline = Date.now() + this.timing.probeWithinMs;
    let failed: string[];
    for (;;) {
      const probe = this.probeToken;
      failed = await this.probePass(paths, id, probe);
      // A renewal can arrive even after the last HTTP response. Confirm the
      // same token across the whole pass before stopping further renewals.
      if (!failed.length && this.renewal) {
        try { await withTimeout(this.renewal, this.timing.seenWithinMs); }
        catch {
          this.stopRenewing();
          return { lifted: false, reason: 'release-unconfirmed', heldMs: Date.now() - this.heldSince, failed };
        }
      }
      if (probe !== this.probeToken) failed = [...paths];
      if (!failed.length || Date.now() >= deadline) break;
      await this.sleep(3_000);
    }
    if (failed.length === 0) {
      const { confirmed, heldMs } = await this.finish('deployed', gateway);
      return confirmed === gateway ? { lifted: true, heldMs, failed }
        : { lifted: false, reason: 'release-unconfirmed', heldMs, failed };
    }
    this.stopRenewing();
    this.logger.error(
      { failed, expiresWithinSeconds: this.timing.ttlSeconds },
      'The platform does not answer through the gateway — the maintenance lock stays and expires by itself',
    );
    return { lifted: false, reason: 'probe-failed', heldMs: Date.now() - this.heldSince, failed };
  }

  private stopRenewing(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Let the platform go. Idempotent; a failed DEL is left to the expiry. */
  async lift(outcome: LiftOutcome): Promise<number> {
    return (await this.finish(outcome)).heldMs;
  }

  private finish(outcome: LiftOutcome, gateway?: string) {
    this.stopRenewing();
    return (this.lifting ??= this.release(outcome, gateway));
  }

  private async release(outcome: LiftOutcome, gateway?: string) {
    const heldMs = Date.now() - this.heldSince;
    try {
      // A stuck transport cannot hold the rollout forever. Its SET may
      // still reach Redis, so leave expiry in charge and never report success.
      if (this.renewal) await withTimeout(this.renewal, this.timing.seenWithinMs);
      if (gateway && gateway !== await generation(this.site)) throw Error('Gateway changed during probing');
      await update(this.site, 'release', this.value());
      if (!(await this.seen(false, gateway?.slice(0, 64)))) throw Error('Gateway did not confirm release');
      if (gateway) {
        await update(this.site, 'check');
        if (gateway !== await generation(this.site)) throw Error('Gateway changed during release');
      }
    } catch {
      this.logger.error({ outcome }, 'Could not confirm removal of the maintenance lock — renewal stopped');
      return { confirmed: undefined, heldMs };
    }
    this.logger.info(
      { outcome, heldSeconds: Math.round(heldMs / 1000), seenByGateway: true },
      'Maintenance lifted',
    );
    return { confirmed: gateway, heldMs };
  }
}

/** What the gateway says at `/_/maintenance` — the state its readers see. */
export interface MaintenanceState {
  active: boolean;
  reason: string | null;
  message: string | null;
  endsAt: number | null;
  retryAfter: number | null;
  notice: { startsAt: number; startsIn: number; reason: string; message: string | null } | null;
}

/** Ask the gateway itself: the lock as it is enforced, not as it was written. */
export async function readMaintenanceState(site: {
  prefix: string;
  read: (command: string) => Promise<{ code: number; stdout: string }>;
}): Promise<MaintenanceState> {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(site.prefix)) throw Error('Invalid gateway container prefix');
  // readFromNode preserves command exits and rejects transport failures.
  // Never include the SSH diagnostics or gateway response in an error.
  const result = await site.read(gatewayCommand(site, '/_/maintenance')).catch(() => {
    throw Error('Gateway maintenance transport failed');
  });
  if (result.code === -2) throw Error('Invalid gateway maintenance data channel');
  if (!Number.isInteger(result.code) || result.code < 0) throw Error('Gateway maintenance transport failed');
  if (result.code !== 0) throw Error(`Gateway maintenance command failed (exit ${result.code})`);
  let raw: Partial<MaintenanceState>;
  try { raw = JSON.parse(result.stdout); }
  catch { throw Error('Invalid gateway maintenance response'); }
  if (typeof raw?.active !== 'boolean' || (!raw.active && raw.reason != null) ||
      (raw.notice != null && (typeof raw.notice !== 'object' || Array.isArray(raw.notice))))
    throw Error('Invalid gateway maintenance response');
  return {
    active: raw.active,
    reason: typeof raw.reason === 'string' ? raw.reason : null,
    message: typeof raw.message === 'string' ? raw.message : null,
    endsAt: typeof raw.endsAt === 'number' ? raw.endsAt : null,
    retryAfter: typeof raw.retryAfter === 'number' ? raw.retryAfter : null,
    notice: raw.notice && typeof raw.notice === 'object' ? (raw.notice as MaintenanceState['notice']) : null,
  };
}

/** The longest an operator can hold the platform by hand in one go. */
export const MANUAL_HOLD_MAX_MINUTES = 60;

/**
 * Hold by hand for `minutes`: the deployer's lock, written once with its
 * expiry — no renewal and no process to die, so it ends by itself. Bounded,
 * because «on» typed and forgotten must not keep everyone out for a day.
 */
export async function holdByHand(site: MaintenanceSite, minutes: number): Promise<string> {
  if (!Number.isInteger(minutes) || minutes < 1 || minutes > MANUAL_HOLD_MAX_MINUTES) {
    throw new Error(`Hold for 1–${MANUAL_HOLD_MAX_MINUTES} minutes, not ${String(minutes)}`);
  }
  const now = epoch(Date.now());
  const value = JSON.stringify({ reason: 'deploy', release: site.release, since: now, eta: now + minutes * 60, probe: token() });
  await site.run(redisCommand(site, ['SET', DEPLOY_KEY, value, 'EX', String(minutes * 60)]));
  await site.run(redisCommand(site, ['DEL', NOTICE_KEY]));
  // The operator can pin this exact random hold without disclosing its probe.
  return crypto.createHash('sha256').update(value).digest('hex');
}

/**
 * Let go by hand — a lock a deployment left as much as one set by hand. Only
 * omnitron's keys: the administrators' mode is main's, switched in /admin.
 */
export async function releaseByHand(site: Pick<MaintenanceSite, 'run' | 'prefix' | 'db'>): Promise<void> {
  await site.run(redisCommand(site, ['DEL', DEPLOY_KEY, NOTICE_KEY]));
}

/**
 * Where the RUNNING gateway reads its lock: the stack's `<prefix>-gateway`
 * container and the REDIS_DB it was given — asked of the container, so a lock
 * written by hand or around a fleet upgrade goes where this gateway looks, not
 * where a rule says it should. Project state and REDIS_DB together inside
 * Docker. A failed inspection proves neither absence nor a stopped gateway.
 * Do not forward transport errors or other environment entries.
 */
export async function runningGatewaySite(run: NodeRunner, prefix: string, release: string): Promise<MaintenanceSite> {
  const format = '{{.State.Status}}{{range .Config.Env}}{{if eq (index (split . "=") 0) "REDIS_DB"}} {{json .}}{{end}}{{end}}';
  let line: string;
  try {
    line = (await run(`docker inspect --type container --format ${shellEscape(format)} -- ${shellEscape(prefix + '-gateway')}`)).trim();
  } catch {
    throw Error('Gateway inspection failed');
  }
  const unavailable = /^(created|restarting|paused|removing|exited|dead)(?: |$)/.exec(line);
  if (unavailable) throw Error(`Gateway container state is ${unavailable[1]}`);
  const db = Number(/^running "REDIS_DB=(0|[1-9]\d*)"$/.exec(line)?.[1] ?? NaN);
  if (!Number.isSafeInteger(db)) throw Error('Could not confirm the running gateway maintenance database');
  return { run, prefix, db, release };
}

/** Every stack gateway on a node (omnitron labels them), each where it reads. */
export async function runningGatewaySites(run: NodeRunner, release: string): Promise<MaintenanceSite[]> {
  const names = await run(
    `docker ps --filter label=omnitron.service=gateway --format '{{.Names}}'`,
  );
  const sites: MaintenanceSite[] = [];
  for (const name of names.split('\n').map((n) => n.trim())) {
    if (!name) continue;
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*-gateway$/.test(name)) throw Error('Unrecognized running gateway name');
    sites.push(await runningGatewaySite(run, name.slice(0, -'-gateway'.length), release));
  }
  return sites;
}
