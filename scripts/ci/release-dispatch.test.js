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
  return { saved, prepare: () => provider.prepare(context, saved.at(-1), async data => saved.push(data)), count: () => requests };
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
