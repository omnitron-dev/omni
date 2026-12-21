import '@xec-sh/cli/globals';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

type Runtimes = { a: string; b: string; c: string; operator: string };
const dist = (root: string) => path.join(root, 'packages/0/dist');
const units = { owner: 'omnitron-owner.service', backend: 'omnitron-daemon.service' } as const;
const unitDirectory = '/etc/systemd/system';
const base = '/var/lib/omnitron-transition';
const digest = /^[a-f0-9]{64}$/;

async function checkSource(root: string) {
  assert(root.startsWith(base + '/') && root === await fs.realpath(root));
  for (const file of [base, root, root + '/node', root + '/RUNTIME.json', dist(root), dist(root) + '/cli/omnitron.js', dist(root) + '/BUILD.json']) {
    const info = await fs.lstat(file);
    assert(!info.isSymbolicLink() && info.uid === 0 && !(info.mode & 0o022), 'Expected protected runtime inputs');
  }
  const stamp = JSON.parse(await fs.readFile(dist(root) + '/BUILD.json', 'utf8'));
  assert.match(stamp.commit, /^[a-f0-9]{40}$/);
  assert.equal(stamp.dirty, false);
  const manifest = JSON.parse(await fs.readFile(root + '/RUNTIME.json', 'utf8'));
  assert.match(manifest.sha256, digest);
  return { commit: String(stamp.commit), id: String(manifest.sha256) };
}

// Only readiness observations are retried. CLI mutations, including the handoff,
// are never resubmitted if the reply is lost.
async function observe<T>(what: string, read: () => Promise<T | null>): Promise<T> {
  const deadline = performance.now() + 120_000;
  do {
    const observation = await read();
    if (observation !== null) return observation;
    await delay(500);
  } while (performance.now() < deadline);
  throw Error('Timed out waiting for ' + what);
}

/** One GitHub-hosted VM per test. Never adopt a pre-existing instance or unit. */
export async function setupTransitionSite({ a, b, c, operator }: Runtimes,
  register: typeof import('./transition-project.js').registerTransitionProjects) {
  const env = process.env;
  assert(process.platform === 'linux' && process.getuid?.() !== 0 && env['CI'] === 'true' &&
    env['GITHUB_ACTIONS'] === 'true' && env['RUNNER_ENVIRONMENT'] === 'github-hosted' &&
    env['RUNNER_OS'] === 'Linux' && /^\d+$/.test(env['GITHUB_RUN_ID'] ?? ''), 'Disposable hosted Linux CI required');
  assert((await fs.stat('/run/systemd/system')).isDirectory());
  const [source, handoff, destination] = await Promise.all([checkSource(a), checkSource(b), checkSource(c), checkSource(operator)]);
  const ownerCommit = source.commit, backendCommit = handoff.commit;
  assert.notEqual(ownerCommit, backendCommit);
  assert.equal(new Set([source.id, handoff.id, destination.id]).size, 3);
  const { systemPairUnit } = await import(pathToFileURL(dist(operator) + '/commands/systemd-pair.js').href) as
    typeof import('../../src/commands/systemd-pair.js');
  const { reserveDaemonPorts } = await import(pathToFileURL(path.resolve('apps/omnitron/test/runtime/fixture-ports.mjs')).href);
  const account = 'omniqa' + randomBytes(4).toString('hex');
  const home = '/var/lib/' + account;
  const instance = home + '/.omnitron';
  const execution = instance + '/execution';
  const runtime = instance + '/runtime';
  const plan = runtime + '/supervision-plan';
  const identity = ['-u', account, '--', '/usr/bin/env', '-i', '-C', home,
    'HOME=' + home, 'USER=' + account, 'LOGNAME=' + account, 'LANG=C', 'PATH=/usr/local/bin:/usr/bin:/bin',
    'OMNITRON_HOME=' + instance, 'OMNITRON_NO_INFRA=1', 'OMNITRON_NO_WATCH=1'];

  // Neither runner credentials nor a login shell enter the instance. Keep raw
  // CLI responses, stderr and the private supervision record out of CI logs.
  async function invoke(user: boolean, argv: string[], stdin?: string) {
    const result = await $.execute({ adapter: 'local', command: '/usr/bin/sudo', shell: false, nothrow: true,
      envMode: 'replace', env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' },
      args: ['-n', ...(user ? identity : ['--']), ...argv], timeout: 300_000, ...(stdin !== undefined && { stdin }) });
    if (result.exitCode !== 0) {
      const offset = argv[2] === '--json' ? 3 : 2;
      const operation = argv[0]?.endsWith('/node') ? argv.slice(offset, offset + 2).join(' ') : argv[0];
      const reason = (result.stderr + ' ' + result.stdout).match(/Permission denied|ENOENT|EADDRINUSE|EACCES|ERR_MODULE_NOT_FOUND|unknown option|Missing required|timed out|not found/i);
      throw Error('Transition fixture failed at ' + operation + ' (exit ' + result.exitCode + ', ' + (reason?.[0] ?? 'no classified error') + ')');
    }
    return result.stdout;
  }
  const root = (...args: string[]) => invoke(false, args);
  const user = (...args: string[]) => invoke(true, args);
  const manager = async (...args: string[]) => (await root('/usr/bin/systemctl', '--system', '--no-ask-password', ...args)).trim();
  const property = (unit: string, name: string) => manager('show', '--property=' + name, '--value', unit);
  const privateJson = async (file: string, value: unknown) => {
    await user('/usr/bin/install', '-m', '0600', '/dev/null', file);
    await invoke(true, ['/usr/bin/tee', file], JSON.stringify(value));
  };
  const cli = (root: string, ...args: string[]) => user(root === operator ? base + '/node' : root + '/node', dist(root) + '/cli/omnitron.js', ...args);
  const run = async (args: string[]) => {
    if (args.length === 4 && args[0] === 'project' && args[1] === 'add' &&
        /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(args[2]!) && path.isAbsolute(args[3]!)) {
      // This one classic action rejects JSON in its pre-action hook.
      await cli(operator, ...args);
      return;
    }
    const raw = await cli(operator, '--json', ...args);
    let envelope;
    try { envelope = JSON.parse(raw); } catch { throw Error('Missing structured CLI response'); }
    if (envelope?.ok !== true || !Object.hasOwn(envelope, 'data')) throw Error('Unsuccessful structured CLI response');
    return envelope.data;
  };

  const installed = new Map<string, string[]>();
  let uid: string | undefined;
  let started = false;
  async function close() {
    // Remove only our own exact A or C service definitions, even after a
    // failed transition. Existing services were excluded before provisioning.
    for (const [unit, bodies] of installed) {
      const file = unitDirectory + '/' + unit;
      const info = await fs.lstat(file);
      assert(info.uid === 0 && info.isFile() && info.nlink === 1 && bodies.includes(await fs.readFile(file, 'utf8')));
      if (started) {
        assert.equal(await property(unit, 'FragmentPath'), file);
        assert.equal(await property(unit, 'User'), account);
      }
    }
    for (const unit of [...installed.keys()].reverse()) {
      if (started) {
        await manager('stop', unit);
        assert.equal(await property(unit, 'MainPID'), '0');
      }
      await root('/usr/bin/unlink', unitDirectory + '/' + unit);
    }
    if (installed.size) await manager('daemon-reload');
    installed.clear();
    if (uid) {
      assert.equal((await root('/usr/bin/id', '-u', account)).trim(), uid);
      await root('/usr/sbin/userdel', '--remove', account);
      uid = undefined;
    }
  }

  for (const unit of Object.values(units)) {
    assert.equal(await property(unit, 'LoadState'), 'not-found');
    await assert.rejects(fs.lstat(unitDirectory + '/' + unit), { code: 'ENOENT' });
  }
  await assert.rejects(fs.lstat(home), { code: 'ENOENT' });
  const ports = await reserveDaemonPorts(1);
  try {
    // The service must read Docker's inventory even for externally owned,
    // empty infrastructure. This fixture creates no containers or networks.
    await root('/usr/sbin/useradd', '--system', '--user-group', '--create-home', '--home-dir', home,
      '--no-log-init', '--shell', '/usr/sbin/nologin', '--groups', 'docker', account);
    uid = (await root('/usr/bin/id', '-u', account)).trim();
    assert.match(uid, /^[1-9]\d*$/);
    await user('/usr/bin/chmod', '0700', home);
    await user('/usr/bin/mkdir', '-m', '0700', instance, execution);
    await user('/usr/bin/docker', 'ps', '--all', '--quiet');
    assert.equal((await user(base + '/node', '--version')).trim(), process.version);
    await privateJson(instance + '/config.json', { role: 'slave', host: '127.0.0.1', port: ports.ports[0],
      httpPort: ports.httpPort, executionHost: { enabled: true, directory: execution } });

    // Runtime verification requires every entry, including links and the
    // manifest, to belong to the calling uid. Keep the root inputs immutable.
    const inputs = home + '/inputs';
    await user('/usr/bin/mkdir', '-m', '0700', inputs);
    for (const [key, from] of Object.entries({ a, b, c })) {
      await user('/usr/bin/cp', '-a', '--no-preserve=ownership', '--', from, inputs + '/' + key);
    }
    const original = await run(['backend', 'install', inputs + '/a']);
    assert.equal(original.id, source.id);
    assert.equal(original.selected, false);
    assert.equal(original.build.commit, ownerCommit);
    assert.equal(original.directory, runtime + '/releases/' + original.id);
    const { selection } = await run(['backend', 'select', original.id]);
    assert.equal(selection.current, original.id);
    assert.equal(selection.revision, 1);
    const registration = await register({ account, instance, state: instance, run: async args => {
      assert.equal(args[0], 'project');
      assert.equal(args[1], 'add');
      await cli(original.directory, ...args);
    } }, { a, b, c, operator });
    await cli(original.directory, 'service', 'install', '--scope', 'system', '--prepare');
    await user('/usr/bin/install', '-m', '0600', plan + '/supervision.json', runtime + '/supervision.json');
    const pair = (id: string) => ({ owner: id, backend: id });
    const definition = (body: string, role: keyof typeof units, target: string) => systemPairUnit(body, role,
      { account, home: instance, state: instance, from: pair(original.id), to: pair(target), record: '' }, account);
    for (const role of ['owner', 'backend'] as const) {
      const unit = units[role];
      const body = (await user('/usr/bin/cat', plan + '/' + role + '.unit')).trimEnd() + '\n';
      const parsed = definition(body, role, original.id);
      assert.equal(parsed.before, body);
      assert.equal(parsed.home, home);
      assert.equal(parsed.mounts.length, 0);
      // Publish only the validated bytes. No privileged read through the
      // service user's directory and no overwriting a concurrently added unit.
      const temp = (await root('/usr/bin/mktemp', unitDirectory + '/.omniqa-XXXXXXXX')).trim();
      assert.match(temp, /^\/etc\/systemd\/system\/\.omniqa-[A-Za-z0-9]{8}$/);
      try {
        await invoke(false, ['/usr/bin/tee', temp], body);
        await root('/usr/bin/chmod', '0644', temp);
        assert.equal(await fs.readFile(temp, 'utf8'), body);
        await root('/usr/bin/ln', '-T', temp, unitDirectory + '/' + unit);
        installed.set(unit, [body]);
      } finally { await root('/usr/bin/unlink', temp); }
    }
    await manager('daemon-reload');
    started = true;
    await manager('start', units.owner);
    const socket = (file: string) => observe(file, async () => {
      try { await user('/usr/bin/test', '-S', file); return true; } catch { return null; }
    });
    await socket(execution + '/owner.sock');
    await ports.release();
    await manager('start', units.backend);
    await socket(instance + '/daemon.sock');
    const ready = (commit: string) => observe('independent supervision and recovery', async () => {
      const state = await run(['status']).catch(() => null);
      const live = state?.execution;
      if (live?.mode !== 'resident' || live.phase !== 'active' || live.connection?.status !== 'connected' ||
          live.supervision?.type !== 'independent' || live.recovery?.status !== 'ready') return null;
      const { owner, guardian, backend } = state.roles;
      assert.equal(owner.commit, ownerCommit);
      assert.equal(guardian.commit, ownerCommit);
      assert.equal(backend.commit, commit);
      assert.equal(owner.pid, live.owner.pid);
      assert.equal(guardian.pid, live.supervision.guardianPid);
      assert.equal(backend.pid, state.pid);
      assert.equal(Number(await property(units.owner, 'MainPID')), owner.pid);
      assert.equal(Number(await property(units.backend, 'MainPID')), guardian.pid);
      assert.equal(new Set([owner.pid, guardian.pid, backend.pid]).size, 3);
      assert.equal(state.appsTotal, 0);
      return { owner: owner.pid, guardian: guardian.pid, pid: state.pid, ownerId: live.owner.id, epoch: live.epoch };
    });

    const before = await ready(ownerCommit);
    const candidate = dist(inputs + '/b');
    const check = await run(['backend', 'upgrade', candidate, '--check']);
    assert.equal(check.checked, true);
    assert.equal(check.build.commit, backendCommit);
    assert.equal(check.admission.targetRuntimeHash, handoff.id);
    const review = home + '/handoff.json';
    await privateJson(review, { ok: true, data: check });
    assert.deepEqual(await ready(ownerCommit), before);
    const changed = await run(['backend', 'upgrade', candidate, '--from-check', review]);
    assert.equal(changed.ownerPid, before.owner);
    assert.equal(changed.ownerId, before.ownerId);
    assert.equal(changed.build.commit, backendCommit);
    assert(changed.epoch > before.epoch);
    assert.notEqual(changed.pid, before.pid);
    const mixed = await ready(backendCommit);
    assert.deepEqual(mixed, { ...before, pid: changed.pid, epoch: changed.epoch });
    const active = await run(['backend', 'installation']);
    assert.equal(active.activation, null);
    assert.equal(active.selection.current, check.admission.targetRuntimeHash);
    assert.equal(active.selection.previous, original.id);
    const staged = await run(['backend', 'install', inputs + '/c']);
    assert.equal(staged.selected, false);
    assert.equal(staged.id, destination.id);
    assert.equal(staged.build.commit, destination.commit);
    for (const role of ['owner', 'backend'] as const) {
      const bodies = installed.get(units[role])!;
      bodies.push(definition(bodies[0]!, role, staged.id).after);
    }
    assert.deepEqual(await run(['backend', 'installation']), active);
    assert.deepEqual(await ready(backendCommit), mixed);
    // Use the existing hot-upgrade CLI and an independent review for each leg.
    // A preflight before changing the owner cannot authorize its later return.
    const switchBackend = async (forward: boolean, checkOnly = false) => {
      const [from, to] = forward ? [handoff, destination] : [destination, handoff];
      const before = await run(['backend', 'installation']);
      assert.equal(before.activation, null);
      assert.equal(before.selection.current, from.id);
      assert.equal(before.selection.bootstrap, from.id);
      const candidate = dist(inputs + (forward ? '/c' : '/b'));
      const checked = await run(['backend', 'upgrade', candidate, '--check']);
      assert.equal(checked.checked, true);
      assert.equal(checked.build.commit, to.commit);
      assert.equal(checked.admission.targetRuntimeHash, to.id);
      assert.deepEqual(await run(['backend', 'installation']), before);
      if (checkOnly) return;
      const file = home + (forward ? '/to-target.json' : '/to-prior.json');
      await privateJson(file, { ok: true, data: checked });
      const result = await run(['backend', 'upgrade', candidate, '--from-check', file]);
      assert.equal(result.build.commit, to.commit);
      const current = await run(['backend', 'installation']);
      assert.equal(current.activation, null);
      assert.equal(current.selection.current, to.id);
      assert.equal(current.selection.previous, from.id);
      assert.equal(current.selection.bootstrap, to.id);
      assert.equal(current.selection.revision, before.selection.revision + 1);
    };
    const receipt = () => user('/usr/bin/head', '-c', '4194304', runtime + '/local-updates/current.json');
    const nativeReceipt = (review: string) => {
      if (!/^[a-f0-9]{64}$/.test(review)) throw Error('Invalid native transition review');
      return root('/usr/bin/head', '-c', '1048577', '/var/lib/omnitron-system-pair/' + review + '.json');
    };
    return { account, instance, state: instance, run, close, switchBackend, registration, receipt, nativeReceipt };
  } catch (error) {
    try { await close(); } catch (cleanup) { throw new AggregateError([error, cleanup], 'CI setup and cleanup failed'); }
    throw error;
  } finally { await ports.release(); }
}
