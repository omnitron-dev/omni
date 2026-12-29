import '@xec-sh/cli/globals';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { tsImport } from 'tsx/esm/api';
import { readInventory, usesReceiverChain } from '../../../../.xec/host-update/receiver-rehearsal.js';
import { readDeliveryReview } from '../../../../.xec/host-update/system-transition.js';
import { verifyTreeReply } from '../../../../.xec/host-update/tree-verifier.js';
import type { DeliveredOperator } from './transition-delivery.js';
import type { Native } from './transition-evidence.js';

// Xec reads TS entry files before a workspace build. Resolve NodeNext .js
// source imports in the fixture only, never in the four native runtimes.
const source = (name: string) => tsImport(name, import.meta.url);
const { verifyRuntimeArtifact } = await source('../../src/shared/runtime-artifact.ts') as typeof import('../../src/shared/runtime-artifact.js');
const { parsePairPlan } = await source('../../src/commands/systemd-pair-plan.ts') as typeof import('../../src/commands/systemd-pair-plan.js');
const { supervisedApply, transitionArgv } = await source('../../src/services/fleet-transition-argv.ts') as typeof import('../../src/services/fleet-transition-argv.js');
const { fleetTransitionTiming } = await source('../../src/shared/fleet-transition-timing.ts') as typeof import('../../src/shared/fleet-transition-timing.js');
const { observeTransitionSite, assertChangedSite, assertHotHandoff, receiptSummary, nativeEffects, assertNativeReturn,
  observeRefusal, automaticReturnEvidence, applicationSummary } =
  await source('./transition-evidence.ts') as typeof import('./transition-evidence.js');
const { setupTransitionSite } = await source('./transition-site.ts') as typeof import('./transition-site.js');
const { registerTransitionProjects, installTransitionProjects, verifyTransitionProjects } =
  await source('./transition-project.ts') as typeof import('./transition-project.js');

// This job installs the real unit names. Refuse developer machines, shared
// runners, existing service directories and any root invocation.
const env = process.env;
assert(process.platform === 'linux' && process.arch === 'x64' && process.getuid?.() &&
  env['CI'] === 'true' && env['GITHUB_ACTIONS'] === 'true' && env['RUNNER_ENVIRONMENT'] === 'github-hosted' &&
  env['GITHUB_REPOSITORY'] === 'omnitron-dev/omni' && env['GITHUB_REF'] === 'refs/heads/main' &&
  env['GITHUB_WORKFLOW'] === 'Qualify an isolated system service transition',
'Use an isolated GitHub-hosted Linux system transition job');
assert.equal((await fs.readFile('/proc/1/comm', 'utf8')).trim(), 'systemd');
const [a, b, c, operator, outfile] = args;
assert(a && b && c && operator && outfile && args.length === 5);
const tmp = env['RUNNER_TEMP'];
assert(tmp && path.isAbsolute(tmp) && await fs.realpath(tmp) === tmp);
const forward = env['CHECK_FORWARD'] === 'true';
assert.equal(outfile, path.join(tmp, forward ? 'forward-result.json' : 'system-transition.json'));
assert(!await fs.pathExists(outfile));
const base = '/var/lib/omnitron-transition';
// Hosted images may grant the runner group write access to tool directories.
// Check the whole path before installation and both entry points afterwards.
// Never chmod a shared directory to make the operator pass admission.
async function checkAdministratorPath(file: string, directory = false) {
  assert.equal(await fs.realpath(file), file);
  for (let part = file; ; part = path.dirname(part)) {
    const stat = await fs.lstat(part);
    assert(stat.uid === 0 && !(stat.mode & 0o022) &&
      (part === file && !directory ? stat.isFile() : stat.isDirectory()),
    'Unsafe transition fixture path ' + part);
    if (part === '/') return;
  }
}
await checkAdministratorPath(path.dirname(base), true);
const root = (...argv: string[]) => $.execute({ command: '/usr/bin/sudo', args: ['-n', '--', ...argv],
  shell: false, timeout: 240_000, adapter: 'local' });
const builds = { a: base + '/a', b: base + '/b', c: base + '/c', operator: base + '/operator' };
const directBuilds = env['DIRECT_BUILDS'];
const deliveryRoute = usesReceiverChain(env);
const pins: Native[] = directBuilds ? JSON.parse(directBuilds) : await fs.readJson(path.join(process.cwd(),
  '.xec/host-update', deliveryRoute ? 'receiver-builds.json' : 'system-transition-builds.json'));
const [owner, backend, target] = directBuilds ? [pins[0], pins[0], pins[1]] : pins;
assert(owner && backend && target && pins.length === (directBuilds ? 2 : 3));
if (directBuilds) {
  assert.equal(b, a);
  assert(!forward && env['CHECK_DELIVERY'] === 'false');
}
for (const [index, directory] of (directBuilds ? [a, c] : [a, b, c]).entries()) {
  const pin = pins[index]!;
  assert.equal(directory, path.join(tmp, 'omnitron-handoff-' + pin.commit));
  assert.deepEqual(await fs.readJson(directory + '.json'), pin);
}
const operatorCommit = env['OPERATOR'];
assert(operatorCommit && /^[a-f0-9]{40}$/.test(operatorCommit));
assert.equal(operator, path.join(tmp, 'omnitron-handoff-' + operatorCommit));
assert.equal(new Set([a, b, c, operator]).size, directBuilds ? 3 : 4);
for (const item of [base, '/run/omnitron-system-pair', '/var/lib/omnitron-system-pair',
  '/etc/systemd/system/omnitron-owner.service', '/etc/systemd/system/omnitron-daemon.service']) {
  await assert.rejects(fs.lstat(item), { code: 'ENOENT' });
}

const mark = (stage: string) => console.log(JSON.stringify({ stage, at: new Date().toISOString() }));
// Only sample our disposable units on failure. The counts cannot authorize
// admission and contain no paths, arguments, free-form names or process IDs.
async function reportGroupCounts() {
  for (const unit of ['omnitron-owner', 'omnitron-daemon']) {
    const group = '/sys/fs/cgroup/system.slice/' + unit + '.service/cgroup.procs';
    const members: string = await fs.readFile(group, 'utf8');
    const pids = new Set(members.trim().split(/\s+/));
    const counts = { node: 0, esbuild: 0, ps: 0, other: 0, exited: 0 };
    for (const pid of pids) {
      if (!/^[1-9]\d*$/.test(pid)) continue;
      const name = await fs.readFile('/proc/' + pid + '/comm', 'utf8').catch(() => null);
      if (name === null) counts.exited++;
      else if (name === 'node\n') counts.node++;
      else if (name === 'esbuild\n') counts.esbuild++;
      else if (name === 'ps\n') counts.ps++;
      else counts.other++;
    }
    console.log(JSON.stringify({ stage: 'group-sample', unit, counts }));
  }
}
mark('install-verified-runtimes');
const receiverReview = env['RECEIVER_REVIEW'];
assert(receiverReview && /^[0-9a-f]{64}$/.test(receiverReview));
const expected = await verifyRuntimeArtifact(operator);
const operatorReview = env['CHECK_DELIVERY'] === 'true' ? await readDeliveryReview(tmp, operator,
  { commit: operatorCommit, artifact: expected.sha256, run: Number(env['GITHUB_RUN_ID']) }) : undefined;
const { descriptor, archive, binary } = await readInventory(tmp, operatorCommit, expected.sha256, receiverReview, deliveryRoute);
const helper = base + '/verify-tree';
const confirmations: string[] = [];
const verifiedHash = async (file: string, digest: string) => {
  assert.match(digest, /^[0-9a-f]{64}$/);
  const result = await root('/usr/bin/sha256sum', '--', file);
  assert(result.ok && !result.stderr && result.stdout === digest + '  ' + file + '\n');
};
const confirmReceiver = async (directory: string) => {
  assert(directory === builds.operator || directory === '/root/.omnitron-maintenance/runtime/releases/' + expected.sha256);
  await verifiedHash(helper, descriptor.verifier.sha256);
  const result = await root(helper, directory, descriptor.tree.sha256);
  verifyTreeReply(descriptor.tree, result);
  await verifiedHash(directory + '/RUNTIME.json', descriptor.manifestSha256);
  confirmations.push(directory === builds.operator ? 'source' : 'installed');
};
await root('/usr/bin/mkdir', '-m', '0755', base);
await root('/usr/bin/install', '-m', '0500', '--', binary, helper);
await checkAdministratorPath(helper);
await verifiedHash(helper, descriptor.verifier.sha256);
const received = base + '/receiver.tgz';
await root('/usr/bin/install', '-m', '0600', '--', archive, received);
await verifiedHash(received, descriptor.entry.archive);
let operatorHash = '';
for (const [name, source] of Object.entries({ operator, a, b, c })) {
  const destination = builds[name as keyof typeof builds];
  const pin = name === 'operator' ? null : pins.find(value => source.endsWith(value.commit));
  const sourceManifest = await verifyRuntimeArtifact(source, pin?.runtime);
  assert.equal(sourceManifest.nodeVersion, process.version);
  const stamp = await fs.readJson(path.join(source, 'packages/0/dist/BUILD.json'));
  assert.equal(stamp.dirty, false);
  assert.equal(stamp.commit, pin ? pin.commit : operatorCommit);
  if (name === 'operator') {
    // The sealed receiver must not execute even its own "runtime verify"
    // until the independent Xec binary has verified the deployed tree.
    await root('/usr/bin/mkdir', '-m', '0755', destination);
    await root('/usr/bin/tar', '--no-same-owner', '-xzpf', received, '-C', destination);
    await confirmReceiver(destination);
    mark('receiver-tree-before-first-execution');
  } else {
    await root('/usr/bin/cp', '-a', '--no-preserve=ownership', '--', source, destination);
    await root('/usr/bin/find', destination, '-type', 'd', '-exec', '/usr/bin/chmod', '0755', '{}', '+');
    await root('/usr/bin/find', destination, '-type', 'f', '-exec', '/usr/bin/chmod', 'a+r,go-w', '{}', '+');
  }
  // Independently retain the ordinary native protocol check for all four builds.
  const verified = JSON.parse((await root('/usr/bin/env', '-i', 'HOME=/root', 'PATH=/usr/sbin:/usr/bin:/sbin:/bin',
    builds.operator + '/node', builds.operator + '/packages/0/dist/cli/omnitron.js', '--json',
    'runtime', 'verify', destination)).stdout);
  assert.equal(verified.ok, true);
  assert.deepEqual(verified.data, sourceManifest);
  if (name === 'operator') operatorHash = sourceManifest.sha256;
}
assert.match(operatorHash, /^[0-9a-f]{64}$/);
// The sealed Node executable is deliberately owner-only. A separately
// installed byte-identical executable can serve both sides of systemd-run
// without changing an executable bit in any of the four sealed trees.
const sharedNode = base + '/node';
await root('/usr/bin/install', '-m', '0755', builds.operator + '/node', sharedNode);
await root('/usr/bin/cmp', '--', builds.operator + '/node', sharedNode);
const node = await fs.lstat(sharedNode);
assert(node.isFile() && node.uid === 0 && (node.mode & 0o7777) === 0o755);
await checkAdministratorPath(sharedNode);
await checkAdministratorPath(builds.operator + '/packages/0/dist/cli/omnitron.js');
const started = new Date().toISOString();
mark('install-source-pair-and-handoff');
const site = await setupTransitionSite(builds, registerTransitionProjects, Boolean(directBuilds));
let delivery: string | undefined;
const exercise = async () => {
  mark('start-two-independent-projects');
  const projects = await installTransitionProjects(site, site.registration);
  const { installTransitionRelease, verifyTransitionRelease } =
    await source('./transition-release.ts') as typeof import('./transition-release.js');
  if (forward) {
    assert.deepEqual(confirmations, ['source']);
    await installTransitionRelease(site, builds);
    const { exerciseForward } = await source('./transition-forward.ts') as typeof import('./transition-forward.js');
    const result = await exerciseForward(site, projects, started, pins,
      sharedNode, builds.operator + '/packages/0/dist/cli/omnitron.js', verifyTransitionRelease);
    await fs.writeFile(outfile, JSON.stringify(result), { mode: 0o600, flag: 'wx' });
    return;
  }
  const consumed = new Set<string>();
  const roundTrip = async (observer: ReturnType<typeof observeTransitionSite>,
    prefix: 'mixed' | 'automatic' | 'direct' | 'retained' | 'repeat' | 'delivered') => {
    const direct = prefix === 'direct' || prefix === 'automatic';
    const fixed = prefix !== 'mixed' && !direct;
    const withRelease = fixed || direct;
    mark(prefix + '-stack-previews');
    const { plan, revision, host, hostReview } = await observer.plan(projects, started);
    const evidence = parsePairPlan(plan, hostReview);
    assert.equal(evidence.stacks.length, withRelease ? 3 : 2);
    assert.equal(evidence.previousBackend, fixed ? backend.runtime : undefined);
    let file: string;
    let delivered: DeliveredOperator | undefined;
    if (prefix === 'delivered') {
      assert(fixed && operatorReview);
      mark('receive-operator-and-plan');
      const { exerciseDelivery } = await source('./transition-delivery.ts') as typeof import('./transition-delivery.js');
      delivered = await exerciseDelivery({ base, tmp, receiver: builds.operator,
        receiverDigest: operatorHash, site, plan, hostReview, operatorReview, confirmReceiver, descriptor, binary, archive });
      file = delivered.planFile;
      assert.deepEqual(await observer.read(false), { host, revision }, 'Passive receipt changed the live inventory');
      delivery = operatorReview;
      mark('verified-passive-delivery');
    } else {
      const input = path.join(tmp, prefix + '-isolated-system-plan.json');
      file = path.join(base, prefix + '-plan.json');
      await fs.writeFile(input, JSON.stringify(plan), { flag: 'wx', mode: 0o600 });
      await root('/usr/bin/install', '-m', '0600', input, file);
    }
    const { node, cli } = delivered ?? { node: sharedNode, cli: builds.operator + '/packages/0/dist/cli/omnitron.js' };
    let residentReview: string | undefined;
    const effects = async (review: string) => nativeEffects(await site.nativeReceipt(review), review, hostReview);
    type Operation = Parameters<typeof transitionArgv>[0]['operation'];
    const dispatch = async (operation: Operation, review?: string) => {
      if (delivered) {
        mark('delivered-inspect-before-' + operation);
        await delivered.inspect(operation === 'recover' ? 'target' : 'original');
      }
      const installed = { operation, account: site.account, instance: site.instance, state: site.state,
        node, cli, planFile: file, hostReview, revision, review };
      if (direct && operation === 'apply') {
        mark(prefix + '-supervised-apply');
        const result = await $.execute({
          command: '/usr/bin/sudo', shell: false, adapter: 'local', timeout: fleetTransitionTiming.operator, nothrow: true,
          args: ['-n', '--', ...supervisedApply(installed, fleetTransitionTiming.operator)],
        });
        // service system-transition exits 1 after a successful automatic
        // return. Only observe can distinguish that from an operator error.
        console.log(JSON.stringify({ stage: prefix + '-operator-exit', code: result.exitCode }));
        assert.equal(result.exitCode, prefix === 'automatic' ? 1 : 0, 'Unexpected independent operator exit');
        assert.equal(result.stdout.trim(), '', 'Service inherited an administrative output channel');
        installed.operation = 'observe';
      }
      const argv = transitionArgv(installed);
      assert.equal(argv[0], '/usr/bin/env');
      mark(prefix + '-' + operation);
      return $.execute({
        command: '/usr/bin/sudo', shell: false, adapter: 'local', timeout: fleetTransitionTiming.operator, nothrow: true,
        args: ['-n', '--', ...argv],
      });
    };
    const invoke = async (operation: Operation, phase: string, review?: string) => {
      const diagnose = async () => {
        if (review) {
          try {
            console.log(JSON.stringify({ stage: 'instance-receipt', ...receiptSummary(await site.receipt(), review) }));
          } catch { mark('instance-receipt-unavailable'); }
          try {
            console.log(JSON.stringify({ stage: 'native-receipt', effects: await effects(review) }));
          } catch { mark('native-receipt-unavailable'); }
        }
        await reportGroupCounts().catch(() => mark('group-sample-unavailable'));
        if (direct) {
          try {
            console.log(JSON.stringify({ stage: 'application-sample', ...applicationSummary(await site.run(['status'])) }));
          } catch { mark('application-sample-unavailable'); }
        }
      };
      let response;
      try {
        const reply = await dispatch(operation, review);
        if (reply.exitCode !== 0) throw Error('Transition command refused');
        response = JSON.parse(reply.stdout);
        if (!response?.ok || response?.data?.phase !== phase) throw Error('Unexpected transition reply');
        if (direct && (operation === 'apply' || operation === 'recover')) await site.checkPublishedUnits();
      } catch {
        // A supervisor failure can precede observe, so read the two journals
        // here too. They contain private runtime inputs. Only print summaries.
        mark(prefix + '-' + operation + '-unconfirmed');
        await diagnose();
        throw Error(operation + ' failed on the isolated host');
      }
      const { ok, data } = response;
      assert.equal(ok, true);
      assert.equal(data.phase, phase);
      assert.equal(data.hostReview, hostReview);
      assert.match(data.residentReview, /^[a-f0-9]{64}$/);
      if (residentReview === undefined) residentReview = data.residentReview;
      assert.equal(data.residentReview, residentReview);
      assert.match(data.review, /^[a-f0-9]{64}$/);
      if (review) assert.equal(data.review, review);
      assert.deepEqual([...data.stacks].sort(), host.stacks);
      assert.equal(data.applications, host.apps.length);
      return data.review as string;
    };
    const review = await invoke('prepare', 'prepared');
    assert.deepEqual(await effects(review), [], 'Preparation must not issue a native operation');
    const { applicationChildren } = JSON.parse(await site.nativeReceipt(review));
    assert.equal(applicationChildren?.length, 1);
    const parent = evidence.apps.find(app => app.handleKey === 'transition-alpha/local/worker');
    assert(parent && applicationChildren[0].parentPid === parent.pid && applicationChildren[0].generation === parent.generation);
    assert.equal(applicationChildren[0].executable, base + '/fixture/native/fixture/timer');
    assert.equal(applicationChildren[0].sha256, createHash('sha256').update(await fs.readFile('/usr/bin/sleep')).digest('hex'));
    assert(residentReview && !consumed.has(residentReview), 'A previous publication would be consumed twice');
    consumed.add(residentReview);
    assert.deepEqual(await observer.read(false), { host, revision }, 'Preparation must leave the live site intact');
    if (prefix === 'automatic') {
      const report = await site.armRefusal(review);
      let finished = false;
      // A single supervised apply must do the entire return. Never race site
      // teardown against an independent operator if the live witness fails.
      const [execution, witness] = await Promise.allSettled([
        invoke('apply', 'rolled-back', review).finally(() => { finished = true; }),
        observeRefusal(site, review, () => observer.read(true), () => finished),
      ]);
      if (execution.status === 'rejected') throw execution.reason;
      if (witness.status === 'rejected') throw witness.reason;
      const receipt = await site.receipt();
      const native = await site.nativeReceipt(review);
      assertNativeReturn(nativeEffects(native, review, hostReview));
      await invoke('observe', 'rolled-back', review);
      assert(await site.receipt() === receipt && await site.nativeReceipt(review) === native,
        'Observation changed an automatic return journal');
      const restored = await observer.read(false);
      const proof = automaticReturnEvidence({ review, hostReview, original: owner, candidate: target,
        before: { host, revision }, restored, receipt, refusal: await report(), ...witness.value });
      await verifyTransitionProjects(site);
      await verifyTransitionRelease(site);
      mark('verified-automatic-return');
      return { hostReview, review, stacks: host.stacks.length, applications: host.apps.length,
        revisions: [revision, witness.value.failed.revision, restored.revision], restored: restored.host, ...proof };
    }
    await invoke('apply', 'accepted', review);
    const applied = await observer.read(true);
    assert.equal(applied.revision, revision + (fixed ? 0 : 1));
    assertChangedSite(host, applied.host);
    if (prefix === 'retained') {
      // Exercise only the candidate operator. The separately delivered operator
      // may predate reconciliation. Keep private journal contents out of CI logs.
      const snapshot = async () => {
        const instance = await site.receipt();
        const native = await site.nativeReceipt(review);
        assert.equal(receiptSummary(instance, review).phase, 'accepted');
        return { effects: nativeEffects(native, review, hostReview),
          instance: createHash('sha256').update(instance).digest('hex'),
          native: createHash('sha256').update(native).digest('hex') };
      };
      const original = await snapshot();
      assert.equal(original.effects.length, 7);
      assert(original.effects.every(effect => effect.completed));
      const unchanged = async () => {
        assert.deepEqual(await snapshot(), original, 'Reconciliation changed a journal or issued a native operation');
        assert.deepEqual(await observer.read(true), applied, 'Reconciliation changed the selection, processes or generations');
      };
      await invoke('reconcile', 'accepted', review);
      await unchanged();
      const wrong = (review[0] === '0' ? '1' : '0') + review.slice(1);
      const denied = await dispatch('reconcile', wrong);
      assert.equal(denied.exitCode, 1);
      const failure = denied.stderr.split('\n').find(line => line.startsWith('{"ok":false,'));
      assert(failure && JSON.parse(failure).error === 'Use the original host, site and unconsumed system pair review',
        'Expected refusal of an unrelated transition digest');
      await unchanged();
      mark('retained-verified-reconciliation');
    }
    await verifyTransitionProjects(site);
    if (withRelease) await verifyTransitionRelease(site);
    await invoke('recover', 'rolled-back', review);
    assertNativeReturn(await effects(review));
    if (delivered) {
      mark('delivered-inspect-after-recover');
      await delivered.inspect('original');
    }
    mark(prefix + '-verified-native-return');
    const restored = await observer.read(false);
    assert.equal(restored.revision, revision + (fixed ? 0 : 2));
    assertChangedSite(host, restored.host);
    assertChangedSite(applied.host, restored.host);
    await verifyTransitionProjects(site);
    if (withRelease) await verifyTransitionRelease(site);
    return { hostReview, review, stacks: host.stacks.length, applications: host.apps.length,
      revisions: [revision, applied.revision, restored.revision], restored: restored.host };
  };
  if (directBuilds) {
    assert.deepEqual(confirmations, ['source']);
    await installTransitionRelease(site, builds);
    const { version } = await fs.readJson(path.join(c, 'packages/0/package.json'));
    const { runId, archive } = await fs.readJson(c + '.json');
    const observer = observeTransitionSite(site, owner, backend, target, false, { version, sourceRun: runId, archive });
    const { restored: returned, ...automaticReturn } = await roundTrip(observer, 'automatic');
    assert('phase' in automaticReturn && automaticReturn.phase === 'rolled-back');
    assert.deepEqual(await observer.read(false), { host: returned, revision: automaticReturn.revisions[2] });
    const { restored, ...direct } = await roundTrip(observer, 'direct');
    assert.equal(automaticReturn.revisions[2], direct.revisions[0]);
    assert.notEqual(automaticReturn.hostReview, direct.hostReview);
    assert.notEqual(automaticReturn.review, direct.review);
    assert.equal(restored.apps.length, 3);
    await fs.writeFile(outfile, JSON.stringify({ schema: 3, operator: operatorHash, owner: owner.runtime, backend: owner.runtime,
      target: target.runtime, applied: true, restored: true, automaticReturn, direct,
      finalRevision: direct.revisions[2], receiverReview, confirmations }),
    { mode: 0o600, flag: 'wx' });
    mark('verified-direct-return');
    return;
  }
  const { restored: mixedReturn, ...mixed } = await roundTrip(observeTransitionSite(site, owner, backend, target), 'mixed');
  assert.equal(mixedReturn.apps.length, 2);
  mark('install-imported-application');
  await installTransitionRelease(site, builds);
  const observer = observeTransitionSite(site, owner, backend, target, true);
  const before = await observer.read(false, false);
  mark('review-and-upgrade-backend');
  await site.switchBackend(true);
  const current = await observer.read(false);
  assertHotHandoff(before.host, current.host);
  await site.switchBackend(false, true);
  assert.deepEqual(await observer.read(false), current);
  const { restored: retainedReturn, ...retained } = await roundTrip(observer, 'retained');
  let restored = retainedReturn;
  const additional: typeof retained[] = [];
  if (env['CHECK_DELIVERY'] === 'true') {
    // Reproduce the unchanged selector twice with the candidate itself
    // before independently exercising the received archive.
    const { restored: repeatedReturn, ...repeated } = await roundTrip(observer, 'repeat');
    assert.equal(repeatedReturn.apps.length, 3);
    assert.deepEqual(repeated.revisions, retained.revisions);
    assert.notEqual(repeated.hostReview, retained.hostReview);
    assert.notEqual(repeated.review, retained.review);
    mark('verified-repeat-return');
    const { restored: deliveredReturn, ...delivered } = await roundTrip(observer, 'delivered');
    assert.deepEqual(delivered.revisions, retained.revisions);
    assert.notEqual(delivered.hostReview, retained.hostReview);
    assert.notEqual(delivered.review, retained.review);
    restored = deliveredReturn;
    additional.push(repeated, delivered);
    mark('verified-delivered-return');
  }
  mark('review-and-restore-backend');
  await site.switchBackend(false);
  const final = await observer.read(false, false);
  assertHotHandoff(restored, final.host);
  assert.equal(final.revision, before.revision + 2);
  await verifyTransitionProjects(site);
  await verifyTransitionRelease(site);
  await fs.writeFile(outfile, JSON.stringify({ schema: 2, operator: operatorHash, owner: owner.runtime, backend: backend.runtime,
    target: target.runtime, applied: true, restored: true, mixed, retained, finalRevision: final.revision,
    delivery, receiverReview, additional, confirmations }),
  { mode: 0o600, flag: 'wx' });
  mark('verified-return');
};
try {
  await exercise();
} catch (error) {
  mark('exercise-failed');
  try { await site.close(); } catch { mark('fixture-cleanup-failed'); }
  throw error;
}
await site.close();
