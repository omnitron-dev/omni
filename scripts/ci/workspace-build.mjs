import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

// An interrupted Turbo run may return zero with fewer tasks than it planned.
// Compare exact task identities, including their inputs, not the localized log.
export function verifyBuild(plan, report, { force = false } = {}) {
  const tasks = plan.tasks.filter(task => task.command !== '<NONEXISTENT>');
  const pending = new Map(tasks.map(task => [task.taskId, task.hash]));
  assert.ok(pending.size && pending.size === tasks.length, 'Empty or duplicate workspace build tasks');
  const { attempted, success, cached, failed, exitCode } = report.execution;
  assert.ok(exitCode === 0 && failed === 0 && attempted === tasks.length &&
    success + cached === attempted, 'Incomplete workspace build');
  let hits = 0;
  for (const task of report.tasks) {
    const { taskId, hash } = task;
    assert.ok(pending.has(taskId), 'Unexpected or duplicate task ' + taskId);
    assert.ok(hash && hash === pending.get(taskId), 'Build inputs changed for ' + taskId);
    assert.equal(task.execution?.exitCode, 0, 'Unfinished task ' + taskId);
    if (task.cache.status === 'HIT') hits++;
    pending.delete(taskId);
  }
  assert.equal(pending.size, 0, 'Missing tasks: ' + [...pending.keys()].join(', '));
  assert.equal(hits, cached, 'Incorrect workspace cache count');
  if (force) assert.equal(hits, 0, 'Uncached build required');
  return tasks.length;
}

function summaries() {
  try {
    return readdirSync('.turbo/runs').filter(name => name.endsWith('.json'));
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

export function build(args) {
  const cli = fileURLToPath(import.meta.resolve('turbo'));
  const run = (flags, capture = false) => execFileSync(process.execPath,
    [cli, 'run', 'build', 'build:titan', ...flags], {
      stdio: ['inherit', capture ? 'pipe' : 'inherit', 'inherit'],
      encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
    });
  const separator = args.indexOf('--');
  const flags = separator === -1 ? args : args.slice(0, separator);
  if (flags.some(flag => /^(?:--(?:dry(?:-run)?|graph|help|version)|-h)(?:=|$)/.test(flag))) {
    run(args);
    return;
  }
  const plan = JSON.parse(run(['--dry=json', ...args], true));
  const before = new Set(summaries());
  run(flags.includes('--summarize') ? args : ['--summarize', ...args]);
  const fresh = summaries().filter(name => !before.has(name));
  assert.equal(fresh.length, 1, 'Missing or ambiguous Turbo run summary');
  const report = JSON.parse(readFileSync(join('.turbo/runs', fresh[0]), 'utf8'));
  const count = verifyBuild(plan, report, { force: process.env.TURBO_FORCE === 'true' });
  console.log('[build] Verified ' + count + ' workspace tasks (' + report.execution.cached + ' cached)');
}

if (process.argv[1] === fileURLToPath(import.meta.url)) build(process.argv.slice(2));
