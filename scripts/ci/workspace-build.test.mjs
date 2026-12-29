import assert from 'node:assert/strict';
import test from 'node:test';
import { verifyBuild } from './workspace-build.mjs';

const plan = { tasks: [
  { taskId: 'a#build', hash: 'aaaa' },
  { taskId: 'a#build:titan', command: '<NONEXISTENT>' },
  { taskId: 'b#build', hash: 'bbbb' },
] };

function completed() {
  return {
    execution: { attempted: 2, success: 1, cached: 1, failed: 0, exitCode: 0 },
    tasks: [
      { taskId: 'b#build', hash: 'bbbb', execution: { exitCode: 0 }, cache: { status: 'HIT' } },
      { taskId: 'a#build', hash: 'aaaa', execution: { exitCode: 0 }, cache: { status: 'MISS' } },
    ],
  };
}

test('matches actual executable tasks in any order and honors the release cache policy', () => {
  assert.equal(verifyBuild(plan, completed()), 2);
  const report = completed();
  assert.throws(() => verifyBuild(plan, report, { force: true }), /Uncached/);
  report.execution.success = 2;
  report.execution.cached = 0;
  report.tasks[0].cache.status = 'MISS';
  assert.equal(verifyBuild(plan, report, { force: true }), 2);
});

test('refuses partial and stale builds even if Turbo returned zero', () => {
  for (const change of [
    report => { report.execution.success--; },
    report => { report.tasks.pop(); },
    report => { report.tasks[1] = report.tasks[0]; },
    report => { report.tasks[0].hash = 'old'; },
    report => { report.tasks[1].execution = {}; },
    report => { report.tasks[1].execution.exitCode = 1; },
    report => { report.tasks[1].cache.status = 'HIT'; },
    report => { report.tasks[1].taskId = 'c#build'; },
  ]) {
    const report = completed();
    change(report);
    assert.throws(() => verifyBuild(plan, report), assert.AssertionError);
  }
  assert.throws(() => verifyBuild({ tasks: [] }, completed()), /Empty/);
});
