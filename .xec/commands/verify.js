import { fileURLToPath } from 'node:url';
import { Pipeline } from '@xec-sh/ops/pipeline';

const root = fileURLToPath(new URL('../../', import.meta.url));
const minute = 60_000;

// Keep the argument vectors shown in the review identical to the ones Xec executes.
export function verificationPlan({ ci = false, serial = false } = {}) {
  if (serial && !ci) throw Error('--serial requires --ci');
  const steps = [
    { name: 'workspace-versions', command: process.execPath,
      args: ['node_modules/@xec-sh/cli/bin/xec', 'check-ui-versions', '--offline'], timeoutMs: minute },
    { name: 'verification-contracts', command: process.execPath,
      args: ['--test', '--test-concurrency=1', 'scripts/ci/verify.test.js',
        'scripts/ci/verify-xec-archives.test.js', 'scripts/ci/prepare-xec-archives.test.js',
        'scripts/ci/check-ui-versions.test.js', 'scripts/ci/release-source-maps.test.js',
        'scripts/ci/workspace-build.test.mjs', 'scripts/ci/published-release.test.js'], timeoutMs: 2 * minute },
  ];
  if (ci) steps.push(
    { name: 'workspace-build', command: 'pnpm',
      args: ['run', 'build', ...(serial ? ['--concurrency=1'] : [])], timeoutMs: 15 * minute },
    { name: 'workspace-types', command: 'pnpm',
      args: ['-r', ...(serial ? ['--workspace-concurrency=1'] : []), 'run', 'typecheck'], timeoutMs: 10 * minute },
  );
  return { mode: ci ? 'ci' : 'local', steps };
}

function verificationEnv() {
  const env = { COREPACK_ENABLE_NETWORK: '0', PNPM_CONFIG_OFFLINE: 'true',
    npm_config_offline: 'true', TURBO_TELEMETRY_DISABLED: '1', NO_UPDATE_NOTIFIER: '1' };
  for (const key of ['PATH', 'HOME', 'USERPROFILE', 'SYSTEMROOT', 'PATHEXT', 'TMPDIR', 'TMP', 'TEMP',
    'LANG', 'LC_ALL', 'CI', 'PNPM_HOME', 'COREPACK_HOME', 'XDG_CACHE_HOME', 'TURBO_CACHE_DIR']) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  return env;
}

export async function verifyWorkspace(options, { execute, signal, log = console.log } = {}) {
  const plan = verificationPlan(options);
  if (options.dryRun) {
    log(JSON.stringify(plan));
    return;
  }

  const pipeline = Pipeline.create('omnitron-verify');
  for (const [index, { name, command, args, timeoutMs }] of plan.steps.entries()) {
    pipeline.step(name, {
      dependsOn: index ? [plan.steps[index - 1].name] : [],
      run: { command, args, cwd: root, shell: false, envMode: 'replace', env: verificationEnv() },
      timeout: timeoutMs,
    });
  }
  const result = await pipeline.run({}, {
    concurrency: 1, execute, signal,
    onEvent(event) {
      if (event.type === 'step-start') log('[verify] ' + event.step);
      if (event.type === 'step-output' && (event.stream === 'stderr' || event.step !== 'workspace-versions')) {
        process[event.stream].write(event.text);
      }
    },
  });
  if (!result.success) {
    const step = result.steps.find(s => !s.success && !s.skipped);
    throw Error(['Verification ' + result.status + (step ? ' at ' + step.name : ''), step?.error,
      step?.name === 'workspace-versions' && step.stdout].filter(Boolean).join('\n'));
  }
  log('[verify] ' + plan.mode + ' passed (' + result.steps.length + ' steps)');
}

export function command(program) {
  program.command('verify')
    .description('Verify workspace versions and archive contracts with the installed tools')
    .option('--ci', 'Also build the workspace and typecheck all packages and applications')
    .option('--serial', 'Run one workspace task at a time during --ci builds and typechecks')
    .option('--dry-run', 'Print the JSON execution plan without running checks')
    .allowExcessArguments(false)
    .action(options => verifyWorkspace(options));
}
