// Classic application installed with the immutable Linux transition fixture.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';

const { OMNITRON_RUN_ID: runId, OMNITRON_HEALTH_FILE: file } = process.env;
const { name, companion } = JSON.parse(readFileSync(new URL('package.json', import.meta.url), 'utf8'));
assert.ok(process.getuid() > 0 && process.connected && runId && file);
assert.equal(process.env.OMNITRON_APP_NAME, name + '/local/worker');
const child = companion && spawn(companion, ['infinity'], { stdio: 'ignore' });
const pending = file + '.' + runId;

// Only the next beta launch consumes this review. The original, still-running
// worker never re-reads it and the automatically restored launch cannot claim it.
let refusal;
if (name === 'transition-beta') {
  let claimed = false;
  try { renameSync(file + '.refuse', file + '.claimed'); claimed = true; }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (claimed) {
    const { review } = JSON.parse(readFileSync(file + '.claimed', 'utf8'));
    assert.match(review, /^[a-f0-9]{64}$/);
    refusal = { review, pid: process.pid, runId };
  }
}

function report() {
  if (child) assert.ok(child.pid && child.exitCode === null && child.signalCode === null);
  const text = readFileSync(new URL('input.txt', import.meta.url), 'utf8');
  assert.equal(text.trim(), name);
  const timestamp = Date.now();
  writeFileSync(pending, JSON.stringify({
    schemaVersion: 1, runId, timestamp, status: refusal ? 'unhealthy' : 'healthy',
    checks: [{ name: 'project input', status: 'pass' },
      ...(refusal ? [{ name: 'refusal ' + refusal.review, status: 'fail', message: runId + ':' + timestamp }] : [])],
  }), { flag: 'wx', mode: 0o600 });
  renameSync(pending, file);
  if (refusal) {
    refusal.since ??= timestamp;
    writeFileSync(pending, JSON.stringify({ ...refusal, timestamp }), { flag: 'wx', mode: 0o600 });
    renameSync(pending, file + '.refused');
  }
}

report();
setInterval(report, 1000);
process.send({ type: 'ready' });
