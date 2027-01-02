import { posix as path } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual as same } from 'node:util';
import { z } from 'zod';
import { initialHash, initialUnits, parseInitialPublication } from '../commands/systemd-pair-initial-record.js';
import { OWNER_SYSTEMD_UNIT, SYSTEMD_UNIT } from '../commands/service-units.js';

export class InitialPairError extends Error {}

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const absolute = z.string().regex(/^\/[a-zA-Z0-9._/-]+$/).refine(p => path.resolve(p) === p && p !== '/');
const siteSchema = z.object({
  rootRuntime: absolute, userRuntime: absolute, home: absolute.max(500),
  account: z.string().regex(/^[a-z_][a-z0-9_.-]{0,63}$/).refine(name => name !== 'root'),
  artifact: digest, commit: z.string().regex(/^[a-f0-9]{40}$/),
});
type Site = z.infer<typeof siteSchema>;
interface PairTransport {
  exec(argv: string[], timeoutMs?: number): Promise<string>;
  phase(step: 'installing' | 'registering' | 'starting' | 'verifying'): Promise<void>;
}

const positive = z.int().positive();
const stamp = z.string().regex(/^(0|[1-9]\d{0,19})$/);
const identity = z.tuple([stamp, stamp, stamp]);
const initial = z.object({
  actor: z.strictObject({ uid: positive, gid: positive, username: z.string(), homedir: absolute }),
  instance: identity, registry: identity,
});
const stampReview = z.object({ review: digest });
const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
const invalid = () => new InitialPairError('The first installation does not match the checked account, runtime or service pair.');
function expectReceipt(actual: unknown, expected: unknown) {
  if (!same(actual, expected)) throw invalid();
}

// Only the CLI's compact success envelope is evidence. Never forward stderr,
// parser errors, command lines or untrusted diagnostic fields to the Console.
function data(output: string): unknown {
  const envelope = z.strictObject({ ok: z.literal(true), data: z.record(z.string(), z.unknown()) }).parse(JSON.parse(output));
  if (output !== JSON.stringify(envelope) + '\n') throw invalid();
  return envelope.data;
}

const cli = (root: string) => [root + '/node', root + '/packages/0/dist/cli/omnitron.js', '--json'];
const clean = ['/usr/bin/env', '--ignore-environment', '--chdir=/', 'PATH=/usr/sbin:/usr/bin:/sbin:/bin', 'LC_ALL=C'];
const admin = [...clean, 'HOME=/root'];
const within = (file: string, dir: string) => file === dir || file.startsWith(dir + '/');

/** The caller pins both independently verified unpacked trees and holds the
 * registered machine lease. An existing instance, including our own interrupted
 * publication, never authorizes a retry of this fresh-only operation. */
export async function installInitialPair(site: Site, io: PairTransport) {
  let refusal = 'The initial Linux installation inputs are invalid.';
  try {
    const { rootRuntime, userRuntime, account, home, artifact, commit } = siteSchema.parse(site);
    const instanceHome = home + '/.omnitron', directory = instanceHome + '/runtime';
    const release = directory + '/releases/' + artifact, launcher = directory + '/bin/omnitron';
    if (within(rootRuntime, home) || within(home, rootRuntime) || within(userRuntime, rootRuntime) ||
        within(rootRuntime, userRuntime) || within(userRuntime, instanceHome) || within(instanceHome, userRuntime)) throw invalid();
    const user = [...admin, '/usr/sbin/runuser', '--user', account, '--', ...clean, 'HOME=' + home, 'OMNITRON_HOME=' + instanceHome];
    const run = async (argv: string[], ms = 180_000) => data(await io.exec(argv, ms));
    const bootstrap = (...args: string[]) => run([...user, ...cli(userRuntime), 'backend', ...args]);
    const local = (...args: string[]) => run([...user, launcher, '--json', ...args]);
    const operator = (...args: string[]) => run([...admin, ...cli(rootRuntime), 'service', ...args]);

    await io.phase('installing');
    refusal = 'Cannot claim a new private Omnitron instance. Check for a previous installation.';
    // Exclusive mkdir, never chmod or adopt an existing instance. The runtime
    // installer creates its private registry and seals the SQLite sidecars.
    await io.exec([...user, '/usr/bin/mkdir', '--mode=0700', '--', instanceHome], 15_000);
    refusal = 'The sealed backend installation is unconfirmed. Check the first runtime before continuing.';
    const installed = z.object({ id: digest, directory: absolute, selected: z.literal(false),
      build: z.object({ commit: z.string(), dirty: z.literal(false) }) }).parse(await bootstrap('install', userRuntime));
    if (installed.id !== artifact || installed.directory !== release || installed.build.commit !== commit) throw invalid();
    expectReceipt(await bootstrap('installation'), { directory, selection: null, activation: null });
    refusal = 'The first cold-start selection or its launcher is unconfirmed.';
    const { selection } = z.strictObject({ launcher: z.literal(launcher), selection: z.strictObject({
      protocol: z.literal(1), revision: z.literal(1), current: z.literal(artifact), previous: z.null(),
      bootstrap: z.literal(artifact), selectedAt: z.iso.datetime({ precision: 3 }),
    }) }).parse(await bootstrap('select', artifact));

    refusal = 'Could not verify the first slave policy and absence of both Linux service registrations.';
    const init = 'initialize-system-slave', publish = 'publish-initial-system-plan';
    const proposed = await local('service', init, '--check');
    const { actor, instance, registry } = initial.parse(proposed);
    if (actor.username !== account || actor.homedir !== home) throw invalid();
    const policy = { role: 'slave', initialized: true, initializedAt: selection.selectedAt, executionHost: { enabled: true } };
    const common = { protocol: 1, actor, instanceHome, instance, registry, selection,
      config: initialHash(JSON.stringify(policy, null, 2) + '\n'),
      launcher: initialHash("#!/bin/sh\nexport OMNITRON_HOME='" + instanceHome + "'\nexec '" + release + "/node' '" +
        release + "/packages/0/dist/cli/installed.js' \"$@\"\n") };
    const evidence = { operation: init, ...common, policy };
    const initialization = { review: initialHash(JSON.stringify(evidence)), ...evidence };
    expectReceipt(proposed, { phase: 'checked', ...initialization });
    expectReceipt(await local('service', init, initialization.review), { phase: 'initialized', ...initialization });

    await io.phase('registering');
    refusal = 'The private supervision plan could not be confirmed. Keep the original installation for inspection.';
    await io.exec([...user, launcher, 'service', 'install', '--scope', 'system', '--prepare'], 180_000);
    const checked = await local('service', publish, '--check');
    const { record, ownerUnit, backendUnit } = z.object({ record: digest, ownerUnit: digest, backendUnit: digest }).parse(checked);
    const plan = { operation: 'initial-system-plan', ...common, record, ownerUnit, backendUnit };
    const supervision = { review: initialHash(JSON.stringify(plan)), ...plan };
    expectReceipt(checked, { phase: 'checked', ...supervision });
    const published = await local('service', publish, supervision.review);
    expectReceipt(published, { phase: 'published', ...supervision });
    const encoded = encode(published);
    initialUnits(parseInitialPublication(encoded));

    refusal = 'Initial systemd registration is unconfirmed. Observe the original review before any further action.';
    const registration = (action: string, ...values: string[]) =>
      operator('system-pair-initial', action, '--publication', encoded, ...values);
    const reviewed = await registration('review');
    const { review } = stampReview.parse(reviewed);
    const { uid, gid } = actor;
    const receipt = { review, publication: supervision.review, account, uid, gid, home: instanceHome,
      runtime: artifact, record, ownerUnit, backendUnit };
    expectReceipt(reviewed, { phase: 'reviewed', ...receipt, present: [] });
    const complete = { phase: 'installed', ...receipt, present: ['owner', 'backend'] };
    // Only a transport loss may be reconciled here, never a refusal or a
    // contradictory response. Observation cannot install a missing unit.
    const output = await io.exec([...admin, ...cli(rootRuntime), 'service', 'system-pair-initial', 'install',
      '--publication', encoded, '--review', review], 180_000).catch((error: unknown) => {
      // readFromNodeRaw uses -1 for a lost exit status and -2 for
      // an unrecoverable data frame. Neither is a native CLI verdict.
      if (error && typeof error === 'object' && 'exitCode' in error && error.exitCode !== -1 && error.exitCode !== -2) throw error;
      return null;
    });
    if (output !== null) expectReceipt(data(output), complete);
    expectReceipt(await registration('observe', '--review', review), complete);

    await io.phase('starting');
    refusal = 'The first native start is unconfirmed. Inspect the original service pair without repeating installation.';
    const request = ['--account', account, '--instance', instanceHome, '--state', instanceHome,
      '--from-owner', artifact, '--from-guardian', artifact, '--to-owner', artifact, '--to-guardian', artifact, '--record', record];
    const startReview = await operator('system-pair', 'review', ...request);
    const token = stampReview.parse(startReview).review;
    const pair = { owner: artifact, backend: artifact };
    const binding = { review: token, account, uid, gid, home: instanceHome, state: instanceHome, from: pair, to: pair, record,
      units: [{ role: 'owner', before: ownerUnit, after: ownerUnit, mounts: [] },
        { role: 'backend', before: backendUnit, after: backendUnit, mounts: [] }] };
    const native = (owner: number | null, guardian: number | null) =>
      [{ unit: OWNER_SYSTEMD_UNIT, mainPid: owner }, { unit: SYSTEMD_UNIT, mainPid: guardian }];
    expectReceipt(startReview, { ...binding, native: native(null, null) });
    const started = await operator('system-pair', 'start', ...request, '--review', token);
    const main = z.object({ mainPid: positive });
    const [owner, guardian] = z.object({ native: z.tuple([main, main]) }).parse(started).native;
    const ownerPid = owner.mainPid, guardianPid = guardian.mainPid;
    if (ownerPid === guardianPid) throw invalid();
    expectReceipt(started, { ...binding, native: native(ownerPid, guardianPid) });

    await io.phase('verifying');
    refusal = 'The first owner, guardian and empty backend have not confirmed readiness.';
    const deadline = performance.now() + 120_000;
    const sample = async (...args: string[]) => {
      const remaining = Math.floor(deadline - performance.now());
      if (remaining <= 0) throw new InitialPairError('Timed out waiting for the first backend and health checks.');
      return run([...user, launcher, '--json', ...args], Math.min(remaining, 30_000));
    };
    const observation = await readyBackend(() => sample('backend', 'status'), ownerPid, guardianPid, commit);
    const status = async () => {
      const reply = await sample('status');
      expectReceipt(readBackend(reply, ownerPid, guardianPid, commit), { ready: true, observation });
      const role = z.object({ pid: positive, commit: z.literal(commit), dirty: z.literal(false), version: z.literal(observation.version) });
      z.object({ via: z.literal('unix'), target: z.literal('local'), nodeId: z.literal('local'),
        cli: role.extend({ origin: z.literal('build') }), version: z.literal(observation.version),
        roles: z.object({ owner: role.extend({ pid: z.literal(ownerPid) }), guardian: role.extend({ pid: z.literal(guardianPid) }),
          backend: role.extend({ pid: z.literal(observation.backendPid) }) }),
        apps: z.tuple([]), appsTotal: z.literal(0), appsOnline: z.literal(0), errors: z.tuple([]),
      }).parse(reply);
    };
    for (;;) {
      await status();
      const health = await probe(() => sample('health'));
      if (health !== undefined) {
        z.object({ overall: z.literal('healthy'), apps: z.strictObject({}), daemon: z.object({ status: z.literal('healthy'),
          indicators: z.array(z.object({ name: z.string().min(1), status: z.literal('pass') })).min(1) }),
        }).parse(health);
        break;
      }
      await delay(2000);
    }
    expectReceipt(await sample('backend', 'installation'), { directory, selection, activation: null });
    await status();
    if (performance.now() > deadline) throw new InitialPairError('The first backend readiness checks exceeded their time limit.');
    return { ownerPid, guardianPid, backendPid: observation.backendPid };
  } catch (error) {
    if (error instanceof InitialPairError) throw error;
    throw new InitialPairError(refusal);
  }
}

function readBackend(reply: unknown, ownerPid: number, guardianPid: number, commit: string) {
  const build = z.object({ commit: z.literal(commit), dirty: z.literal(false) });
  const { pid, execution } = z.object({
    pid: positive, build, inventoryError: z.never().optional(),
    execution: z.object({ mode: z.literal('resident'), phase: z.literal('active'), handoffSupported: z.literal(true),
      ownerBuild: build, ownerVersion: z.string().min(1),
      epoch: positive, observedAgeMs: z.number().min(0).max(5000), owner: z.object({ pid: z.literal(ownerPid), id: z.uuid() }),
      connection: z.object({ status: z.literal('connected') }), recovery: z.object({ status: z.enum(['pending', 'ready']) }),
      supervision: z.object({ type: z.literal('independent'), guardianPid: z.literal(guardianPid),
        guardianBuild: build.optional(), guardianVersion: z.string().min(1).optional(),
        ownerUnit: z.literal(OWNER_SYSTEMD_UNIT), backendUnit: z.literal(SYSTEMD_UNIT) }) }),
  }).parse(reply);
  const { guardianBuild, guardianVersion } = execution.supervision;
  if (pid === ownerPid || pid === guardianPid || (!guardianBuild !== !guardianVersion) ||
      (guardianVersion && guardianVersion !== execution.ownerVersion)) throw invalid();
  const observation = { backendPid: pid, epoch: execution.epoch, ownerId: execution.owner.id, version: execution.ownerVersion };
  return { ready: execution.recovery.status === 'ready' && !!guardianBuild, observation };
}

// Only the two read-only probes signal "not ready" with status 1. Never
// turn transport, authority, lease or malformed evidence errors into retries.
async function probe(read: () => Promise<unknown>) {
  try { return await read(); }
  catch (error) {
    if (!error || typeof error !== 'object' || !('exitCode' in error) || error.exitCode !== 1) throw error;
    return undefined;
  }
}

// ExecutionLauncher publishes the supervisor's build asynchronously and
// retries a failed private observation after 30 s. Pin the first generation
// even while that report or the recovery certificate is still pending.
async function readyBackend(read: () => Promise<unknown>, owner: number, guardian: number, commit: string) {
  let first: ReturnType<typeof readBackend>['observation'] | undefined;
  for (;;) {
    const reply = await probe(read);
    if (reply !== undefined) {
      const { ready, observation } = readBackend(reply, owner, guardian, commit);
      first ??= observation;
      expectReceipt(observation, first);
      if (ready) return observation;
    }
    await delay(1000);
  }
}
