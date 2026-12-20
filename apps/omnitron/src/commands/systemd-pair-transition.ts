import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { readOwnedServiceBytes } from './service-record.js';
import { parsePairPlan } from './systemd-pair-plan.js';
import { systemPairUnit, systemPairHost, lockSystemPair, type SystemPairRequest } from './systemd-pair.js';
import { transitionSession } from './systemd-pair-session.js';
import { pairFrames, type NativeRequest, type PairTask } from './systemd-pair-worker.js';
import type { NativePairSite } from './systemd-pair-driver.js';

interface TransitionOptions {
  account: string;
  instance: string;
  state: string;
  revision: string;
  plan: string;
  hostReview: string;
  review?: string;
}

const plain = (value: string) => typeof value === 'string' && /^\/[a-zA-Z0-9._/-]+$/.test(value) && path.resolve(value) === value;

function trustedTool(file: string) {
  if (!plain(file) || fs.realpathSync(file) !== file) throw Error('Use an independently installed native operator');
  for (let item = file; item !== '/'; item = path.dirname(item)) {
    const stat = fs.lstatSync(item);
    if (stat.uid !== 0 || stat.mode & 0o022 || !(item === file ? stat.isFile() : stat.isDirectory()))
      throw Error('The system pair operator must be installed under an administrator-owned path');
  }
  return file;
}

/** Project the dedicated service view without inheriting the operator environment or granting systemctl authority. */
export function workerProperties(site: NativePairSite, request: PairTask['request'], group: string,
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
  { env: { LANG: 'C', LC_ALL: 'C', PATH: '/usr/sbin:/usr/bin:/sbin:/bin' }, stdio: ['pipe', 'pipe', 'ignore'] });
  const closed = new Promise<number | null>(resolve => {
    child.once('error', () => resolve(null));
    child.once('close', code => resolve(code));
  });
  let failure: unknown;
  child.stdin.on('error', error => { failure ??= error; });
  try {
    child.stdin.write(JSON.stringify(task) + '\n');
    let expected = 1;
    for await (const frame of pairFrames(child.stdout)) {
      const { sequence, request } = frame as { sequence: number; request: NativeRequest };
      if (sequence !== expected++) throw Error('Invalid system pair request order');
      try {
        const result = session.handle(request);
        child.stdin.write(JSON.stringify({ sequence, result }) + '\n');
      } catch (error) {
        // The instance coordinator must still be able to recover its exact partial publication.
        failure ??= error;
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
    if (failure) throw Error('System transition lost a native confirmation. Inspect the reviewed instance and operator receipts');
    throw Error('System transition did not complete. Inspect the current instance receipt before recovery');
  }
  return result;
}

export async function systemTransitionCommand(operation: string, options: TransitionOptions) {
  const { account, instance, state, revision, hostReview, review } = options;
  if ((operation !== 'prepare' && operation !== 'apply' && operation !== 'recover') ||
      !/^[1-9]\d*$/.test(revision) || !Number.isSafeInteger(Number(revision)) ||
      (operation === 'prepare' ? review !== undefined : !/^[0-9a-f]{64}$/.test(review ?? '')) ||
      !plain(instance) || !plain(state) || !plain(options.plan))
    throw Error('Use prepare, then apply or recover with the exact review, instance and selection revision');
  const release = lockSystemPair(account);
  try {
    const bytes = readOwnedServiceBytes(options.plan, 0, 4 * 1024 * 1024);
    let raw: unknown;
    try { raw = JSON.parse(bytes.toString('utf8')); }
    catch { throw Error('Malformed Xec host plan'); }
    const binding = parsePairPlan(raw, hostReview);
    const { uid, gid, group } = systemPairHost.identity(account);
    const site = { account, home: instance, state };
    const task: PairTask = { operation, uid, gid, instance, request: { ...binding.request, revision: Number(revision) },
      hostReview, stackReviews: binding.stackReviews, ...(review && { review }),
      ...(binding.projects && { projects: binding.projects }) };
    const properties = workerProperties(site, task.request, group);
    return await supervise(task, properties, transitionSession(binding, site, task));
  } finally { release(); }
}
