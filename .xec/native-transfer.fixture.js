// The native transfer integration test replaces the gh executable at the Xec
// boundary. Keep stdout binary, including broken UTF-8 and split headers.
import assert from 'node:assert/strict';
import { createReadStream } from 'node:fs';
import { readFile, readdir, stat } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';

const args = process.argv.slice(2);
const repo = 'repos/example/platform/actions/';
assert.equal(args[0], 'api');
if (args[1] === repo + 'runs/42/artifacts?per_page=100') {
  assert.deepEqual(await readdir('stage'), []);
  process.stdout.write(await readFile('selection.json'));
} else if (args[1].startsWith(repo + 'runs/42')) {
  const { artifact, drift, files } = JSON.parse(await readFile('npm.json', 'utf8'));
  const second = process.env.FIXTURE_VISIT === '2';
  const run = repo + 'runs/42';
  assert.deepEqual((await readdir('stage')).sort(), second && args[1] === run ? files.sort() : []);
  if (args[1] === run) {
    const record = {
      id: 42,
      head_sha: artifact.workflow_run.head_sha,
      head_branch: 'main',
      event: 'workflow_dispatch',
      path: '.github/workflows/prepare-npm.yml',
      display_title: 'npm preparation fixture',
      run_attempt: second && drift === 'attempt' ? 3 : 2,
      status: 'completed',
      conclusion: 'success',
    };
    process.stdout.write(JSON.stringify(record));
  } else if (args[1] === run + '/attempts/2/jobs?per_page=100') {
    const job = { name: 'prepare', conclusion: 'success', run_id: 42, run_attempt: 2 };
    process.stdout.write(JSON.stringify({ jobs: [job], total_count: 1 }));
  } else {
    assert.equal(args[1], run + '/artifacts?per_page=100&name=' + artifact.name);
    if (second && drift === 'artifact') artifact.id++;
    process.stdout.write(JSON.stringify({ artifacts: [artifact], total_count: 1 }));
  }
} else if (args.at(-1) === repo + 'artifacts/71/zip' && !args.includes('-i')) {
  assert.deepEqual(await readdir('stage'), []);
  assert.deepEqual(args, ['api', '--hostname', 'github.com', '--method', 'GET', '-H',
    'Accept-Encoding: identity', repo + 'artifacts/71/zip']);
  assert.equal(process.env.GH_PROMPT_DISABLED, '1');
  assert.equal(process.env.GH_DEBUG, '');
  if (process.env.FIXTURE_NO_RESPONSE === '1') process.exitCode = 1;
  else await pipeline(createReadStream('sample.zip'), process.stdout);
} else {
  assert.deepEqual(await readdir('stage'), []);
  const range = /^Range: bytes=(\d+)-(\d+)$/.exec(args.at(-2));
  assert.ok(range);
  const start = Number(range[1]),
    end = Number(range[2]);
  const { size } = await stat('sample.zip');
  assert.equal(args.at(-1), repo + 'artifacts/71/zip');
  assert.equal(process.env.GH_PROMPT_DISABLED, '1');
  assert.equal(process.env.GH_DEBUG, '');
  assert.ok(start <= end && end < size);
  process.stdout.write('HTTP/2.0 206 Partial Content\r\nContent-Range: bytes ');
  process.stdout.write(start + '-' + end + '/' + size + '\r\nContent-Length: ' + (end - start + 1) + '\r\n\r\n');
  await pipeline(createReadStream('sample.zip', { start, end }), process.stdout);
}
