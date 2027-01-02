import fs from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { getExecutionSignal } from '@xec-sh/core';
import { buildInWorkspace, cleanWorkspace, physicalCache, queueRuntimeCopy, scheduleLocalCleanup, syncDirectory, workspaceLockSeconds, workspaceOperationMs } from './local-runtime-cleanup.js';
import { preparationTimer, withLocalDependencies } from './local-runtime-dependencies.js';
import { localBuildSpace, requireBuildSpace, runBuildPhase } from './local-runtime-space.js';
import { developmentCacheDirectory } from '../apps/omnitron/bin/sdk-transition.js';
import { OMNITRON_HOME } from '../apps/omnitron/src/config/defaults.ts';
import { readPrivateRecord, writePrivateRecord } from '../apps/omnitron/src/daemon/execution-journal.ts';
import { locateQualifiedLocalRuntime } from './qualification.mjs';
import { withKernelFileLock } from '@xec-sh/ops/utils/file-lock';
import { inspectRuntimeArtifact, readRuntimeManifest } from '../apps/omnitron/src/shared/runtime-artifact.ts';

const cacheEntry = (base, revision) => path.join(base, [revision, process.platform, process.arch, process.version].join('-'));
const installed = (instance, digest) => path.join(instance, 'runtime/releases', digest);
const withInstalledReader = (instance, read) =>
  withKernelFileLock(path.join(instance, 'runtime/readers.lock'), read);
const absent = error => { if (error.code !== 'ENOENT') throw error; return null; };

// pnpm 12 exec prepends both package and workspace bins. At the root
// these are the same launcher path. The sealed producer uses its own
// pnpm exec, never tools from the checkout that happened to launch Xec.
function producerPath(root, env) {
  const dirs = env.PATH.split(path.delimiter);
  const bin = path.join(root, 'node_modules/.bin');
  const pnpmExec = Boolean(env.npm_command === 'exec' && /^pnpm\/12\.\d+\.\d+ /.test(env.npm_config_user_agent) &&
    env.PNPM_PACKAGE_NAME && env.INIT_CWD === root && dirs[0] === bin && dirs[1] === bin);
  if (pnpmExec) dirs.splice(0, 2);
  // An ambiguous prefix or a user-supplied occurrence stays intact.
  return { PATH: [path.dirname(process.execPath), ...dirs].join(path.delimiter), allowReuse: !dirs.includes(bin), pnpmExec };
}

// Only these offline operations traverse the entire runtime several times.
// Allow a workspace interval for each pass. Lock acquisition, cleanup, install
// and service operations retain their own shorter deadlines.
const verificationMs = 2 * workspaceOperationMs; // file bytes and metadata freshness
const sealMs = workspaceOperationMs + verificationMs; // materialize the graph first

// Native archive extraction must finish reading the cached runtime before a
// concurrent sync can replace the cache entry with its installed reference.
export function withLocalReader(base, revision, read, instance = OMNITRON_HOME) {
  return withKernelFileLock(cacheEntry(base, revision) + '.reader.lock', async () => {
    const saved = await resolveLocalRuntime(base, revision, instance);
    if (!saved?.artifact) return read(saved);
    // Other caches can resolve the same installation under unrelated locks.
    // Resolve again after joining the shared boundary with local retirement.
    return withInstalledReader(instance, async () => {
      const current = await resolveLocalRuntime(base, revision, instance);
      if (current?.artifact !== saved.artifact) throw Error('Installed runtime changed while acquiring reader lock');
      return read(current);
    });
  });
}

/** A reference may select a digest in this instance, never an arbitrary executable path.
 * Callers still verify the entire artifact and its source before using it. */
export async function resolveLocalRuntime(base, revision, instance = OMNITRON_HOME) {
  const directory = cacheEntry(base, revision);
  const present = async file => {
    const info = await fs.lstat(file).catch(error => { if (error.code !== 'ENOENT') throw error; return null; });
    if (!info) return false;
    if (!info.isDirectory() || await fs.realpath(file) !== file) throw Error('Invalid local runtime cache entry');
    return true;
  };
  if (await present(directory)) return { directory };
  const record = await readPrivateRecord(directory + '.installed.json');
  if (!record) return null;
  if (record.protocol !== 1 || record.commit !== revision || !/^[a-f0-9]{64}$/.test(record.artifact))
    throw Error('Invalid local installation reference');
  const location = installed(instance, record.artifact);
  if (!await present(location)) return null; // the installation was already retired
  return { directory: location, artifact: record.artifact };
}

/** The trusted checkout verifies bytes before any cached interpreter runs. */
export async function verifyLocalRuntime(root, directory, run, signal = getExecutionSignal()) {
  // A full digest and the second metadata walk traverse the same external
  // volume as the build. No service has been stopped at this point.
  signal?.throwIfAborted();
  // Resolve the public source export from its own package. A dependency on
  // the controller at workspace root puts its sources in every Turbo hash.
  const result = await run(path.join(root, 'apps/omnitron'), process.execPath, [
    '--conditions=omnitron-source', '--import=tsx/esm', '--input-type=module', '--eval',
    "import { verifyRuntimeArtifact } from '@omnitron-dev/omnitron/runtime-artifact'; process.stdout.write(JSON.stringify(await verifyRuntimeArtifact(process.argv[1])));",
    path.resolve(root, directory),
  ], { timeoutMs: verificationMs, ...(signal && { signal }) });
  signal?.throwIfAborted();
  return JSON.parse(result);
}

async function checkProducer(directory, manifest, revision, expectedDigest) {
  if (manifest.nodeVersion !== process.version || manifest.platform !== process.platform || manifest.arch !== process.arch)
    throw Error('Cached runtime uses a different native producer');
  if (expectedDigest && manifest.sha256 !== expectedDigest) throw Error('Qualified runtime digest changed');
  for (const subpath of ['dist', 'webapp/dist']) {
    const stamp = JSON.parse(await fs.readFile(path.join(directory, 'packages/0', subpath, 'BUILD.json'), 'utf8'));
    if (stamp.commit !== revision || stamp.dirty !== false) throw Error('Runtime or Console has a different source revision');
  }
  return manifest.sha256;
}

// A name or an installation record alone never authorizes collection. Reopen
// both seals and both pairs of stamps under the reader lock. RUNTIME.json is
// excluded from its own digest, so compare its bytes separately.
async function duplicate(base, revision, instance, { status, onJob, progress, expected, signal, useInstalled, confirm }) {
  const directory = cacheEntry(base, revision);
  const checked = await fs.lstat(directory, { bigint: true }).catch(absent);
  if (!checked) return;
  if (!checked.isDirectory() || (checked.mode & 0o077n) !== 0n ||
      (process.getuid && checked.uid !== BigInt(process.getuid())) || await fs.realpath(directory) !== directory)
    throw Error('Invalid local runtime cache entry');
  const { sha256: artifact } = await readRuntimeManifest(directory);
  if (expected && expected !== artifact) throw Error('Unexpected cached runtime digest');
  const location = installed(instance, artifact);
  const target = await fs.realpath(location).catch(absent);
  if (!target) return;
  if (target !== location || target.startsWith(directory + path.sep) || directory.startsWith(target + path.sep) ||
      target === directory) throw Error('Expected an independent installed runtime');
  const inspect = () => compareCopies({ base, revision, directory, location, artifact, checked, status, onJob, progress, signal, useInstalled, confirm });
  if (status) return inspect();
  // A still-running stage may hold its reader lock until installation.
  // Only join that lock when an independent destination actually exists.
  if (useInstalled) return withKernelFileLock(directory + '.reader.lock', () => withInstalledReader(instance, inspect));
  return withInstalledReader(instance, inspect);
}

async function compareCopies({ base, revision, directory, location, artifact, checked, status, onJob, progress, signal, useInstalled, confirm }) {
  const marker = directory + '.installed.json';
  const selected = await fs.lstat(location, { bigint: true });
  if (!selected.isDirectory() || await fs.realpath(location) !== location)
    throw Error('Expected an independent installed runtime');
  const record = await readPrivateRecord(marker);
  const reference = { protocol: 1, commit: revision, artifact };
  if (record !== null && !isDeepStrictEqual(record, reference))
    throw Error('Different installation already owns this reference');
  const ensureMarker = async expected => {
    if (!isDeepStrictEqual(await readPrivateRecord(marker), expected) ||
        (expected === null && await fs.lstat(marker).catch(absent)))
      throw Error('Local installation reference changed while comparing runtime copies');
    signal?.throwIfAborted();
  };
  // The installed and build trees are independent. Drain both audits before
  // releasing either reader lock, including when one fails or is cancelled.
  const both = async checks => {
    const results = await Promise.allSettled(checks);
    signal?.throwIfAborted();
    for (const result of results) if (result.status === 'rejected') throw result.reason;
    return results.map(result => result.value);
  };
  signal?.throwIfAborted();
  // Both byte audits must finish reading their stamps and seals before
  // either inspector starts its final freshness walk. Release a waiting
  // peer on failure too. The enclosing allSettled still rejects the pair.
  const ready = Promise.withResolvers(), seals = [];
  const proofs = await both([location, directory].map(async (root, index) => {
    let manifest;
    try {
      const proof = await inspectRuntimeArtifact(root, artifact, undefined, async physical => {
        if (physical !== root) throw Error('Runtime path changed while comparing copies');
        const seal = await fs.readFile(path.join(root, 'RUNTIME.json'));
        manifest = JSON.parse(seal);
        await checkProducer(root, manifest, revision, artifact);
        seals[index] = seal;
        if (seals[0] && seals[1]) ready.resolve();
        await ready.promise;
      });
      if (!isDeepStrictEqual(manifest, proof.manifest)) throw Error('Runtime seal changed during verification');
      return proof;
    } finally { ready.resolve(); }
  }));
  if (!seals[0].equals(seals[1])) throw Error('Runtime seals differ');
  if (!status) {
    await ensureMarker(record);
    // A stage can finish before the workspace collector runs. Keep both
    // locks through preflight. A refusal must leave the build copy intact.
    if (useInstalled) {
      await useInstalled(location, artifact);
      signal?.throwIfAborted();
      await both(proofs.map(proof => proof.assertUnchanged()));
      await ensureMarker(record);
    }
    try {
      await confirm?.();
      if (!record) await writePrivateRecord(marker, reference);
      await queueRuntimeCopy(base, revision, directory, checked, onJob, progress, async () => {
        const current = await fs.lstat(location, { bigint: true });
        if (current.dev !== selected.dev || current.ino !== selected.ino || current.ctimeNs !== selected.ctimeNs ||
            await fs.realpath(location) !== location) throw Error('Installed runtime changed before detaching copy');
        await ensureMarker(reference);
        await confirm?.();
      });
    } catch (error) {
      signal?.throwIfAborted();
      if (!useInstalled) throw error;
      progress('Runtime copy cleanup unconfirmed: ' + error.message);
      return { revision, artifact, state: 'retained' };
    }
  }
  return { revision, artifact, state: status ? 'verified' : 'queued' };
}

/** Also recover duplicates from successful retries made by earlier controllers. */
export async function installedCopies(base, jobs, { status, progress, instance = OMNITRON_HOME, signal, confirm }) {
  const copies = [];
  for (const revision of new Set(jobs.filter(job => job.state === 'cleaned').map(job => job.revision))) {
    signal?.throwIfAborted();
    if (!/^[a-f0-9]{40}$/.test(revision)) continue;
    const directory = cacheEntry(base, revision);
    if (!await fs.lstat(directory).catch(absent)) continue;
    const inspect = () => duplicate(base, revision, instance, { status, progress, signal, confirm, onJob() {} });
    try {
      const copy = status ? await inspect() : await withKernelFileLock(directory + '.lock',
        () => withKernelFileLock(directory + '.reader.lock', inspect, 0), 0);
      if (copy) copies.push(copy);
    } catch (error) {
      signal?.throwIfAborted();
      copies.push({ revision, state: 'retained', reason: error.message });
    }
  }
  return copies;
}

/** Prepare one native development runtime per committed revision and producer. */
export async function withLocalRuntime(root, cache, run, progress, use, {
  deferCleanup = false, schedule = scheduleLocalCleanup, prepareInWorkspace = false, instance = OMNITRON_HOME,
  readerCommit,
} = {}) {
  const pinned = readerCommit !== undefined;
  if (pinned && prepareInWorkspace) throw Error('A pinned reader cannot install a runtime');
  const commit = async () => (await run(root, 'git', ['rev-parse', '--verify', 'HEAD^{commit}'])).trim();
  const currentSource = async () => {
    const head = await commit();
    if (!/^[a-f0-9]{40}$/.test(head)) throw Error('Cannot identify the local source commit');
    if (pinned && (head !== readerCommit || (await run(root, 'git', ['branch', '--show-current'])).trim() !== 'main' ||
        (await run(root, 'git', ['rev-parse', '--absolute-git-dir'])).trim() !== path.join(root, '.git')))
      throw Error('The requested reader must be the current primary main commit');
    if ((await run(root, 'git', ['status', '--porcelain'])).trim())
      throw Error('Commit the local changes before preparing a runtime from HEAD');
    if (pinned && await commit() !== head) throw Error('The requested reader changed during checkout inspection');
    return head;
  };
  const revision = await currentSource();
  const base = await physicalCache(developmentCacheDirectory(cache), true);
  const destination = cacheEntry(base, revision);
  const dist = path.join(destination, 'packages/0/dist');
  const signal = getExecutionSignal() ?? new AbortController().signal;
  const verify = async (directory, digest) => {
    const manifest = await verifyLocalRuntime(root, directory, run, signal);
    const artifact = await checkProducer(directory, manifest, revision, digest);
    signal.throwIfAborted();
    return artifact;
  };
  // Only a local-sync preflight requires the producer to follow HEAD. Pinned
  // readers retain their full primary checks; staging can finish a fixed input.
  const superseded = async () => {
    if (!prepareInWorkspace) return false;
    signal.throwIfAborted();
    const changed = await commit() !== revision;
    signal.throwIfAborted();
    return changed;
  };
  const stale = () => Error('The development checkout changed during runtime preparation. Prepare the current commit again');
  let job, candidate, failure, prepared, installedArtifact;
  const prepare = () => withKernelFileLock(destination + '.lock', async () => {
    if (await superseded()) throw stale();
    const saved = await resolveLocalRuntime(base, revision, instance);
    if (saved) {
      // Verify a pinned reader under its use lock, including an installation
      // selected by a concurrent cleanup between the two locks.
      if (pinned || saved.artifact) {
        installedArtifact = saved.artifact;
        return dist;
      }
      if (prepareInWorkspace) {
        const staged = await duplicate(base, revision, instance, { signal, progress, onJob: id => { job = id; },
          async useInstalled(location, artifact) {
            if (await superseded()) throw stale();
            progress('Using verified staged installation ' + revision);
            prepared = await use(path.join(location, 'packages/0/dist'), signal);
            const plan = prepared?.plan;
            if (plan?.instance !== instance || plan.target?.commit !== revision || plan.target.artifact !== artifact)
              throw Error('The native plan does not identify the sealed development installation');
          } });
        if (staged) return null;
      }
      const artifact = await verify(saved.directory);
      progress('Using local runtime ' + revision);
      if (prepareInWorkspace) {
        prepared = await use(dist, signal);
        const plan = prepared?.plan;
        if (plan?.instance === instance && plan.target?.commit === revision && plan.target.artifact === artifact) {
          // A concurrent stage can keep reading. Never delay or replay a
          // successful preflight for cleanup; local-cleanup can retry it.
          try {
            await withKernelFileLock(destination + '.reader.lock', () =>
              duplicate(base, revision, instance, { expected: artifact, progress, signal, onJob: id => { job = id; } }), 0);
          } catch (error) { progress('Runtime copy retained for later cleanup: ' + error.message); }
        }
        return null;
      }
      return path.join(saved.directory, 'packages/0/dist');
    }
    const qualified = await locateQualifiedLocalRuntime(root, revision, {
      nodeVersion: process.version, platform: process.platform, arch: process.arch,
    });
    if (qualified) {
      await verify(qualified.directory, qualified.sha256);
      progress('Using qualified local runtime ' + revision);
      return path.join(qualified.directory, 'packages/0/dist');
    }
    if (pinned) await currentSource(); // HEAD may have changed while waiting for the producer lock.
    await run(root, process.execPath, ['--input-type=module', '--eval',
      "import { assertStandaloneNodeConfiguration } from './apps/omnitron/scripts/standalone-node.js'; assertStandaloneNodeConfiguration(process.config.variables);"]);
    return buildInWorkspace(base, revision, id => { job = id; }, async (stage, verifyVolumes) => {
      const source = path.join(stage, 'source'), output = path.join(stage, 'runtime');
      const { PATH, ...launcher } = producerPath(root, process.env);
      const env = { ...process.env, OMNITRON_HOME: path.join(stage, 'home'), TZ: 'UTC', PATH,
        TURBO_CACHE_DIR: process.env.TURBO_CACHE_DIR || path.join(base, 'turbo') };
      const command = async (cwd, exe, args, execution = signal, childEnv = env, timeoutMs = workspaceOperationMs) => {
        await verifyVolumes();
        execution.throwIfAborted();
        return run(cwd, exe, args, { env: childEnv, envMode: 'replace', timeoutMs, signal: execution });
      };
      progress('Preparing local runtime ' + revision);
      const checkedOut = preparationTimer(progress, 'checkout');
      await runBuildPhase(base, 'checkout', signal, async execution => {
        await fs.mkdir(source);
        await command(source, 'git', ['init', '--quiet'], execution);
        await command(source, 'git', ['fetch', '--quiet', '--no-tags', '--depth=1', '--', root, revision], execution);
        await command(source, 'git', ['checkout', '--quiet', '--detach', revision], execution);
      });
      checkedOut();
      if (await superseded()) throw stale(); // Do not move the previous dependency slot for an obsolete checkout.
      // Return normally on drift so verified dependencies are detached and
      // their receipt is published. Cancellation and build failures still throw.
      const history = { revision, diff: args => run(root, 'git', args, { timeoutMs: 3000, signal, envMode: 'replace',
        env: { PATH, LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0' } }) };
      const result = await withLocalDependencies({ base, stage, env, command, signal, progress, history, ...launcher }, async (checkout, buildEnv) => {
        const execute = (exe, args, execution, timeout) => command(checkout, exe, args, execution, buildEnv, timeout);
        const phase = (name, exe, args) => runBuildPhase(base, name, signal, execution =>
          execute(exe, args, execution, name === 'seal' ? sealMs : workspaceOperationMs));
        await execute(process.execPath, ['--input-type=module', '--eval',
          "import { assertBuildDependencies } from './.xec/release-policy.mjs'; await assertBuildDependencies(process.cwd());"]);
        if (await superseded()) return 'superseded';
        progress('Building backend, Console and their dependencies');
        await phase('build', 'pnpm', ['exec', 'turbo', 'run', 'build',
          '--filter=@omnitron-dev/omnitron', '--filter=@omnitron/console']);
        // Turbo can correctly reuse identical output across source commits. Bind both public entry points to this checkout.
        for (const outputDir of ['apps/omnitron/dist', 'apps/omnitron/webapp/dist'])
          await execute(process.execPath, ['apps/omnitron/scripts/stamp-build.mjs', outputDir]);
        if ((await execute('git', ['status', '--porcelain'])).trim()) throw Error('Local build changed its source checkout');
        if (await superseded()) return 'superseded';
        progress('Sealing native runtime');
        await phase('seal', process.execPath, ['apps/omnitron/scripts/freeze-backend.mjs', 'apps/omnitron', output]);
      });
      signal.throwIfAborted();
      if (result === 'superseded' || await superseded()) throw stale();
      await verifyVolumes();
      progress('Verifying sealed local runtime');
      const artifact = await verify(output);
      requireBuildSpace(base, 'publish', await localBuildSpace(base, 'publish'));
      signal.throwIfAborted();
      if (prepareInWorkspace) {
        // Verification can outlast the checkout. Until handoff the output
        // still belongs to this job. After handoff any refusal can need a retry.
        if (await superseded()) throw stale();
        // The native prepare command installs an independent, sealed copy. Keep
        // the job lock until it exits. Only the private build tree is disposable.
        try {
          prepared = await use(path.join(output, 'packages/0/dist'), signal);
          const target = prepared?.plan?.target;
          if (prepared?.plan?.instance !== instance || target?.commit !== revision ||
              target?.artifact !== artifact || !/^[a-f0-9]{64}$/.test(artifact))
            throw Error('The native plan does not identify the sealed development installation');
          const location = installed(instance, artifact);
          if (await fs.realpath(location) !== location || location.startsWith(stage + path.sep))
            throw Error('Expected an independent installed runtime');
          await verify(location, artifact);
          await verifyVolumes();
          await writePrivateRecord(destination + '.installed.json', { protocol: 1, commit: revision, artifact });
          progress('Verified installed runtime ' + artifact + '. Releasing the redundant build copy with its workspace.');
          return null;
        } catch (error) {
          // A refused preflight must not force a rebuild. Keep this candidate
          // at its normal cache key and propagate the original refusal.
          await verifyVolumes();
          await fs.rename(output, destination);
          await syncDirectory(base);
          throw error;
        }
      }
      await fs.rename(output, destination);
      await syncDirectory(base);
      return dist;
    }, progress, { run, signal });
  });

  try { candidate = await prepare(); }
  catch (error) { failure = error; }
  if (deferCleanup) {
    if (job) progress('Build workspace ' + job + ' is registered for cleanup in ' + base + '. Inspect it with xec update local-cleanup --status using the same cache.');
    try { await schedule(base, job); }
    catch (error) { progress('Workspace cleanup was not scheduled: ' + error.message + '. Retry with xec update local-cleanup using the same cache.'); }
  } else if (job) {
    const cleanup = await cleanWorkspace(base, job, run, workspaceLockSeconds, signal);
    if (cleanup?.state !== 'cleaned') {
      const cause = Error(cleanup?.error ?? 'Workspace cleanup is unconfirmed');
      if (failure) throw new AggregateError([failure, cause], 'Local build and workspace cleanup failed');
      throw cause;
    }
  }
  if (failure) throw failure;
  signal?.throwIfAborted();
  let result = prepared;
  const consume = async directory => {
    if (pinned) await currentSource();
    signal.throwIfAborted();
    return use(directory, signal);
  };
  if (candidate === dist) {
    result = await withLocalReader(base, revision, async saved => {
      if (!saved) throw Error('Verified local runtime is no longer available');
      if (installedArtifact && installedArtifact !== saved.artifact)
        throw Error('Installed runtime changed before acquiring reader lock');
      if (pinned || saved.artifact) await verify(saved.directory, saved.artifact);
      if (saved.artifact) progress('Using installed runtime ' + revision);
      return consume(path.join(saved.directory, 'packages/0/dist'));
    }, instance);
  } else if (candidate !== null) result = await consume(candidate);
  signal?.throwIfAborted();
  return result;
}
