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
} else {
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
