import fs from 'node:fs';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { pairFailureSite } from '../shared/system-pair-diagnostic.js';
import { readOwnedServiceBytes } from './service-record.js';
import { parsePairPlan } from './systemd-pair-plan.js';
import { systemPairUnit, systemPairHost, lockSystemPair, SystemPairBusy, verifyPriorPreparation, type SystemPairRequest } from './systemd-pair.js';
import { completedReplacement, directPreparation, directTerminal, pairStore, recordPairRefusal, requireFreshDirectPreparation, requireUnusedDirectPreparation, transitionSession } from './systemd-pair-session.js';
import { pairFrames, type NativeRequest, type PairTask } from './systemd-pair-worker.js';
import { pairDriver, type NativePairSite } from './systemd-pair-driver.js';
import { readRetention, retentionPurpose } from '../shared/runtime-retention.js';
import { fleetTransitionTiming } from '../shared/fleet-transition-timing.js';
import { requireUnusedRuntime } from './controller-runtime-users.js';

interface TransitionOptions {
  account: string;
  instance: string;
  state: string;
  revision: string;
  plan: string;
  hostReview: string;
  review?: string;
  recoveryReview?: string;
  retention?: string;
}

const plain = (value: string) => typeof value === 'string' && /^\/[a-zA-Z0-9._/-]+$/.test(value) && path.resolve(value) === value;

export function trustedTool(file: string) {
  if (!plain(file) || fs.realpathSync(file) !== file) throw Error('Use an independently installed native operator');
  for (let item = file; item !== '/'; item = path.dirname(item)) {
    const stat = fs.lstatSync(item);
    if (stat.uid !== 0 || stat.mode & 0o022 || !(item === file ? stat.isFile() : stat.isDirectory()))
      throw Error('The system pair operator must be installed under an administrator-owned path');
  }
  return file;
}

/** Project the dedicated service view without inheriting the operator environment or granting systemctl authority. */
export function workerProperties(site: NativePairSite, request: Pick<PairTask['request'], 'owner' | 'guardian' | 'target'>, group: string,
  readUnit = systemPairHost.unit) {
  if (!plain(site.home) || !plain(site.state)) throw Error('Expected absolute service paths');
  const { owner, guardian, target } = request;
  const pair: SystemPairRequest = { ...site, from: { owner, backend: guardian },
    to: { owner: target, backend: target }, record: '' };
  const a = systemPairUnit(readUnit('owner'), 'owner', pair, group);
  const b = systemPairUnit(readUnit('backend'), 'backend', pair, group);
  if (!a.home || !plain(a.home) || a.home !== b.home || !isDeepStrictEqual(a.mounts, b.mounts))
    throw Error('System services must share their validated account and application mount view');
  return ['--property=NoNewPrivileges=yes', '--property=UMask=0077', '--property=RuntimeMaxSec=2h',
    '--setenv=OMNITRON_HOME=' + site.home, '--setenv=HOME=' + a.home,
    ...(site.home === site.state ? [] : ['--property=TemporaryFileSystem=' + path.dirname(site.home) + ':mode=0755',
      '--property=BindPaths=' + site.state + ':' + site.home]),
    ...a.mounts.map(mount => '--property=BindReadOnlyPaths=' + mount.source + ':' + mount.destination)];
}

async function supervise(task: PairTask, properties: string[], session: ReturnType<typeof transitionSession>) {
  const node = trustedTool(process.execPath);
  const cli = trustedTool(fileURLToPath(new URL('../cli/omnitron.js', import.meta.url)));
  const child = spawn('/usr/bin/systemd-run', ['--system', '--no-ask-password', '--quiet', '--pipe', '--wait', '--collect',
    '--uid=' + task.uid, '--gid=' + task.gid, ...properties, '--', node, cli, 'service', 'system-transition-worker'],
  { env: { LANG: 'C', LC_ALL: 'C', PATH: '/usr/sbin:/usr/bin:/sbin:/bin' }, stdio: ['pipe', 'pipe', 'pipe'] });
  let diagnostic = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk: string) => {
    if (diagnostic.length < 8192) diagnostic += chunk.slice(0, 8192 - diagnostic.length);
  });
  child.stderr.on('error', () => { diagnostic = ''; });
  const closed = new Promise<number | null>(resolve => {
    child.once('error', () => resolve(null));
    child.once('close', code => resolve(code));
  });
  let failure: string | undefined;
  child.stdin.on('error', () => { failure ??= 'stdin'; });
  try {
    child.stdin.write(JSON.stringify(task) + '\n');
    let expected = 1;
    for await (const frame of pairFrames(child.stdout)) {
      const { sequence, request } = frame as { sequence: number; request: NativeRequest };
      if (sequence !== expected++) throw Error('Invalid system pair request order');
      try {
        const result = await session.handle(request);
        child.stdin.write(JSON.stringify({ sequence, result }) + '\n');
      } catch (error) {
        // The instance coordinator must still be able to recover its exact partial publication.
        failure ??= pairFailureSite(request?.method, error instanceof Error ? error.stack ?? '' : '');
        child.stdin.write(JSON.stringify({ sequence, failed: true }) + '\n');
      }
      if (request.method === 'result') child.stdin.end();
    }
  } finally {
    child.stdin.destroy();
    // Retain the system operator lock across a broken protocol until the instance helper has exited.
    await closed;
  }
  const code = await closed;
  const result = session.result();
  if (code !== 0 || !result || (failure && result.phase !== 'rolled-back' && result.phase !== 'aborted')) {
    const location = failure ?? pairFailureSite(null, diagnostic);
    if (task.operation === 'prepare') {
      try { recordPairRefusal(task.hostReview, task.request.revision, location); }
      catch { /* A diagnostic is never an acknowledgement or an action. */ }
    }
    if (failure) throw Error('System transition lost a native confirmation (' + failure + '). Inspect the reviewed instance and operator receipts');
    throw Error('System transition did not complete (' + location + '). Inspect the current instance receipt before recovery');
  }
  return result;
}

export async function systemTransitionCommand(requested: string, options: TransitionOptions) {
  const retiring = requested === 'retire';
  if (retiring !== (options.retention !== undefined)) throw Error('Separate runtime retirement review required');
  const operation = retiring ? 'observe' : requested;
  const { account, instance, state, revision, hostReview, review } = options;
  const observingPreparation = operation === 'observe-prepare';
  const replacing = operation === 'prepare' && options.recoveryReview !== undefined;
  if ((operation !== 'prepare' && !observingPreparation && operation !== 'apply' && operation !== 'observe' && operation !== 'recover' && operation !== 'reconcile' &&
        operation !== 'review-forward' && operation !== 'resume-forward' && operation !== 'verify-forward') ||
      (replacing || operation === 'resume-forward' || operation === 'verify-forward'
        ? !/^[0-9a-f]{64}$/.test(options.recoveryReview ?? '') || options.recoveryReview === review : options.recoveryReview !== undefined) ||
      !/^[1-9]\d*$/.test(revision) || !Number.isSafeInteger(Number(revision)) ||
      (operation === 'prepare' || observingPreparation ? review !== undefined : !/^[0-9a-f]{64}$/.test(review ?? '')) ||
      !plain(instance) || !plain(state) || !plain(options.plan))
    throw Error('Use the exact review, instance and selection revision. Forward boot requires a separate review');
  let release;
  try { release = lockSystemPair(account, observingPreparation); }
  catch (error) {
    if ((operation === 'observe' || observingPreparation) && error instanceof SystemPairBusy) return { phase: 'pending' as const };
    throw error;
  }
  try {
    const bytes = readOwnedServiceBytes(options.plan, 0, 4 * 1024 * 1024);
    let raw: unknown;
    try { raw = JSON.parse(bytes.toString('utf8')); }
    catch { throw Error('Malformed Xec host plan'); }
    const binding = parsePairPlan(raw, hostReview);
    const direct = (raw as { schema: number }).schema === 5;
    if (replacing && !direct) throw Error('Only a direct preparation supports operator replacement');
    // Fleet supplies only literal arguments in supervisedApply.
    if (direct && operation === 'prepare') {
      const help = execFileSync('/usr/bin/systemd-run', ['--help'], { timeout: 5000, encoding: 'utf8',
        env: { LANG: 'C', LC_ALL: 'C', PATH: '/usr/sbin:/usr/bin:/sbin:/bin' } });
      if (!['--wait', '--collect', '--service-type=', '--pipe', '--uid=', '--gid='].every(flag => help.includes(flag)))
        throw Error('Direct transitions require systemd-run with supervised services and a dedicated worker account');
    }
    if (operation === 'observe' && !direct) throw Error('Only a direct publication has a durable apply result');
    if (observingPreparation && !direct) throw Error('Only a direct publication has a durable preparation result');
    const { uid, gid, group } = systemPairHost.identity(account);
    const site = { account, home: instance, state };
    const task: PairTask = { operation: observingPreparation ? 'prepare' : operation === 'observe' ? 'apply' : operation,
      uid, gid, instance, request: { ...binding.request, revision: Number(revision),
      ...(binding.previousBackend && { previousBackend: binding.previousBackend }) },
      classicParents: binding.apps.filter(app => app.native).map(app => app.handleKey).sort(),
      hostReview, stackReviews: binding.stackReviews, ...(review && { review }),
      ...(!replacing && options.recoveryReview && { recoveryReview: options.recoveryReview }),
      ...(binding.projects && { projects: binding.projects }) };
    const properties = workerProperties(site, task.request, group);
    const operator = [process.execPath, fileURLToPath(import.meta.url), options.plan];
    if (observingPreparation) return await directPreparation(binding, site, task, operator);
    if (replacing) {
      requireUnusedDirectPreparation(task);
      verifyPriorPreparation(site, uid, options.recoveryReview!, hostReview);
    } else if (direct && operation === 'prepare') requireFreshDirectPreparation(task);
    if (retiring) {
      const history = readRetention(options.retention!);
      if (history.scope !== 'system' || history.review !== review || history.hostReview !== hostReview ||
          history.after.candidate !== binding.request.target || history.after.previous !== binding.request.owner ||
          history.after.selectionRevision !== Number(revision) || history.after.ownerId !== binding.ownerId)
        throw Error('Different system runtime authorization');
      const { guarded } = await import('./user-pair-operator.js');
      return await guarded(retentionPurpose(history), fleetTransitionTiming.inspection, async check => {
        const terminal = directTerminal(site, task, operator);
        const entry = pairStore(false).load(history.review);
        if (!('review' in terminal) || terminal.phase !== 'accepted' || !entry) throw Error('Missing direct acceptance');
        const started = completedReplacement(entry);
        const driver = pairDriver(site, entry.resident, entry.token, () => { throw Error('No service actions during retirement'); });
        let attested: import('../shared/dto/runtime-update.js').RuntimeUpdateIdentity | undefined;
        let completed = false;
        await supervise({ ...task, resident: entry.resident, retirement: history }, properties, {
          handle(message) {
            check();
            if (!isDeepStrictEqual(terminal, directTerminal(site, task, operator)))
              throw Error('Changed direct acceptance');
            if (message.method === 'result' && attested && message.digest === history.review && message.phase === 'retired') {
              completed = true;
              return true;
            }
            if (message.method === 'attest' && message.current.owner === history.after.candidate &&
                message.current.ownerPid === started.pid && message.current.ownerLifetime === started.lifetime &&
                (!attested || isDeepStrictEqual(attested, message.current))) {
              driver.attest(message.current);
              attested = message.current;
              return true;
            }
            if (message.method !== 'bind' || !isDeepStrictEqual(message.resident, entry.resident))
              throw Error('Only accepted pair inspection is authorized');
            if (attested) {
              driver.attest(attested);
              requireUnusedRuntime(uid, history.before.previous);
            }
            check();
            return terminal.nativeReview;
          },
          result: () => completed ? terminal : undefined,
        });
        return { retired: history.before.previous };
      });
    }
    if (operation === 'observe') return directTerminal(site, task, operator);
    if (direct && operation === 'apply' && directTerminal(site, task, operator).phase !== 'pending')
      throw Error('A terminal result already exists for this direct transition');
    const result = await supervise(task, properties, transitionSession(binding, site, task));
    if (direct && operation === 'prepare') return await directPreparation(binding, site, task, operator, result);
    if (direct && operation === 'apply') {
      directTerminal(site, task, operator, result);
      if (result.phase === 'accepted') {
        // Still under the native lock. A cleanup failure must never turn an
        // acknowledged replacement into an instruction to retry or restore.
        try {
          const { retireAcceptedUpload } = await import('./system-delivery.js');
          await retireAcceptedUpload(operator, site, hostReview, () => {
            if (!isDeepStrictEqual(directTerminal(site, task, operator), result)) throw Error('Acceptance changed');
          });
        } catch { /* Preserve the immutable acceptance and all recovery records. */ }
      }
    }
    return result;
  } finally { release(); }
}
