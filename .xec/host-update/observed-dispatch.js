import policy from '../release-policy.mjs';

// A manual dispatch has no local request journal. Its title identifies the
// commits, Node and intent, but not the receiver archive. Require the pinned
// workflow's successful restore step, input and output in the very same job.
// Do not persist log content or synthesize a durable dispatch receipt.
export async function observedDispatch(root, run, context, baseline, candidate, intent) {
  const repo = policy.repository;
  const api = (route, ...flags) => run(root, 'gh', ['api', 'repos/' + repo + '/actions/' + route, ...flags],
    { signal: context.signal, timeoutMs: 60_000 });
  const { runId, attempt, commit } = candidate;
  const response = JSON.parse(await api('runs/' + runId + '/attempts/' + attempt + '/jobs?per_page=100'));
  const jobs = response?.jobs?.filter(job => job?.name === 'systemd');
  const job = jobs?.[0];
  const steps = job?.steps?.filter(step => step?.name === 'Verify the exact deployed receiver from its prior qualification');
  if (response?.total_count !== response?.jobs?.length || jobs?.length !== 1 ||
      !Number.isSafeInteger(job.id) || job.id < 1 || job.run_id !== runId || job.run_attempt !== attempt ||
      job.head_sha !== commit || job.status !== 'completed' || job.conclusion !== 'success' ||
      steps?.length !== 1 || steps[0].status !== 'completed' || steps[0].conclusion !== 'success')
    throw Error('Missing unique successful receiver verification in the exact staged Linux attempt');
  const logs = await api('jobs/' + job.id + '/logs', '--allow-escape-sequences');
  const expected = 'Verified receiver ' + baseline.commit + ' ' + baseline.runtime +
    ' https://github.com/' + repo + '/actions/runs/' + baseline.runId;
  let restores = 0, inputs = 0, outputs = 0, inRestore = false;
  for (const line of logs.split(/\r?\n/)) {
    const message = line.replace(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d+Z /, '');
    if (message.startsWith('##[group]Run ')) {
      inRestore = message === '##[group]Run pnpm exec xec restore-receiver';
      if (inRestore) restores++;
    }
    if (message.trimStart().startsWith('PREVIOUS_QUALIFICATION:')) {
      if (message.trimStart() !== 'PREVIOUS_QUALIFICATION: ' + context.previousQualification)
        throw Error('Linux job used a different receiver qualification');
      if (inRestore) inputs++;
    }
    if (message.startsWith('Verified receiver ')) {
      if (!inRestore || inputs !== 1 || message !== expected)
        throw Error('Linux job restored a different receiver');
      outputs++;
    }
  }
  if (restores !== 1 || inputs !== 1 || outputs !== 1)
    throw Error('Incomplete or ambiguous Linux receiver verification log');
  return { intent, workflowCommit: commit, runId, baseline: context.previousQualification, verifiedJob: job.id };
}
