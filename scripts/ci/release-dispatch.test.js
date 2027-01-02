import assert from 'node:assert/strict';
import test from 'node:test';
import { githubQualification } from '../../.xec/github-qualification.mjs';
import policy from '../../.xec/release-policy.mjs';

const commit = 'a'.repeat(40);
const context = { version: '1.2.3', commit };

function fixture(change = {}) {
  const saved = [];
  let requests = 0;
  const record = () => ({ id: 21, run_attempt: 1, head_sha: commit, head_branch: policy.branch,
    event: 'workflow_dispatch', path: '.github/workflows/prepare-npm.yml', status: 'completed', conclusion: 'success',
    display_title: 'npm 1.2.3 at ' + commit + ' ' + saved[0].intent, ...change.record });
  const run = async (_cwd, cmd, args) => {
    assert.equal(cmd, 'gh');
    const url = args[1];
    if (url.endsWith('commits/main')) return JSON.stringify({ sha: change.head ?? commit });
    if (url.endsWith('dispatches')) {
      assert.equal(saved.length, 1);
      assert.ok(args.includes('inputs[request]=' + saved[0].intent));
      requests++;
      throw Error('transport disconnected after acceptance');
    }
    if (url.includes('/runs?')) return JSON.stringify({ workflow_runs: Array(change.count ?? 1).fill(record()) });
    if (url.endsWith('/runs/21')) return JSON.stringify(record());
    if (url.includes('/jobs?')) return JSON.stringify({ jobs: [{ name: 'prepare', conclusion: change.job ?? 'success' }] });
    throw Error('Unexpected API request ' + url);
  };
  const provider = githubQualification({ root: '.', policy, run, poll: async () => {} });
  return { saved, prepare: () => provider.prepare(context, saved.at(-1), async data => saved.push(data)),
    download: (preparation, request) => provider.downloadPreparation({ ...context, preparation, request }, '21', '/unused'),
    count: () => requests };
}

test('lost preparation dispatch response and repeated commands reuse the same immutable run', async () => {
  const remote = fixture();
  assert.equal((await remote.prepare()).id, 21);
  assert.equal((await remote.prepare()).id, 21);
  assert.equal(remote.count(), 1);
  assert.equal(remote.saved.length, 2);
});

test('unknown outcome cannot redispatch and only successful exact preparation is accepted', async () => {
  const missing = fixture({ count: 0 });
  for (let i = 0; i < 2; i++) await assert.rejects(missing.prepare(), /unconfirmed/);
  assert.equal(missing.count(), 1);
  for (const change of [{ count: 2 }, { job: 'skipped' }, { head: 'b'.repeat(40) }, { record: { conclusion: 'failure' } },
    { record: { head_sha: 'b'.repeat(40) } }, { record: { path: '.github/workflows/other.yml' } }]) {
    await assert.rejects(fixture(change).prepare());
  }
});

test('a corrupt dispatch receipt cannot authorize a second request', async () => {
  for (const saved of [null, false, 0, {}, { ...context, intent: 'invalid' }]) {
    const remote = fixture();
    remote.saved.push(saved);
    await assert.rejects(remote.prepare(), /Invalid npm preparation request/);
    assert.equal(remote.count(), 0);
  }
});

test('a different attempt or skipped job cannot be downloaded after the original preparation passed', async () => {
  const remote = fixture();
  const accepted = await remote.prepare();
  await assert.rejects(remote.download({ ...accepted, attempt: 2 }), /attempt changed/);
  await assert.rejects(remote.download({ ...accepted, id: 99 }), /attempt changed/);
  const request = remote.saved.at(-1);
  await assert.rejects(remote.download(accepted, { ...request, runId: 23 }), /saved dispatch request/);
  await assert.rejects(remote.download(accepted, { ...request, intent: 'another' }), /saved dispatch request/);
  const skipped = fixture({ job: 'skipped' });
  skipped.saved.push(...remote.saved);
  await assert.rejects(skipped.download(accepted), /missing a required successful job/);
  await assert.rejects(skipped.download(), /missing a required successful job/);
});

test('a failed workspace prerequisite stops the release while the archive builder is still running', async () => {
  const saved = { ...context, runId: 21, intent: '11111111-1111-4111-8111-111111111111' };
  const source = { id: 12, head_branch: policy.branch, head_sha: commit, event: 'push', path: '.github/workflows/ci.yml',
    status: 'in_progress', run_attempt: 2, conclusion: null, html_url: 'https://github.com/example/repo/actions/runs/12' };
  const archive = { ...source, id: 21, event: 'workflow_dispatch', path: '.github/workflows/prepare-npm.yml',
    display_title: 'npm ' + context.version + ' at ' + commit + ' ' + saved.intent };
  const job = { run_id: 12, run_attempt: 2, status: 'completed', conclusion: 'failure', name: 'Workspace tests (packages)' };
  let observed = [job], polls = 0;
  const provider = githubQualification({ root: '.', policy,
    poll: async () => { polls++; throw Error('polled'); },
    run: async (_root, cmd, [, route]) => {
      assert.equal(cmd, 'gh');
      if (route.endsWith('/runs/21')) return JSON.stringify(archive);
      if (route.includes('runs?event=push')) return JSON.stringify({ workflow_runs: [source, { ...source, id: 11 }] });
      if (route.endsWith('/runs/12')) return JSON.stringify(source);
      if (route.endsWith('/runs/12/attempts/2/jobs?per_page=100')) return JSON.stringify({ jobs: observed });
      throw Error('Unexpected request ' + route);
    } });
  const monitored = { ...context, monitorSource: true };
  const prepare = () => provider.prepare(monitored, saved, assert.fail);
  await assert.rejects(prepare(), /Source CI failed .*Workspace tests .*packages/);
  await assert.rejects(provider.ci(monitored), /Source CI failed .*Workspace tests .*packages/);
  assert.equal(polls, 0);
  observed = [{ ...job, run_attempt: 1 }, { ...job, run_id: 11 }, { ...job, name: 'Optional' },
    { ...job, status: 'in_progress' }, { ...job, conclusion: 'success' }];
  await assert.rejects(prepare(), /polled/);
  source.status = 'completed';
  source.conclusion = 'failure';
  await assert.rejects(prepare(), /Source CI failed .*workflow/);
  source.conclusion = 'success';
  await assert.rejects(prepare(), /polled/);
  assert.equal(polls, 2);
});

test('source CI selects the latest matching main push and requires one result per gate', async () => {
  const record = { head_branch: policy.branch, head_sha: commit, event: 'push', path: '.github/workflows/ci.yml',
    status: 'completed', run_attempt: 2, conclusion: 'success', id: 12 };
  const jobs = policy.qualification.jobs.map(name =>
    ({ name, conclusion: 'success', run_id: record.id, run_attempt: record.run_attempt }));
  let count = jobs.length;
  const provider = githubQualification({ root: '.', policy, run: async (_root, cmd, [, route]) => {
    assert.equal(cmd, 'gh');
    if (route.includes('/runs?')) {
      assert.ok(route.includes('event=push&head_sha=' + commit + '&branch=main'));
      return JSON.stringify({ workflow_runs: [{ ...record, id: 10 }, record, { ...record, id: 20, event: 'pull_request' },
        { ...record, id: 21, head_branch: 'other' }, { ...record, id: 22, head_sha: '0'.repeat(40) }] });
    }
    if (route.endsWith('/runs/12')) return JSON.stringify(record);
    assert.ok(route.endsWith('/runs/12/attempts/2/jobs?per_page=100'));
    return JSON.stringify({ total_count: count, jobs });
  } });
  const check = () => provider.ci({ commit, name: 'source', observeOnly: true });
  assert.equal((await check()).id, 12);
  record.conclusion = 'failure';
  await assert.rejects(check(), /source failed/);
  record.conclusion = 'success';
  for (const field of ['run_id', 'run_attempt']) {
    jobs[0][field]--;
    await assert.rejects(check(), /required successful job/);
    jobs[0][field]++;
  }
  count++;
  await assert.rejects(check(), /required successful job/);
  jobs.push({ ...jobs[0], conclusion: 'failure' });
  await assert.rejects(check(), /required successful job/);
});

test('preparation download binds the attempt, immutable artifact ID and exact source across the transfer', async () => {
  const record = { head_branch: policy.branch, head_sha: commit, event: 'workflow_dispatch',
    path: '.github/workflows/prepare-npm.yml', status: 'completed', run_attempt: 3, conclusion: 'success', id: 21 };
  const name = 'npm-' + context.version + '-' + commit + '-3';
  const item = { id: 41, workflow_run: { head_sha: commit, id: record.id }, name, size_in_bytes: 100, expired: false };
  let artifacts = [item], after = () => {}, transfers = 0;
  const provider = githubQualification({ root: '.', policy, run: async (_root, cmd, args) => {
    assert.equal(cmd, 'gh');
    const route = args[1];
    if (route.endsWith('/runs/21')) return JSON.stringify(record);
    if (route.includes('/jobs?')) return JSON.stringify({ jobs: [{ name: 'prepare', conclusion: 'success' }] });
    if (route.includes('/artifacts?')) {
      assert.ok(route.endsWith('&name=' + name));
      return JSON.stringify({ total_count: artifacts.length, artifacts });
    }
    assert.deepEqual(args, ['run', 'download', '21', '--repo', policy.repository, '--name', name, '--dir', '/unused']);
    transfers++;
    after();
    return '';
  } });
  const download = () => provider.downloadPreparation(context, '21', '/unused');
  for (const bad of [{ id: undefined }, { workflow_run: { head_sha: commit } },
    { workflow_run: { head_sha: commit, id: 22 } }, { expired: true }, { size_in_bytes: 512 * 1024 ** 2 + 1 }]) {
    artifacts = [{ ...item, ...bad }];
    await assert.rejects(download(), /artifact is missing/);
  }
  artifacts = [item, { ...item, id: 42 }];
  await assert.rejects(download(), /ambiguous/);
  assert.equal(transfers, 0);
  artifacts = [item];
  await download();
  after = () => { item.id++; };
  await assert.rejects(download(), /artifact changed/);
  after = () => { record.run_attempt++; };
  await assert.rejects(download(), /attempt changed/);
  assert.equal(transfers, 3);
});
