import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { checkNodeJournal, nodeJournalTransition } from './fixture-node-journal.mjs';
import { verifyFixtureLogs } from './fixture-log-evidence.mjs';
import { assertFixtureUnitFilesOwned } from './fixture-unit-files.mjs';

/** This counter fixture owns no containers. Prove that footprint and use the
 * ordinary reviewed stop on every backend version; it does not qualify the
 * separate keepInfrastructure extension or silently fall back from it. */
export async function stopPrivateFixtureStack(project, checkIdentity) {
  const scope = { project: 'probe', stack: 'local' };
  const review = await project.reviewStackStop(scope);
  assert.equal(review.project, scope.project); assert.equal(review.stack, scope.stack);
  assert.match(review.digest, /^[a-f0-9]{64}$/);
  assert.equal(review.targets.length, 1);
  const target = review.targets[0];
  assert.equal(target.node, 'local'); assert.equal(target.reason, undefined);
  if (target.runtime) {
    assert.equal(target.runtime.project, scope.project);
    assert.equal(target.runtime.stack, scope.stack);
    if (target.runtime.phase !== undefined) assert.equal(target.runtime.phase, 'running');
    if (target.runtime.revision !== undefined) assert.ok(Number.isSafeInteger(target.runtime.revision) && target.runtime.revision >= 0);
  }
  assert.deepEqual(target.applications, ['probe/local/counter']);
  assert.deepEqual(target.containers, [], 'Counter fixture must own no infrastructure');
  await checkIdentity?.();
  const stopped = await project.stopStack({ ...scope, review: review.digest });
  assert.equal(stopped.status, 'stopped'); assert.equal(stopped.stopOperation.phase, 'stopped');
}

/** Keep the read-only CLI admission and mutation on the same backend artifact. */
export async function upgradePrivateFixtureBackend({ cli, runtimeRoot, commit, status }) {
  const before = await status();
  const directory = path.join(runtimeRoot, 'packages/0/dist');
  const checked = await cli('backend', 'upgrade', directory, '--check');
  assert.equal(checked.checked, true);
  assert.equal(checked.build.commit, commit);
  assert.equal((await status()).pid, before.pid, 'Backend check changed the running backend');
  const changed = await cli('backend', 'upgrade', directory);
  assert.equal(changed.build.commit, commit);
  return { before, changed };
}

/** Check a complete selector, including the revision and fallback, without
 * taking the installation lease or publishing a new launcher. */
export async function checkFixedSelection(RuntimeInstallation, instance, expected) {
  const registry = await RuntimeInstallation.openReadOnly(instance);
  assert.ok(registry, 'Missing private installation');
  try {
    assert.deepEqual(registry.settledSelection(), expected, 'The selected backend changed during the pair transition');
  } finally { await registry.close(); }
}

// Reproduce loss of access to the administrative dist after entering the
// service account. Never change permissions on the installed candidate.
async function withPrivateObserver({ root, instance, managementDist }, work) {
  const code = await fs.mkdtemp(path.join(root, 't', 'observer-'));
  const pkg = path.dirname(managementDist);
  try {
    for (const name of ['dist', 'package.json', 'data/operations/managed-account.mjs'])
      await fs.cp(path.join(pkg, name), path.join(code, name), { recursive: true });
    await fs.symlink(path.join(pkg, 'node_modules'), path.join(code, 'node_modules'));
    const entry = path.join(code, 'dist/commands/stage-selection.js');
    const { withObservedUser } = await import(pathToFileURL(entry).href);
    assert.equal(typeof withObservedUser, 'function', 'The current candidate must provide user enrollment');
    const { enterManagedInstance } = await import(pathToFileURL(path.join(code, 'data/operations/managed-account.mjs')).href);
    const { RuntimeInstallation } = await import(pathToFileURL(path.join(code, 'dist/daemon/runtime-installation.js')).href);
    await RuntimeInstallation.preloadExclusive();
    assert.ok(process.getuid() > 0);
    assert.equal(enterManagedInstance(instance).home, instance);
    await fs.chmod(code, 0);
    await assert.rejects(fs.access(entry), { code: 'EACCES' });
    await work(withObservedUser);
  } finally {
    await fs.chmod(code, 0o700);
    await fs.rm(code, { recursive: true, force: true });
  }
}

async function checkUserObservation(observe, instance, expected, roles, checkSelection, phase) {
  const { DatabaseSync } = await import('node:sqlite');
  const hash = value => createHash('sha256').update(value).digest('hex');
  // One independent read-only connection can detect even a transient
  // lease committed and removed between otherwise identical selections.
  const db = new DatabaseSync(path.join(instance, 'runtime/state.db'), { readOnly: true });
  try {
    const version = db.prepare('PRAGMA data_version');
    const before = version.get().data_version;
    assert.ok(Number.isSafeInteger(before));
    await checkSelection();
    if (phase === 'baseline') {
      await assert.rejects(observe(instance, expected.previous, async () => assert.fail('Accepted the prior backend')),
        /The enrolled runtime selection changed/);
    }
    let acknowledgements = 0;
    await observe(instance, expected.current, async (selection, pids) => {
      assert.deepEqual(selection, { uid: process.getuid(), gid: process.getgid(), homeSha256: hash(instance),
        current: expected.current, revision: expected.revision, selectionSha256: hash(JSON.stringify(expected)) });
      assert.deepEqual(pids, [roles.ownerPid, roles.guardianPid]);
      await checkSelection();
      acknowledgements++;
    });
    assert.equal(acknowledgements, 1);
    await checkSelection();
    assert.equal(version.get().data_version, before, 'Enrollment changed the runtime registry');
  } finally { db.close(); }
}

function checkUserRoles(current, pair, backend) {
  const { owner, ownerBuild, supervision } = current.execution;
  assert.equal(supervision.type, 'independent');
  for (const [stamp, expected] of [[ownerBuild, pair], [supervision.guardianBuild, pair], [current.build, backend]]) {
    assert.equal(stamp.dirty, false);
    assert.equal(stamp.commit, expected.build.commit);
  }
  assert.ok(typeof owner.id === 'string' && owner.id);
  return { ownerId: owner.id, ownerPid: owner.pid, guardianPid: supervision.guardianPid, backendPid: current.pid };
}

export function checkUserPairStatus(current, pair, backend, worker, app) {
  const roles = checkUserRoles(current, pair, backend);
  const pids = [roles.ownerPid, roles.guardianPid, roles.backendPid, app.pid];
  assert.ok(pids.every(pid => Number.isSafeInteger(pid) && pid > 1) && new Set(pids).size === 4);
  assert.equal(app.status, 'online');
  assert.equal(app.pid, worker.pid);
  assert.equal(roles.ownerPid, worker.parent);
  assert.ok(typeof app.generation === 'string' && app.generation);
  return { ...roles, applicationPid: app.pid, applicationGeneration: app.generation };
}

/** Cold owner qualification shares the managed-backend fixture and its private OS jobs. */
export async function managedOwnerRoundtrip(context) {
  const { root, projectDirectory, instance, execution, config, units, first, artifact, initialBackend, initialGuardian, managementDist, fixtureId,
    applicationSdk, run, native, domain, linux, until, status, assertActive, render, track, mark, authorizeUnitWrite, fixedSelection } = context;
  assert.ok(managementDist, 'An independent candidate runtime is required');
  const candidateRoot = path.resolve(managementDist, '../../..');
  const load = name => import(pathToFileURL(path.join(managementDist, name + '.js')).href);
  const { createDaemonClient, LONG_REQUEST_TIMEOUT } = await load('daemon/daemon-client');
  const { ExecutionClient } = await load('daemon/execution-client');
  const { assertExecutionCapabilities } = await load('daemon/execution-capabilities');
  const { PidManager } = await load('daemon/pid-manager');
  const quiet = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child() { return this; } };
  const api = async work => {
    assertActive();
    // Admission installs and verifies a real application closure. Use the same
    // bounded lifecycle budget as the public CLI, including on external disks.
    const client = createDaemonClient(path.join(instance, 'daemon.sock'), LONG_REQUEST_TIMEOUT);
    try { return await work(client); } finally { await client.disconnect(); }
  };
  const cli = async (...args) => {
    const began = performance.now();
    if (context.localSyncRoundtrip) mark({ stage: 'local-sync-cli-start', command: args.slice(0, 2), at: new Date().toISOString() });
    const result = await run(path.join(candidateRoot, 'node'),
      [path.join(managementDist, 'cli/omnitron.js'), '--json', ...args], {
        cwd: root, env: { ...process.env, OMNITRON_HOME: instance }, timeout: LONG_REQUEST_TIMEOUT, maxBuffer: 2 * 1024 * 1024,
      });
    if (context.localSyncRoundtrip) mark({ stage: 'local-sync-cli-complete', command: args.slice(0, 2), elapsedMs: Math.round(performance.now() - began) });
    const envelope = JSON.parse(result.stdout);
    assert.equal(envelope.ok, true, result.stdout);
    assert.ok(envelope.data, result.stdout);
    return envelope.data;
  };
  const candidate = fixedSelection ? { id: initialBackend.runtimeHash, build: initialBackend.build }
    : await cli('backend', 'install', candidateRoot);
  assert.equal(candidate.build.dirty, false);
  assert.equal(first.build.commit, initialBackend.build.commit, 'Initial status does not identify the selected backend');
  const previous = { owner: artifact.runtimeHash, guardian: initialGuardian.runtimeHash,
    backend: initialBackend.runtimeHash, commit: initialBackend.build.commit };
  const installed = hash => path.join(instance, 'runtime/releases', hash);
  const nativeStop = context.localSyncRoundtrip || Boolean(fixedSelection);
  const checkSelection = async () => {
    const { RuntimeInstallation } = await load('daemon/runtime-installation');
    await checkFixedSelection(RuntimeInstallation, instance, fixedSelection);
  };
  const probe = async () => {
    const address = JSON.parse(await fs.readFile(path.join(root, 'address.json'), 'utf8'));
    const response = await fetch(`http://127.0.0.1:${address.port}/health`, { signal: AbortSignal.timeout(1500) });
    assert.equal(response.status, 200);
    return response.json();
  };
  const ready = async (ownerPid, priorPid) => until(async () => {
    const value = await probe();
    assert.equal(value.fixture, fixtureId);
    assert.equal(value.parent, ownerPid);
    if (priorPid) assert.notEqual(value.pid, priorPid);
    return value;
  }, 'The private application did not resume under the expected owner');
  const certificate = () => until(async () => (await status()).execution?.recovery?.status === 'ready', 'Owner recovery certificate');
  const jobPid = async role => {
    const unit = units.find(u => u.mode === role);
    const response = await native(linux ? ['show', unit.job, '--property=MainPID', '--value'] : ['print', unit.job]);
    return Number(linux ? response.stdout.trim() : response.stdout.match(/^\s*pid = (\d+)\s*$/m)?.[1]);
  };
  const history = async () => {
    const { createRequire } = await import('node:module');
    const Database = createRequire(path.join(candidateRoot, 'packages/0/package.json'))('better-sqlite3');
    const db = new Database(path.join(instance, 'data/slave.db'), { readonly: true, fileMustExist: true });
    try { return db.prepare('SELECT * FROM migrations ORDER BY name').all(); } finally { db.close(); }
  };
  const retireNative = async (before, priorGuardian) => {
    const priorOwner = before.execution.owner.pid;
    const guardianUnit = units.find(u => u.mode === 'backend');
    if (fixedSelection) {
      assert.equal(await jobPid('owner'), priorOwner);
      assert.equal(await jobPid('backend'), priorGuardian);
    }
    await native(linux ? ['stop', guardianUnit.job] : ['bootout', guardianUnit.job]);
    await until(() => !PidManager.isProcessAlive(before.pid) && !PidManager.isProcessAlive(priorGuardian), 'Guardian or backend survived retirement');
    const ownerUnit = units.find(u => u.mode === 'owner');
    if (nativeStop) {
      // Same native SIGTERM authority as serviceBootout(), restricted to the UUID jobs.
      if (fixedSelection) assert.equal(await jobPid('owner'), priorOwner);
      await native(linux ? ['stop', ownerUnit.job] : ['bootout', ownerUnit.job]);
    } else {
      const owner = new ExecutionClient(path.join(execution, 'owner.sock'), quiet);
      try { await owner.connect(); await owner.acquire(); await owner.shutdownOwner(); } finally { await owner.close(); }
    }
    await until(() => !PidManager.isProcessAlive(priorOwner), 'Previous owner did not stop cleanly');
    const receipt = JSON.parse(await fs.readFile(path.join(execution, 'managed-owner.json'), 'utf8'));
    assert.equal(receipt.clean, true); assert.equal(receipt.pid, priorOwner);
    if (!nativeStop) await native(linux ? ['stop', ownerUnit.job] : ['bootout', ownerUnit.job]);
  };
  const launchNative = async target => {
    if (fixedSelection) {
      assert.equal(target.backend, fixedSelection.current);
      await checkSelection();
    } else {
      // The public cold-selection command owns compatibility and the installation lease.
      const selected = await cli('backend', 'select', target.backend);
      assert.equal(selected.selection.current, target.backend);
    }
    config.owner.artifact = target.owner;
    config.backend.artifact = target.guardian;
    // Service installation uses the sealed package as its cwd. Qualify that
    // exact boundary: a fork that drops the application's cwd would write into
    // the sealed owner, not merely into another disposable project directory.
    config.cwd = applicationSdk && target.phase !== 'owner-rollback'
      ? path.join(installed(target.owner), 'packages/0') : root;
    await fs.writeFile(path.join(instance, 'runtime/supervision.json'), JSON.stringify(config), { mode: 0o600 });
    for (const unit of units) {
      const runtime = installed(config[unit.mode].artifact);
      const contents = render({ scope: config.scope, execPath: path.join(runtime, 'node'),
        entryPath: path.join(runtime, 'packages/0/dist/daemon/managed-entry.js'), args: [unit.mode], label: config[unit.mode].label,
        nodeArgs: [], restart: unit.mode === 'backend', ...(nativeStop && unit.mode === 'owner' && { forceKill: false }), workdir: path.join(runtime, 'packages/0'), path: process.env.PATH,
        identity: linux && !fixedSelection ? { user: 'root', home: process.env.HOME } : undefined,
        environment: { OMNITRON_HOME: instance, ...(fixedSelection && { TMPDIR: config.environment.TMPDIR }) },
        stderrLog: path.join(root, `${unit.mode}.log`) });
      await authorizeUnitWrite(unit, contents);
      await fs.writeFile(unit.file, contents);
      await run(linux ? 'systemd-analyze' : '/usr/bin/plutil',
        linux ? [...(fixedSelection ? ['--user'] : []), 'verify', unit.file] : ['-lint', unit.file]);
    }
    if (linux) await native(['daemon-reload']);
    for (const unit of units) {
      await native(linux ? ['start', unit.job] : ['bootstrap', domain, unit.file]);
      track(await until(async () => (await jobPid(unit.mode)) || false, 'New private service PID'));
    }
  };
  const qualifySourceRefresh = async (ownerPid, initialWorker) => {
    const name = 'probe/local/counter', guardianPid = await jobPid('backend');
    const initial = await status();
    assert.equal(initial.execution.ownerCapabilities.sourceRefresh, 1);
    await api(client => client.enableWatch({ apps: [name] }));
    const binding = await until(async () => {
      const watch = await api(client => client.getWatchStatus());
      assert.equal(watch.enabled, true);
      assert.equal(watch.watching, true);
      const source = watch.apps.find(app => app.name === name);
      assert.equal(source?.directory, path.join(projectDirectory, 'source'));
      assert.equal(typeof source.generation, 'string');
      assert.ok(Number.isSafeInteger(source.definitionRevision));
      return source;
    }, 'Dynamically registered classic application has no source binding');
    assert.equal((await api(client => client.getApp({ name }))).pid, initialWorker.pid);
    await fs.writeFile(path.join(projectDirectory, 'sdk-value.json'), '1\n');
    const receipt = await api(client => client.restartAfterChange({ name,
      generation: binding.generation, definitionRevision: binding.definitionRevision }));
    assert.equal(receipt.process.status, 'online');
    assert.equal(receipt.process.name, name);
    assert.notEqual(receipt.process.generation, binding.generation);
    assert.deepEqual(receipt.source, { ...binding, generation: receipt.process.generation });
    let currentWorker = await ready(ownerPid, initialWorker.pid);
    track(currentWorker.pid);
    assert.equal(currentWorker.pid, receipt.process.pid);
    assert.equal(currentWorker.sdkRevision, 1);
    assert.equal(currentWorker.sourceRevision, 0);
    await until(() => !PidManager.isProcessAlive(initialWorker.pid), 'Source refresh retained the previous child');
    const receiptPid = currentWorker.pid, transitions = [];
    for (const target of [
      { phase: 'source-watch-backend-rollback', id: previous.backend, commit: previous.commit },
      { phase: 'source-watch-backend-restore', id: candidate.id, commit: candidate.build.commit },
    ]) {
      await certificate();
      const { before, changed } = await upgradePrivateFixtureBackend({
        cli, runtimeRoot: installed(target.id), commit: target.commit, status,
      });
      const settled = await until(async () => {
        const observed = await status();
        return observed.pid === changed.pid && observed.build.commit === target.commit &&
          observed.execution.recovery.status === 'ready' ? observed : false;
      }, 'Backend did not settle for the source-watch compatibility check');
      track(settled.pid);
      assert.notEqual(settled.pid, before.pid);
      assert.equal(settled.execution.owner.pid, ownerPid, 'Backend replacement changed the source owner');
      assert.equal(await jobPid('backend'), guardianPid, 'Backend replacement changed the guardian');
      assert.equal((await probe()).pid, currentWorker.pid, 'Backend replacement restarted the application');
      if (target.phase === 'source-watch-backend-rollback') {
        const priorPid = currentWorker.pid;
        // A real file event under the previous backend must reach the retained
        // current owner's native watcher. No refresh/restart RPC substitutes.
        await fs.writeFile(path.join(projectDirectory, 'source/value.json'), '2\n');
        currentWorker = await ready(ownerPid, priorPid);
        track(currentWorker.pid);
        assert.equal(currentWorker.sdkRevision, 1);
        assert.equal(currentWorker.sourceRevision, 2);
        await until(() => !PidManager.isProcessAlive(priorPid), 'Native watch retained the previous child');
        await until(async () => {
          const observed = await api(client => client.getApp({ name }));
          assert.equal(observed.pid, currentWorker.pid);
          assert.equal(observed.status, 'online');
          const logs = await api(client => client.getLogs({ name, lines: 100 }));
          assert.ok(logs.some(row => row.message.startsWith(`fixture:${fixtureId}:${currentWorker.pid}:1:2:`)),
            'Previous backend did not expose logs from the source-restarted child');
          return true;
        }, 'Previous backend did not observe the source-restarted process and its logs');
      }
      const observedAfterChange = await status();
      assert.equal(observedAfterChange.pid, settled.pid, 'Source change replaced the backend');
      assert.equal(observedAfterChange.build.commit, target.commit);
      assert.equal(observedAfterChange.execution.owner.pid, ownerPid);
      assert.equal(await jobPid('backend'), guardianPid);
      transitions.push({ ...target, backendPid: settled.pid, ownerPid, guardianPid,
        applicationPid: currentWorker.pid, sdkRevision: currentWorker.sdkRevision,
        sourceRevision: currentWorker.sourceRevision });
      mark({ stage: target.phase, ...transitions.at(-1) });
    }
    return { worker: currentWorker, evidence: { receipt, receiptPid, transitions,
      nativeWatchAfterBackendRollback: true, rpcAndLogsAfterBackendRollback: true } };
  };
  await api(async client => {
    const project = await client.service('OmnitronProject');
    await project.addProject({ name: 'probe', path: projectDirectory });
    await project.startStack({ project: 'probe', stack: 'local', workingTree: true });
  });
  let worker = await ready(first.execution.owner.pid);
  track(first.execution.owner.pid, worker.pid, first.pid, await jobPid('backend'));
  const originalHistory = await history();
  assert.ok(originalHistory.length > 0, 'The baseline did not create its migration journal');
  const { addition } = await nodeJournalTransition(initialBackend.directory, managementDist, originalHistory);
  if (context.localSyncRoundtrip) {
    const { managedLocalSyncRoundtrip } = await import('./managed-local-sync-roundtrip.mjs');
    return managedLocalSyncRoundtrip({ ...context, candidate, previous, installed, ready, probe, cli, jobPid, certificate, api,
      retireNative, launchNative, worker, history, originalHistory, addition, load, candidateRoot, lifecycleBudget: LONG_REQUEST_TIMEOUT });
  }
  const originalUnits = fixedSelection && units.map(unit => unit.expectedContents);
  const supervisionFile = path.join(instance, 'runtime/supervision.json');
  const originalRecord = fixedSelection && await fs.readFile(supervisionFile);
  const observeUserPair = async (pair, running = true) => {
    const { readManagedRuntime, verifyManagedIsolation } = await load('daemon/managed-runtime');
    // An independent guardian publishes its build asynchronously after cold startup.
    const current = await until(async () => {
      const value = await status();
      return value.execution?.recovery?.status === 'ready' && value.execution.supervision?.guardianBuild && value;
    }, 'The private user guardian and backend did not become ready');
    let observed;
    if (running) {
      const app = await until(async () => {
        const value = await api(client => client.getApp({ name: 'probe/local/counter' }));
        return value.status === 'online' && value.pid === worker.pid && value;
      }, 'The owner did not report the serving application');
      const live = await probe();
      assert.equal(live.fixture, fixtureId);
      observed = checkUserPairStatus(current, pair, initialBackend, live, app);
    } else {
      const stopped = await api(async client => (await client.service('OmnitronProject')).getStack({ project: 'probe', stack: 'local' }));
      assert.equal(stopped.status, 'stopped');
      assert.equal(stopped.apps.length, 1);
      assert.ok(stopped.apps.every(value => value.status === 'stopped' && !value.pid));
      assert.ok(!PidManager.isProcessAlive(worker.pid));
      observed = checkUserRoles(current, pair, initialBackend);
    }
    assert.equal(config.scope, 'user');
    assert.equal(config.owner.artifact, pair.runtimeHash);
    assert.equal(config.backend.artifact, pair.runtimeHash);
    assert.equal(current.execution.supervision.ownerUnit, config.owner.unit);
    assert.equal(current.execution.supervision.backendUnit, config.backend.unit);
    assert.ok(isDeepStrictEqual(await readManagedRuntime(instance), config), 'Private supervision record changed');
    await assertFixtureUnitFilesOwned(units);
    await verifyManagedIsolation(config, observed.ownerPid, observed.guardianPid, observed.backendPid);
    for (const [pid, runtime] of [[observed.ownerPid, pair], [observed.guardianPid, pair], [observed.backendPid, initialBackend]]) {
      assert.equal(await fs.readlink(`/proc/${pid}/exe`), runtime.execPath, 'A service started outside its sealed runtime');
    }
    await checkSelection();
    return { ...observed, ownerCommit: pair.build.commit, guardianCommit: pair.build.commit,
      backendCommit: initialBackend.build.commit, selectionRevision: fixedSelection.revision };
  };
  const baseline = fixedSelection && await observeUserPair(artifact);
  let expectedHistory = originalHistory;
  const rounds = [];
  let projects, sourceRefresh, automaticRollback;
  const forward = { phase: 'owner-forward', owner: candidate.id, guardian: candidate.id, backend: candidate.id, commit: candidate.build.commit };
  const rollback = { phase: 'owner-rollback', ...previous };
  const stopApps = async (target, before, priorGuardian, checkIdentity) => {
    const priorOwner = before.execution.owner.pid;
    const priorWorker = worker.pid;
    track(priorOwner, priorGuardian, priorWorker, before.pid);
    const checked = await cli('backend', 'select', target.backend, '--check');
    assert.equal(checked.checked, true);
    if (fixedSelection) {
      assert.equal(checked.current, fixedSelection.current);
      assert.equal(checked.candidate, fixedSelection.current);
      await checkSelection();
    }
    assert.equal((await status()).execution.owner.pid, priorOwner, 'Read-only compatibility changed ownership');
    await projects?.stop();
    await api(async client => stopPrivateFixtureStack(await client.service('OmnitronProject'), checkIdentity));
    await until(() => !PidManager.isProcessAlive(priorWorker), 'Reviewed application did not stop');
    await certificate();
  };
  const replacePair = async (target, before, priorGuardian) => {
    const priorOwner = before.execution.owner.pid;
    await retireNative(before, priorGuardian);
    await launchNative(target);
    const after = await until(async () => {
      const value = await status();
      return value.build.commit === target.commit && value.execution.owner.pid !== priorOwner ? value : false;
    }, 'Candidate owner and selected backend did not start');
    track(after.pid, after.execution.owner.pid);
    await certificate();
    expectedHistory = checkNodeJournal(expectedHistory, await history(), target.phase === 'owner-forward' ? addition : undefined, target.phase);
    const stopped = await api(async client => (await client.service('OmnitronProject')).getStack({ project: 'probe', stack: 'local' }));
    assert.equal(stopped.status, 'stopped');
    assert.ok(!stopped.apps.some(a => a.status === 'online'), 'A stopped stack restarted without explicit intent');
    if (target.phase === 'owner-forward') assertExecutionCapabilities(after.execution.ownerCapabilities, {
      applicationRuntimeResolution: 2, executionScopes: 1, stoppedStackReconciliation: 1,
      ...(fixedSelection && { installedStandby: 2, rollbackFacts: 1 }),
    }, 'Owner upgrade qualification');
    return after;
  };
  const startApps = async owner => {
    const priorWorker = worker.pid;
    await api(async client => (await client.service('OmnitronProject')).startStack({ project: 'probe', stack: 'local', workingTree: true }));
    worker = await ready(owner, priorWorker); track(worker.pid);
  };
  const recordRound = async (target, ownerPid, observed) => {
    rounds.push({ ...target, ...(observed && { observed }), cwd: config.cwd, ownerPid,
      guardianPid: observed?.guardianPid ?? await jobPid('backend'), backendPid: observed?.backendPid ?? (await status()).pid,
      applicationPid: worker.pid, previousOwnerCleanExit: true, stoppedIntentPreserved: true,
      reviewedInfrastructureEmpty: true, preservedMigrationHistoryRows: originalHistory.length });
    mark({ stage: target.phase, ...rounds.at(-1) });
  };
  const rehearseUserPair = async observe => {
    const enroll = async (phase, observed) => {
      if (!observe) return;
      await checkUserObservation(observe, instance, fixedSelection, observed, checkSelection, phase);
      mark({ stage: 'user-enrollment-verified', phase, revision: fixedSelection.revision });
    };
    await enroll('baseline', baseline);
    // Load the controller's exact coordinator only for the isolated user rehearsal.
    const { reviewColdOwnerUpdate, runColdOwnerUpdate } = await import('../../../../.xec/host-update/cold-owner-update.js');
    const stateOf = observed => ({
      scope: fixtureId, owner: config.owner.artifact, guardian: config.backend.artifact,
      backend: fixedSelection.current, revision: fixedSelection.revision, ownerId: observed.ownerId,
      ownerPid: observed.ownerPid, guardianPid: observed.guardianPid, backendPid: observed.backendPid,
      applications: observed.applicationGeneration ? createHash('sha256').update(JSON.stringify([
        'probe/local/counter', observed.applicationGeneration, observed.applicationPid,
      ])).digest('hex') : null,
    });
    const plan = { scope: fixtureId, before: stateOf(baseline), target: candidate.id };
    let pair = artifact, running = true;
    const live = async () => stateOf(await observeUserPair(pair, running));
    const check = async command => assert.deepEqual(await live(), command.expected);
    const receiptFile = command => path.join(root, 'owner-operation-' + command.id + '.json');
    const acknowledge = async command => {
      const receipt = { id: command.id, outcome: 'applied', state: await live() };
      await fs.writeFile(receiptFile(command), JSON.stringify(receipt), { flag: 'wx', mode: 0o600, flush: true });
      if (command.action === 'restore') throw Error('Simulated lost reply after native restoration');
      return receipt;
    };
    const replace = async command => {
      const returning = command.direction === 'rollback';
      const target = returning ? rollback : forward;
      assert.equal(target.owner, command.target);
      await check(command);
      const before = await status();
      assert.equal(before.execution.owner.id, command.expected.ownerId);
      assert.equal(before.pid, command.expected.backendPid);
      await replacePair(target, before, command.expected.guardianPid);
      pair = returning ? artifact : initialBackend;
      return acknowledge(command);
    };
    automaticRollback = await runColdOwnerUpdate(plan, reviewColdOwnerUpdate(plan), {
      async read(lost) {
        let receipt;
        if (lost) {
          try { receipt = JSON.parse(await fs.readFile(receiptFile(lost), 'utf8')); }
          catch (error) { if (error.code !== 'ENOENT') throw error; }
        }
        return { state: await live(), receipt };
      },
      async stop(command) {
        await stopApps(command.direction === 'forward' ? forward : rollback, await status(),
          command.expected.guardianPid, () => check(command));
        running = false;
        return acknowledge(command);
      },
      replace, restore: replace,
      async start(command) {
        await check(command);
        await startApps(command.expected.ownerPid);
        running = true;
        return acknowledge(command);
      },
      async verify(command) {
        const observed = await observeUserPair(pair);
        assert.deepEqual(stateOf(observed), command.expected);
        const returning = command.direction === 'rollback';
        await enroll(command.direction, observed);
        await recordRound(returning ? rollback : forward, observed.ownerPid, observed);
        if (!returning) {
          mark({ stage: 'injected-negative-owner-verification', review: command.review });
          return false;
        }
        assert.ok(originalRecord.equals(await fs.readFile(supervisionFile)), 'Original supervision bytes were not restored');
        assert.deepEqual(units.map(unit => unit.expectedContents), originalUnits);
        return true;
      },
    });
    assert.equal(automaticRollback.status, 'rolled-back');
    assert.equal(automaticRollback.reason, 'verification-failed');
    assert.deepEqual(automaticRollback.reconciled, ['rollback:restore']);
    assert.deepEqual(rounds.map(round => round.phase), ['owner-forward', 'owner-rollback']);
  };
  if (fixedSelection) {
    // In system-transition the operator is current but the A/C pair is
    // pinned independently. Only demand the new observer from a current U.
    if (process.env.CANDIDATE && process.env.CANDIDATE === process.env.GITHUB_SHA) {
      assert.equal(candidate.build.commit, process.env.CANDIDATE);
      assert.equal(candidate.id, fixedSelection.current);
      await withPrivateObserver(context, rehearseUserPair);
    } else await rehearseUserPair();
  } else for (const target of [
    forward,
    ...(applicationSdk ? [{ ...forward, phase: 'owner-cold-restart' }] : []),
    rollback,
  ]) {
    const before = await status(), priorGuardian = await jobPid('backend');
    await stopApps(target, before, priorGuardian);
    const after = await replacePair(target, before, priorGuardian);
    await startApps(after.execution.owner.pid);
    if (target.phase === 'owner-forward') {
      const refreshed = await qualifySourceRefresh(after.execution.owner.pid, worker);
      worker = refreshed.worker;
      sourceRefresh = refreshed.evidence;
    }
    if (applicationSdk && target.phase === 'owner-forward') {
      const { prepareManagedProjectRuntime } = await import('./managed-project-runtime.mjs');
      projects = await prepareManagedProjectRuntime({ root, instance, applicationSdk, managementDist,
        candidate, runtime: installed(candidate.id), api, run, until, track, mark });
      await projects.start(after.execution.owner.pid, false);
    } else if (target.phase === 'owner-cold-restart') {
      await projects.start(after.execution.owner.pid, true);
    }
    await recordRound(target, after.execution.owner.pid);
  }
  const applicationRuntime = await projects?.finish();
  const verifiedLogs = await verifyFixtureLogs({ root, instance, runtime: candidateRoot, fixtureId, until });
  if (fixedSelection) {
    assert.deepEqual(await observeUserPair(artifact), rounds.at(-1).observed);
    assert.deepEqual(await history(), originalHistory);
  }
  const result = { test: fixedSelection ? 'systemd-user-owner-roundtrip' : 'managed-owner-roundtrip',
    ...(fixedSelection && { baseline, selection: fixedSelection, restoredUnitBytes: true, automaticRollback }), platform: process.platform, root, previous, candidate: candidate.build,
    rounds, sourceRefresh, verifiedLogs, ...(applicationRuntime && { applicationRuntime }), liveMutation: false, success: true };
  await fs.writeFile(path.join(root, 'owner-roundtrip.json'), JSON.stringify(result, null, 2) + '\n');
  if (fixedSelection && process.env.CHECK_USER_PAIR === 'true') {
    const summary = path.join(process.env.RUNNER_TEMP, 'user-roundtrip.json');
    await fs.writeFile(summary, JSON.stringify(result, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  }
  return result;
}
