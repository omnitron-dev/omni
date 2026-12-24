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

function report() {
  if (child) assert.ok(child.pid && child.exitCode === null && child.signalCode === null);
  const text = readFileSync(new URL('input.txt', import.meta.url), 'utf8');
  assert.equal(text.trim(), name);
  writeFileSync(pending, JSON.stringify({
    schemaVersion: 1, runId, timestamp: Date.now(), status: 'healthy',
    checks: [{ name: 'project input', status: 'pass' }],
  }), { flag: 'wx', mode: 0o600 });
  renameSync(pending, file);
}

report();
setInterval(report, 1000);
process.send({ type: 'ready' });
