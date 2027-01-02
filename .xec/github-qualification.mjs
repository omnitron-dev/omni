import { randomUUID } from 'node:crypto';
import { releaseCommand, verifyReleaseJobs } from '@xec-sh/ops/release';
import { maxZip } from './native-zip.js';
import { setTimeout as delay } from 'node:timers/promises';

export function verifyPreparationRequest(request, { commit, version }) {
  if (!request || request.commit !== commit || request.version !== version ||
      typeof request.intent !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(request.intent) ||
      (request.runId !== undefined && (!Number.isSafeInteger(request.runId) || request.runId < 1)))
    throw Error('Invalid npm preparation request');
  return { commit, version, intent: request.intent, runId: request.runId };
}

/** GitHub is one explicitly selected executor, never the source of release identity. */
export function githubQualification({ root, policy, run, progress = () => {}, poll = delay, nativeFullGet = false }) {
  const repo = policy.repository;
  const publicTransfer = () => run === releaseCommand && (!process.env.GH_HOST || process.env.GH_HOST === 'github.com');
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw Error('Invalid GitHub repository in release policy');
  const api = async (route, args = [], signal) => JSON.parse(await run(root, 'gh',
    ['api', 'repos/' + repo + '/' + route, ...args], ...(signal ? [{ signal }] : [])) || 'null');
  const check = (record, commit, workflow, event) => {
    if (!record || record.head_sha !== commit || record.head_branch !== policy.branch ||
        record.path !== '.github/workflows/' + workflow || record.event !== event ||
        !Number.isSafeInteger(record.id) || record.id < 1) throw Error('CI identity differs from the reviewed release');
    return record;
  };
  async function verifyJobs(record, name, required) {
    if (!Number.isSafeInteger(record.run_attempt) || record.run_attempt < 1)
      throw Error(name + ' has no valid workflow attempt');
    await verifyReleaseJobs(root, {
      repository: repo, id: record.id, attempt: record.run_attempt, jobs: required
    }, run);
  }
  async function wait(record, context, workflow, event, jobsRequired) {
    let last;
    let nextSourceCheck = 0;
    const id = record.id;
    const title = record.display_title;
    const attempt = record.run_attempt;
    const deadline = Date.now() + (context.timeoutMs ?? policy.qualification.timeoutMs);
    let consecutiveTimeouts = 0;
    for (;;) {
      context.signal?.throwIfAborted();
      // Only reobserve the pinned GET. Never repeat a dispatch, download,
      // invalid identity, failed workflow or authentication failure.
      let observed;
      try {
        observed = await api('actions/runs/' + id);
        consecutiveTimeouts = 0;
      } catch (error) {
        context.signal?.throwIfAborted();
        if ((context.observeOnly && !context.waitForRun) || !(error instanceof Error) ||
            !/net\/http: TLS handshake timeout\s*$/.test(error.message) || consecutiveTimeouts >= 3) throw error;
        const pause = 1000 * 2 ** consecutiveTimeouts++;
        if (Date.now() + pause >= deadline) throw error;
        progress(context.name + ' · transport timeout while observing ' + id + ', resuming the same run');
        await poll(pause, undefined, { signal: context.signal });
        if (Date.now() >= deadline) throw error;
        continue;
      }
      record = check(observed, context.commit, workflow, event);
      if (record.id !== id || (event === 'workflow_dispatch' && record.display_title !== title))
        throw Error('CI run identity changed while waiting');
      if (context.receiver && record.run_attempt !== attempt)
        throw Error('Installed receiver qualification attempt changed');
      const state = record.status + ':' + record.conclusion + ':' + record.run_attempt;
      if (state !== last) progress(context.name + ' · ' + state + ' · ' + record.html_url);
      last = state;
      if (record.status === 'completed') {
        if (record.conclusion !== 'success') throw Error(context.name + ' failed: ' + record.html_url);
        const required = jobsRequired ?? (event === 'push' ? policy.qualification.jobs : ['systemd']);
        await verifyJobs(record, context.name, required);
        return { id: record.id, attempt: record.run_attempt, url: record.html_url, commit: record.head_sha };
      }
      if (context.observeOnly && !context.waitForRun) throw Error(context.name + ' is still running: ' + record.html_url);
      if (Date.now() >= deadline) throw Error(context.name + ' timed out; resume to observe the same run: ' + record.id);
      if (context.monitorSource && Date.now() >= nextSourceCheck) {
        await rejectFailedSource(context, event === 'push' ? record : undefined);
        nextSourceCheck = Date.now() + 60_000;
      }
      await poll(policy.qualification.pollMs, undefined, { signal: context.signal });
    }
  }
  async function latestPush(context) {
    const { workflow } = policy.qualification;
    // The latest push run is authoritative; an old green rerun cannot mask a newer failure.
    const reply = await api('actions/workflows/' + encodeURIComponent(workflow) +
      '/runs?event=push&head_sha=' + context.commit + '&branch=' + encodeURIComponent(policy.branch) + '&per_page=100');
    const runs = reply.workflow_runs.filter(item => item.head_sha === context.commit &&
      item.head_branch === policy.branch && item.event === 'push')
      .sort((a, b) => b.id - a.id);
    return runs[0] && check(runs[0], context.commit, workflow, 'push');
  }
  // Early negative evidence only. The normal CI gate still requires a fresh
  // successful push run and every required job after archive preparation.
  async function rejectFailedSource(context, source) {
    let failed;
    try {
      source ??= await latestPush(context);
      if (!source) return; // The push may not have been scheduled yet.
      if (source.status === 'completed') {
        if (source.conclusion !== 'success') failed = 'workflow';
      } else if (Number.isSafeInteger(source.run_attempt) && source.run_attempt > 0) {
        const route = 'actions/runs/' + source.id + '/attempts/' + source.run_attempt + '/jobs?per_page=100';
        const { jobs } = await api(route, [], context.signal);
        const required = [...policy.qualification.jobs, ...(policy.qualification.workspacePrerequisites ?? [])];
        failed = jobs.find(job => job.run_id === source.id && job.run_attempt === source.run_attempt &&
          job.status === 'completed' && ['failure', 'timed_out', 'cancelled'].includes(job.conclusion) &&
          required.includes(job.name))?.name;
      }
    } catch (error) {
      context.signal?.throwIfAborted();
      if (!(error instanceof Error) || !/net\/http: TLS handshake timeout\s*$/.test(error.message)) throw error;
      progress('Source CI · early status unavailable, retrying at the next check');
      return;
    }
    if (failed) throw Error('Source CI failed (' + failed + '): ' + source.html_url);
  }
  async function ci(context) {
    const source = await latestPush(context);
    if (!source) throw Error('No CI run for ' + context.commit + '. Push the reviewed source, then repeat xec release --qualify.');
    return wait(source, context, policy.qualification.workflow, 'push');
  }
  // The workflow builds detached source trees. A later dispatch checkout must
  // preserve the bootstrap and harness used to produce the reviewed build.
  async function checkNativeRunner(context, sha, runId) {
    if (sha === context.commit) return;
    const published = context.previousQualification && context.publication?.commit === context.commit &&
      /^[a-f0-9]{64}$/.test(context.publication?.sha256);
    const retained = context.observeOnly === true && context.receiver?.runId === runId &&
      Number.isSafeInteger(runId) && runId > 0 && /^[a-f0-9]{64}$/.test(context.receiver?.digest) &&
      /^[a-f0-9]{40}$/.test(context.receiver.candidate);
    if (!(context.receiver ? retained : published) ||
        ![context.commit, sha].every(value => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value)))
      throw Error('Native qualification requires the reviewed commit at ' + policy.branch);
    const git = args => run(root, 'git', ['--no-replace-objects', ...args], { signal: context.signal });
    if (await git(['merge-base', '--all', context.commit, sha]) !== context.commit)
      throw Error('Native qualification requires the published commit in the runner history');
    if (retained && await git(['merge-base', '--all', sha, context.receiver.candidate]) !== sha)
      throw Error('Installed receiver runner is outside the candidate history');
    const changes = await git(['diff-tree', '--no-commit-id', '-r', '--name-status', '--no-renames',
      '--no-ext-diff', '--no-textconv', context.commit, sha, '--', ':(glob)**/.gitattributes',
      '.github/workflows/' + policy.qualification.nativeWorkflow, '.github/registry.js', '.xec/release',
      'package.json', 'apps/omnitron/package.json', 'apps/omnitron/scripts', 'apps/omnitron/data/operations',
      'apps/omnitron/test/package.json', 'apps/omnitron/test/runtime']);
    // The runner names its entry points and imports explicitly, without test
    // discovery. An additional standalone script cannot replace an existing one.
    if (changes.split('\n').some(line => line && !/^A\tapps\/omnitron\/test\/runtime\/[a-z0-9-]+\.m?js$/.test(line)))
      throw Error('Native qualification workflow or harness differs from the published release');
  }
  async function native(context, saved, save) {
    const workflow = policy.qualification.nativeWorkflow;
    // A retained NATIVE.json pins the source tree, not the revision of the
    // dispatch workflow. Recover that revision only from this exact historical
    // run. Never infer it for fresh dispatch, ordinary fetch or lost replies.
    let prior;
    if (context.receiver) {
      const { runId } = context.receiver;
      if (context.observeOnly !== true || !Number.isSafeInteger(runId) || runId < 1 ||
          saved?.runId !== runId || context.previousQualification !== undefined)
        throw Error('Expected a pinned, read-only receiver qualification');
      prior = await api('actions/runs/' + runId);
      if (prior?.id !== runId || saved.workflowCommit !== undefined && prior.head_sha !== saved.workflowCommit)
        throw Error('Installed receiver workflow identity differs');
    }
    const baseline = context.previousQualification;
    if (baseline !== undefined && (!/^[1-9]\d*:[a-f0-9]{40}:[a-f0-9]{64}$/.test(baseline) ||
        (saved && saved.baseline !== baseline))) throw Error('Native qualification baseline changed');
    const dispatch = !saved?.runId && !saved?.intent && !context.observeOnly;
    const workflowCommit = dispatch ? (await api('git/ref/heads/' + encodeURIComponent(policy.branch))).object.sha
      : prior?.head_sha ?? saved?.workflowCommit ?? context.commit;
    await checkNativeRunner(context, workflowCommit, saved?.runId);
    const title = intent => 'Handoff ' + context.previous + ' → ' + context.commit +
      ' · Node ' + context.node + ' · ' + intent;
    const find = async intent => {
      for (let page = 1; page <= 5; page++) {
        const reply = await api('actions/workflows/' + encodeURIComponent(workflow) +
          '/runs?event=workflow_dispatch&per_page=100&page=' + page);
        const matches = reply.workflow_runs.filter(item => item.display_title === title(intent));
        if (matches.length > 1) throw Error('Ambiguous native qualification; refusing to select an arbitrary run');
        if (matches[0]) return check(matches[0], workflowCommit, workflow, 'workflow_dispatch');
        if (reply.workflow_runs.length < 100) break;
      }
    };
    let record;
    if (saved?.runId) record = check(prior ?? await api('actions/runs/' + saved.runId), workflowCommit, workflow, 'workflow_dispatch');
    else if (saved?.intent) record = await find(saved.intent);
    if (!record && !saved?.intent) {
      if (context.observeOnly) throw Error(context.name + ' has not been dispatched');
      saved = { intent: randomUUID(), workflowCommit, submittedAt: new Date().toISOString(), ...(baseline && { baseline }) };
      // Persist before the request. A lost response must not dispatch duplicate workflows.
      await save(saved);
      await api('actions/workflows/' + encodeURIComponent(workflow) + '/dispatches', [
        '--method', 'POST', '-f', 'ref=' + policy.branch,
        '-f', 'inputs[previous]=' + context.previous, '-f', 'inputs[candidate]=' + context.commit,
        '-f', 'inputs[node]=' + context.node, '-f', 'inputs[qualification]=' + saved.intent,
        ...(baseline ? ['-f', 'inputs[previous_qualification]=' + baseline] : []),
      ]);
    }
    if (!record && saved?.intent && !context.observeOnly) {
      const deadline = Date.now() + 120_000;
      do {
        context.signal?.throwIfAborted();
        record = await find(saved.intent);
        if (record) break;
        await poll(policy.qualification.pollMs, undefined, { signal: context.signal });
      } while (Date.now() < deadline);
    }
    if (!record) throw Error(context.name + ' has an unconfirmed dispatch (' + saved?.intent +
      '). Resume to reconcile it; no duplicate request was sent.');
    if (context.observeOnly && saved.runId === record.id && !saved.intent) {
      const intent = record.display_title?.slice(title('').length);
      if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(intent)) throw Error('Invalid native qualification intent');
      saved = { ...saved, intent };
    }
    if ((saved.runId && saved.runId !== record.id) || record.display_title !== title(saved.intent)) throw Error('Native qualification input identity differs');
    if (!context.observeOnly && saved.runId !== record.id) { saved = { ...saved, runId: record.id }; await save(saved); }
    const result = await wait(record, { ...context, commit: workflowCommit }, workflow, 'workflow_dispatch');
    return { ...result, commit: context.commit, workflowCommit, ...(prior && { receiverTitle: record.display_title }) };
  }
  async function prepare(context, saved, save) {
    const workflow = 'prepare-npm.yml', route = 'actions/workflows/' + workflow;
    const { commit, version, signal } = context;
    if (!/^[a-f0-9]{40}$/.test(commit) || !/^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/.test(version))
      throw Error('Expected the committed release source and version');
    let request = saved === undefined ? undefined : verifyPreparationRequest(saved, context);
    if (!request) {
      const branch = await api('commits/' + encodeURIComponent(policy.branch));
      if (branch.sha !== commit) throw Error('The publication branch moved before preparation');
      request = { commit, version, intent: randomUUID() };
      await save(request);
      // Reconcile by unique title even after the API loses its dispatch reply.
      try {
        await api(route + '/dispatches', ['--method', 'POST', '-f', 'ref=' + policy.branch, '-f',
          'inputs[version]=' + version, '-f', 'inputs[commit]=' + commit, '-f', 'inputs[request]=' + request.intent]);
      } catch {
        progress('Checking dispatch outcome for ' + request.intent);
      }
    }
    const title = 'npm ' + version + ' at ' + commit + ' ' + request.intent;
    const find = async () => {
      const reply = await api(route + '/runs?event=workflow_dispatch&head_sha=' + commit + '&per_page=100');
      const matching = reply.workflow_runs.filter(item => item.display_title === title);
      if (matching.length > 1) throw Error('Multiple workflows match the npm preparation request');
      return matching[0];
    };
    let record = request.runId ? await api('actions/runs/' + request.runId) : await find();
    for (let retry = 0; !record && retry < 8; retry++) {
      signal?.throwIfAborted();
      await poll(policy.qualification.pollMs, undefined, { signal });
      record = await find();
    }
    if (!record) throw Error('Dispatch is unconfirmed. Resume the same release to inspect request ' + request.intent);
    check(record, commit, workflow, 'workflow_dispatch');
    if (record.display_title !== title || (request.runId && request.runId !== record.id))
      throw Error('The preparation run identity changed');
    if (!request.runId) await save({ ...request, runId: record.id });
    return wait(record, { ...context, name: 'Prepare npm archives', timeoutMs: policy.preparation.recipeTimeoutMs },
      workflow, 'workflow_dispatch', ['prepare']);
  }
  async function selectArtifact(context, evidence, name, limit, preparation, signal) {
    // A workflow can retain artifacts from several attempts.
    const route = 'actions/runs/' + evidence.id + '/artifacts?per_page=100';
    const reply = await api(preparation ? route + '&name=' + encodeURIComponent(name) : route, [], signal);
    const matches = reply.artifacts.filter(artifact => artifact.name === name);
    const artifact = matches[0];
    if (matches.length !== 1 || artifact.expired || !Number.isSafeInteger(artifact.size_in_bytes) ||
        artifact.size_in_bytes < 1 || artifact.size_in_bytes > limit || artifact.workflow_run?.head_sha !== context.commit ||
        ((preparation || context.receiver || artifact.workflow_run.id !== undefined) && artifact.workflow_run.id !== evidence.id) ||
        (reply.total_count !== undefined && reply.total_count !== reply.artifacts.length) ||
        (preparation && (artifact.expired !== false || !Number.isSafeInteger(artifact.id) || artifact.id < 1)))
      throw Error(`Qualified artifact is missing, expired or ambiguous (run ${evidence.id}, ${name})`);
    return artifact;
  }
  // Availability is a scheduling check only. Download and restore still
  // verify the workflow, exact attempt, signed-off receipt and runtime.
  async function preflightNative(pin) {
    const name = 'native-' + pin.commit + '-' + pin.node.slice(1) + '-' + pin.attempt;
    const limit = nativeFullGet && publicTransfer() ? maxZip : 2 * 1024 ** 3;
    await selectArtifact({ commit: pin.commit, receiver: true }, { id: pin.runId }, name, limit, false);
  }
  async function downloadArtifact(context, evidence, directory, name, limit, preparation = false) {
    const selection = preparation ? context : { ...context, commit: evidence.workflowCommit };
    const fullGet = !preparation && nativeFullGet && context.nativeArchive === undefined && publicTransfer();
    const select = signal => selectArtifact(selection, evidence, name, fullGet ? Math.min(limit, maxZip) : limit, preparation, signal);
    const artifact = await select();
    progress('Receiving ' + name + ' · ' + artifact.size_in_bytes + ' bytes');
    // Custom transports still own all their I/O. Only the CI restorers opt
    // into one bounded binary GET, with the same verification as ranges.
    const ranged = publicTransfer() && artifact.size_in_bytes >= 8 * 1024 ** 2 && artifact.size_in_bytes <= maxZip;
    if (context.nativeArchive !== undefined && (!ranged || preparation))
      throw Error('A retained archive requires a verified public GitHub native transfer');
    if (ranged && preparation && context.preparationFiles) {
      const { receiveArtifactZip } = await import('./native-transfer.js');
      const { extractPreparationZip } = await import('./preparation-zip.js');
      const zip = await receiveArtifactZip({ root, repo, context, evidence, artifact, select, progress,
        timeoutMs: policy.qualification.timeoutMs });
      return extractPreparationZip(zip, directory, context.preparationFiles, context.signal);
    } else if ((fullGet || ranged) && !preparation) {
      const { receiveNative } = await import('./native-transfer.js');
      return receiveNative({ root, repo, context, evidence, directory, artifact, select, progress, fullGet,
        timeoutMs: policy.qualification.timeoutMs });
    } else {
      await run(root, 'gh', ['run', 'download', String(evidence.id), '--repo', repo, '--name', name, '--dir', directory],
        { timeoutMs: policy.qualification.timeoutMs, signal: context.signal });
    }
    if (preparation) {
      const current = await select();
      if (current.id !== artifact.id || current.size_in_bytes !== artifact.size_in_bytes || current.digest !== artifact.digest)
        throw Error('Preparation artifact changed during download');
    }
  }
  async function downloadNative(context, evidence, directory) {
    const workflowCommit = evidence.workflowCommit ?? context.commit;
    if (context.receiver && (context.observeOnly !== true || evidence.id !== context.receiver.runId ||
        !Number.isSafeInteger(evidence.attempt) || evidence.attempt < 1 ||
        !evidence.workflowCommit || evidence.commit !== context.commit))
      throw Error('Unexpected installed receiver artifact identity');
    if ((workflowCommit !== context.commit || evidence.commit !== undefined) && evidence.commit !== context.commit)
      throw Error('Native qualification candidate differs from the published release');
    await checkNativeRunner(context, workflowCommit, evidence.id);
    if (context.receiver) {
      const current = check(await api('actions/runs/' + evidence.id), workflowCommit,
        policy.qualification.nativeWorkflow, 'workflow_dispatch');
      if (current.id !== evidence.id || current.run_attempt !== evidence.attempt ||
          current.status !== 'completed' || current.conclusion !== 'success' ||
          !evidence.receiverTitle || current.display_title !== evidence.receiverTitle)
        throw Error('Installed receiver qualification changed before download');
    }
    return downloadArtifact(context, { ...evidence, workflowCommit }, directory,
      'native-' + context.commit + '-' + context.node + '-' + evidence.attempt, 2 * 1024 ** 3);
  }
  async function downloadPreparation(context, runId, directory) {
    if (!/^[1-9][0-9]*$/.test(runId) || !Number.isSafeInteger(Number(runId))) throw Error('Supply a numeric GitHub preparation run ID');
    const record = check(await api('actions/runs/' + runId), context.commit, 'prepare-npm.yml', 'workflow_dispatch');
    if (String(record.id) !== runId || record.status !== 'completed' || record.conclusion !== 'success' ||
        !Number.isSafeInteger(record.run_attempt) || record.run_attempt < 1) throw Error('The selected npm preparation run has not succeeded');
    if (context.preparation && (record.id !== context.preparation.id || record.run_attempt !== context.preparation.attempt ||
        context.preparation.commit !== record.head_sha)) throw Error('The accepted npm preparation attempt changed');
    if (context.request && (context.request.runId && record.id !== context.request.runId ||
        record.display_title !== 'npm ' + context.version + ' at ' + context.commit + ' ' + context.request.intent))
      throw Error('The preparation run does not match the saved dispatch request');
    await verifyJobs(record, 'Prepare npm archives', ['prepare']);
    await downloadArtifact(context, record, directory,
      'npm-' + context.version + '-' + context.commit + '-' + record.run_attempt, 512 * 1024 ** 2, true);
    const after = check(await api('actions/runs/' + runId), context.commit, 'prepare-npm.yml', 'workflow_dispatch');
    if (after.id !== record.id || after.run_attempt !== record.run_attempt || after.display_title !== record.display_title ||
        after.status !== 'completed' || after.conclusion !== 'success')
      throw Error('Preparation attempt changed during download');
  }
  return { ci, native, prepare, preflightNative, downloadNative, downloadPreparation };
}
