import { createHash, randomUUID } from 'node:crypto';
import { mkdir, realpath, stat } from 'node:fs/promises';
import { Pipeline } from '@xec-sh/ops/pipeline';
import { fs, path, UserError } from '@xec-sh/ops';
import { releaseCommand, ReleaseCommandError } from '@xec-sh/ops/release';
import { qualifiedRuntimes } from '../qualification.mjs';
import { githubQualification } from '../github-qualification.mjs';
import policy from '../release-policy.mjs';
import { publishedPlatform } from '../release/published.js';
import { planStackRecovery, runStackProfile, stackTransitions } from '../release/stack.js';
import { privateFile, stackAuto } from '../release/stack-auto.js';
import { deploy, revalidateDeployment, sealDeployment, supersedeDeployment } from '../host-update/deploy.js';
import { retainNativeHandoff } from '../native-delivery.mjs';
import { resolveLocalRuntime, withLocalReader, withLocalRuntime, verifyLocalRuntime } from '../local-runtime.js';
import { physicalCache } from '../local-runtime-cleanup.js';
import { acceptedCleanupStatus, cleanupCache, queueAcceptedCleanup, requirePrimaryCheckout } from '../local-runtime-collector.js';
import { developmentCacheDirectory } from '../../apps/omnitron/bin/sdk-transition.js';
import { consumerObjectId, sameConsumerFormat } from '../../apps/omnitron/bin/sdk-git.js';
import { getExecutionSignal } from '@xec-sh/core';
import { DEFAULT_SOCKET_PATH, OMNITRON_HOME } from '../../apps/omnitron/src/config/defaults.ts';
import { inspectRuntimeUsage } from '../local-runtime-usage.js';
import { parseStrict } from '../../apps/omnitron/data/operations/recovery-observations.js';
import { CommandResultError, readCommandResult } from '../../apps/omnitron/src/shared/command-result.ts';
import { withRuntimeUpdateProgress } from '../../apps/omnitron/src/shared/runtime-update-progress.ts';
import { withKernelFileLock } from '@xec-sh/ops/utils/file-lock';
import { saveEvidence } from '../evidence.js';
import { isDeepStrictEqual } from 'node:util';
import { qualificationSample, stagePublication } from '../host-update/plan.js';
import { hostAuto } from '../host-update/auto.js';
import { localAuto } from '../local-auto.js';
import { controllerEnvironment } from '../controller-cli.js';

export { receiverQualification } from '../host-update/plan.js';

async function retain(base, reader, provider, context, evidence, catalog) {
  const directory = path.join(base, 'native-' + context.commit + '-' + evidence.id + '-' + evidence.attempt);
  const runtime = await withKernelFileLock(directory + '.lock', () => retainNativeHandoff({
    directory, readerCommit: reader, evidence, context, catalog, repository: policy.repository,
    withReader: read => withLocalReader(base, reader, read),
    download: destination => provider.downloadNative(context, evidence, destination),
  }));
  return { commit: context.commit, previous: context.previous, node: context.node, workflowCommit: evidence.workflowCommit,
    run: evidence.url, runtime };
}

const component = value => typeof value === 'string' && /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/.test(value);
const gitSha = value => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);

async function confirmReattestation(reply, directory, { stack, revision, dryRun, review }) {
  const exact = (object, keys) => object && typeof object === 'object' && !Array.isArray(object)
    && Object.keys(object).length === keys.length && keys.every(key => Object.hasOwn(object, key));
  const hash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
  const uuid = value => typeof value === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value);
  const positive = value => Number.isSafeInteger(value) && value > 0;
  const proof = reply?.evidence, sdk = proof?.registrySdk;
  if (!exact(reply, ['state', 'digest', 'revision', 'stack', 'confirmed', 'evidence'])
    || reply.state !== (dryRun ? 'reviewed' : 'accepted') || !hash(reply.digest) || (review && reply.digest !== review)
    || reply.revision !== revision || typeof reply.stack !== 'string' || !component(reply.stack.split('/')[0])
    || reply.stack !== reply.stack.split('/')[0] + '/' + stack
    || !Array.isArray(reply.confirmed) || !reply.confirmed.length || !reply.confirmed.every(component)
    || new Set(reply.confirmed).size !== reply.confirmed.length
    || !exact(proof, ['kind', 'ownerId', 'epoch', 'registrySdk', 'review', 'updates'])
    || proof.kind !== 'stack-reattest' || proof.review !== reply.digest || !uuid(proof.ownerId) || !positive(proof.epoch)
    || !Array.isArray(proof.updates) || proof.updates.length !== 1 || !hash(proof.updates[0])
    || !exact(sdk, ['protocol', 'registeredPath', 'root', 'revision', 'tree', 'framework', 'imports', 'stop',
      'transition', 'review', 'attemptSha256', 'lock', 'inputs', 'release'])
    || sdk.protocol !== 1 || sdk.root !== directory || sdk.revision !== revision || !sameConsumerFormat(revision, sdk.tree) || !gitSha(sdk.framework)
    || !positive(sdk.imports) || !uuid(sdk.stop) || !uuid(sdk.transition)
    || ![sdk.review, sdk.attemptSha256, sdk.lock, sdk.inputs, sdk.release].every(hash)
    || typeof sdk.registeredPath !== 'string' || !path.isAbsolute(sdk.registeredPath)
    || await realpath(sdk.registeredPath).catch(() => null) !== directory)
    throw new UserError('Unconfirmed stack reattestation. Inspect sdk status --stack before taking further action.');
}

// Wait only for the private handoff and spawn. The accepted owner must be
// observed live in the worker, not inferred from the command that queued it.
async function afterAccepted(receipt, review, root, cache, schedule) {
  try {
    return await queueAcceptedCleanup(OMNITRON_HOME, receipt, review,
      developmentCacheDirectory(cache && path.resolve(root, cache)), getExecutionSignal(), schedule);
  } catch { return { state: 'deferred', reason: 'cleanup-unavailable' }; }
}

/** Xec orchestrates; the daemon remains the authority for pins, roles, locks and recovery. */
async function runUpdate(operation, target, values, options) {
  const local = operation.startsWith('local-');
  if (values.rollback && !values.review) throw new UserError('--rollback requires the exact --review digest');
  if (values.reconcile && !values.review) throw new UserError('--reconcile requires the exact --review digest');
  if (values.review !== undefined && !/^[a-f0-9]{64}$/.test(values.review))
    throw new UserError('--review requires the exact 64-character SHA-256 digest');
  const root = options.root ?? process.cwd();
  const run = options.run ?? releaseCommand;
  const consoleAction = values.reserveConsole ? 'reserve' : values.discardConsole ? 'discard' : undefined;
  const requirePrimary = () => requirePrimaryCheckout(root, run);
  const output = options.progress ?? console.log;
  const progress = options.onProgress ?? options.progress ?? console.error;
  const published = version => (options.published ?? publishedPlatform)(root, version, {
    managedRegistry: values.managedRegistry, run,
  });
  if (values.cacheDir && (!local || target)) throw Error('--cache-dir applies only when building the current local revision');
  const inspection = operation === 'local-sync' && (values.status || values.rollback || values.reconcile);
  if (local && values.cli && !inspection) throw new UserError('Local updates require the candidate and its own CLI');
  if (consoleAction) await requirePrimary();
  if (operation === 'local-sync' && target) throw new UserError('local-sync finalizes the current clean Omnitron checkout');
  if ((values.rollback || values.reconcile) && values.cacheDir) throw new UserError('Recovery uses the reviewed installed runtime; inspect local-sync --status');
  const cache = values.cacheDir ?? process.env.OMNITRON_DEV_CACHE;
  if (operation === 'fetch') {
    const runId = Number(values.run);
    const reader = values.readerCommit ?? target;
    if (![target, values.previous, reader].every(value => /^[a-f0-9]{40}$/.test(value)) || target === values.previous ||
        !/^[1-9]\d*$/.test(values.run) || !Number.isSafeInteger(runId) || !policy.qualification.nodes.includes(values.nodeVersion))
      throw new UserError('Use distinct source and previous revisions, full commit hashes, a supported native Node version and a GitHub run ID');
    const context = { commit: target, previous: values.previous, node: values.nodeVersion, name: 'Native handoff',
      observeOnly: true, waitForRun: values.wait === true, signal: getExecutionSignal(),
      ...(values.nativeArchive !== undefined && { nativeArchive: values.nativeArchive }) };
    const provider = githubQualification({ root, policy, run, progress });
    await provider.ci({ ...context, name: 'Source CI' });
    const evidence = await provider.native(context, { runId });
    const base = await physicalCache(developmentCacheDirectory(cache), true);
    const catalog = values.baselineCatalog === undefined ? undefined :
      { receipt: path.resolve(root, values.baselineCatalog), home: OMNITRON_HOME };
    const result = await retain(base, reader, provider, context, evidence, catalog);
    output(JSON.stringify(result, null, 2));
    return result;
  }
  if (operation === 'local-cleanup') {
    if (values.installed) {
      if (values.cacheDir || Boolean(values.status) === Boolean(values.review))
        throw new UserError('Use local-cleanup --installed with exactly one of --status or --review SHA and no --cache-dir');
      await requirePrimary();
      const { retireRuntimes } = await import('../local-runtime-retirement.js');
      const signal = getExecutionSignal();
      const report = await retireRuntimes(OMNITRON_HOME, {
        inspectUsage: releases => inspectRuntimeUsage(releases, run, signal), review: values.review, signal,
      });
      output(JSON.stringify(report, null, 2));
      return report;
    }
    if (values.review !== undefined) throw new UserError('--review requires --installed');
    const requested = developmentCacheDirectory(cache && path.resolve(root, cache));
    const report = await cleanupCache(requested, { status: values.status, run, progress, signal: getExecutionSignal() });
    if (values.status) report.automatic = await acceptedCleanupStatus(OMNITRON_HOME);
    output(JSON.stringify(report, null, 2));
    if (!values.status && !report.busy && report.jobs.some(job => ['failed', 'invalid'].includes(job.state)))
      throw new UserError('Some build workspaces still require cleanup. Inspect xec update local-cleanup --status.');
    return report;
  }
  const invoke = async (executable, prefix, argv, signal, timeoutMs) => {
    let response, failure;
    const observe = operation === 'local-sync' && argv[2] !== 'status';
    const executeCommand = observe ? withRuntimeUpdateProgress(run, progress) : run;
    try { response = await executeCommand(root, executable, [...prefix, '--json', ...argv], {
      ...((executable === 'omnitron' || ['reattest', 'revalidate'].includes(operation)) && { env: controllerEnvironment() }),
      timeoutMs: timeoutMs ?? (observe ? 60 * 60_000 : 30 * 60_000), ...(signal && { signal }),
    }); }
    catch (error) {
      if (!(error instanceof ReleaseCommandError)) throw error;
      response = error.stdout.trim() ? error.stdout : error.stderr;
      failure = error;
    }
    if (operation === 'revalidate-deploy') {
      try {
        parseStrict(response);
        return readCommandResult(response, argv.join(' '), failure ? failure.status || 1 : 0, failure);
      } catch {
        throw new UserError('Unconfirmed revalidation. If issued, observe the exact review without repeating apply.');
      }
    }
    try { return readCommandResult(response, argv.join(' '), failure ? failure.status || 1 : 0, failure); }
    catch (error) {
      if (!(error instanceof CommandResultError)) throw error;
      if (operation === 'supersede-deploy' || operation === 'seal-deploy')
        throw new UserError('Unable to verify the registered deployment evidence');
      if (['deploy', 'host-auto', 'reattest', 'revalidate'].includes(operation)) throw error;
      const reply = error.reply;
      if (reply?.ok === true) output(JSON.stringify(reply.data, null, 2));
      else if (reply && Object.keys(reply).some(key => !['ok', 'error'].includes(key))) output(JSON.stringify(reply, null, 2));
      throw new UserError(error.message, { exitCode: error.exitCode });
    }
  };
  const invokeReader = async (readerCommit, argv) => withLocalRuntime(root, cache, run, progress, async (dist, execution) => {
    const runtime = path.resolve(dist, '../../..');
    const node = path.join(runtime, 'node'), cli = path.join(dist, 'cli/omnitron.js');
    const stamp = await fs.readJson(path.join(dist, 'BUILD.json'));
    if (stamp.commit !== readerCommit || stamp.dirty !== false || dist !== path.join(runtime, 'packages/0/dist') ||
        await realpath(node) !== node || await realpath(cli) !== cli)
      throw new UserError('The sealed CLI does not match the requested reader');
    execution.throwIfAborted();
    return invoke(node, [cli], argv, execution);
  }, { readerCommit });
  if (operation === 'revalidate') {
    const { readerCommit, stack, review } = values;
    if (!component(target) || !component(stack) || !gitSha(readerCommit) || !cache || !path.isAbsolute(cache) || (values.dryRun && review))
      throw new UserError('Use revalidate <project> <stack> --reader-commit <clean main SHA> [--dry-run | --review <digest>] with an absolute OMNITRON_DEV_CACHE');
    const reply = await invokeReader(readerCommit, ['stack', 'revalidate', target, stack, '--checkout-restart',
      ...(review ? ['--review', review] : [])]);
    if (reply?.protocol !== 1 || reply.scope?.project !== target || reply.scope?.stack !== stack ||
        reply.applied !== !!review || !/^[a-f0-9]{64}$/.test(reply.digest) || (review && reply.digest !== review))
      throw new UserError('Unconfirmed checkout restart. Inspect stack revalidate before continuing.');
    output(JSON.stringify(reply, null, 2));
    return reply;
  }
  if (operation === 'reattest') {
    if (!target || !component(values.stack) || !consumerObjectId(values.revision) || (values.dryRun && values.review))
      throw new UserError('Use reattest <project-dir> --stack <name> --revision <full project commit> [--dry-run | --review <digest>]');
    const { readerCommit } = values;
    if (readerCommit !== undefined && (!gitSha(readerCommit) || !(values.dryRun || values.review) ||
        !cache || !path.isAbsolute(cache)))
      throw new UserError('Use --reader-commit with the exact clean main SHA, an absolute OMNITRON_DEV_CACHE and --dry-run or --review DIGEST');
    const directory = await realpath(path.resolve(root, target));
    if (!(await stat(directory)).isDirectory()) throw new UserError('Expected a project directory');
    const signal = getExecutionSignal();
    signal?.throwIfAborted();
    const argv = ['sdk', 'reattest', '--project-dir', directory,
      '--stack', values.stack, '--revision', values.revision,
      ...(values.dryRun ? ['--check'] : values.review ? ['--review', values.review] : [])];
    const response = readerCommit === undefined ? await invoke('omnitron', [], argv, signal)
      : await invokeReader(readerCommit, argv);
    await confirmReattestation(response, directory, values);
    output(JSON.stringify(response, null, 2));
    return response;
  }
  const execute = async (candidate, signal) => {
    const runtime = candidate ? path.resolve(candidate, '../../..') : null;
    if (candidate && candidate !== path.join(runtime, 'packages/0/dist'))
      throw new UserError('Local updates require the sealed candidate packages/0/dist and its own CLI');
    if (runtime && target) await verifyLocalRuntime(root, runtime, run);
    const executable = runtime ? path.join(runtime, 'node') : values.cli ?? 'omnitron';
    const prefix = candidate ? [path.join(candidate, 'cli/omnitron.js')] : [];
    const call = argv => invoke(executable, prefix, argv, signal);
    if (operation === 'seal-deploy' || operation === 'revalidate-deploy') {
      const cancellation = getExecutionSignal();
      const services = { root, progress, signal: cancellation, wait: options.wait,
        call: (args, timeout) => invoke(executable, prefix, args, cancellation, timeout) };
      const pins = path.resolve(root, values.pins);
      return operation === 'seal-deploy' ? sealDeployment(target, values.requestId, pins, values, services) :
        revalidateDeployment(target, values.requestId, pins, path.resolve(root, values.renewal), values, services);
    }
    if (operation === 'supersede-deploy') {
      const cancellation = getExecutionSignal();
      return supersedeDeployment(target, values.requestId, path.resolve(root, values.accepted), values, {
        root, progress, signal: cancellation, wait: options.wait,
        call: (args, timeout) => invoke(executable, prefix, args, cancellation, timeout),
      });
    }
    if (operation === 'deploy') {
      const cancellation = getExecutionSignal();
      const deliver = values.console ? (await import('../host-update/console-deploy.js')).consoleDeploy :
        values.kind === 'user' ? (await import('../host-update/user-deploy.js')).deployUser : deploy;
      const services = { root, run, progress, signal: cancellation, wait: options.wait,
        call: (args, timeout) => invoke(executable, prefix, args, cancellation, timeout),
        stage: (p, builds, beforeStage) => {
          const input = { node: [p.nodeId], requestId: p.requestId, runtime: [p.runtime], managedRegistry: p.managedRegistry };
          return runUpdate('plan', p.version, input, { ...options, progress: () => {}, onProgress: progress, beforeStage,
            published: (cwd, version) => stagePublication(builds, cwd, version, input) });
        },
      };
      const file = values.initial
        ? await (await import('../host-update/console-deploy.js')).initialConsolePolicy(target, values.initial, services)
        : path.resolve(root, target);
      return deliver(file, values, services);
    }
    if (operation === 'host-auto') {
      const cancellation = getExecutionSignal();
      return hostAuto(path.resolve(root, target), values,
        (argv, timeout) => invoke(executable, prefix, argv, cancellation, timeout), progress, cancellation, options.wait);
    }
    if (operation === 'local-stage') return call(['backend', 'install', runtime]);
    if (operation === 'local-sync') {
      if (!inspection) {
        if (consoleAction) await requirePrimary();
        const stamp = await fs.readJson(path.join(candidate, 'BUILD.json'));
        const revision = (await run(root, 'git', ['rev-parse', '--verify', 'HEAD^{commit}'])).trim();
        if (stamp.commit !== revision || stamp.dirty !== false || (await run(root, 'git', ['status', '--porcelain'])).trim())
          throw new UserError('The development checkout changed after runtime preparation. Commit the batch and prepare it again');
        if (consoleAction) {
          const { sha256 } = await fs.readJson(path.join(runtime, 'RUNTIME.json'));
          const result = await call(['runtime', 'update', consoleAction, runtime]);
          const hash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
          const reserve = consoleAction === 'reserve';
          // Discard follows the journal's stopped allocation even after main advances.
          if (result?.protocol !== 1 || result.phase !== (reserve ? 'reserved' : 'discarded') ||
              !hash(result.reservation) || !hash(result.target?.artifact) ||
              typeof result.target.commit !== 'string' || !/^[a-f0-9]{40}$/.test(result.target.commit) ||
              (reserve && (result.target.artifact !== sha256 || result.target.commit !== revision)) ||
              ((reserve || result.containerId !== undefined) && !hash(result.containerId)))
            throw new UserError('Invalid Console reservation receipt for this operation');
          return result;
        }
      }
      const action = values.status ? ['status', ...(values.journal ? ['--journal'] : [])] :
        values.rollback ? ['recover', values.review] : values.reconcile ? ['reconcile', values.review] :
        values.review ? ['apply', values.review] : ['prepare', runtime];
      const result = await call(['runtime', 'update', ...action]);
      return result;
    }
    if (operation === 'qualify') {
      if (!values.node || values.node.startsWith('-') || values.node.trim() !== values.node)
        throw Error('Use an exact registered node name or ID');
      const release = await published(target);
      const observe = () => qualificationSample(root, values, release, call);
      const receiver = await observe();
      const { baseline } = receiver;
      const context = { ...receiver.context, publication: release, signal: getExecutionSignal() };
      const reader = values.readerCommit ?? context.previous;
      if (!/^[a-f0-9]{40}$/.test(reader)) throw Error('Expected the exact local archive reader revision');
      const base = await physicalCache(developmentCacheDirectory(cache), true);
      const provider = githubQualification({ root, policy, run, progress });
      await provider.ci({ ...context, name: 'Source CI' });
      const file = path.join(base, ['handoff', context.commit, context.previous, baseline.runtime, context.node].join('-') + '.json');
      const evidence = await withKernelFileLock(file + '.lock', async () => {
        const saved = await fs.readJson(file).catch(error => { if (error.code !== 'ENOENT') throw error; });
        return provider.native(context, saved, record => saveEvidence(file, record));
      });
      const result = await retain(base, reader, provider, context, evidence);
      const current = await observe();
      if (!isDeepStrictEqual(current, receiver)) throw Error('Registered receiver changed during qualification');
      return { ...result, nodeId: current.nodeId, publication: release };
    }
    if (operation === 'plan') {
      if (!values.node?.length) throw Error('Select at least one registered node');
      if (new Set(values.node).size !== values.node.length || values.node.some(node => !node || node.startsWith('-') || node.trim() !== node))
        throw Error('Use distinct registered node names or IDs, not command options');
      const id = values.requestId ?? randomUUID();
      if (!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(id)) throw Error('Invalid request ID');
      const release = await published(target);
      const commit = release.commit;
      progress('Published ' + release.version + ' · ' + commit + ' · ' + release.sha256);
      const runtimes = values.runtime ? values.runtime.map(value => path.resolve(root, value)) : await qualifiedRuntimes(root, commit);
      if (!runtimes.length) throw Error('No qualified native runtime is available');
      // Reject a mixed candidate before the catalog or any remote node can be changed.
      for (const runtime of runtimes) {
        const stamp = await fs.readJson(path.join(runtime, 'packages/0/dist/BUILD.json'));
        if (stamp.commit !== commit || stamp.dirty !== false) throw Error('Runtime source differs from the published release');
      }
      progress('Plan ' + id + '. If interrupted, use xec update status ' + id + '; do not replay apply.');
      let plan;
      const pipeline = Pipeline.create('platform-update-plan')
        .step('catalog', { run: async () => { await call(['fleet', 'rollout', 'import', ...runtimes]); } })
        .step('prepare', { dependsOn: ['catalog'], run: async ({ signal }) => {
          // Fleet has one planning writer per controller. Hold only through --wait, including nested deploy plans.
          const socket = path.resolve(root, process.env.OMNITRON_SOCKET ?? DEFAULT_SOCKET_PATH);
          const locks = path.join(path.dirname(socket), '.xec-locks');
          await mkdir(locks, { recursive: true, mode: 0o700 });
          plan = await withKernelFileLock(path.join(locks, path.basename(socket) + '.stage.lock'), async () => {
            signal.throwIfAborted();
            await options.beforeStage?.();
            return call(['fleet', 'rollout', 'plan', commit, ...values.node, '--stage', '--wait', '--request-id', id]);
          }, 30 * 60);
          if (plan?.id !== id || plan.commit !== commit || plan.state !== 'planned') throw Error('Controller did not confirm the requested plan');
        } });
      const result = await pipeline.run({}, { onEvent(event) {
        if (event.type === 'step-start') progress(event.step + ' · running');
        if (event.type === 'step-complete') progress(event.step + ' · ' + (event.result.success ? 'complete' : event.result.error));
      } });
      if (!result.success) throw Error('Update preparation failed.' + (options.beforeStage ? '' : ' Inspect xec update status ' + id) + '\n' +
        result.steps.filter(step => !step.success).map(step => step.error).join('\n'));
      return { ...plan, publication: release };
    }
    if (!operation.startsWith('local-') && target && !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(target)) throw Error('Use the exact rollout UUID');
    if (operation === 'apply') {
      const plan = await call(['fleet', 'rollout', 'status', target]);
      if (plan?.id !== target || plan.state !== 'planned')
        throw Error('Only a confirmed pending plan may start. Inspect update status ' + target);
      const release = await published(values.release);
      if (plan.commit !== release.commit) throw Error('The plan and published release select different commits');
    }
    if (values.supersededBy !== undefined && !/^[a-f0-9]{40}$/.test(values.supersededBy))
      throw new UserError('Supply the full installed replacement commit');
    const argv = operation.startsWith('local-')
      ? ['backend', 'upgrade', candidate, ...(operation === 'local-check' ? ['--check'] : [])]
      : ['fleet', 'rollout', operation, ...(target ? [target] : []), ...(['apply', 'status'].includes(operation) ? ['--wait'] : []),
        ...(values.supersededBy !== undefined ? ['--superseded-by', values.supersededBy] : [])];
    const result = await call(argv);
    return result;
  };
  let result;
  if (operation === 'local-sync' && values.review) {
    // An older installed CLI can recover legacy reviews, but cannot account for
    // a reserved container that has not reached the target allocation journal.
    // Use the trusted reader even when --cli points at that older installation.
    const read = journal => invoke(process.execPath, ['--conditions=omnitron-source', '--import=tsx/esm',
      path.join(root, 'apps/omnitron/src/cli/omnitron.ts')], ['runtime', 'update', 'status', values.review, ...(journal ? ['--journal'] : [])]);
    const reviewed = inspection ? (await read(true))?.receipt : undefined;
    if (inspection && (reviewed?.digest !== values.review || !reviewed.plan?.target ||
        createHash('sha256').update(JSON.stringify(reviewed.plan)).digest('hex') !== values.review))
      throw new UserError('Recovery requires a matching local update receipt');
    if (inspection && !Object.hasOwn(reviewed.plan, 'consoleReservation')) {
      result = await execute(null);
    } else {
      // Full inspection verifies the installed bytes and both build stamps.
      // Recovery is independent of the current Git revision and build cache.
      const status = await read(false);
      const records = inspection ? [status?.receipt] : [status?.receipt, status?.prepared];
      const plan = records.find(record => record?.digest === values.review)?.plan;
      const runtime = status?.runtime;
      if (!plan?.target || !runtime?.directory || !path.isAbsolute(runtime.directory) ||
          plan.target.commit !== runtime.commit || plan.target.artifact !== runtime.artifact)
        throw new UserError('The reviewed update has no matching verified installation');
      if (inspection && (JSON.stringify(plan) !== JSON.stringify(reviewed.plan) || !plan.consoleReservation ||
          typeof plan.instance !== 'string' || !path.isAbsolute(plan.instance) ||
          !/^[a-f0-9]{64}$/.test(plan.target.artifact) || !/^[a-f0-9]{40}$/.test(plan.target.commit) ||
          runtime.directory !== path.join(plan.instance, 'runtime/releases', plan.target.artifact) ||
          runtime.node !== path.join(runtime.directory, 'node') || runtime.cli !== path.join(runtime.directory, 'packages/0/dist/cli/omnitron.js')))
        throw new UserError('The reserved Console recovery does not match the reviewed installation');
      result = await execute(path.join(runtime.directory, 'packages/0/dist'));
      if (inspection && (result?.digest !== values.review || JSON.stringify(result.plan) !== JSON.stringify(plan) ||
          !(values.reconcile ? ['accepted'] : ['aborted', 'rolled-back']).includes(result.phase)))
        throw new UserError('The installed candidate did not confirm the reserved Console recovery');
    }
  } else if (local && !inspection && !target) {
    result = await withLocalRuntime(root, cache && path.resolve(root, cache), run, progress, execute,
      { deferCleanup: operation === 'local-sync' || operation === 'local-stage', prepareInWorkspace: operation === 'local-sync' && !consoleAction,
        schedule: options.scheduleCleanup });
  } else {
    result = await execute(local && !inspection ? path.resolve(root, target) : null);
  }
  if (operation === 'local-sync' && values.review && !values.rollback && !values.status &&
      !options.deferAcceptanceCleanup && result?.phase === 'accepted') {
    result = { ...result, cleanup: await afterAccepted(result, values.review, root, cache, options.scheduleAcceptedCleanup) };
  }
  if (operation === 'local-sync' && values.status && result?.receipt?.digest) {
    const cleanup = await acceptedCleanupStatus(OMNITRON_HOME);
    if (cleanup?.review === result.receipt.digest) result = { ...result, cleanup };
  }
  output(JSON.stringify(result, null, 2));
  return result;
}

/** Register the actual operation shapes, rather than forwarding an argv array. */
export function command(program, options = {}) {
  const update = program.command('update')
    .description('Prepare and follow managed updates through the authoritative Omnitron daemon')
    .allowExcessArguments(false)
    .addHelpText('after', `
Local preparation preserves verified builds in OMNITRON_DEV_CACHE (or --cache-dir).
Review the returned digest before local-sync --review DIGEST. After an interrupted
operation inspect status; use reconciliation/recovery instead of replaying apply.
`);
  const operation = (signature, description) => update.command(signature)
    .description(description).allowExcessArguments(false)
    .option('--cli <executable>', 'Controller CLI for fleet operations or local status/recovery');
  const collect = (value, previous = []) => [...previous, value];
  update.command('plan-recovery <profile>').description('Prepare a native QA definition from three issuer receipts without starting a run')
    .allowExcessArguments(false)
    .requiredOption('--incumbent <file>', 'Serving release issuer receipt')
    .requiredOption('--candidate <file>', 'Published candidate issuer receipt')
    .requiredOption('--recovery <file>', 'Compatible return issuer receipt')
    .requiredOption('--probe <sha>', 'Full application probe revision')
    .requiredOption('--qa-node <id>', 'Enrolled isolated QA node')
    .requiredOption('--out <file>', 'Save the definition in a private directory')
    .action((profile, options) => planStackRecovery(profile, options));
  const transitionOption = () => program.createOption('--transition <mode>',
    'Keep infrastructure by default (preserve), require verified overlap (seamless), or allow a full stop (reconcile)').choices(stackTransitions);
  update.command('seal-deploy <node-id> <request-id>').allowExcessArguments(false)
    .description('Fence an unresolved direct prepare with an independently verified operator')
    .requiredOption('--pins <file>', 'Private JSON binding the independent operator and prior acceptance')
    .option('--dry-run', 'Check the original attempt and generate a seal review without closing it (default)')
    .option('--review <digest>', 'Seal the exact reviewed preparation once and independently observe its result')
    .option('--observe', 'Only observe and reconcile a previously issued seal for --review')
    .action((node, requestId, values, cmd) => runUpdate('seal-deploy', node, {
      requestId, pins: values.pins, review: values.review, observe: values.observe,
      dryRun: !!(values.dryRun || cmd.optsWithGlobals().dryRun || values.review === undefined),
    }, options));
  update.command('revalidate-deploy <node-id> <request-id>').allowExcessArguments(false)
    .description('Renew the preserved observations for one sealed deployment with an independent operator')
    .requiredOption('--pins <file>', 'Original private seal pins and prior acceptance')
    .requiredOption('--renewal <file>', 'Private JSON with the original seal review and the new operator identity')
    .option('--dry-run', 'Review only the proved observations and retained stack (default)')
    .option('--review <digest>', 'Apply the exact reviewed renewal once and independently observe it')
    .option('--observe', 'Observe the existing --review only, including after a lost response')
    .action((node, requestId, values, cmd) => runUpdate('revalidate-deploy', node, {
      requestId, pins: values.pins, renewal: values.renewal, review: values.review, observe: values.observe,
      dryRun: !!(values.dryRun || cmd.optsWithGlobals().dryRun || values.review === undefined),
    }, options));
  update.command('supersede-deploy <node-id> <request-id>').allowExcessArguments(false)
    .description('Retire an unresolved preparation after a separate accepted direct installation of the same release')
    .requiredOption('--accepted <file>', 'The exact host-auto binding of the later accepted transition')
    .option('--relocation-evidence <file>', 'Private verified-launch witnesses of an externally accepted relocation')
    .option('--dry-run', 'Review the evidence without closing the deployment (default)')
    .option('--review <digest>', 'Record supersession locally without dispatch or activation')
    .action((node, requestId, values, cmd) => runUpdate('supersede-deploy', node, {
      requestId, accepted: values.accepted, review: values.review, relocationEvidence: values.relocationEvidence,
      dryRun: !!(values.dryRun || cmd.optsWithGlobals().dryRun || values.review === undefined),
    }, options));
  update.command('console <node-id>').allowExcessArguments(false)
    .description('Offer the first complete update of a dedicated Console installation')
    .requiredOption('--baseline <file>', 'Original NATIVE.json')
    .requiredOption('--runtime <directory>', 'Qualified successor runtime')
    .requiredOption('--release <version>', 'Published package version')
    .requiredOption('--operator-directory <directory>', 'Verified independent system operator')
    .requiredOption('--operator-review <digest>', 'SHA-256 of its operator.json')
    .option('--handoff-intent <uuid>', 'Original qualification UUID of a separately dispatched direct handoff')
    .option('--managed-registry', 'Verify the managed package publication')
    .action((nodeId, values, cmd) => {
      if (cmd.optsWithGlobals().dryRun) throw new UserError('Use update deploy --dry-run with an existing policy');
      return runUpdate('deploy', nodeId, { console: true, initial: { ...values, version: values.release } }, options);
    });
  update.command('deploy <policy>').allowExcessArguments(false)
    .description('Update one project or a complete qualified Linux host with verification and automatic return')
    .option('--console', 'Check a platform policy and wait for this exact update to be requested in Console')
    .option('--dry-run', 'Check the policy and observe without staging or activation')
    .option('--review <digest>', 'Pin the reviewed system units or user manager deployment and use the same digest to resume')
    .action(async (name, values, cmd) => {
      const file = path.resolve(options.root ?? process.cwd(), name);
      const dryRun = !!(values.dryRun || cmd.optsWithGlobals().dryRun);
      await privateFile(file);
      const input = await fs.readJson(file);
      if (values.console) {
        if (input?.kind !== 'platform' || dryRun || values.review !== undefined)
          throw new UserError('--console requires a platform policy without --review or --dry-run');
        return runUpdate('deploy', file, { console: true }, options);
      }
      if (input?.kind === 'user') return runUpdate('deploy', file, { dryRun, review: values.review, kind: 'user' }, options);
      if (input?.kind === 'platform') return runUpdate('deploy', file, { dryRun, review: values.review }, options);
      if (values.review !== undefined) throw new UserError('--review is only available for platform deployments');
      if (input?.kind === 'owner') {
        const { deployOwner } = await import('../host-update/owner-deploy.js');
        const outcome = await deployOwner(file, { dryRun }, options.ownerAdapter).catch(error => {
          if (error?.ingress) console.error(JSON.stringify({ state: 'failed', ingress: error.ingress }));
          throw error;
        });
        console.log(JSON.stringify(outcome));
        return outcome;
      }
      if (input?.kind !== undefined || input?.schema !== 1 || !input.profile || !input.builder)
        throw new UserError('Expected a platform deployment or a registered stack policy');
      return (options.stackAuto ?? stackAuto)(file, { dryRun });
    });
  update.command('host-auto <policy>').allowExcessArguments(false)
    .description('Prepare or follow a delivered Linux host transition and verify the replacement twice')
    .addOption(program.createOption('--dry-run', 'Read the registered controller journal without dispatch').conflicts('review'))
    .option('--review <digest>', 'Apply the exact prepared transition once or follow its existing receipt')
    .action((file, values, cmd) => {
      const dryRun = values.dryRun || cmd.optsWithGlobals().dryRun;
      if (dryRun && values.review !== undefined) throw new UserError('A dry run cannot activate a host transition');
      return runUpdate('host-auto', file, { ...values, dryRun }, options);
    });
  update.command('stack-auto <policy>').description('Converge a registered stack to its pinned local Git branch through the reviewed issuer and controller')
    .allowExcessArguments(false)
    .option('--dry-run', 'Read Git, preparation and serving evidence without submitting any work')
    .addOption(program.createOption('--until <stage>', 'Stop after verified build or recipient preparation, without activation')
      .choices(['build', 'prepare']).conflicts('dryRun'))
    .addOption(transitionOption().conflicts('until'))
    .addOption(program.createOption('--stage-direct-gateway', 'Stage the direct gateway for a later preserve activation with --until prepare')
      .conflicts(['transition', 'dryRun', 'retryCapacity', 'retryPreflight', 'reviewInstallation', 'retryInstallation']))
    .addOption(program.createOption('--stage-gateway-lua', 'Stage one gateway Lua module with --stage-direct-gateway --until prepare')
      .conflicts(['transition', 'dryRun', 'retryCapacity', 'retryPreflight', 'reviewInstallation', 'retryInstallation']))
    .addOption(program.createOption('--retry-capacity <run/step>', 'Queue one new isolated attempt for the preparation watcher after resolving a proven disk shortage')
      .conflicts(['watch', 'transition', 'dryRun']))
    .addOption(program.createOption('--retry-preflight <run/digest>', 'Queue one isolated attempt after a journal disconnect during source verification, before publisher dispatch')
      .conflicts(['watch', 'transition', 'dryRun', 'retryCapacity']))
    .addOption(program.createOption('--review-installation <attempt>', 'Review a refused archive origin or direct gateway upload and record its digest')
      .conflicts(['watch', 'transition', 'dryRun', 'retryCapacity', 'retryPreflight']))
    .addOption(program.createOption('--retry-installation <digest>', 'Retry the reviewed preparation once on the same Files publication, staging only statics for a gateway refusal')
      .conflicts(['watch', 'transition', 'dryRun', 'retryCapacity', 'retryPreflight', 'reviewInstallation']))
    .option('--watch', 'Follow new commits and continue interrupted work until cancelled')
    .action((file, values, cmd) => {
      const dryRun = values.dryRun || cmd.optsWithGlobals().dryRun;
      if (dryRun && (values.watch || values.until || values.retryPreflight || values.retryCapacity ||
          values.reviewInstallation || values.retryInstallation || values.stageDirectGateway || values.stageGatewayLua))
        throw new UserError('A dry run cannot prepare, follow or retry a stack update');
      return stackAuto(path.resolve(file), { ...values, dryRun });
    });
  update.command('stack <profile> <release>').description('Review a published stack replacement or continue its exact reviewed operation')
    .allowExcessArguments(false)
    .addOption(transitionOption())
    .option('--recovery-release <id>', 'Qualified return release preserving new writes')
    .option('--recovery-run <id>', 'Successful recovery Pipeline')
    .option('--recovery-probe <sha>', 'Exact recovery probe commit')
    .option('--review <digest>', 'Start or resume the controller review returned for this release')
    .action((profile, release, values) => runStackProfile(profile, release, 'update', values));
  update.command('fetch <commit>').description('Retain a verified native runtime from a completed CI handoff for update plan')
    .allowExcessArguments(false)
    .option('--wait', 'Wait for source CI and the specified native run to finish')
    .requiredOption('--previous <commit>', 'Revision the Linux handoff updated and restored')
    .requiredOption('--node-version <version>', 'Native Node version used by the receiver')
    .requiredOption('--run <id>', 'Completed native qualification workflow run')
    .option('--native-archive <file>', 'Verify a private GitHub Actions ZIP against that exact native run instead of downloading it again')
    .option('--baseline-catalog <file>', 'Use the controller archive matching a reviewed NATIVE.json and this exact CI run')
    .option('--reader-commit <commit>', 'Use an existing sealed local build of this exact revision to extract the archive')
    .action((commit, values) => runUpdate('fetch', commit, values, options));
  operation('qualify <version>', 'Verify a published release, rehearse a Linux transition and return, and retain the runtime')
    .requiredOption('--node <name-or-id>', 'Read all three roles and the runtime version on this enrolled node')
    .requiredOption('--baseline <file>', 'NATIVE.json of the serving Linux backend')
    .option('--owner-baseline <file>', 'NATIVE.json of the existing Linux owner and guardian')
    .option('--backend-rollout <id>', 'Completed single-node handoff from the owner build to the serving backend')
    .option('--managed-registry', 'Read publication evidence through the controller registry reader')
    .option('--reader-commit <commit>', 'Sealed local reader revision (default: receiver revision)')
    .action((version, values) => runUpdate('qualify', version, values, options));
  operation('plan <version>', 'Stage only a published platform release on explicit registered nodes')
    .option('--managed-registry', 'Read publication evidence through the controller registry reader')
    .option('--runtime <directory>', 'Sealed Linux runtime (repeat for distinct native candidates)', collect)
    .requiredOption('--node <name-or-id>', 'Registered target node (repeat for each node)', collect)
    .option('--request-id <uuid>', 'Stable operation ID for inspection after interruption')
    .action((commit, values) => runUpdate('plan', commit, values, options));
  operation('apply <plan-id>', 'Recheck the publication and start a pending fleet rollout once')
    .requiredOption('--release <version>', 'Published version from the reviewed plan')
    .option('--managed-registry', 'Read publication evidence through the controller registry reader')
    .action((id, values) => runUpdate('apply', id, values, options));
  operation('reconcile <plan-id>', 'Reconcile a fleet rollout after an interrupted or unknown result')
    .option('--superseded-by <commit>', 'Verify a later three-role installation and record the old dispatch as unconfirmed')
    .action((id, values) => runUpdate('reconcile', id, values, options));
  operation('status [plan-id]', 'Inspect fleet rollout state and receipts')
    .action((id, values) => runUpdate('status', id, values, options));
  for (const [name, description] of [
    ['local-stage', 'Build and install a sealed local runtime without selecting or starting services'],
    ['local-check', 'Check admission using the sealed candidate and its own CLI'],
    ['local-apply', 'Apply the sealed backend candidate after admission'],
  ]) operation(`${name} [dist]`, description)
    .option('--cache-dir <directory>', 'Private retained build directory for the current local revision')
    .action((dist, values) => runUpdate(name, dist, values, options));
  update.command('local-cleanup').description('Clean registered build workspaces and verified duplicate runtime copies').allowExcessArguments(false)
    .option('--cache-dir <directory>', 'Private retained build directory')
    .option('--status', 'Show workspace receipts or installed runtime retention without running cleanup')
    .option('--installed', 'Review or retire unreferenced local runtime installations separately from the build cache')
    .option('--review <sha256>', 'Retire exactly the installations reviewed by --installed --status')
    .action(values => runUpdate('local-cleanup', undefined, values, options));
  update.command('revalidate <project> <stack>').description('Review a restarted checkout gateway on the previous local controller')
    .allowExcessArguments(false)
    .requiredOption('--reader-commit <sha>', 'Read through the sealed CLI at this exact clean primary main commit')
    .option('--dry-run', 'Preview the preserved containers and current gateway workers')
    .option('--review <digest>', 'Confirm the exact checkout restart and renew the previous controller observation')
    .action((project, stack, values, command) => runUpdate('revalidate', project,
      { ...values, stack, dryRun: values.dryRun || command.optsWithGlobals().dryRun }, options));
  update.command('reattest <project-dir>').description('Confirm one new preserve launch on the accepted registry SDK')
    .allowExcessArguments(false)
    .requiredOption('--stack <name>', 'Local application stack')
    .requiredOption('--revision <sha>', 'Exact clean project commit')
    .option('--reader-commit <sha>', 'Use a sealed CLI from this clean primary main commit with --dry-run or --review')
    .option('--dry-run', 'Verify all evidence without retaining a receipt')
    .option('--review <digest>', 'Accept only this reviewed launch')
    .action((directory, values, command) => runUpdate('reattest', directory,
      { ...values, dryRun: values.dryRun || command.optsWithGlobals().dryRun }, options));
  update.command('local-auto').description('Update from clean Omnitron main with unchanged runtime scope, preserving application worktrees')
    .allowExcessArguments(false)
    .option('--commit <sha>', 'Limit this run to the exact approved Omnitron revision')
    .addOption(program.createOption('--status', 'Verify live roles, CLI, Console and apps against the last acceptance without a build').conflicts(['commit', 'dryRun']))
    .option('--dry-run', 'Prepare and compare the restart with the accepted scope without stopping services')
    .action(async values => {
      const progress = options.onProgress ?? console.error;
      const root = options.root ?? process.cwd();
      const result = await localAuto(root, values,
        input => runUpdate('local-sync', undefined, input, { ...options, deferAcceptanceCleanup: true, progress: () => {}, onProgress: progress }),
        { ...options, signal: getExecutionSignal(), resolveLocalRuntime, afterAccepted: (receipt, review) =>
          afterAccepted(receipt, review, root, process.env.OMNITRON_DEV_CACHE, options.scheduleAcceptedCleanup) });
      (options.progress ?? console.log)(JSON.stringify(result, null, 2));
    });
  operation('local-sync', 'Prepare or apply a reviewed local batch, including Console and selected stacks')
    .option('--cache-dir <directory>', 'Private retained build directory for the current local revision')
    .addOption(program.createOption('--reserve-console', 'Preallocate the verified candidate Console without stopping services')
      .conflicts(['discardConsole', 'cli', 'status', 'review', 'rollback', 'reconcile']))
    .addOption(program.createOption('--discard-console', 'Release the unused Console reservation recorded by this instance')
      .conflicts(['reserveConsole', 'cli', 'status', 'review', 'rollback', 'reconcile']))
    .option('--review <sha256>', 'Apply or recover exactly this reviewed local plan')
    .option('--rollback', 'Recover the reviewed local plan; requires --review')
    .addOption(program.createOption('--reconcile', 'Confirm an already serving candidate without restarting; requires --review').conflicts(['rollback', 'status', 'cacheDir']))
    .addOption(program.createOption('--status', 'Inspect local state without preparing a build')
      .conflicts(['review', 'rollback', 'reconcile', 'cacheDir']))
    .action((values, command) => {
      if ((values.reserveConsole || values.discardConsole) && command.optsWithGlobals().dryRun)
        throw new UserError('A dry run cannot reserve or discard a Console');
      return runUpdate('local-sync', undefined, values, options);
    });
  update.action(() => update.help());
}
