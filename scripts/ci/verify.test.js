import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { command, verificationPlan, verifyWorkspace } from '../../.xec/commands/verify.js';

const { Command } = createRequire(import.meta.resolve('@xec-sh/cli'))('commander');
const cwd = fileURLToPath(new URL('../../', import.meta.url));
const result = (exitCode = 0) => ({ exitCode, stdout: '', stderr: '' });

function cli() {
  const program = new Command().exitOverride().configureOutput({ writeErr() {}, writeOut() {} });
  command(program);
  return program;
}

test('verify prints the default local and CI plans without executing', async t => {
  const lines = [];
  t.mock.method(console, 'log', line => lines.push(line));
  for (const ci of [false, true]) {
    const flags = ci ? ['--ci', '--dry-run'] : ['--dry-run'];
    await cli().parseAsync(['verify', ...flags], { from: 'user' });
    const plan = JSON.parse(lines.shift());
    assert.deepEqual(plan, verificationPlan({ ci }));
    assert.equal(plan.mode, ci ? 'ci' : 'local');
    assert.deepEqual(plan.steps.map(step => step.name), ['workspace-versions', 'verification-contracts',
      ...(ci ? ['workspace-build', 'workspace-types'] : [])]);
    assert.deepEqual(plan.steps[0].args, ['node_modules/@xec-sh/cli/bin/xec', 'check-ui-versions', '--offline']);
    assert.deepEqual(plan.steps[1].args, ['--test', '--test-concurrency=1', 'scripts/ci/verify.test.js',
      'scripts/ci/verify-xec-archives.test.js', 'scripts/ci/prepare-xec-archives.test.js',
      'scripts/ci/check-ui-versions.test.js', 'scripts/ci/release-source-maps.test.js',
      'scripts/ci/workspace-build.test.mjs', 'scripts/ci/published-release.test.js']);
    if (ci) assert.deepEqual(plan.steps.slice(2).map(step => [step.command, ...step.args]),
      [['pnpm', 'run', 'build'], ['pnpm', '-r', 'run', 'typecheck']]);
    assert.equal(lines.length, 0);
    await verifyWorkspace({ ci, dryRun: true }, {
      execute: async () => assert.fail('dry-run executed a step'),
      log: line => assert.deepEqual(JSON.parse(line), plan),
    });
  }
  for (const arg of ['--unknown', 'unexpected']) {
    await assert.rejects(cli().parseAsync(['verify', '--dry-run', arg], { from: 'user' }), /unknown option|too many arguments/);
  }
});

test('serial CI limits both tools to one workspace task without dropping checks', async t => {
  const lines = [];
  t.mock.method(console, 'log', line => lines.push(line));
  await assert.rejects(cli().parseAsync(['verify', '--serial', '--dry-run'], { from: 'user' }), /--serial requires --ci/);
  await cli().parseAsync(['verify', '--ci', '--serial', '--dry-run'], { from: 'user' });
  assert.equal(lines.length, 1);
  const serial = JSON.parse(lines[0]);
  const expected = verificationPlan({ ci: true });
  expected.steps[2].args.push('--concurrency=1');
  expected.steps[3].args.splice(1, 0, '--workspace-concurrency=1');
  assert.deepEqual(serial, expected);
  const executed = [];
  await verifyWorkspace({ ci: true, serial: true }, { log() {}, execute: async step => {
    executed.push([step.command, ...step.args]);
    return result();
  } });
  assert.deepEqual(executed, serial.steps.map(step => [step.command, ...step.args]));
});

test('verify executes the displayed argument vectors sequentially without shell or inherited credentials', async () => {
  for (const ci of [false, true]) {
    const calls = [];
    let running = false;
    await verifyWorkspace({ ci }, { log() {}, execute: async step => {
      assert.equal(running, false);
      running = true;
      assert.equal(step.shell, false);
      assert.equal(step.cwd, cwd);
      assert.equal(step.envMode, 'replace');
      assert.equal(step.env.npm_config_offline, 'true');
      assert.equal(step.env.COREPACK_ENABLE_NETWORK, '0');
      assert.equal(Object.keys(step.env).some(name => /TOKEN|PASSWORD|AUTH|OMNITRON_|NODE_OPTIONS/i.test(name)), false);
      assert.equal(step.signal.aborted, false);
      assert.ok(Number.isSafeInteger(step.timeout) && step.timeout > 0);
      await new Promise(resolve => setImmediate(resolve));
      calls.push([step.command, step.args, step.timeout]);
      running = false;
      return result();
    } });
    assert.deepEqual(calls, verificationPlan({ ci }).steps.map(step => [step.command, step.args, step.timeoutMs]));
  }
});

test('a failed check blocks every dependent step and identifies the failure', async () => {
  const { steps } = verificationPlan({ ci: true });
  for (const [index, step] of steps.entries()) {
    let count = 0;
    await assert.rejects(verifyWorkspace({ ci: true }, {
      log() {}, execute: async () => result(count++ === index ? 17 : 0),
    }), new RegExp(step.name + '.*\\n.*17'));
    assert.equal(count, index + 1);
  }
});

test('cancellation before or during verification prevents further execution', async () => {
  for (const preflight of [true, false]) {
    const controller = new AbortController();
    if (preflight) controller.abort();
    let count = 0;
    await assert.rejects(verifyWorkspace({ ci: true }, {
      signal: controller.signal, log() {}, execute: async step => {
        count++;
        controller.abort();
        assert.equal(step.signal.aborted, true);
        return result();
      },
    }), /cancelled|aborted/i);
    assert.equal(count, preflight ? 0 : 1);
  }
});
