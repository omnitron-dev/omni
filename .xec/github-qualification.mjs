import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

/** GitHub is one explicitly selected executor, never the source of release identity. */
export function githubQualification({ root, policy, run, progress = () => {}, poll = delay }) {
  const repo = policy.repository;
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw Error('Invalid GitHub repository in release policy');
  const api = async (route, args = []) => JSON.parse(await run(root, 'gh', ['api', 'repos/' + repo + '/' + route, ...args]) || 'null');
  const check = (record, commit, workflow, event) => {
    if (!record || record.head_sha !== commit || record.head_branch !== policy.branch ||
        record.path !== '.github/workflows/' + workflow || record.event !== event ||
        !Number.isSafeInteger(record.id) || record.id < 1) throw Error('CI identity differs from the reviewed release');
    return record;
  };
  async function wait(record, context, workflow, event, jobsRequired) {
    let last;
    const id = record.id;
    const title = record.display_title;
    const deadline = Date.now() + (context.timeoutMs ?? policy.qualification.timeoutMs);
    for (;;) {
      context.signal?.throwIfAborted();
      record = check(await api('actions/runs/' + id), context.commit, workflow, event);
      if (record.id !== id || (event === 'workflow_dispatch' && record.display_title !== title))
        throw Error('CI run identity changed while waiting');
      const state = record.status + ':' + record.conclusion + ':' + record.run_attempt;
      if (state !== last) progress(context.name + ' · ' + state + ' · ' + record.html_url);
      last = state;
      if (record.status === 'completed') {
        if (record.conclusion !== 'success') throw Error(context.name + ' failed: ' + record.html_url);
        const required = jobsRequired ?? (event === 'push' ? policy.qualification.jobs : ['systemd']);
        const jobs = await api('actions/runs/' + record.id + '/attempts/' + record.run_attempt + '/jobs?per_page=100');
        if (!Array.isArray(required) || required.some(name => !jobs.jobs.some(job => job.name === name && job.conclusion === 'success')))
          throw Error(context.name + ' is missing a required successful job: ' + record.html_url);
        return { id: record.id, attempt: record.run_attempt, url: record.html_url, commit: record.head_sha };
      }
      if (context.observeOnly && !context.waitForRun) throw Error(context.name + ' is still running: ' + record.html_url);
      if (Date.now() >= deadline) throw Error(context.name + ' timed out; resume to observe the same run: ' + record.id);
      await poll(policy.qualification.pollMs, undefined, { signal: context.signal });
    }
  }
  async function ci(context) {
    const { workflow } = policy.qualification;
    // The latest push run is authoritative; an old green rerun cannot mask a newer failure.
    const reply = await api('actions/workflows/' + encodeURIComponent(workflow) +
      '/runs?event=push&head_sha=' + context.commit + '&per_page=100');
    const runs = reply.workflow_runs.filter(item => item.head_sha === context.commit &&
      item.head_branch === policy.branch && item.event === 'push')
      .sort((a, b) => b.id - a.id);
    if (!runs[0]) throw Error('No CI run for ' + context.commit + '. Push the reviewed source, then repeat xec release --qualify.');
    return wait(check(runs[0], context.commit, workflow, 'push'), context, workflow, 'push');
  }
  async function native(context, saved, save) {
    const workflow = policy.qualification.nativeWorkflow;
    const baseline = context.previousQualification;
    if (baseline !== undefined && (!/^[1-9]\d*:[a-f0-9]{40}:[a-f0-9]{64}$/.test(baseline) ||
        (saved && saved.baseline !== baseline))) throw Error('Native qualification baseline changed');
    const title = intent => 'Handoff ' + context.previous + ' → ' + context.commit +
      ' · Node ' + context.node + ' · ' + intent;
    const find = async intent => {
      for (let page = 1; page <= 5; page++) {
        const reply = await api('actions/workflows/' + encodeURIComponent(workflow) +
          '/runs?event=workflow_dispatch&per_page=100&page=' + page);
        const matches = reply.workflow_runs.filter(item => item.display_title === title(intent));
        if (matches.length > 1) throw Error('Ambiguous native qualification; refusing to select an arbitrary run');
        if (matches[0]) return check(matches[0], context.commit, workflow, 'workflow_dispatch');
        if (reply.workflow_runs.length < 100) break;
      }
    };
    let record;
    if (saved?.runId) record = check(await api('actions/runs/' + saved.runId), context.commit, workflow, 'workflow_dispatch');
    else if (saved?.intent) record = await find(saved.intent);
    if (!record && !saved?.intent) {
      if (context.observeOnly) throw Error(context.name + ' has not been dispatched');
      const head = await api('git/ref/heads/' + encodeURIComponent(policy.branch));
      if (head.object.sha !== context.commit) throw Error('Native qualification requires the reviewed commit at ' + policy.branch);
      saved = { intent: randomUUID(), submittedAt: new Date().toISOString(), ...(baseline && { baseline }) };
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
    return wait(record, context, workflow, 'workflow_dispatch');
  }
  async function prepare(context, saved, save) {
    const workflow = 'prepare-npm.yml', route = 'actions/workflows/' + workflow;
    const { commit, version, signal } = context;
    if (!/^[a-f0-9]{40}$/.test(commit) || !/^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/.test(version))
      throw Error('Expected the committed release source and version');
    let request = saved;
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
    if (request.commit !== commit || request.version !== version ||
        !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(request.intent) ||
        (request.runId !== undefined && (!Number.isSafeInteger(request.runId) || request.runId < 1)))
      throw Error('Invalid npm preparation request');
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
  async function downloadArtifact(context, evidence, directory, name, limit) {
    const reply = await api('actions/runs/' + evidence.id + '/artifacts?per_page=100');
    const matches = reply.artifacts.filter(artifact => artifact.name === name);
    const artifact = matches[0];
    if (matches.length !== 1 || artifact.expired || !Number.isSafeInteger(artifact.size_in_bytes) ||
        artifact.size_in_bytes < 1 || artifact.size_in_bytes > limit || artifact.workflow_run?.head_sha !== context.commit)
      throw Error('Qualified artifact is missing, expired or ambiguous');
    progress('Receiving ' + name + ' · ' + artifact.size_in_bytes + ' bytes');
    await run(root, 'gh', ['run', 'download', String(evidence.id), '--repo', repo, '--name', name, '--dir', directory],
      { timeoutMs: policy.qualification.timeoutMs, signal: context.signal });
  }
  async function downloadNative(context, evidence, directory) {
    return downloadArtifact(context, evidence, directory,
      'native-' + context.commit + '-' + context.node + '-' + evidence.attempt, 2 * 1024 ** 3);
  }
  async function downloadPreparation(context, runId, directory) {
    if (!/^[1-9][0-9]*$/.test(runId) || !Number.isSafeInteger(Number(runId))) throw Error('Supply a numeric GitHub preparation run ID');
    const record = check(await api('actions/runs/' + runId), context.commit, 'prepare-npm.yml', 'workflow_dispatch');
    if (String(record.id) !== runId || record.status !== 'completed' || record.conclusion !== 'success' ||
        !Number.isSafeInteger(record.run_attempt) || record.run_attempt < 1) throw Error('The selected npm preparation run has not succeeded');
    await downloadArtifact(context, record, directory,
      'npm-' + context.version + '-' + context.commit + '-' + record.run_attempt, 512 * 1024 ** 2);
  }
  return { ci, native, prepare, downloadNative, downloadPreparation };
}
