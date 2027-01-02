import fs from 'node:fs';
import path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { isDeepStrictEqual as same } from 'node:util';
import { withKernelFileLock } from '@xec-sh/ops/utils/file-lock';
import { openSqliteDatabase } from '@omnitron-dev/titan-database/sqlite';
import { withInstancePolicy } from '../config/saved.js';
import { RuntimeInstallation, type RuntimeSelection } from '../daemon/runtime-installation.js';
import { runtimeUpdatePlanDigest } from '../daemon/runtime-update.js';
import { assertManagedRuntime } from '../daemon/managed-runtime.js';
import { assertCertifiedBackendRecord } from '../daemon/backend-recovery-journal.js';
import { systemPairCommit } from '../daemon/system-pair-update-observation.js';
import type { RuntimeRestartConfiguration, RuntimeUpdateReceipt } from '../shared/dto/runtime-update.js';
import { directPairConfiguration, emptySystemPair } from '../shared/dto/runtime-update.js';
import { inspectRuntimeArtifact } from '../shared/runtime-artifact.js';
import { runtimeRetention, type RuntimeRetention } from '../shared/runtime-retention.js';
import { noMounts } from './duplicate-runtime-tree.js';
import { readOwnedServiceBytes, serviceReadFlags } from './service-record.js';

const sha = /^[0-9a-f]{64}$/;
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const read = (file: string) => readOwnedServiceBytes(file, process.getuid!(), 4 * 1024 * 1024, true);

function checkRegistry(home: string, active: RuntimeUpdateReceipt, artifact: string) {
  for (const dbName of ['runtime/state.db', 'execution/state.db', 'execution/recovery.db', 'data/daemon-state.db']) {
    const file = path.join(home, dbName);
    for (const suffix of ['', '-wal', '-shm', '-journal']) {
      const s = fs.lstatSync(file + suffix, { throwIfNoEntry: false });
      if (!s && suffix) continue;
      if (!s?.isFile() || s.uid !== process.getuid!() || s.nlink !== 1 || fs.realpathSync.native(file + suffix) !== file + suffix)
        throw Error('Unconfirmed local runtime database');
    }
    const db = openSqliteDatabase(file, { readonly: true, fileMustExist: true });
    try {
      db.exec('PRAGMA trusted_schema=OFF; BEGIN');
      let certified = false;
      for (const row of db.prepare('SELECT key,value FROM state_kv').iterate() as Iterable<{ key: string; value: string }>) {
        const decoded = JSON.parse(row.value);
        if (row.key.includes(artifact) || JSON.stringify(decoded).includes(artifact))
          throw Error('Recorded runtime reference');
        if (dbName === 'execution/recovery.db' && row.key === 'backend.recovery') {
          assertCertifiedBackendRecord(decoded.record);
          certified = decoded.status === 'ready' && decoded.record.runtimeHash === active.plan.target.artifact &&
            decoded.record.controller.ownerId === active.acceptance!.ownerId &&
            Number.isFinite(Date.parse(decoded.at)) && decoded.at >= active.phaseEnteredAt!.starting!;
        }
      }
      if ((dbName === 'execution/recovery.db' && !certified) || db.prepare(
        'SELECT path FROM projects WHERE instr(path, ?) UNION ALL SELECT path FROM backups WHERE instr(path, ?) LIMIT 1'
      ).get(artifact, artifact)) throw Error('Missing recovery coverage or retained runtime path');
    } finally { db.close(); }
  }
}

function accepted(r: RuntimeUpdateReceipt, home: string, scope: RuntimeRetention['scope']) {
  const { plan, acceptance: a, phaseEnteredAt: times } = r;
  const { before, target, systemPair: pair } = plan;
  if (!a || !times || plan.protocol !== 1 || !pair || pair.forwardBoot || !sha.test(pair.residentReview) ||
      (scope === 'system' ? !pair.direct || before.backend !== before.owner : pair.direct || before.backend !== target.artifact) ||
      plan.instance !== home || before.scope !== scope || before.guardian !== before.owner || !before.processInventory ||
      before.ownerId === a.ownerId || a.owner !== target.artifact || a.backend !== a.owner || a.guardian !== a.owner ||
      !same(a.console, { artifact: null, commit: null }) || a.watches.length ||
      (a.stacks.length ? pair.emptySystem !== undefined : !emptySystemPair(plan) || !directPairConfiguration(plan)) ||
      plan.stacks.length !== a.stacks.length || a.stacks.some((stack, i) => {
        const start = plan.stacks[i]!;
        return start.project !== stack.project || start.stack !== stack.stack || !same(start.selection, stack.selection) ||
          !stack.apps.length || stack.apps.length !== start.apps.length || stack.apps.some(app => !app.generation ||
            app.health !== 'healthy' || !start.apps.some(old => old.handleKey === app.handleKey && old.generation !== app.generation));
      }) ||
      !same(Object.keys(times), ['draining', 'stopping', 'starting', 'verifying', 'accepted']) ||
      Object.values(times).some((s, i, all) => new Date(s).toISOString() !== s || i && s < all[i - 1]!) ||
      !same(r, { protocol: 1, digest: runtimeUpdatePlanDigest(plan), plan, phase: 'accepted',
        updatedAt: times.accepted, phaseEnteredAt: times, acceptance: a }))
    throw Error('Expected a clean, fully accepted native update');
  return { previous: before.owner, candidate: target.artifact, ownerId: before.ownerId,
    selectionRevision: before.revision - Number(scope === 'user') };
}

/** Only consecutive, explicitly matched Fleet stages can release their source.
 * A terminal phase alone cannot supersede a pending or recovered attempt. */
function history(registry: RuntimeInstallation, q: RuntimeRetention) {
  const { home, directory } = registry;
  const dir = path.join(directory, 'local-updates');
  const names = fs.readdirSync(dir).sort();
  const files = names.filter(name => /^[a-f0-9]{64}\.json$/.test(name));
  const references = names.filter(name => /^(?:managed|configuration)-[a-f0-9]{64}\.json$/.test(name));
  if (!files.length || names.length > 4096 ||
      !same(names, [...files, ...references, 'current.json', 'prepared.json', 'update.lock'].sort()))
    throw Error('Missing or unexpected runtime history');
  const load = (name: string) => JSON.parse(read(path.join(dir, name)).toString('utf8'));
  const active: RuntimeUpdateReceipt = load('current.json');
  if (active.digest !== q.review || active.plan.systemPair?.hostReview !== q.hostReview ||
      !same(accepted(active, home, q.scope), q.after) ||
      !same(load('prepared.json'), { protocol: 1, digest: q.review, plan: active.plan }))
    throw Error('Different current or staged update');
  const obsolete = q.before.previous;
  if (JSON.stringify(active).includes(obsolete)) throw Error('Live receipt still references old runtime');
  let prior: RuntimeUpdateReceipt | undefined, earlier: RuntimeUpdateReceipt | undefined;
  let bytes = 0;
  for (const name of files) {
    const file = read(path.join(dir, name));
    bytes += file.length;
    if (bytes > 64 * 1024 * 1024) throw Error('Runtime history exceeds retention limit');
    const row: RuntimeUpdateReceipt = JSON.parse(file.toString('utf8'));
    if (name !== row.digest + '.json' || !sha.test(row.digest) || runtimeUpdatePlanDigest(row.plan) !== row.digest ||
        row.plan.instance !== home || row.updatedAt > active.phaseEnteredAt!.draining!)
      throw Error('Unconfirmed update archive');
    if (!file.includes(obsolete)) continue;
    const edge = accepted(row, home, q.scope);
    if (!prior && same(edge, q.before)) prior = row;
    else if (q.earlier && !earlier && same(edge, q.earlier)) earlier = row;
    else throw Error('Additional receipt references the old runtime');
  }
  if (!prior || prior.acceptance!.ownerId !== q.after.ownerId || prior.plan.target.commit !== active.plan.before.ownerCommit ||
      (q.earlier && !earlier) || (earlier && (earlier.acceptance!.ownerId !== q.before.ownerId ||
        earlier.updatedAt > prior.phaseEnteredAt!.draining! || earlier.plan.target.commit !== prior.plan.before.ownerCommit)))
    throw Error('Discontinuous runtime ownership or history');
  const configurations = new Set([active, prior].map(row => row.plan.systemPair!.restartSha256));
  for (const name of references) {
    const file = read(path.join(dir, name));
    bytes += file.length;
    if (bytes > 64 * 1024 * 1024) throw Error('Runtime references exceed retention limit');
    if (name.startsWith('managed-')) {
      const pointer = JSON.parse(file.toString('utf8'));
      if (!sha.test(pointer.digest) || pointer.digest !== active.digest && !files.includes(pointer.digest + '.json'))
        throw Error('Unknown managed restart');
      continue;
    }
    const hash = digest(file);
    if (name !== 'configuration-' + hash + '.json')
      throw Error('Changed or retained application configuration');
    if (!configurations.delete(hash)) {
      if (file.includes(obsolete)) throw Error('Additional restart configuration references this release');
      continue;
    }
    const config: RuntimeRestartConfiguration = JSON.parse(file.toString('utf8'));
    const admission = hash === active.plan.systemPair!.restartSha256 ? active : prior;
    if (config.protocol !== 1 || config.ownerId !== admission.plan.before.ownerId ||
        config.inventoryDigest !== admission.plan.before.processInventory!.digest || config.stacks.length !== admission.plan.stacks.length)
      throw Error('Missing accepted startup definitions');
    // A direct A -> B moves installed launches to B. The A launch receipt
    // remains historical evidence, not the return path for B -> C. Verify
    // B's actual return configuration here and C's live launches in observe.
    if (admission !== active) continue;
    if (file.includes(obsolete)) throw Error('The active restart configuration retains the predecessor');
    for (const stack of config.stacks) {
      if (!stack.entries.length || !stack.launches.length) throw Error('Incomplete startup references');
      for (const app of [...stack.entries, ...stack.launches]) {
        const root = app.releaseRoot;
        if (!root) continue;
        if (!path.isAbsolute(root) || fs.realpathSync.native(root) !== root)
          throw Error('Unconfirmed installed application location');
        const installed = JSON.parse(read(path.join(root, '.omnitron-release.json')).toString('utf8'));
        if (installed.version !== 2 || installed.root !== root || !path.isAbsolute(installed.ownerPackage) ||
            fs.realpathSync.native(installed.ownerPackage) !== installed.ownerPackage || JSON.stringify(installed).includes(obsolete))
          throw Error('Installed application retains its original owner');
      }
    }
  }
  if (configurations.size) throw Error('Missing retained restart configuration');
  checkRegistry(home, active, obsolete);
  const selection = registry.settledSelection();
  if (selection.revision !== q.after.selectionRevision + 1 || selection.current !== q.after.candidate ||
      selection.previous !== q.after.previous || !selection.bootstrap || selection.bootstrap === obsolete)
    throw Error('Unconfirmed rollback or bootstrap runtime');
  const control = (name: string) => read(path.join(directory, name));
  const current = control('supervision.json');
  const check = (row: RuntimeUpdateReceipt, snapshot: RuntimeSelection | undefined) => {
    const review = row.plan.systemPair!.residentReview;
    const record = 'resident-pair-' + review;
    const r = JSON.parse(control(snapshot ? 'resident-pair.json' : record + '.receipt').toString('utf8'));
    const original = control(record + '.original');
    const source = JSON.parse(original.toString('utf8'));
    assertManagedRuntime(source, home);
    const { before, target } = row.plan;
    if (r.protocol !== 1 || r.review !== review || r.phase !== 'applied' ||
        r.selection.current !== target.artifact || r.selection.previous !== before.owner ||
        r.selection.revision !== before.revision + Number(q.scope === 'system') ||
        r.initial.current !== before.backend || r.initial.revision !== before.revision ||
        source.scope !== q.scope || source.owner.artifact !== before.owner || source.backend.artifact !== before.guardian ||
        (q.scope === 'user' && (!same(r.initial, r.selection) || r.units?.count !== 2 || !sha.test(r.units.apply))) ||
        (snapshot && (!same(r.selection, snapshot) || digest(current) !== r.record ||
          original.includes(obsolete) || current.includes(obsolete) || (q.commandId && q.commandId !== r.units.apply))))
      throw Error('Unconfirmed native rollback records');
    return { source: digest(original), destination: r.record };
  };
  if (check(active, selection).source !== check(prior, undefined).destination)
    throw Error('Changed native supervision between acceptances');
  if (fs.readdirSync(directory).some(name => name.startsWith('supervisor-transition-') && control(name).includes(obsolete)))
    throw Error('Supervisor transition retains this runtime');
  return { prior, earlier, active, selection };
}

function anchor(registry: RuntimeInstallation, q: RuntimeRetention) {
  noMounts(registry.releases);
  return [registry.home, registry.directory, registry.releases, path.join(registry.directory, 'local-updates'),
    registry.releasePath(q.before.previous), registry.releasePath(q.after.previous), registry.releasePath(q.after.candidate),
    path.join(registry.directory, 'state.db')].map((file, i) => {
    const s = fs.lstatSync(file, { bigint: true });
    if (s.uid !== BigInt(process.getuid!()) || fs.realpathSync.native(file) !== file ||
        (i === 7 ? !s.isFile() || s.nlink !== 1n : !s.isDirectory()) || (s.mode & 0o022n))
      throw Error('Unconfirmed physical runtime identity');
    return [s.dev, s.ino, i === 1 || i === 7 ? 0n : s.ctimeNs];
  });
}

export async function retireSupersededRuntime(home: string, input: RuntimeRetention,
  observe: (active: RuntimeUpdateReceipt) => Promise<void>, check: () => Promise<void>) {
  const q = runtimeRetention.parse(input);
  const obsolete = q.before.previous;
  return withKernelFileLock(path.join(home, 'runtime/local-updates/update.lock'), async () => {
    const registry = await RuntimeInstallation.open(home, { existing: true });
    if (!registry) throw Error('Missing native installation');
    try {
      const initial = anchor(registry, q);
      const context = history(registry, q);
      const { active, prior, selection } = context;
      const old = registry.releasePath(obsolete);
      const entries = new Map<string, Readonly<fs.BigIntStats>>();
      await check();
      for (const [id, commit] of [[obsolete, prior.plan.before.ownerCommit], [q.after.previous, active.plan.before.ownerCommit],
        [q.after.candidate, active.plan.target.commit]] as const) {
        if (systemPairCommit(home, id) !== commit) throw Error('Unconfirmed release build');
      }
      const priorRuntime = await inspectRuntimeArtifact(old, obsolete, Date.parse(prior.phaseEnteredAt!.draining!), undefined,
        (name, stat) => {
          if (entries.size >= 200_000 || stat.dev !== initial[4]![0] || (stat.isDirectory() ? (stat.mode & 0o700n) !== 0o700n : stat.nlink !== 1n))
            throw Error('Unexpected or shared entry in superseded release');
          entries.set(name, stat);
          return undefined;
        });
      const rollback = await inspectRuntimeArtifact(registry.releasePath(selection.previous!), selection.previous!);
      const current = await inspectRuntimeArtifact(registry.releasePath(selection.current), selection.current);
      if (![selection.previous, selection.current].includes(selection.bootstrap!))
        await inspectRuntimeArtifact(registry.releasePath(selection.bootstrap!), selection.bootstrap!);
      await rollback.assertUnchanged();
      await current.assertUnchanged();
      await priorRuntime.assertUnchanged();
      await observe(active);
      const privateRoot = path.join(registry.releases, '.retired-' + randomUUID());
      await withInstancePolicy(home, async () => {
        await priorRuntime.assertUnchanged();
        if (!same(context, history(registry, q))) throw Error('Changed acceptance before retirement');
        // A full scan may consume the remaining lease. Renew no authority
        // from that scan or from a previous process inventory.
        await check();
        registry.withSupersededRuntime(selection, obsolete, () => {
          if (!same(initial, anchor(registry, q))) throw Error('Changed runtime tree before retirement');
          fs.renameSync(old, privateRoot);
        });
      });
      // No recursive removal. Even after the atomic detach, only names and
      // inodes from the verified seal belong to this operation.
      for (const [name, priorStat] of [...entries].reverse()) {
        const file = path.join(privateRoot, name);
        const s = fs.lstatSync(file, { bigint: true });
        if (s.dev !== priorStat.dev || s.ino !== priorStat.ino || s.mode !== priorStat.mode || s.uid !== priorStat.uid ||
            fs.realpathSync.native(path.dirname(file)) !== path.dirname(file) ||
            (!s.isDirectory() && (s.ctimeNs !== priorStat.ctimeNs || s.nlink !== 1n)))
          throw Error('Changed private retirement entry');
        if (s.isDirectory()) fs.rmdirSync(file);
        else fs.unlinkSync(file);
      }
      const fd = fs.openSync(registry.releases, serviceReadFlags | fs.constants.O_DIRECTORY);
      try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      return { retired: obsolete };
    } finally { await registry.close(); }
  }, 0);
}
