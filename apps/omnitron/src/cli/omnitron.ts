#!/usr/bin/env node

/**
 * Omnitron CLI — Production-grade Titan Application Supervisor
 *
 * Entry point. Uses commander for command parsing,
 * @xec-sh/kit for TUI rendering.
 */

import { OutputCommand, prepareCommandOutput } from './output-command.js';
import type { BackendRecoveryOptions } from '../commands/backend.js';
import { CLI_VERSION } from '../config/defaults.js';
import { exitAfterOutput } from './exit-after-output.js';
import { registerRetainedBindings } from '../commands/retained-bindings.js';
import { registerTelemetryReset } from '../commands/telemetry-reset.js';

const program = new OutputCommand();
registerRetainedBindings(program);
let foregroundDaemonRunning = false;

program.command('migrate [action]')
  .description('Inspect or execute application migrations (default: status)')
  .option('-c, --config <path>', 'Migration config (default: omnitron.migrations.ts)')
  .option('--daemon', 'Use the local daemon database and built-in registry')
  .option('--steps <count>', 'Number of migrations to roll back with down')
  .option('--to <name>', 'Apply through this migration, inclusive')
  .option('--dry-run', 'Preview up/down without writing to the database')
  .structuredAction(async (action = 'status', options) => {
    const { migrateCommand } = await import('../commands/migrate.js');
    await migrateCommand(action, options);
  });

program.name('omnitron').description('Production-grade Titan application supervisor').version(CLI_VERSION);

// Global --json flag toggles structured machine-readable output and
// suppresses spinners / styled prose. Also honors `OMNITRON_OUTPUT=json`
// for environments where flag plumbing is awkward (CI templates, hooks).
program.option('--json', 'Emit machine-readable JSON output (no spinners, no styling)');
program.hook('preAction', (_root, actionCommand) => prepareCommandOutput(actionCommand));
const sdk = program.command('sdk').description('Select the framework SDK for local development');
sdk.command('init').description('Install the pnpm bridge without resolving registry dependencies')
  .option('--project-dir <path>', 'Consumer workspace directory', process.cwd())
  .action(async ({ projectDir }) => (await import('../../bin/sdk.js')).sdkCommand(['init', '--project-dir', projectDir]));
sdk.command('prepare [checkout]').description('Preview the next SDK selection or retain its recovery snapshot while consumers are serving')
  .option('--project-dir <path>', 'Consumer workspace directory', process.cwd())
  .option('--check', 'Report whether a one-shot dev selection requires a recovery snapshot')
  .structuredAction(async (checkout, { projectDir, check }) => {
    const { inspectDevelopmentSdkSelection, prepareDevelopmentSdk } = await import('../../bin/sdk.js');
    const { emitInfo, emitJson } = await import('../commands/output.js');
    if (check) {
      const result = await inspectDevelopmentSdkSelection(projectDir, checkout);
      if (!emitJson(result)) {
        const snapshot = result.snapshotRequired === null ? 'snapshot requirement unconfirmed' :
          result.snapshotRequired ? 'snapshot required' : 'existing build reusable';
        emitInfo(`${result.source} · ${result.action} · ${snapshot}\n${result.reason}` +
          (result.action === 'reuse' ? '\n--reuse-only ' + result.reuseDigest : ''));
      }
      return;
    }
    const result = await prepareDevelopmentSdk(projectDir, checkout);
    if (!emitJson(result)) emitInfo(`Prepared ${result.paths} paths (${result.bytes} bytes) for ${result.source}\n--prepared ${result.token}`);
  });
sdk.command('dev [checkout]').description('Select a local SDK and rebuild when it changes')
  .option('--project-dir <path>', 'Consumer workspace directory', process.cwd())
  .option('--prepared <token>', 'Use the exact before-image reported by sdk prepare once')
  .option('--reuse-only <digest>', 'Require the exact verified installation from sdk prepare --check with --no-watch')
  .option('--stack <name>', 'Refresh watched applications in this local source stack')
  .option('--start-stopped', 'Start the stopped working-tree stack and confirm its first SDK generations')
  .option('--review <digest>', 'Use the exact infrastructure preservation review for that start')
  .option('--no-watch', 'Select and verify the SDK once without starting a watch session')
  .action(async (checkout, options) => (await import('../../bin/sdk.js')).sdkCommand([
    'dev', ...(checkout ? [checkout] : []), '--project-dir', options.projectDir,
    ...(options.stack ? ['--stack', options.stack] : []), ...(options.watch === false ? ['--no-watch'] : []),
    ...(options.startStopped ? ['--start-stopped'] : []),
    ...(options.review !== undefined ? ['--review', options.review] : []),
    ...(options.prepared !== undefined ? ['--prepared', options.prepared] : []),
    ...(options.reuseOnly !== undefined ? ['--reuse-only', options.reuseOnly] : []),
  ]));
for (const [channel, description] of Object.entries({
  registry: 'Restore the frozen npm registry SDK',
  vendored: 'Restore the frozen SDK archives committed with the project',
})) {
  const distribution = sdk.command(channel).description(description)
    .option('--project-dir <path>', 'Consumer workspace directory', process.cwd())
    .option('--stack <name>', 'Require this local source stack to remain stopped')
    .option('--previous <checkout>', 'Retained checkout for verifying the previously installed SDK')
    .option('--previous-registry-artifacts <dir>', 'Retained Xec release directory if the previous SDK came from the registry')
    .option('--start-stopped', 'Review one preserve launch and restore stopped bindings on confirmed health failure')
    .option('--check', 'Review the old installation and next committed SDK without switching')
    .option('--review <digest>', 'Apply the exact reviewed replacement to a stopped consumer');
  if (channel === 'registry') distribution
    .option('--registry-artifacts <dir>', 'Physical Xec release directory for a reviewed replacement')
    .option('--prepare <candidate>', 'Retain rollback bytes while serving, bound to a clean candidate tree')
    .option('--prepared <token>', 'Review or consume this exact registry snapshot once');
  distribution.action(async ({ projectDir, stack, previous, registryArtifacts, previousRegistryArtifacts, prepare, prepared, check, review, startStopped }) =>
    (await import('../../bin/sdk.js')).sdkCommand([
      channel, '--project-dir', projectDir, ...(stack ? ['--stack', stack] : []),
      ...(previous !== undefined ? ['--previous', previous] : []), ...(check ? ['--check'] : []),
      ...(registryArtifacts !== undefined ? ['--registry-artifacts', registryArtifacts] : []),
      ...(previousRegistryArtifacts !== undefined ? ['--previous-registry-artifacts', previousRegistryArtifacts] : []),
      ...(prepare !== undefined ? ['--prepare', prepare] : []),
      ...(prepared !== undefined ? ['--prepared', prepared] : []),
      ...(startStopped ? ['--start-stopped'] : []),
      ...(review !== undefined ? ['--review', review] : []),
    ]));
}
sdk.command('recover').description('Restore the retained SDK bytes and dependency bindings without rebuilding')
  .option('--project-dir <path>', 'Consumer workspace directory', process.cwd())
  .option('--stack <name>', 'Require this local source stack to remain stopped')
  .action(async ({ projectDir, stack }) => (await import('../../bin/sdk.js')).sdkCommand([
    'recover', '--project-dir', projectDir, ...(stack ? ['--stack', stack] : []),
  ]));
sdk.command('status').description('Verify the currently installed SDK and its workspace imports')
  .option('--project-dir <path>', 'Consumer workspace directory', process.cwd())
  .option('--stack <name>', 'Verify existing application refresh receipts against the execution owner')
  .option('--explain', 'Compare local registry metadata with the original launch without contacting the owner (requires --stack)')
  .option('--runtime-review <digest>', 'Verify a previously approved stack launch for a local runtime update only (requires --stack)')
  .structuredAction(async ({ projectDir, stack, explain, runtimeReview }) => {
    const { emitJson, emitInfo, emitError } = await import('../commands/output.js');
    if (runtimeReview !== undefined) {
      let error;
      if (explain) error = 'Use either --explain or --runtime-review, never both.';
      else if (!stack?.trim()) error = '--runtime-review requires --stack NAME.';
      else if (!/^[a-f0-9]{64}$/.test(runtimeReview)) error = '--runtime-review requires a 64-character lowercase SHA-256 digest.';
      if (error) {
        emitError(error, { outcome: 'not-started' });
        process.exitCode = 1;
        return;
      }
    }
    const { inspectSdk, explainSdkStatus, inspectRuntimeApproval } = await import('../../bin/sdk.js');
    if (explain) {
      const report = await explainSdkStatus(projectDir, stack);
      if (!emitJson(report)) emitInfo(JSON.stringify(report, null, 2));
      return;
    }
    const status = runtimeReview === undefined ? await inspectSdk(projectDir, stack)
      : await inspectRuntimeApproval(projectDir, stack, runtimeReview);
    if (!emitJson(status)) {
      emitInfo([status.mode, status.source, status.verifiedImports + ' verified imports',
        ...(status.distributionLock === 'absent' ? ['no distribution lock'] : []),
        ...(status.distributionLock === 'manager-only' ? ['package-manager metadata only'] : []),
        ...(status.distributionLockChanged ? ['distribution lock changed'] : [])].filter(Boolean).join(' · '));
      if (status.build) emitInfo('Installed SDK build is current.');
      if (status.refresh?.evidence?.kind === 'runtime-reattest')
        emitInfo('Verified existing launch approval for local runtime update only · ' + status.refresh.evidence.review);
      if (status.consumerProfileChanged === true)
        emitInfo('Consumer manifests or pnpm settings changed. Run sdk prepare --check before stopping applications.');
      if (status.consumerProfileChanged === null)
        emitInfo('This SDK selection has no recorded consumer input digest. Run sdk prepare --check before stopping applications.');
      if (status.refresh) {
        const { confirmed, inactive, optedOut, unaffected } = status.refresh;
        emitInfo(`${status.refresh.stack} · ${confirmed.length} owner receipts · ${inactive.length} inactive · ${unaffected.length} unaffected`);
        if (optedOut.length) emitInfo('Owner refresh disabled (watch: false) · ' + optedOut.join(', '));
        if (status.refresh.suspended?.length) emitInfo('Source watch suspended · ' + status.refresh.suspended.join(', '));
      }
    }
  });
sdk.command('reattest').description('Confirm one fresh preserve launch on an unchanged accepted registry SDK')
  .option('--project-dir <path>', 'Consumer workspace directory', process.cwd())
  .requiredOption('--stack <name>', 'Local source stack with a fresh retained stop')
  .requiredOption('--revision <sha>', 'Exact clean consumer Git commit')
  .option('--check', 'Verify the stack without recording its evidence')
  .option('--review <digest>', 'Require the exact reviewed stack evidence')
  .structuredAction(async ({ projectDir, stack, revision, check, review }) => {
    const { reattestRegistrySdk } = await import('../../bin/sdk.js');
    const { emitJson, emitInfo } = await import('../commands/output.js');
    const result = await reattestRegistrySdk(projectDir, stack, revision, { check, review });
    if (!emitJson(result)) emitInfo(`${result.stack} · ${result.state} · ${result.confirmed.length} applications · ${result.digest}`);
  });
sdk.command('reconcile').description('Confirm an acknowledged SDK launch without starting, rebuilding or restoring applications')
  .option('--project-dir <path>', 'Consumer workspace directory', process.cwd())
  .requiredOption('--stack <name>', 'Local source stack with a recorded SDK start attempt')
  .option('--check', 'Read the existing evidence and owner observation without writing receipts')
  .structuredAction(async ({ projectDir, stack, check }) => {
    const { inspectSdkLaunch, reconcileSdkLaunch } = await import('../../bin/sdk.js');
    const { emitJson, emitInfo } = await import('../commands/output.js');
    const result = check ? await inspectSdkLaunch(projectDir, stack) : await reconcileSdkLaunch(projectDir, stack);
    if (!emitJson(result)) emitInfo(`${result.stack} · ${result.state} · stop ${result.stop ?? 'not recorded'}` +
      ('reason' in result && result.reason ? ` · ${result.reason}` : ''));
  });
sdk.command('adopt').description('Review and accept verified current SDK files while preserving the former uncertain attempt')
  .option('--project-dir <path>', 'Consumer workspace directory', process.cwd())
  .requiredOption('--stack <name>', 'Local source stack whose consumers must be stopped before admission')
  .option('--check', 'Qualify the current files without changing receipts or restoring dependencies')
  .option('--review <digest>', 'Accept exactly the current-state review, preserving earlier history')
  .structuredAction(async ({ projectDir, stack, check, review }) => {
    if (!!check === (review !== undefined)) throw new Error('Use sdk adopt --stack NAME (--check | --review DIGEST)');
    const { inspectSdkAdoption, adoptSdk } = await import('../../bin/sdk.js');
    const { emitJson, emitInfo } = await import('../commands/output.js');
    const result = check ? await inspectSdkAdoption(projectDir, stack) : await adoptSdk(projectDir, stack, review);
    if (!emitJson(result)) emitInfo(`${stack} · ${result.digest} · current files ${check ? 'reviewed' : 'adopted'} · former launch unconfirmed`);
  });

// ============================================================================
// Daemon Lifecycle
// ============================================================================

const runtimeCommand = program.command('runtime').description('Verify native runtimes and manage a reviewed local host update');
runtimeCommand.command('verify <directory>').description('Verify every sealed runtime file without executing the candidate')
  .structuredAction(async (directory: string) => {
    const { runtimeVerifyCommand } = await import('../commands/runtime-update.js');
    await runtimeVerifyCommand(directory);
  });
const runtimeUpdate = runtimeCommand.command('update').description('Review, apply and recover updates to macOS user services and their applications');
runtimeUpdate.command('prepare <runtime>').description('Install the candidate and record the exact local update plan')
  .structuredAction(async (directory: string) => {
    const { runtimeUpdateCommand } = await import('../commands/runtime-update.js');
    await runtimeUpdateCommand('prepare', directory);
  });
for (const [operation, description] of [
  ['reserve', 'Preallocate the candidate Console without stopping services'],
  ['discard', 'Release the unused Console reservation recorded by this instance'],
] as const) {
  runtimeUpdate.command(`${operation} <directory>`).description(description).allowExcessArguments(false)
    .structuredAction(async (directory: string) => {
      const { runtimeUpdateCommand } = await import('../commands/runtime-update.js');
      await runtimeUpdateCommand(operation, directory);
    });
}
runtimeUpdate.command('apply <digest>').description('Apply the unchanged reviewed plan once')
  .structuredAction(async (digest: string) => {
    const { runtimeUpdateCommand } = await import('../commands/runtime-update.js');
    await runtimeUpdateCommand('apply', digest);
  });
runtimeUpdate.command('status [digest]').description('Read the update journal and inspect the candidate for an exact plan')
  .option('--journal', 'Read the private plan and phase receipt without opening the candidate runtime')
  .structuredAction(async (digest: string | undefined, options: { journal?: boolean }) => {
    const { runtimeUpdateStatusCommand } = await import('../commands/runtime-update.js');
    await runtimeUpdateStatusCommand(digest, options.journal);
  });
runtimeUpdate.command('recover <digest>').description('Restore the reviewed previous installation or inspect its attempted recovery')
  .structuredAction(async (digest: string) => {
    const { runtimeUpdateCommand } = await import('../commands/runtime-update.js');
    await runtimeUpdateCommand('recover', digest);
  });
runtimeUpdate.command('reconcile <digest>').description('Confirm the reviewed candidate is serving after a lost result; never restart processes')
  .structuredAction(async (digest: string) => {
    const { runtimeUpdateCommand } = await import('../commands/runtime-update.js');
    await runtimeUpdateCommand('reconcile', digest);
  });
runtimeUpdate.command('resume-apps <digest> <project> <stack>').description('Review applications skipped during a local update after a dependency failed to start')
  .option('--review <sha256>', 'Start only the deferred applications in this exact review')
  .structuredAction(async (digest: string, project: string, stack: string, options: { review?: string }) => {
    const { resumeRuntimeApplicationsCommand } = await import('../commands/runtime-update.js');
    await resumeRuntimeApplicationsCommand(digest, project, stack, options.review);
  });

const backend = program.command('backend').description('Inspect and replace the control plane without restarting resident applications');
const ownerRecovery = backend.command('owner-reconcile').description('Explicit offline recovery after an execution-owner crash; never stops applications');
ownerRecovery.command('prepare <worker-pids>').description('Seal native recovery evidence on macOS/Linux; pass every recorded application/worker/descendant PID, comma-separated')
  .structuredAction(async (pids: string) => { const { ownerReconciliationCommand } = await import('../daemon/owner-reconciliation.js'); await ownerReconciliationCommand('prepare', pids); });
ownerRecovery.command('acknowledge <plan>').description('Certify quiescent native ownership groups after a separately approved drain, preserving the crash receipt')
  .structuredAction(async (file: string) => { const { ownerReconciliationCommand } = await import('../daemon/owner-reconciliation.js'); await ownerReconciliationCommand('acknowledge', file); });
const schema = backend.command('schema').description('Prepare and apply reviewed compatible schema expansions');
schema.command('prepare <runtime>').description('Inspect the current schema and save an exact expansion plan without database writes')
  .option('--from-plan <plan>', 'Bind an already applied expansion to a corrected candidate after rollback')
  .structuredAction(async (runtime: string, options: { fromPlan?: string }) => {
    const { backendSchemaPrepareCommand } = await import('../commands/backend.js');
    await backendSchemaPrepareCommand(runtime, options);
  });
schema.command('apply <plan>').description('Apply or resume a reviewed expansion under the shared migration lock')
  .structuredAction(async (plan: string) => {
    const { backendSchemaApplyCommand } = await import('../commands/backend.js');
    await backendSchemaApplyCommand(plan);
  });
const guardian = backend.command('guardian').description('Update independent service supervision while preserving the execution owner');
guardian.command('prepare <runtime>').description('Install a sealed management runtime and save a private guardian transition plan')
  .option('--recovery-checkpoint <file>', 'Review current ownership after a failed activation whose previous backend has retired; never edit the original checkpoint')
  .structuredAction(async (runtime: string, options: { recoveryCheckpoint?: string }) => {
    const { backendSupervisorPrepareCommand } = await import('../commands/backend.js');
    await backendSupervisorPrepareCommand(runtime, options);
  });
guardian.command('apply <plan>').description('Apply or resume a prepared guardian transition; preserve execution ownership')
  .option('--check', 'Recheck a prepared transition against the current host before approval')
  .structuredAction(async (plan: string, options: { check?: boolean }) => {
    const { backendSupervisorApplyCommand } = await import('../commands/backend.js');
    await backendSupervisorApplyCommand(plan, options.check === true);
  });
backend.command('install <runtime>').description('Copy a sealed runtime into permanent storage without activation')
  .structuredAction(async (runtime: string) => {
    const { backendInstallCommand } = await import('../commands/backend.js');
    await backendInstallCommand(runtime);
  });
backend.command('installation').description('Inspect the cold-start selection and any unfinished activation')
  .option('--recovery', 'Trace an unconfirmed recovery to the durable controller grant and project certificate')
  .structuredAction(async (options: { recovery?: boolean }) => {
    const { backendInstallationCommand } = await import('../commands/backend.js');
    await backendInstallationCommand(options);
  });
backend.command('select <sha256>').description('Select an installed runtime while backend and execution owner are stopped')
  .option('--check', 'Verify runtime and migrations and preview the candidate against retained stack declarations and current Docker state')
  .option('--check-return <sha256>', 'With --check, also verify return to this exact selected runtime and preview its infrastructure')
  .option('--schema-plan <path>', 'Verify an applied expansion against this database; never apply migrations during selection')
  .structuredAction(async (sha256: string, options: { check?: boolean; schemaPlan?: string; checkReturn?: string }) => {
    const { backendSelectCommand } = await import('../commands/backend.js');
    await backendSelectCommand(sha256, options.check, options);
  });
backend.command('launcher').description('Refresh the CLI launcher from the selected runtime without restarting services')
  .structuredAction(async () => {
    const { backendLauncherCommand } = await import('../commands/backend.js');
    await backendLauncherCommand();
  });
backend.command('abort <checkpoint>').description('Cancel preparation before backend retirement')
  .structuredAction(async (checkpoint: string) => {
    const { backendAbortCommand } = await import('../commands/backend.js');
    await backendAbortCommand(checkpoint);
  });
backend.command('status').description('Show backend and execution-owner capabilities').structuredAction(async () => {
  const { backendStatusCommand } = await import('../commands/backend.js');
  await backendStatusCommand();
});
backend.command('upgrade <dist>').description('Activate a built backend artifact; retain application processes')
  .option('--check', 'Validate compatibility without draining or activating')
  .option('--from-check <file>', 'Apply the reviewed target, controller and backup scope from a saved JSON check')
  .option('--schema-plan <path>', 'Require the exact applied expansion plan for a schema-changing upgrade or rollback')
  .structuredAction(async (dist: string, options: { check?: boolean; fromCheck?: string; schemaPlan?: string }) => {
    const { backendUpgradeCommand } = await import('../commands/backend.js');
    await backendUpgradeCommand(dist, options);
  });
backend.command('recover [checkpoint]').description('Recover a dead backend from its certified state, or reconcile an explicit activation checkpoint')
  .option('--certified-source', 'Review a fresh guardian activation after the restored source backend certified its state and exited')
  .option('--certified-candidate', 'Review rollback on the resident owner after the failed candidate certified its state')
  .option('--current-state', 'Resolve an unconfirmed activation from current local registrations after a clean shutdown')
  .option('--check', 'Inspect recovery without changing the installation')
  .option('--review <sha256>', 'Accept the exact recovery review for the chosen mode')
  .structuredAction(async (checkpoint: string | undefined, options: BackendRecoveryOptions) => {
    const { backendRecoverCommand } = await import('../commands/backend.js');
    await backendRecoverCommand(checkpoint, options);
  });

program
  .command('up')
  .description('Start omnitron daemon (background by default)')
  .option('-c, --config <path>', 'Path to omnitron.config.ts (default: auto-detect)')
  .option('-p, --project <name>', 'Initial project (default: auto-detect from CWD)')
  .option('-f, --foreground', 'Run in foreground (block terminal)')
  .option('--no-infra', 'Skip Docker infrastructure provisioning')
  .option('--no-watch', 'Disable file watching daemon-wide')
  .option('--master', 'Configure as master node (first-run setup)')
  .option('--slave [address]', 'Configure as slave node (first-run setup). Optional: host:port of master')
  .option('--webapp', 'Enable Console UI (webapp) auto-start')
  .option('--no-webapp', 'Disable Console UI (webapp) auto-start')
  .action(async (opts) => {
    const { upCommand } = await import('../commands/up.js');
    const completion = await upCommand({
      configPath: opts.config,
      project: opts.project,
      foreground: opts.foreground,
      noInfra: opts.infra === false,
      noWatch: opts.watch === false,
      master: opts.master,
      slave: opts.slave,
      webapp: opts.webapp,
    });
    foregroundDaemonRunning = completion === 'foreground-running';
  });

program
  .command('down')
  .description('Stop omnitron daemon — stops all projects, stacks, infrastructure')
  .action(async () => {
    const { downCommand } = await import('../commands/up.js');
    await downCommand();
  });

// ============================================================================
// OS Service (daemon supervision — launchd/systemd)
// ============================================================================

const service = program
  .command('service')
  .description('Supervise the daemon with the OS (launchd/systemd): auto-restart on crash, start at boot');

service
  .command('install')
  .description('Install + start the OS service (macOS launchd / Linux systemd)')
  .option(
    '--scope <scope>',
    'user (stops at logout) or system (starts at boot, needs root). Default: system for a slave, user otherwise',
  )
  .option('--prepare', 'Write an independent supervision plan without stopping processes or loading OS services')
  .option('--owner-runtime <sha256>', 'Use an already installed sealed owner runtime; defaults to the selected runtime')
  .action(async (options: { scope?: string; prepare?: boolean; ownerRuntime?: string }) => {
    if (options.scope && options.scope !== 'user' && options.scope !== 'system') {
      const { log } = await import('@xec-sh/kit');
      log.error(`Unknown scope ${JSON.stringify(options.scope)}. Use 'user' or 'system'.`);
      process.exitCode = 1;
      return;
    }
    const { serviceInstall } = await import('../commands/service.js');
    await serviceInstall({ ...(options.scope ? { scope: options.scope as 'user' | 'system' } : {}), ...(options.prepare ? { prepare: true } : {}), ...(options.ownerRuntime !== undefined ? { ownerRuntime: options.ownerRuntime } : {}) });
  });

service.command('initialize-system-slave [review]').allowExcessArguments(false)
  .description('Check or initialize only the resident slave policy of an empty Linux installation')
  .option('--check', 'Review the selected bootstrap and both service managers without creating a configuration')
  .structuredAction(async (review: string | undefined, options: { check?: boolean }) => {
    const { initializeSystemSlave } = await import('../commands/service-initial-system-plan.js');
    const { emitInfo, emitJson } = await import('../commands/output.js');
    const result = await initializeSystemSlave(review, options.check);
    if (!emitJson(result)) emitInfo(`System slave policy ${result.phase}. Review ${result.review}.`);
  });

service.command('publish-initial-system-plan [review]').allowExcessArguments(false)
  .description('Check or publish the first private resident record on an empty Linux installation')
  .option('--check', 'Verify the prepared plan and both service managers without publishing')
  .structuredAction(async (review: string | undefined, options: { check?: boolean }) => {
    const { publishInitialSystemPlan } = await import('../commands/service-initial-system-plan.js');
    const { emitInfo, emitJson } = await import('../commands/output.js');
    const result = await publishInitialSystemPlan(review, options.check);
    if (!emitJson(result)) emitInfo(`Initial supervision record ${result.phase}. Review ${result.review}.`);
  });

service.command('publish-system-plan <previous-record> <target-record>')
  .description('As the dedicated Linux instance account, publish a checked cold supervision record and retain its predecessor')
  .option('--restore', 'Read the exact retained target record for rollback')
  .structuredAction(async (previous: string, target: string, options: { restore?: boolean }) => {
    const { publishSystemServicePlan } = await import('../commands/service-resident.js');
    const { emitInfo, emitJson } = await import('../commands/output.js');
    const result = await publishSystemServicePlan(previous, target, options.restore);
    if (!emitJson(result)) emitInfo(`Active supervision record ${result.active}. Retained predecessor ${result.previous}.`);
  });

service.command('recover-stage-fence <action>')
  .description('Prepare or finish the exact recorded legacy passive stage after a Linux host reboot')
  .requiredOption('--record <uuid>').requiredOption('--scope <sha256>').requiredOption('--boot <uuid>')
  .requiredOption('--machine <sha256>').requiredOption('--command-id <uuid>').requiredOption('--timeout-ms <number>')
  .requiredOption('--lease <sha256>').requiredOption('--execution <sha256>')
  .structuredAction(async (action: string, options: { record: string; scope: string; boot: string; machine: string; commandId: string;
    timeoutMs: string; lease: string; execution: string }) => {
    if (action !== 'prepare' && action !== 'finish') throw Error('Use prepare or finish');
    const { recoverLocalStageFence } = await import('../commands/legacy-stage-recovery.js');
    const { emitJson, emitInfo } = await import('../commands/output.js');
    const receipt = await recoverLocalStageFence({ action, recordId: options.record, scope: options.scope, observation: {
      state: 'unresolved-legacy-stage', bootId: options.boot, machineIdSha256: options.machine, commandId: options.commandId,
      timeoutMs: Number(options.timeoutMs), leaseSha256: options.lease, executionSha256: options.execution,
    } });
    if (!emitJson(receipt)) emitInfo('Legacy passive stage ' + receipt.recordId + ': ' + receipt.state);
  });

service.command('receiver-retention').allowExcessArguments(false)
  .description('Retire only the prior passive upload under its successor installation lease')
  .requiredOption('--request <base64url>')
  .structuredAction(async (options: { request: string }) => {
    const { retireReceiverUpload } = await import('../commands/receiver-retention.js');
    const { emitJson, emitInfo } = await import('../commands/output.js');
    if (!emitJson(await retireReceiverUpload(options.request))) emitInfo('Prior receiver upload retired');
  });

service.command('receiver-completion').allowExcessArguments(false)
  .description('Handle a guarded passive receiver completion from an independent installation')
  .requiredOption('--request <base64url>', 'Canonical Fleet request under the matching deployment lease')
  .structuredAction(async (options: { request: string }) => {
    const { receiveCompletion } = await import('../commands/receiver-completion.js');
    const { emitJson, emitInfo } = await import('../commands/output.js');
    const report = await receiveCompletion(options.request);
    if (!emitJson(report)) emitInfo('Passive receiver completion ' + report.phase);
  });

service.command('recover-installation')
  .description('Review a dead installer or retire its exact lease in the enrolled Linux instance')
  .option('--check', 'Read the selected runtime and the abandoned installation review')
  .option('--review <sha256>', 'Retire the reviewed lease and retain its original record')
  .structuredAction(async (options: { check?: boolean; review?: string }) => {
    const { recoverEnrolledInstallation } = await import('../commands/recover-installation.js');
    const { emitJson, emitInfo } = await import('../commands/output.js');
    const report = await recoverEnrolledInstallation(options);
    if (!emitJson(report)) emitInfo(`Installation PID ${report.evidence.pid}, ${report.state}, review ${report.review}`);
  });

service.command('inspect-stage-fence')
  .description('Inspect the existing legacy passive-stage fence as the local Linux host administrator')
  .structuredAction(async () => {
    const { inspectLocalLegacyStageFence } = await import('../commands/legacy-stage-fence.js');
    const { emitInfo, emitJson } = await import('../commands/output.js');
    const report = inspectLocalLegacyStageFence();
    if (!emitJson(report)) emitInfo(`Unresolved passive stage, boot ${report.bootId}, command ${report.commandId}`);
  });

service.command('user-pair-prepare').allowExcessArguments(false)
  .description('Prepare a user manager proposal under the current Fleet lease without issuing any action')
  .requiredOption('--review <digest>', 'Exact proposal digest')
  .requiredOption('--nonce <uuid>', 'Machine lease invocation')
  .option('--inbox', 'Reserve a private proposal inbox')
  .structuredAction(async options => {
    const { prepareUserPairOperator } = await import('../commands/user-pair-operator.js');
    const { emitJson, emitInfo } = await import('../commands/output.js');
    const result = await prepareUserPairOperator({ operation: 'prepare', commandId: options.review, nonce: options.nonce },
      options.inbox === true);
    if (!emitJson(result)) emitInfo(JSON.stringify(result));
  });

service.command('user-enrollment').allowExcessArguments(false)
  .description('Verify the current user service selection through the passive administrative receiver')
  .requiredOption('--request <input>', 'Canonical enrollment request from the registered controller')
  .structuredAction(async (options) => {
    const { isJsonMode, emitJson } = await import('../commands/output.js');
    if (!isJsonMode()) throw Error('Enrollment observation requires --json');
    const { decodeUserEnrollmentRequest, confirmUserEnrollment } = await import('../shared/dto/user-enrollment.js');
    const { observeUserEnrollment } = await import('../commands/user-enrollment.js');
    const request = decodeUserEnrollmentRequest(options.request);
    emitJson(confirmUserEnrollment(request, await observeUserEnrollment(structuredClone(request))));
  });

service.command('user-operator <operation>').allowExcessArguments(false)
  .description('Receive or inspect a qualified, inactive user manager operator under the Fleet lease')
  .requiredOption('--review <digest>', 'Exact recipient and operator placement review')
  .structuredAction(async (operation: string, options) => {
    const { receiveUserOperator } = await import('../commands/user-operator-delivery.js');
    const { emitJson, emitInfo } = await import('../commands/output.js');
    const result = await receiveUserOperator(operation, options.review);
    if (!emitJson(result)) emitInfo(JSON.stringify(result));
  });

service.command('user-pair-import').allowExcessArguments(false)
  .description('Bind a verified operator and Fleet user plan on the enrolled host')
  .requiredOption('--command-id <digest>', 'Original reviewed command')
  .requiredOption('--review <digest>', 'Reviewed import digest')
  .option('--inbox', 'Reserve one private inbox')
  .option('--inspect', 'Only inspect the retained approval')
  .structuredAction(async options => {
    const { receiveUserPair } = await import('../commands/user-pair-operator.js');
    const { emitJson, emitInfo } = await import('../commands/output.js');
    const result = await receiveUserPair({ commandId: options.commandId, review: options.review,
      inbox: options.inbox === true, inspect: options.inspect === true });
    if (!emitJson(result)) emitInfo(JSON.stringify(result));
  });

service.command('user-pair-maintenance', { hidden: true }).allowExcessArguments(false)
  .requiredOption('--selector <hex>', 'Reviewed user gateway command')
  .structuredAction(async options => {
    const { operateUserHold } = await import('../commands/user-pair-hold.js');
    const { emitJson } = await import('../commands/output.js');
    emitJson(await operateUserHold(options.selector));
  });

service.command('user-pair-retention', { hidden: true }).allowExcessArguments(false)
  .requiredOption('--request <hex>', 'Accepted controller history')
  .structuredAction(async options => {
    const { retireUserRuntime } = await import('../commands/user-pair-operator.js');
    const { emitJson } = await import('../commands/output.js');
    emitJson(await retireUserRuntime(options.request));
  });

service.command('user-pair <operation>').allowExcessArguments(false)
  .description('Execute or observe just the authorized user manager command under the active Fleet lease')
  .requiredOption('--command-id <digest>', 'Original reviewed command')
  .requiredOption('--nonce <uuid>', 'Machine lease invocation')
  .structuredAction(async (operation: string, options) => {
    const { operateUserPair } = await import('../commands/user-pair-operator.js');
    const { emitJson, emitInfo } = await import('../commands/output.js');
    const result = await operateUserPair({ operation, commandId: options.commandId, nonce: options.nonce });
    if (!emitJson(result)) emitInfo(JSON.stringify(result));
  });

service.command('system-transition-worker', { hidden: true }).allowExcessArguments(false)
  .action(async () => {
    const { servePairWorker } = await import('../commands/systemd-pair-worker.js');
    await servePairWorker();
  });

service.command('system-delivery <operation>').allowExcessArguments(false)
  .description('Review a Linux recipient, manage passive delivery, inspect source units or inspect-return for recovery')
  .requiredOption('--node-id <uuid>', 'Registered administrative recipient')
  .requiredOption('--endpoint <sha256>', 'Independently verified endpoint digest from Fleet')
  .requiredOption('--fingerprint <pin>', 'Enrolled SSH host public key fingerprint')
  .requiredOption('--account <name>', 'Dedicated service account')
  .requiredOption('--instance <path>', 'Instance home inside the system service')
  .requiredOption('--state <path>', 'Physical instance directory')
  .requiredOption('--operator-review <sha256>', 'Independently checked Xec operator descriptor')
  .option('--plan-review <sha256>', 'Independently checked Xec plan descriptor')
  .option('--input <directory>', 'Private administrator inbox for just this delivery')
  .option('--inbox-id <uuid>', 'Preassigned UUIDv4 for inbox or inbox-status')
  .option('--review <sha256>', 'Exact local recipient binding from review')
  .structuredAction(async (operation: string, options) => {
    const { systemDeliveryCommand } = await import('../commands/system-delivery.js');
    const { emitJson, emitInfo } = await import('../commands/output.js');
    const result = await systemDeliveryCommand(operation, options);
    if (!emitJson(result)) emitInfo('Passive system delivery ' + result.phase + ' · ' + result.review);
  });

service.command('system-preview').allowExcessArguments(false)
  .description('Read both retained runtime previews under the dedicated service identity')
  .requiredOption('--account <name>', 'Dedicated service account')
  .requiredOption('--instance <path>', 'Service view of the instance')
  .requiredOption('--state <path>', 'Physical instance directory')
  .requiredOption('--baseline <digest>', 'Original runtime')
  .requiredOption('--target <digest>', 'Staged runtime')
  .option('--project <name>', 'Registered project (requires --stack)')
  .option('--stack <name>', 'Registered stack (requires --project)')
  .option('--empty', 'Verify a dedicated system with no projects or stacks')
  .structuredAction(async options => {
    const { systemPreview } = await import('../commands/systemd-preview.js');
    const { emitJson, emitInfo } = await import('../commands/output.js');
    const result = await systemPreview(options);
    if (!emitJson(result)) emitInfo('Native selection revision ' + result.revision);
  });

service.command('system-seal', { hidden: true }).allowExcessArguments(false)
  .description('Verify an unconfirmed direct preparation under the original instance and operator locks')
  .requiredOption('--account <name>', 'Registered service account')
  .requiredOption('--instance <path>', 'Registered service instance')
  .requiredOption('--state <path>', 'Physical instance directory')
  .requiredOption('--plan-review <digest>', 'Original delivered plan descriptor')
  .requiredOption('--request <encoded>', 'Single verified Fleet seal request')
  .structuredAction(async options => {
    const { systemSealCommand } = await import('../commands/systemd-pair-seal.js');
    const { emitError, emitInfo, emitJson } = await import('../commands/output.js');
    try {
      const result = await systemSealCommand(options);
      if (!emitJson(result)) emitInfo('Preparation seal ' + result.phase + ' · ' + result.sealReview);
    } catch {
      emitError('No confirmed direct preparation seal. Do not repeat the original action.');
      process.exitCode = 1;
    }
  });

service.command('system-revalidate', { hidden: true }).allowExcessArguments(false)
  .description('Review, renew or observe a sealed launch selection under the original instance locks')
  .requiredOption('--account <name>', 'Registered service account')
  .requiredOption('--instance <path>', 'Registered service instance')
  .requiredOption('--state <path>', 'Physical instance directory')
  .requiredOption('--plan-review <digest>', 'Original delivered plan descriptor')
  .requiredOption('--request <encoded>', 'Single verified Fleet revalidation request')
  .structuredAction(async options => {
    const { systemRevalidateCommand } = await import('../commands/systemd-pair-revalidate.js');
    const { emitError, emitInfo, emitJson } = await import('../commands/output.js');
    try {
      const result = await systemRevalidateCommand(options);
      if (!emitJson(result)) emitInfo('Launch selection ' + result.phase + ' · ' + result.revalidationReview);
    } catch {
      emitError('Launch selection unconfirmed. Observe any pending request before taking further action.');
      process.exitCode = 1;
    }
  });

service.command('system-transition <operation>').allowExcessArguments(false)
  .description('Prepare, observe-prepare, apply, observe, reconcile or recover a Linux system service transition. Use review-forward, resume-forward and verify-forward for an externally replaced empty pair')
  .requiredOption('--account <name>', 'Dedicated service account')
  .requiredOption('--instance <path>', 'Private instance home in the service mount view')
  .requiredOption('--state <path>', 'Physical instance directory')
  .requiredOption('--revision <number>', 'Reviewed native selection revision')
  .requiredOption('--plan <path>', 'Root-owned Xec host readiness plan')
  .requiredOption('--host-review <digest>', 'SHA-256 of the independently checked Xec plan')
  .option('--review <digest>', 'Exact prepared transition digest for apply, reconcile or recover')
  .option('--recovery-review <digest>', 'Forward boot review, or SHA-256 of the preceding prepared.json when replacing a refused direct operator')
  .option('--retention <hex>', 'Accepted controller history for a separate retirement lease')
  .structuredAction(async (operation: string, options) => {
    const { systemTransitionCommand } = await import('../commands/systemd-pair-transition.js');
    const { emitInfo, emitJson } = await import('../commands/output.js');
    const result = await systemTransitionCommand(operation, options);
    if ('retired' in result) { emitJson(result); return; }
    if (!emitJson(result)) emitInfo(`System transition ${result.phase} · ${'review' in result ? result.review : options.review}`);
    if (result.phase === 'aborted' || (operation === 'apply' && result.phase === 'rolled-back')) process.exitCode = 1;
  });

service.command('system-pair-initial <action>').allowExcessArguments(false)
  .description('Review, install or observe the first stopped systemd pair from a verified private publication')
  .requiredOption('--publication <base64url>', 'Canonical JSON data of the published initial system plan')
  .option('--review <digest>', 'Exact administrative review required by install and observe')
  .structuredAction(async (action: string, options: { publication: string; review?: string }) => {
    const { initialSystemPairCommand } = await import('../commands/systemd-pair-initial.js');
    const { emitInfo, emitJson } = await import('../commands/output.js');
    const result = await initialSystemPairCommand(action, options.publication, options.review);
    if (!emitJson(result)) emitInfo(`Initial system pair ${result.phase}. Review ${result.review}.`);
    if (result.phase === 'partial') process.exitCode = 1;
  });

service.command('system-pair <action>')
  .description('Review, install or start an existing dedicated Linux systemd pair as its root operator')
  .requiredOption('--account <name>', 'Dedicated service account')
  .requiredOption('--instance <path>', 'Absolute instance home as seen by both services')
  .requiredOption('--state <path>', 'Physical backing directory on the host')
  .requiredOption('--from-owner <hash>', 'Original owner runtime SHA-256')
  .requiredOption('--from-guardian <hash>', 'Original guardian runtime SHA-256')
  .requiredOption('--to-owner <hash>', 'Target owner runtime SHA-256')
  .requiredOption('--to-guardian <hash>', 'Target guardian runtime SHA-256')
  .requiredOption('--record <hash>', 'SHA-256 of the published private supervision record')
  .option('--review <digest>', 'Exact native review required by install and start')
  .structuredAction(async (action: string, options: { account: string; instance: string; state: string; fromOwner: string;
    fromGuardian: string; toOwner: string; toGuardian: string; record: string; review?: string }) => {
    const { systemPairCommand } = await import('../commands/systemd-pair.js');
    const { emitInfo, emitJson } = await import('../commands/output.js');
    const result = systemPairCommand(action, { account: options.account, home: options.instance, state: options.state,
      from: { owner: options.fromOwner, backend: options.fromGuardian }, to: { owner: options.toOwner, backend: options.toGuardian },
      record: options.record }, options.review);
    if (!emitJson(result)) emitInfo(`System pair ${action}: ${result.review}. Owner PID ${result.native[0]?.mainPid ?? 'stopped'}, guardian PID ${result.native[1]?.mainPid ?? 'stopped'}.`);
  });

service
  .command('uninstall')
  .description('Stop the supervised daemon and remove the OS service')
  .action(async () => {
    const { serviceUninstall } = await import('../commands/service.js');
    await serviceUninstall();
  });

service
  .command('status')
  .description('Show OS-service supervision state')
  .action(async () => {
    const { serviceStatus } = await import('../commands/service.js');
    await serviceStatus();
  });

// ============================================================================
// Project Management
// ============================================================================

const project = program.command('project').aliases(['proj']).description('Manage seed projects');

project
  .command('add <name> <path>')
  .description('Register a seed project (directory with omnitron.config.ts)')
  .action(async (name, projectPath) => {
    const { projectAddCommand } = await import('../commands/project.js');
    await projectAddCommand(name, projectPath);
  });

project
  .command('list')
  .description('List registered projects')
  .structuredAction(async () => {
    const { projectListCommand } = await import('../commands/project.js');
    await projectListCommand();
  });

project
  .command('topology [name]')
  .description('Inspect configured dependencies without exposing credentials')
  .option('--stack <name>', 'Limit to one stack')
  .structuredAction(async (name, options) => {
    const { projectTopologyCommand } = await import('../commands/project.js');
    await projectTopologyCommand(name, options);
  });

project
  .command('remove <name>')
  .description('Remove a project from registry')
  .action(async (name) => {
    const { projectRemoveCommand } = await import('../commands/project.js');
    await projectRemoveCommand(name);
  });

const configuration = project.command('configuration').description('Manage configuration sources inside one project');
configuration.command('list <project>').description('Show project stack sources and preserved runtime identities')
  .structuredAction(async name => {
    const { projectConfigurationCommand } = await import('../commands/project.js');
    await projectConfigurationCommand('list', name);
  });
configuration.command('import <project> <name> <path>').description('Import stack configuration without restarting applications')
  .option('--registration <name>', 'Preserve an existing registration and its execution/history namespace')
  .requiredOption('--stack <source=target...>', 'Map each source stack to its name inside the project')
  .structuredAction(async (projectName, name, directory, options) => {
    const { projectConfigurationCommand } = await import('../commands/project.js');
    await projectConfigurationCommand('import', projectName, name, directory, options);
  });
configuration.command('detach <project> <name>').description('Undo a configuration import; keep processes and history intact')
  .structuredAction(async (projectName, name) => {
    const { projectConfigurationCommand } = await import('../commands/project.js');
    await projectConfigurationCommand('detach', projectName, name);
  });

project
  .command('scan')
  .description('Scan app bootstraps and show infrastructure requirements')
  .action(async () => {
    const { loadEcosystemConfig } = await import('../config/loader.js');
    const { scanRequirements, formatRequirements } = await import('../project/requirements-scanner.js');
    const config = await loadEcosystemConfig();
    const reqs = await scanRequirements(config.apps, process.cwd());
    process.stdout.write(formatRequirements(reqs) + '\n');
  });


// ============================================================================
// Stack Management
// ============================================================================

const topology = program.command('topology').description('Inspect, edit and plan desired application placement');
topology.command('capacity <project> <stack>')
  .option('--draft', 'Save the proposed additions to the topology draft for review')
  .description('Compare declared peak load with configured, observed and target replica capacity')
  .structuredAction(async (projectName, stackName, opts) => {
    const { topologyCommand } = await import('../commands/topology.js');
    await topologyCommand('capacity', projectName, stackName, opts.draft ? 'draft' : undefined);
  });
topology.command('refresh <project> [stack]')
  .option('--release <id>', 'Capture declarations from this already prepared local release')
  .description('Read trusted bootstrap declarations in isolated processes; save metadata without restarting workloads (admin)')
  .structuredAction(async (projectName, stackName, opts) => {
    const { topologyCommand } = await import('../commands/topology.js');
    await topologyCommand('refresh', projectName, stackName, opts.release);
  });
for (const action of ['show', 'export', 'plan'] as const) {
  topology.command(`${action} <project> <stack>`)
    .description(action === 'export'
      ? 'Export portable topology JSON'
      : action === 'plan'
        ? 'Validate the saved draft and preview changes'
        : 'Show desired placement and observation gaps')
    .structuredAction(async (projectName, stackName) => {
      const { topologyCommand } = await import('../commands/topology.js');
      await topologyCommand(action, projectName, stackName);
    });
}
topology.command('draft <project> <stack> <file>')
  .description('Save a versioned draft from JSON; no workloads change')
  .structuredAction(async (projectName, stackName, file) => {
    const { topologyCommand } = await import('../commands/topology.js');
    await topologyCommand('draft', projectName, stackName, file);
  });
topology.command('apply <project> <stack> <plan>')
  .description('Accept a reviewed target; executable deployment configuration is unchanged')
  .structuredAction(async (projectName, stackName, plan) => {
    const { topologyCommand } = await import('../commands/topology.js');
    await topologyCommand('apply', projectName, stackName, plan);
  });

const stack = program.command('stack').aliases(['stacks']).description('Manage deployment stacks across projects');

const hostConfig = program.command('host-config').description('Local Linux service configuration installer');
hostConfig.command('attest <profile>').description('Attest the installed root-owned private config for a supported service profile')
  .allowExcessArguments(false)
  .structuredAction(async profile => {
    const { attestInstalledHostConfig } = await import('../infrastructure/private-host-config.js');
    const { emitError, emitJson, emitSuccess } = await import('../commands/output.js');
    try {
      const result = await attestInstalledHostConfig(profile);
      if (!emitJson(result)) emitSuccess('Recorded installer receipt ' + result.receipt + ' for ' + result.profile);
    } catch {
      emitError('Could not attest the fixed root-owned configuration, service group and protected installer directory');
      process.exitCode = 1;
    }
  });

hostConfig.command('receive <ticket>').description('Authorize one passive installation on this Linux recipient')
  .allowExcessArguments(false)
  .requiredOption('--review <digest>', 'Approved public host binding review')
  .requiredOption('--node-id <id>', 'Approved recipient registration')
  .requiredOption('--expires <utc>', 'Authorization deadline within the next ten minutes')
  .structuredAction(async (ticket, options) => {
    const { emitError, emitJson, emitSuccess } = await import('../commands/output.js');
    try {
      const { receiveHostConfigs } = await import('../infrastructure/host-config-installer.js');
      const result = await receiveHostConfigs({ ticket, nodeId: options.nodeId, review: options.review }, Date.parse(options.expires));
      if (!emitJson(result)) emitSuccess('Accepted the three reviewed host configurations for ' + result.ticket);
    } catch { emitError('The local host configuration authorization or installation did not complete'); process.exitCode = 1; }
  });

stack.command('verify-wallet-addresses <project> <stack>')
  .description('Verify issued Monero mainnet subaddresses from salted fingerprints on stdin')
  .allowExcessArguments(false)
  .structuredAction(async (projectName, stackName) => {
    const { verifyWalletAddressesCommand } = await import('../commands/wallet-membership.js');
    await verifyWalletAddressesCommand(projectName, stackName);
  });

stack.command('install-host-configs <project> <stack>').description('Install three reviewed configurations on an authorized passive recipient')
  .allowExcessArguments(false)
  .requiredOption('--release <id>', 'Exact admitted release')
  .requiredOption('--prepared <digest>', 'Saved administrative source and recipient approval')
  .requiredOption('--review <digest>', 'Public host binding review')
  .requiredOption('--node-id <id>', 'Registered recipient')
  .requiredOption('--ticket <uuid>', 'Independent authorization opened by the recipient administrator')
  .structuredAction(async (projectName, stackName, options) => {
    const { stackInstallHostConfigsCommand } = await import('../commands/stack.js');
    await stackInstallHostConfigsCommand({ project: projectName, stack: stackName, release: options.release, prepared: options.prepared,
      nodeId: options.nodeId, review: options.review, ticket: options.ticket });
  });

stack
  .command('list')
  .description('List all stacks across all projects')
  .option('-p, --project <name>', 'Filter to specific project')
  .structuredAction(async (opts) => {
    const { stackListCommand } = await import('../commands/stack.js');
    await stackListCommand({ project: opts.project });
  });

stack
  .command('create <project> <stack>')
  .description('Create a new stack')
  .option('-t, --type <type>', 'Stack type: local, remote, cluster', 'local')
  .option('-a, --apps <apps>', 'Comma-separated app names, or "all"', 'all')
  .action(async (projectName, stackName, opts) => {
    const { stackCreateCommand } = await import('../commands/stack.js');
    await stackCreateCommand(projectName, stackName, opts);
  });

stack
  .command('delete <project> <stack>')
  .description('Delete a stack (must be stopped first)')
  .action(async (projectName, stackName) => {
    const { stackDeleteCommand } = await import('../commands/stack.js');
    await stackDeleteCommand(projectName, stackName);
  });

stack
  .command('status <project> <stack>')
  .description('Show stack detail (apps, nodes, infrastructure, sync)')
  .option('--wait-healthy <seconds>', 'Wait for two healthy observations of the same generations (1–3600 seconds)')
  .option('--deployment-review <digest>', 'Require the confirmed deployment with this digest when waiting')
  .structuredAction(async (projectName, stackName, options) => {
    const { stackStatusCommand } = await import('../commands/stack.js');
    await stackStatusCommand(projectName, stackName, options.waitHealthy, options.deploymentReview);
  });

stack
  .command('revalidate <project> <stack>')
  .allowExcessArguments(false)
  .description('Review preserved local containers after a Docker restart without starting applications')
  .option('--checkout-restart', 'Recover unchanged checkout gateway workers on a previous local backend')
  .option('--review <sha256>', 'Apply the exact reviewed observation after another native inspection')
  .structuredAction(async (projectName, stackName, options) => {
    const { stackRevalidateCommand } = await import('../commands/stack.js');
    await stackRevalidateCommand(projectName, stackName, options);
  });

stack
  .command('reload-gateway <project> <stack>')
  .allowExcessArguments(false)
  .description('Preview a local gateway Lua change between two checkout commits')
  .requiredOption('--from <sha>', 'Full commit ID of the approved gateway configuration')
  .requiredOption('--to <sha>', 'Full commit ID matching the mounted gateway configuration')
  .option('--revalidate', 'Review the full preserved inventory and current start times with the gateway change')
  .option('--retained-stop <uuid>', 'Review all original container IDs after a local --keep-infrastructure stop without launching applications')
  .option('--review <sha256>', 'Apply the exact reviewed gateway operation after a fresh inspection')
  .structuredAction(async (projectName, stackName, options) => {
    const { stackReloadGatewayCommand } = await import('../commands/stack.js');
    await stackReloadGatewayCommand(projectName, stackName, options);
  });

stack
  .command('confirm-start <project> <stack>')
  .description('Confirm a previously selected release from its current recipient and running application generations')
  .requiredOption('--release <id>', 'Selected immutable release ID')
  .requiredOption('--manifest <sha256>', 'Selected release manifest SHA-256')
  .requiredOption('--node-id <id>', 'Enrolled recipient of the original selection')
  .option('--journal-run <ids...>', 'Retained Pipeline runs to show in this deployment')
  .structuredAction(async (projectName, stackName, options) => {
    const { stackConfirmStartCommand } = await import('../commands/stack.js');
    await stackConfirmStartCommand(projectName, stackName, options);
  });

stack
  .command('confirm-stop <project> <stack>')
  .description('Confirm the current full stop of a stack on a registered source node')
  .requiredOption('--operation <uuid>', 'Reviewed full-stop operation ID')
  .requiredOption('--source-node <id>', 'Exact registered source node ID')
  .requiredOption('--source-host <host>', 'Reviewed host of the source node')
  .structuredAction(async (projectName, stackName, options) => {
    const { stackConfirmStopCommand } = await import('../commands/stack.js');
    await stackConfirmStopCommand(projectName, stackName, options);
  });

stack
  .command('progress <project> [stack]')
  .description('Inspect the latest remote transfer phases in a project or stack')
  .structuredAction(async (projectName, stackName) => {
    const { stackProgressCommand } = await import('../commands/stack.js');
    await stackProgressCommand(projectName, stackName);
  });

stack
  .command('review-host-bindings <project> <stack>')
  .description('Review the public configuration schema and unit digests for passive mainnet host preparation')
  .requiredOption('--release <id>', 'Exact admitted application release')
  .requiredOption('--node-id <id>', 'Pinned recipient in the stack registration')
  .option('--prepared <digest>', 'Read the approved source and recipient for a replacement release')
  .structuredAction(async (projectName, stackName, options) => {
    const { stackHostBindingReviewCommand } = await import('../commands/stack.js');
    await stackHostBindingReviewCommand(projectName, stackName, options.release, options.nodeId, options.prepared);
  });

stack
  .command('diagnose <project> <stack>')
  .description('Inspect stack prerequisites without starting, provisioning or migrating')
  .structuredAction(async (projectName, stackName) => {
    const { stackDiagnoseCommand } = await import('../commands/stack.js');
    await stackDiagnoseCommand(projectName, stackName);
  });

stack
  .command('prepare-rehearsal <project> <stack> <release>')
  .description('Review and prepare private PostgreSQL and MinIO data for an exact release')
  .requiredOption('--verify-run <uuid>', 'Completed native physical adoption verification')
  .option('--operation <uuid>', 'Reuse the operation ID from the review or an interrupted copy')
  .option('--review <digest>', 'Create the private pair bound to this exact review')
  .structuredAction(async (projectName, stackName, release, options) => {
    const { stackPrepareRehearsalCommand } = await import('../commands/stack.js');
    await stackPrepareRehearsalCommand(projectName, stackName, release, options);
  });

stack
  .command('rehearse-migrations <project> <stack> <release>')
  .description('Run one reviewed release migration registry on its prepared private PostgreSQL copy')
  .requiredOption('--operation <uuid>', 'Confirmed private pair operation ID')
  .requiredOption('--app <name>', 'Declared migration owner')
  .option('--review <digest>', 'Execute the reviewed trial or recover its existing receipt')
  .structuredAction(async (projectName, stackName, release, options) => {
    const { stackRehearseMigrationsCommand } = await import('../commands/stack.js');
    await stackRehearseMigrationsCommand(projectName, stackName, release, options);
  });

stack
  .command('plan-recovery <project> <stack> <release>')
  .description('Read the native Pipeline definition for testing post-migration recovery on an isolated node')
  .requiredOption('--recovery-release <id>', 'Return release to qualify')
  .requiredOption('--recovery-probe <commit>', 'Full Git commit of the application recovery probe')
  .requiredOption('--qa-node <id>', 'Enrolled isolated qualification node')
  .option('--issued <file>', 'JSON with controller release stores and exact manifest digests for incumbent, candidate and recovery')
  .structuredAction(async (projectName, stackName, release, options) => {
    const { stackPlanRecoveryCommand } = await import('../commands/stack.js');
    await stackPlanRecoveryCommand(projectName, stackName, release, options);
  });

stack
  .command('check-release <project> <stack> <release>')
  .description('Read the deployment admission decision for a local or remote stack')
  .option('--infrastructure <mode>', 'preserve: review an application restart on the same owner and retained containers')
  .option('--prepared <digest>', 'Recheck an exact prepared replacement source')
  .option('--add-application <name>', 'Review one independent addition with --infrastructure preserve')
  .option('--return-expansion <digest>', 'Review the exact inverse of a preserved application expansion')
  .option('--recovery-release <id>', 'Review a return release qualified for writes on the migrated schema')
  .option('--recovery-run <uuid>', 'Native qualification run for the recovery release')
  .option('--recovery-probe <commit>', 'Full Git commit of the qualified application recovery probe')
  .option('--first-write', 'Inspect supervised applications and first-write admission for an additive migration')
  .option('--verify-run <uuid>', 'Re-read a native closed physical copy during first-write inspection')
  .structuredAction(async (projectName, stackName, release, options) => {
    const { stackReleaseAdmissionCommand } = await import('../commands/stack.js');
    await stackReleaseAdmissionCommand(projectName, stackName, release, false, options);
  });

stack
  .command('select-placement <project> <stack>')
  .description('Review and durably select a stopped remote stack’s release and recipient')
  .requiredOption('--from-node <id>', 'Registered stable identity of the source')
  .option('--preflight', 'Verify registration, enrolled recipient and source evidence before stopping')
  .option('--previous-declaration-commit <sha>', 'Review a changed stack declaration against its prior Git commit on the same recipient')
  .option('--release <id>', 'Previously admitted immutable destination release')
  .option('--prepared <digest>', 'Previously admitted source for this release and recipient')
  .option('--restore-registration', 'Return to the recorded original registration after stopping the selected recipient')
  .option('--review <digest>', 'Commit exactly this review to the deployment target journal')
  .structuredAction(async (projectName, stackName, options) => {
    const { stackSelectPlacementCommand } = await import('../commands/stack.js');
    await stackSelectPlacementCommand(projectName, stackName, options);
  });

stack
  .command('prepare-release <project> <stack> <release>')
  .description('Fetch a missing release from the configured store and verify it against the target stack')
  .option('--build-run <id>', 'Take both digests and the recipient from the successful issuer Pipeline')
  .option('--source <directory>', 'Administrator-approved separate clean controller checkout at the release commit')
  .option('--release-root <directory>', 'Physical controller directory containing canonical releases')
  .option('--manifest <sha256>', 'SHA-256 of the qualified release manifest')
  .option('--declarations <sha256>', 'SHA-256 of the separately qualified producer declarations')
  .option('--node-id <id>', 'Registered stable identity declared by the candidate remote stack')
  .option('--file-transfer <id>', 'Verify the completed Files publication for this remote source')
  .structuredAction(async (projectName, stackName, release, options) => {
    const { stackReleaseAdmissionCommand } = await import('../commands/stack.js');
    await stackReleaseAdmissionCommand(projectName, stackName, release, true, options);
  });

stack
  .command('start <project> <stack>')
  .description('Start a stack with reconciled or reviewed existing infrastructure')
  // A remote deployment ships the working tree, so it refuses one that is
  // not its commit. This is how you say you meant it — and it is a FLAG
  // rather than a setting because the path that caused the damage, a
  // master restart resuming its stacks, cannot pass one.
  .option('--allow-dirty', 'Deploy a working tree that differs from HEAD')
  // A release instead of the working tree: built by `omnitron release build`
  // from two commits in clean clones, every gate run. A stack whose config
  // says `release: { mode: 'required' }` takes nothing else.
  .option('--release <id>', 'Start from a verified release; local stacks retain this choice across restarts')
  .option('--working-tree', 'Return a stopped local stack to its registered working tree')
  .option('--infrastructure <mode>', 'preserve: verify existing resources and forbid provisioning/setup/migrations; reconcile: explicitly authorize normal infrastructure deployment')
  .option('--dry-run', 'Review launch admission and existing native infrastructure without startup effects')
  .option('--prepared <digest>', 'Inspect the candidate source and recipient with --release and --dry-run')
  .option('--recovery-release <id>', 'Return release for the dry run or exact deployment review')
  .option('--recovery-run <uuid>', 'Native qualification run for the recovery release')
  .option('--recovery-probe <commit>', 'Full Git commit of the qualified application recovery probe')
  .option('--deployment-review <digest>', 'Replace a release on the selected recipient using the complete deployment review')
  .option('--add-application <name>', 'Confirm the named addition in the preserved deployment review')
  .option('--return-expansion <digest>', 'Confirm return from this expansion under a separate deployment review')
  .option('--wait-healthy <seconds>', 'Wait 1–3600 seconds after --deployment-review or a local --working-tree --infrastructure preserve --review DIGEST following --keep-infrastructure')
  .option('--review <digest>', 'Start in preserve mode only if launch and infrastructure still match this review')
  // For an operator who doubts a node's record of what an app runs: every
  // artifact is shipped and every app restarted, whatever the record says.
  .option('--reinstall', "Ship and restart every app, whatever the node's record says it runs")
  .structuredAction(async (projectName, stackName, options) => {
    const { stackStartCommand } = await import('../commands/stack.js');
    await stackStartCommand(projectName, stackName, {
      allowDirty: options.allowDirty === true,
      ...(typeof options.release === 'string' ? { release: options.release } : {}),
      ...(options.workingTree === true ? { workingTree: true } : {}),
      ...(typeof options.prepared === 'string' ? { prepared: options.prepared } : {}),
      ...(typeof options.recoveryRelease === 'string' && { recoveryRelease: options.recoveryRelease }),
      ...(typeof options.recoveryProbe === 'string' && { recoveryProbe: options.recoveryProbe }),
      ...(typeof options.recoveryRun === 'string' && { recoveryRun: options.recoveryRun }),
      ...(typeof options.deploymentReview === 'string' ? { deploymentReview: options.deploymentReview } : {}),
      ...(typeof options.addApplication === 'string' && { addApplication: options.addApplication }),
      ...(typeof options.returnExpansion === 'string' && { returnExpansion: options.returnExpansion }),
      ...(typeof options.waitHealthy === 'string' ? { waitHealthy: options.waitHealthy } : {}),
      ...(typeof options.infrastructure === 'string' ? { infrastructure: options.infrastructure as 'preserve' | 'reconcile' } : {}),
      ...(options.dryRun === true ? { dryRun: true } : {}),
      ...(typeof options.review === 'string' ? { review: options.review } : {}),
      ...(options.reinstall === true ? { reinstall: true } : {}),
    });
  });

stack
  .command('resume <project> <stack>')
  .description('Resume installed applications after a recipient-confirmed HA stack stop')
  .structuredAction(async (projectName, stackName) => {
    const { stackResumeCommand } = await import('../commands/stack.js');
    await stackResumeCommand(projectName, stackName);
  });

stack
  .command('stop <project> <stack>')
  .description('Stop a stack and verify each target')
  .option('--keep-infrastructure', 'Stop applications and disable automatic resume while preserving infrastructure')
  .option('--for-runtime <artifact>', 'Verify cold infrastructure retention and hold backups for this runtime SHA-256 (local admin)')
  .option('--backup-window-minutes <minutes>', 'Maximum foreground hold for --for-runtime, 1 to 60 minutes (default 15)')
  .option('--dry-run', 'Inspect applications, containers and unresolved targets without creating a stop operation')
  .option('--review <digest>', 'Stop only if the inventory matches the inspected digest')
  .structuredAction(async (projectName, stackName, options) => {
    const { stackStopCommand } = await import('../commands/stack.js');
    await stackStopCommand(projectName, stackName, options);
  });

stack
  .command('account <project> <stack>')
  .description(
    "Accounts on a remote stack's stand: make one (its password goes to this daemon's vault), show one, or take one away",
  )
  .option('--username <name>', "Make an account with this name")
  .option('--role <role>', "Its platform role — which exist, and the default, are the project's tool's to say")
  .option('--display-name <text>', 'Its display name (default: the username)')
  .option('--show <name>', 'What the stand holds under this name — id, role, when made, last active; never a secret')
  .option('--census', 'Count the accounts — by role, status and MFA form, and whether the seeded admin opens with its published password')
  .option(
    '--leftovers [mode]',
    'What the probes left on the stand, by the project\'s tool: `census` (the default) — names and what holds each back; `rehearse` — the removal, measured and rolled back; `apply` — the removal, committed only where nothing of somebody who stays would go',
  )
  .option('--also <usernames>', 'With --leftovers: accounts no template matches, named after reading the census (comma-separated)')
  .option('--remove <name>', 'Take the account with this name away — with --id, and its password from the vault')
  .option('--id <uuid>', 'The id of the account --remove takes away (as --show prints it)')
  .option('--vault-key <key>', 'Where the password is kept (default: <project>.<stack>.account.<username>.password)')
  .structuredAction(
    async (
      projectName: string,
      stackName: string,
      options: {
        username?: string;
        show?: string;
        remove?: string;
        census?: boolean;
        leftovers?: boolean | string;
        also?: string;
        id?: string;
        role?: string;
        displayName?: string;
        vaultKey?: string;
      },
    ) => {
      const { stackAccountCommand } = await import('../commands/stack.js');
      await stackAccountCommand(projectName, stackName, options);
    },
  );

stack
  .command('maintenance <project> <stack> [action]')
  .description(
    "The stack's maintenance lock at its gateway: `status` (the default), `on` — hold the platform for --minutes and let go by itself — or `off`",
  )
  .option('--minutes <n>', 'With `on`: how long to hold, 1–60 (default 15)')
  .option('--user-hold <hex>', 'Reviewed user pair selector for review, hold, verify or release')
  .structuredAction(async (projectName: string, stackName: string, action: string | undefined, options: { minutes?: string; userHold?: string }) => {
    const { stackMaintenanceCommand } = await import('../commands/stack.js');
    await stackMaintenanceCommand(projectName, stackName, action, options);
  });

stack
  .command('runtime <project> <stack>')
  .description('Show stack runtime status as JSON')
  .structuredAction(async (projectName, stackName) => {
    const { stackRuntimeCommand } = await import('../commands/stack.js');
    await stackRuntimeCommand(projectName, stackName);
  });

// ============================================================================
// App Management
// ============================================================================

const watch = program.command('watch').description('Control source refresh for one registered application');
watch.command('status <app>').description('Inspect its current watch and last owner receipt').structuredAction(async (name: string) => {
  await (await import('../commands/watch.js')).watchCommand('status', name);
});
watch.command('suspend <app>').description('Suspend its current watch while keeping the application online').structuredAction(async (name: string) => {
  await (await import('../commands/watch.js')).watchCommand('suspend', name);
});
watch.command('resume <app> <receipt>').description('Restore the same source registration for future changes').structuredAction(async (name: string, id: string) => {
  await (await import('../commands/watch.js')).watchCommand('resume', name, id);
});

program
  .command('start [app]')
  .description('Start a named app via RPC, or start all apps (can start the daemon)')
  .action(async (app) => {
    const { startCommand } = await import('../commands/start.js');
    await startCommand(app);
  });

program
  .command('stop [app]')
  .description('Stop app(s) gracefully')
  .option('-f, --force', 'Force kill')
  .action(async (app, opts) => {
    const { stopCommand } = await import('../commands/stop.js');
    await stopCommand(app, opts);
  });

program
  .command('restart [app]')
  .description('Restart app(s)')
  .action(async (app) => {
    const { restartCommand } = await import('../commands/restart.js');
    await restartCommand(app);
  });

program
  .command('reload [app]')
  .description('Reload supervised children in order, stopping on failed health. Classic apps and all use restart.')
  .action(async (app) => {
    const { reloadCommand } = await import('../commands/reload.js');
    await reloadCommand(app);
  });

// ============================================================================
// Information
// ============================================================================

program
  .command('list')
  .aliases(['ls'])
  .description('List all managed processes')
  .structuredAction(async () => {
    const { listCommand } = await import('../commands/list.js');
    await listCommand();
  });

program
  .command('status')
  .description('Show the requesting CLI and running local Omnitron roles, Git commits, resources and applications')
  .structuredAction(async () => {
    const { statusCommand } = await import('../commands/status.js');
    await statusCommand();
  });

// ============================================================================
// Monitoring
// ============================================================================

program
  .command('system')
  .description('Read the connected host or a registered node, including collection time and missing measurements')
  .option('--node <id>', 'Read this registered node over the mesh')
  .structuredAction(async (opts) => {
    const { systemCommand } = await import('../commands/system.js');
    await systemCommand(opts);
  });

program
  .command('logs [app]')
  .description('View logs (omit app for daemon log, specify app name for app log)')
  .option('-f, --follow', 'Follow log output')
  .option('-n, --lines <N>', 'Number of lines', '50')
  .option('-l, --level <level>', 'Minimum severity (trace|debug|info|warn|error|fatal), or an exact level such as unknown')
  .option('-g, --grep <pattern>', 'Filter by message pattern (regex)')
  .option('--node <node>', 'Read replicated logs from one registered node (name or ID)')
  .option('--file', 'Read from log files instead of daemon (auto when daemon offline)')
  .option('--status', 'Show local capture, durable queue and database commit status')
  .structuredAction(async (app, opts) => {
    const { logsCommand } = await import('../commands/logs.js');
    await logsCommand(app, {
      status: opts.status,
      lines: parseInt(opts.lines, 10),
      follow: opts.follow,
      file: opts.file,
      level: opts.level,
      grep: opts.grep,
      node: opts.node,
    });
  });

program
  .command('monit')
  .description('Live TUI dashboard')
  .action(async () => {
    const { monitCommand } = await import('../commands/monit.js');
    await monitCommand();
  });

program.command('storage').description('Manage instance-local storage policy')
  .command('roots')
  .description('Review or save the local directories used for optional storage reservations')
  .option('--vm <path>', 'Canonical directory on the VM image volume')
  .option('--backing <path>', 'Canonical directory on the physical backing volume')
  .option('--scratch <path>', 'Canonical directory on the temporary work volume')
  .option('--native', 'Use native Linux storage without a VM')
  .option('--check', 'Preview local filesystem identities without writing')
  .option('--review <digest>', 'Save the exact preview with the same paths and instance policy')
  .structuredAction(async options => {
    const { storageRootsCommand } = await import('../config/storage-roots.js');
    const { emitInfo, emitJson } = await import('../commands/output.js');
    const result = await storageRootsCommand(options);
    if (!emitJson(result)) emitInfo(JSON.stringify(result, null, 2));
  });

program
  .command('doctor')
  .description('Diagnose why the platform is unhealthy — findings, evidence, and what to do')
  .option('--volumes-only', 'Read only local PostgreSQL and MinIO filesystem capacity')
  .option('--storage-job <file>', 'Check volume coverage against a reviewed local StorageJobPolicy JSON file without reserving space')
  .option('--compare-volumes <file>', 'Compare capacity and occupied bytes against an earlier --json doctor --volumes-only report')
  .structuredAction(async (opts) => {
    const { doctorCommand } = await import('../commands/doctor.js');
    await doctorCommand(opts);
  });

program
  .command('health [app]')
  .description('Health check report')
  .structuredAction(async (app) => {
    const { healthCommand } = await import('../commands/health.js');
    await healthCommand(app);
  });

program
  .command('metrics [app]')
  .description('Show CPU/memory/latency metrics')
  .option('--local-postgres-waits', 'Inspect aggregate waits, counters and storage sizes using the local control-plane PostgreSQL profile')
  .structuredAction(async (app, opts) => {
    const { metricsCommand } = await import('../commands/metrics.js');
    await metricsCommand(app, opts);
  });

registerTelemetryReset(program);

// ============================================================================
// Scaling
// ============================================================================

program
  .command('scale <app> <count>')
  .description('Resize one declared process pool until restart (automatic policy remains active)')
  .requiredOption('--process <name>', 'Exact declared pool process name')
  .structuredAction(async (app, count, options) => {
    const { scaleCommand } = await import('../commands/scale.js');
    await scaleCommand(app, count, options.process);
  });

// ============================================================================
// Diagnostics
// ============================================================================

program
  .command('inspect <app>')
  .description('Deep diagnostics for an app')
  .option('--graph', 'Render the live DI dependency graph instead of memory/services info')
  .option('--format <format>', 'Graph format: mermaid (default), dot, or json', 'mermaid')
  .option('--focus <token>', 'Restrict the graph to a token + its closure (use with --graph)')
  .option(
    '--direction <dir>',
    'Closure direction when --focus is set: ancestors, descendants, or both (default)',
    'both',
  )
  .structuredAction(async (app, opts) => {
    if (opts.graph) {
      const { inspectGraphCommand } = await import('../commands/inspect-graph.js');
      await inspectGraphCommand(app, {
        format: opts.format,
        focus: opts.focus,
        direction: opts.direction,
      });
      return;
    }
    const { inspectCommand } = await import('../commands/inspect.js');
    await inspectCommand(app);
  });

program
  .command('exec <app> <service> <method> [args...]')
  .description('Invoke an RPC method on a managed app')
  .action(async (app, serviceName, method, args) => {
    const { execCommand } = await import('../commands/exec.js');
    await execCommand(app, serviceName, method, args);
  });

program
  .command('env <app>')
  .description('Show resolved environment variables, secrets replaced')
  .option('--reveal', 'Show secrets in clear (admin only; recorded in the audit trail)')
  .structuredAction(async (app, options: { reveal?: boolean }) => {
    const { envCommand } = await import('../commands/env.js');
    await envCommand(app, options);
  });

// ============================================================================
// Infrastructure
// ============================================================================

const remote = program.command('remote').description('Manage remote daemon servers');

remote
  .command('add <alias> <host>')
  .description('Register a remote daemon server')
  .option('-p, --port <port>', 'Daemon port', '9700')
  .option('-t, --tags <tags>', 'Comma-separated tags')
  .action(async (alias, host, opts) => {
    const { remoteAddCommand } = await import('../commands/remote.js');
    await remoteAddCommand(alias, host, opts);
  });

remote
  .command('remove <alias>')
  .description('Remove a remote server')
  .action(async (alias) => {
    const { remoteRemoveCommand } = await import('../commands/remote.js');
    await remoteRemoveCommand(alias);
  });

remote
  .command('list')
  .description('List registered remote servers')
  .action(async () => {
    const { remoteListCommand } = await import('../commands/remote.js');
    await remoteListCommand();
  });

remote
  .command('restart <alias> <app>')
  .description('Restart an app on a registered remote daemon')
  .action(async (alias, app) => {
    const { remoteRestartCommand } = await import('../commands/remote.js');
    await remoteRestartCommand(alias, app);
  });

remote
  .command('status <alias>')
  .description('Show the requesting CLI, running roles, Git commits, resources and applications by alias or registered node UUID')
  .option('--health', 'Include current daemon and application health for this machine')
  .structuredAction(async (alias, options: { health?: boolean }) => {
    const { remoteStatusCommand } = await import('../commands/remote.js');
    await remoteStatusCommand(alias, options);
  });

// ============================================================================
// Fleet
// ============================================================================

const fleet = program.command('fleet').description('Fleet-wide operations across remote servers');

fleet.command('list')
  .description('List Fleet membership IDs, endpoints, heartbeats and placement holds')
  .structuredAction(async () => {
    const { fleetMembershipCommand } = await import('../commands/fleet-membership.js');
    await fleetMembershipCommand({ kind: 'list' });
  });
fleet.command('drain <member-id>')
  .description('Review a hold on new placements for an exact Fleet endpoint. Running processes stay up.')
  .option('--apply', 'Set the placement hold')
  .structuredAction(async (nodeId: string, options: { apply?: boolean }) => {
    const { fleetMembershipCommand } = await import('../commands/fleet-membership.js');
    await fleetMembershipCommand({ kind: 'drain', nodeId, apply: options.apply === true });
  });
fleet.command('resume <member-id>')
  .description('Review re-admission of a draining Fleet member with a fresh heartbeat')
  .option('--revision <revision>', 'Exact drain revision from fleet list or the review')
  .option('--apply', 'Remove only the reviewed placement hold')
  .structuredAction(async (nodeId: string, options: { revision?: string; apply?: boolean }) => {
    const { fleetMembershipCommand } = await import('../commands/fleet-membership.js');
    await fleetMembershipCommand({ kind: 'resume', nodeId, revision: options.revision, apply: options.apply === true });
  });
fleet.command('release-offline <member-id>')
  .description('Review clearing a hold for an offline member being decommissioned. Requires an administrator.')
  .option('--revision <revision>', 'Exact drain revision from fleet list or the review')
  .option('--apply', 'Release the placement hold and keep the member offline')
  .structuredAction(async (nodeId: string, options: { revision?: string; apply?: boolean }) => {
    const { fleetMembershipCommand } = await import('../commands/fleet-membership.js');
    await fleetMembershipCommand({ kind: 'release-offline', nodeId, revision: options.revision, apply: options.apply === true });
  });

fleet.command('publish-assets [node-id]')
  .description('Retain immutable public assets on one Fleet node or on this managed Linux host')
  .option('--local', 'Run on the enrolled Linux host as its administrator, without a Fleet node ID')
  .requiredOption('--request <file>', 'Local JSON file with owner, release pins and complete assets inventories')
  .structuredAction(async (nodeId: string | undefined, options: { request: string; local?: boolean }) => {
    const { fleetPublishAssetsCommand } = await import('../commands/fleet-static-assets.js');
    await fleetPublishAssetsCommand(nodeId, options.request, options.local);
  });

fleet.command('verify-assets')
  .description('Read the complete local asset pool and compare it with the reviewed publication')
  .requiredOption('--local', 'Verify on the same managed Linux host as the original local publication')
  .requiredOption('--request <file>', 'Original complete asset publication request')
  .requiredOption('--request-sha256 <sha256>', 'Reviewed SHA-256 of the exact request bytes')
  .requiredOption('--receipt <file>', 'Saved JSON output of the successful local publication')
  .requiredOption('--receipt-sha256 <sha256>', 'Reviewed SHA-256 of the exact receipt bytes')
  .structuredAction(async (options: import('../commands/fleet-verify-assets.js').VerifyAssetOptions) => {
    const { fleetVerifyAssetsCommand } = await import('../commands/fleet-verify-assets.js');
    await fleetVerifyAssetsCommand(options);
  });

const rollout = fleet.command('rollout').description('Distribute and activate managed backends across registered servers');
rollout.command('recover-stage-fence <node> <action>')
  .description('Prepare an observed legacy passive stage on the recipient or finish it after a proven reboot')
  .requiredOption('--inspector <sha256>', 'Qualified administrative Linux runtime')
  .requiredOption('--record <uuid>', 'Pre-reboot observation recorded by the same administrator')
  .structuredAction(async (node: string, action: string, options: { inspector: string; record: string }) => {
    if (action !== 'prepare' && action !== 'finish') throw Error('Use prepare or finish');
    const { fleetRolloutCommand } = await import('../commands/fleet-rollout.js');
    await fleetRolloutCommand({ kind: 'recover-stage-fence', node, action, inspector: options.inspector, recordId: options.record });
  });
rollout.command('import-receiver-catalog <directory>').allowExcessArguments(false)
  .description('Admit the original qualified native archive locally without repacking or selecting it')
  .requiredOption('--operator-review <sha256>', 'Reviewed digest of the receiver build from Xec host-operator')
  .requiredOption('--qualification <file>', 'Independent receiver-proof.json for this receiver')
  .requiredOption('--qualification-sha256 <sha256>', 'Digest of the original receiver proof')
  .structuredAction(async (directory: string, options) => {
    const { importFleetReceiverCatalog } = await import('../commands/fleet-receiver.js');
    await importFleetReceiverCatalog(directory, options.operatorReview, options.qualification, options.qualificationSha256);
  });
rollout.command('import-receiver <binding>').allowExcessArguments(false)
  .description('Import the qualified administrative receiver locally without contacting any node')
  .requiredOption('--inventory-directory <path>', 'Verified receiver inventory from Xec host-receiver')
  .requiredOption('--qualification <file>', 'Independent receiver qualification receipt')
  .requiredOption('--operator-directory <path>', 'Private directory from Xec host-operator')
  .structuredAction(async (binding: string, options) => {
    const { importFleetReceiver } = await import('../commands/fleet-receiver.js');
    await importFleetReceiver(binding, options);
  });

rollout.command('receiver-completion <operation> <inboxId>').allowExcessArguments(false)
  .description('Review, complete once, or inspect an unresolved passive extension without repeating install')
  .requiredOption('--manifest <sha256>', 'Original receiver manifest')
  .requiredOption('--review <sha256>', 'Original installation review')
  .requiredOption('--inspector <uuid>', 'Independently installed receiver inbox')
  .requiredOption('--inspector-manifest <sha256>', 'Independent receiver manifest')
  .requiredOption('--inspector-review <sha256>', 'Independent receiver installation review')
  .option('--completion <sha256>', 'Separate review digest required for complete and inspect')
  .structuredAction(async (operation: string, inboxId: string, options) => {
    const { fleetReceiverCompletion } = await import('../commands/fleet-receiver.js');
    await fleetReceiverCompletion({ operation, inboxId, ...options });
  });

rollout.command('initial-receiver <operation> <nodeId>').allowExcessArguments(false)
  .description('Review, install or inspect a passive receiver for an initial Console installation')
  .requiredOption('--request-id <uuid>', 'Original platform update request')
  .requiredOption('--previous-commit <sha>', 'First installed revision')
  .requiredOption('--previous-artifact <digest>', 'First installed Linux runtime')
  .requiredOption('--target-commit <sha>', 'Approved new revision')
  .requiredOption('--receiver-artifact <digest>', 'Approved new Linux runtime')
  .requiredOption('--endpoint <digest>', 'Registered administrative endpoint digest')
  .requiredOption('--fingerprint <sha256>', 'Approved SSH host key fingerprint')
  .structuredAction(async (operation: string, nodeId: string, options) => {
    const { fleetInitialReceiver } = await import('../commands/fleet-receiver.js');
    await fleetInitialReceiver({ operation, nodeId, ...options });
  });

rollout.command('receiver <operation> <inboxId>').allowExcessArguments(false)
  .description('Review, install or inspect the administrative receiver without selecting a runtime')
  .requiredOption('--manifest <sha256>', 'Digest returned by the local receiver import')
  .option('--review <sha256>', 'Digest returned by review, required for install and inspect')
  .structuredAction(async (operation: string, inboxId: string, options) => {
    const { fleetReceiver } = await import('../commands/fleet-receiver.js');
    await fleetReceiver(operation, inboxId, options);
  });

rollout.command('delivery-import <binding>').allowExcessArguments(false)
  .description('Import a private passive delivery locally by a fresh inbox ID without contacting a node')
  .requiredOption('--operator-directory <path>', 'Private directory from Xec host-operator')
  .option('--plan-descriptor <path>', 'Xec plan descriptor for a separate plan delivery')
  .option('--host-plan <path>', 'Exact rechecked schema 4 host plan')
  .structuredAction(async (binding: string, options) => {
    const { importFleetDelivery } = await import('../commands/fleet-delivery.js');
    await importFleetDelivery(binding, options);
  });

rollout.command('delivery <operation> <inboxId>').allowExcessArguments(false)
  .description('Review, passively deliver operator or plan, check inbox-status or inspect the original receipt')
  .requiredOption('--manifest <sha256>', 'Digest returned by the local delivery import')
  .option('--review <sha256>', 'Separate reviewed recipient digest, required after review')
  .structuredAction(async (operation: string, inboxId: string, options) => {
    const { fleetDelivery } = await import('../commands/fleet-delivery.js');
    await fleetDelivery(operation, inboxId, options);
  });

rollout.command('user-pair-prepare <file>').allowExcessArguments(false)
  .description('Observe a registered user manager and return a plan for separate approval')
  .requiredOption('--review <digest>', 'Reviewed proposal digest')
  .structuredAction(async (file: string, options) => {
    const { fleetUserPairPrepare } = await import('../commands/fleet-user-pair.js');
    await fleetUserPairPrepare(file, options.review);
  });

rollout.command('user-enrollment <file>').allowExcessArguments(false)
  .description('Check a registered user service account and selected runtime without changing them')
  .structuredAction(async (file: string) => {
    const { fleetUserEnrollment } = await import('../commands/fleet-user-pair.js');
    await fleetUserEnrollment(file);
  });

rollout.command('user-operator <file>').allowExcessArguments(false)
  .description('Review, place or inspect the passive operator for an enrolled user manager')
  .option('--review <digest>', 'Place the exact reviewed operator without activation')
  .option('--inspect', 'Inspect a previous placement without another transfer')
  .structuredAction(async (file: string, options) => {
    const { fleetUserOperator } = await import('../commands/fleet-user-pair.js');
    await fleetUserOperator(file, { review: options.review, inspect: options.inspect === true });
  });

rollout.command('user-pair-import <file>').allowExcessArguments(false)
  .description('Deliver a reviewed user manager plan to its registered recipient without applying it')
  .requiredOption('--review <digest>', 'Digest of the qualified user manager input')
  .option('--inspect', 'Confirm the original import without transferring it again')
  .structuredAction(async (file: string, options) => {
    const { fleetUserPairImport } = await import('../commands/fleet-user-pair.js');
    await fleetUserPairImport(file, { review: options.review, inspect: options.inspect === true });
  });

rollout.command('user-pair <operation>').allowExcessArguments(false)
  .description('Execute once or observe the exact approved user manager command')
  .requiredOption('--command-id <digest>', 'Command confirmed by user-pair-import')
  .structuredAction(async (operation: string, options) => {
    const { fleetUserPair } = await import('../commands/fleet-user-pair.js');
    await fleetUserPair(operation, options.commandId);
  });

rollout.command('system-preview <inboxId>').allowExcessArguments(false)
  .description('Observe a direct system transition without stopping any workloads')
  .requiredOption('--manifest <digest>', 'The installed operator delivery manifest')
  .requiredOption('--review <digest>', 'Original recipient review')
  .option('--project <name>', 'Registered project (requires --stack)')
  .option('--stack <name>', 'Registered stack (requires --project)')
  .option('--empty', 'Verify a dedicated system with no projects or stacks')
  .structuredAction(async (inboxId: string, options) => {
    const { fleetSystemPreview } = await import('../commands/fleet-delivery.js');
    await fleetSystemPreview(inboxId, options);
  });

rollout.command('system-seal <operation> <inboxId>').allowExcessArguments(false)
  .description('Review, seal or observe a refused direct preparation without starting a replacement')
  .requiredOption('--manifest <sha256>', 'Original plan manifest')
  .requiredOption('--recipient-review <sha256>', 'Original plan recipient')
  .requiredOption('--revision <number>', 'Original native selection revision')
  .requiredOption('--host-review <sha256>', 'Original host review')
  .requiredOption('--operator-inbox <uuid>', 'Independent verified operator inbox')
  .requiredOption('--operator-manifest <sha256>', 'Independent operator manifest')
  .requiredOption('--operator-recipient <sha256>', 'Independent operator recipient')
  .option('--seal-review <sha256>', 'Exact approval required for seal and observe')
  .structuredAction(async (operation: string, inboxId: string, options) => {
    const { fleetSystemSeal } = await import('../commands/fleet-system-transition.js');
    await fleetSystemSeal(operation, inboxId, options);
  });

rollout.command('system-revalidate <operation> <inboxId>').allowExcessArguments(false)
  .description('Review, apply once or observe a preserved stack revalidation for a sealed preparation')
  .requiredOption('--manifest <sha256>', 'Original plan manifest')
  .requiredOption('--recipient-review <sha256>', 'Original plan recipient')
  .requiredOption('--revision <number>', 'Original native selection revision')
  .requiredOption('--host-review <sha256>', 'Original host review')
  .requiredOption('--operator-inbox <uuid>', 'Independent verified operator inbox')
  .requiredOption('--operator-manifest <sha256>', 'Independent operator manifest')
  .requiredOption('--operator-recipient <sha256>', 'Independent operator recipient')
  .requiredOption('--seal-review <sha256>', 'Confirmed original seal')
  .requiredOption('--renewal-inbox <uuid>', 'Independent revalidation operator inbox')
  .requiredOption('--renewal-manifest <sha256>', 'Revalidation operator manifest')
  .requiredOption('--renewal-recipient <sha256>', 'Revalidation operator recipient')
  .option('--revalidation-review <sha256>', 'Exact approval required for apply and observe')
  .structuredAction(async (operation: string, inboxId: string, options) => {
    const { fleetSystemRevalidation } = await import('../commands/fleet-system-transition.js');
    await fleetSystemRevalidation(operation, inboxId, options);
  });

rollout.command('system-transition <operation> <inboxId>').allowExcessArguments(false)
  .description('Prepare, observe-prepare, apply, observe, recover, read status or observe-external for a delivered Linux transition')
  .requiredOption('--manifest <sha256>', 'Digest returned by the local plan delivery import')
  .requiredOption('--recipient-review <sha256>', 'Original administrative recipient digest from delivery review')
  .requiredOption('--revision <number>', 'Reviewed native selection revision')
  .option('--review <sha256>', 'Exact transition digest for apply, observe, observe-external and recover')
  .structuredAction(async (operation: string, inboxId: string, options) => {
    const { fleetSystemTransition } = await import('../commands/fleet-system-transition.js');
    await fleetSystemTransition(operation, inboxId, options);
  });

rollout.command('delivery-recipient <node>').allowExcessArguments(false)
  .description('Read the pinned administrative registration without connecting to the recipient')
  .structuredAction(async (node: string) => {
    const { fleetRolloutCommand } = await import('../commands/fleet-rollout.js');
    await fleetRolloutCommand({ kind: 'delivery-recipient', node });
  });

rollout.command('inspect-stage-fence <node>')
  .description('Read the protected lease and legacy command identity of an interrupted passive staging attempt on a registered Linux node')
  .requiredOption('--inspector <sha256>', 'Qualified Linux runtime already installed in the private host administrator store')
  .option('--record <uuid>', 'Keep the first observation under this ID in the controller journal, or retrieve that receipt')
  .structuredAction(async (node: string, options: { inspector: string; record?: string }) => {
    const { fleetRolloutCommand } = await import('../commands/fleet-rollout.js');
    await fleetRolloutCommand({ kind: 'inspect-stage-fence', node, inspector: options.inspector,
      ...(options.record !== undefined && { recordId: options.record }) });
  });
rollout.command('import <runtimes...>')
  .description('Admit qualified sealed builds into the local controller catalog for distribution')
  .structuredAction(async (runtimes: string[]) => {
    const { importFleetBuilds } = await import('../commands/fleet-rollout.js');
    await importFleetBuilds(runtimes);
  });
rollout.command('builds')
  .description('List the builds available for distribution by the controller')
  .structuredAction(async () => {
    const { listFleetBuilds } = await import('../commands/fleet-rollout.js');
    await listFleetBuilds();
  });
rollout.command('plan <commit> [nodes...]')
  .description('Review sealed backend updates in the requested node order; omit nodes to select all registered remotes')
  .option('--apply', 'Start the plan if all selected servers are eligible')
  .option('--stage', 'Distribute matching builds from the controller catalog before qualification')
  .option('--wait', 'Wait for qualification, and for activation if requested')
  .option('--request-id <uuid>', 'Reuse a plan ID when retrying the same request')
  .structuredAction(async (commit: string, nodes: string[], options: { apply?: boolean; wait?: boolean; stage?: boolean; requestId?: string }) => {
    const { fleetRolloutCommand } = await import('../commands/fleet-rollout.js');
    await fleetRolloutCommand({ kind: 'plan', commit, nodes, apply: options.apply === true, wait: options.wait === true,
      stage: options.stage === true, ...(options.requestId && { requestId: options.requestId }) });
  });
rollout.command('apply <id>')
  .description('Start the reviewed rollout and return its durable operation ID')
  .option('--wait', 'Follow the operation through completion')
  .structuredAction(async (id: string, options: { wait?: boolean }) => {
    const { fleetRolloutCommand } = await import('../commands/fleet-rollout.js');
    await fleetRolloutCommand({ kind: 'apply', id, wait: options.wait === true });
  });
rollout.command('reconcile <id>')
  .description('Observe an uncertain backend rollout without replaying activation or rolling it back')
  .option('--superseded-by <commit>', 'Verify a later installation of all three roles and close the old batch as unconfirmed')
  .structuredAction(async (id: string, options: { supersededBy?: string }) => {
    const { fleetRolloutCommand } = await import('../commands/fleet-rollout.js');
    await fleetRolloutCommand({ kind: 'reconcile', id, ...(options.supersededBy !== undefined && { supersededBy: options.supersededBy }) });
  });
rollout.command('status [id]')
  .description('Show a rollout or the most recent plan')
  .option('--wait', 'Follow the same operation until it finishes')
  .structuredAction(async (id: string | undefined, options: { wait?: boolean }) => {
    const { fleetRolloutCommand } = await import('../commands/fleet-rollout.js');
    await fleetRolloutCommand({ kind: 'status', id, wait: options.wait === true });
  });

fleet
  .command('status')
  .description('Aggregated fleet status')
  .action(async () => {
    const { fleetStatusCommand } = await import('../commands/fleet.js');
    await fleetStatusCommand();
  });

fleet
  .command('health')
  .description('Fleet-wide health report')
  .action(async () => {
    const { fleetHealthCommand } = await import('../commands/fleet.js');
    await fleetHealthCommand();
  });

fleet
  .command('metrics')
  .description('Fleet-wide metrics')
  .action(async () => {
    const { fleetMetricsCommand } = await import('../commands/fleet.js');
    await fleetMetricsCommand();
  });

// The installed CLI owns the filesystem boundary. Only typed inputs cross the host lease.
async function fleetPreparation(run: () => Promise<unknown>) {
  const { emitJson, emitError, isJsonMode } = await import('../commands/output.js');
  try {
    if (!isJsonMode()) throw Error('Fleet preparation requires --json');
    emitJson(await run());
  } catch (error) {
    emitError(error);
    process.exitCode = 1;
  }
}

fleet.command('verify-published <payload>', { hidden: true }).allowExcessArguments(false)
  .structuredAction(async (payload: string) => fleetPreparation(async () =>
    (await import('../release/published-installations.js')).verifyPublishedInstallations(payload)));

const staticInput = (name: string) => fleet.command(name + ' <archive>', { hidden: true }).allowExcessArguments(false)
  .requiredOption('--uid <uid>', 'Enrolled service user ID')
  .requiredOption('--gid <gid>', 'Enrolled service group ID');
type StaticAccount = { uid: string; gid: string };
staticInput('probe-static').requiredOption('--tree <sha256>', 'Admitted portable tree digest')
  .structuredAction(async (archive: string, opts: StaticAccount & { tree: string }) => fleetPreparation(async () =>
    (await import('../infrastructure/gateway-upload.js')).probeGatewayUpload(archive, opts)));

staticInput('receive-static').requiredOption('--tree <sha256>', 'Admitted portable tree digest')
  .requiredOption('--upload <uuid>', 'Private upload ID')
  .requiredOption('--bytes <length>', 'Exact archive size on stdin')
  .structuredAction(async (archive: string, opts: StaticAccount & { tree: string; upload: string; bytes: string }) =>
    fleetPreparation(async () => (await import('../infrastructure/gateway-upload.js')).receiveGatewayUpload(archive, opts)));

staticInput('review-static').requiredOption('--link <name>', 'Direct selector')
  .requiredOption('--bytes <length>', 'Exact archive size')
  .option('--started <timestamp>', 'Start of a protocol 1 attempt')
  .option('--finished <timestamp>', 'Terminal refusal of the same attempt')
  .structuredAction(async (archive: string, opts: StaticAccount & { link: string; bytes: string; started?: string; finished?: string }) =>
    fleetPreparation(async () => {
      const { inspectGatewayRefusal } = await import('../infrastructure/gateway-static-selector.js');
      const { GATEWAY_STATIC_ROOT } = await import('../services/static-carry-forward.js');
      if (opts.uid !== String(process.getuid?.()) || opts.gid !== String(process.getgid?.()) ||
          !/^[1-9][0-9]*$/.test(opts.bytes) || (opts.started === undefined) !== (opts.finished === undefined))
        throw Error('Invalid gateway inspection request');
      const legacy = opts.started === undefined ? undefined : { startedAt: opts.started, finishedAt: opts.finished! };
      return { proof: await inspectGatewayRefusal(GATEWAY_STATIC_ROOT, opts.link, archive, Number(opts.bytes), legacy) };
    }));

fleet
  .command('select-static <link> [build]', { hidden: true })
  .option('--check', 'Inspect direct gateway publication without changing the selector')
  .option('--target-build <id>', 'Build to select after verifying both trees')
  .option('--source-tree <sha256>', 'Reviewed static tree of the current build')
  .option('--target-tree <sha256>', 'Reviewed static tree of the target build')
  .option('--previous <id>', 'Select only from this reviewed current build')
  .option('--source-generation <sha256>', 'Require the reviewed generation of the source link')
  .structuredAction(async (link: string, build: string | undefined,
    opts: import('../infrastructure/gateway-static-selector.js').DirectGatewayOptions) => {
    const { selectDirectGatewayBuild } = await import('../infrastructure/gateway-static-selector.js');
    const { GATEWAY_STATIC_ROOT } = await import('../services/static-carry-forward.js');
    const { emitJson, emitSuccess, emitError } = await import('../commands/output.js');
    try {
      const result = await selectDirectGatewayBuild(GATEWAY_STATIC_ROOT, link, build, opts);
      if (!emitJson(result)) emitSuccess(opts.check ? 'Direct gateway publication available' :
        'Selected gateway build ' + (build ?? opts.targetBuild));
    } catch (error) {
      emitError((error as Error).message);
      process.exitCode = 1;
    }
  });

// One registered deployment lease, one exact route pair. The service account
// may only attest the witnesses; it cannot select a path or another build.
fleet
  .command('gateway-operation <publication>', { hidden: true })
  .requiredOption('--review <digest>', 'Digest of the approved Fleet gateway operation')
  .structuredAction(async (publication: string, opts: { review: string }) => {
    const { serveGatewayPublication } = await import('../infrastructure/gateway-publisher.js');
    const { emitJson, emitSuccess, emitError } = await import('../commands/output.js');
    try {
      if (publication.length > 96 * 1024 || !/^[A-Za-z0-9_-]+$/.test(publication)) throw Error('Invalid Fleet gateway publication');
      const grant = JSON.parse(Buffer.from(publication, 'base64url').toString('utf8'));
      const result = await serveGatewayPublication(grant, opts.review);
      if (!emitJson(result)) emitSuccess('Confirmed gateway publication ' + result.digest);
    } catch (error) {
      emitError((error as Error).message);
      process.exitCode = 1;
    }
  });

// Only a candidate installed in a verified host operation can retire older bundles.
fleet
  .command('retain-bundles <receipt> <keep> <digest>', { hidden: true })
  .structuredAction(async (id: string, count: string, digest: string) => {
    const { retainInstalledBundles } = await import('../services/bundle-retention.js');
    const { emitJson, emitSuccess, emitError } = await import('../commands/output.js');
    try {
      const result = retainInstalledBundles(process.argv[1]!, id, Number(count), digest);
      if (!emitJson(result)) emitSuccess(`Retired ${result.removed.length} bundles, preserved ${result.changed.length} modified installations`);
    } catch (error) {
      emitError((error as Error).message);
      process.exitCode = 1;
    }
  });

fleet
  .command('recover <node> <receipt>')
  .description('Recover an interrupted host upgrade from its recorded receipt')
  .structuredAction(async (node: string, receipt: string) => {
    const { fleetRecoverCommand } = await import('../commands/fleet-recover.js');
    await fleetRecoverCommand(node, receipt);
  });

fleet
  .command('upgrade [nodes...]')
  .description('Install a source bundle from this workspace; use fleet rollout for sealed managed backend updates')
  .option('--dry-run', 'Print the plan and ship nothing')
  .option('--keep <n>', 'Versions to keep on each node (default: 3)', (v: string) => Number(v))
  .option('--allow-dirty', 'Ship a working tree with uncommitted changes, deliberately')
  .action(async (nodes: string[], options: { dryRun?: boolean; keep?: number; allowDirty?: boolean }) => {
    const { fleetUpgradeCommand } = await import('../commands/fleet.js');
    await fleetUpgradeCommand(nodes ?? [], options);
  });

// ============================================================================
// Release — two commits, clean clones, every gate, the artifacts
// ============================================================================

const release = program
  .command('release')
  .description('Build and inspect project releases with verified framework inputs');

release.command('plan-build <project> <stack>').description('Write a reviewable Pipeline for a build on the selected issuer')
  .option('--capture-for <node-id>', 'Capture portable declarations on the issuer for this declared recipient')
  .option('--tests <mode>', 'Optional application suites: none (default), affected, all. Required checks always run.')
  .option('--test-base <sha>', 'Compare with this full project SHA for affected tests (default: selected release)')
  .requiredOption('--issuer <name>', 'Registered build node or the name of the builder used by --workflow')
  .requiredOption('--project-commit <sha>', 'Full project Git revision')
  .requiredOption('--omni-commit <sha>', 'Full framework Git revision')
  .requiredOption('--output <file>', 'New JSON definition for pipeline save')
  .option('--workflow <file>', 'Existing controller-side Xec build definition')
  .option('--issuer-port <port>', 'Loopback SSH port of the workflow builder')
  .option('--issuer-host <address>', 'Loopback address of the workflow builder (default 127.0.0.1)')
  .option('--issuer-fingerprint <sha256>', 'Independently verified SSH host fingerprint of the workflow builder')
  .structuredAction(async (projectName: string, stackName: string, options: { issuer: string; projectCommit: string; omniCommit: string;
    output: string; workflow?: string; issuerPort?: string; issuerHost?: '127.0.0.1' | '::1'; issuerFingerprint?: string;
    tests?: 'all' | 'affected' | 'none'; testBase?: string; captureFor?: string }) => {
    const { bindBuildIssuer, deploymentBuildDefinition } = await import('../services/deployment-build-pipeline.js');
    const { issuerBuildTests } = await import('../commands/release.js');
    const { checkPipelineDefinition } = await import('../services/pipeline-definition.js');
    const { parseDefinition } = await import('../commands/pipeline.js');
    const { readFile, writeFile } = await import('node:fs/promises');
    const source = { project: projectName, stack: stackName, projectCommit: options.projectCommit, omniCommit: options.omniCommit };
    if (options.workflow && options.captureFor !== undefined) throw Error('Use --capture-for in the custom workflow’s producer build command');
    if (options.workflow && (options.tests !== undefined || options.testBase !== undefined))
      throw Error('A custom workflow controls its own tests. Configure the selection in its build command.');
    if (!options.workflow && (options.issuerPort || options.issuerHost || options.issuerFingerprint))
      throw Error('Issuer endpoint options require --workflow');
    const definition = options.workflow ? bindBuildIssuer(parseDefinition(await readFile(options.workflow, 'utf8')), {
      ...source, issuer: options.issuer, host: options.issuerHost ?? '127.0.0.1', port: Number(options.issuerPort), fingerprint: options.issuerFingerprint ?? '',
    }) : deploymentBuildDefinition({ ...source, nodeId: options.issuer,
      ...await issuerBuildTests(projectName, stackName, options) });
    await checkPipelineDefinition(definition);
    await writeFile(options.output, JSON.stringify(definition, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    const { emitJson } = await import('../commands/output.js');
    if (!emitJson({ name: definition.name, file: options.output })) console.log(options.output);
  });

release
  .command('build <project>')
  .description('Build a clean project revision with its locked framework, run gates and package the artifacts')
  .option('--capture-for <node-id>', 'Capture portable declarations in the qualified checkout before cleanup')
  .option('--preview-tests', 'List the checks for a committed project revision without installing or building')
  .option('--detach', 'Submit to the controller and return a build ID for CLI or Console')
  .option('--publish', 'Build on the controller and publish verified artifacts to its configured release store')
  .option('--journal', 'Stream phases to stderr and return the compact manifest receipt in --json mode')
  .option('--test-scope <digest>', 'Workspace digest supplied by a journaled issuer plan')
  .option('--issuer <node-id>', 'Run the build through a journaled Pipeline on a registered issuer')
  .option('--run-id <uuid>', 'Stable Pipeline request identity for an issuer build')
  .option('--project-commit <sha>', "The project commit to build (default: the project checkout's HEAD)")
  .option('--omni-commit <sha>', 'SDK revision for linked checkouts. Full upstream Git commit required for vendored archives and optional for registry packages')
  .option('--registry-bundle <absolute-dir>', 'Install from a prepared offline registry bundle on this foreground issuer')
  .option('--registry-bundle-sha256 <digest>', 'Expected SHA-256 of the exact bundle.json bytes')
  .option('--framework-repository <repository>', 'Override the committed SDK source repository for this build')
  .option('--framework-ref <ref>', 'Require a full refs/heads/... or refs/tags/... in the selected SDK repository')
  .option('--keep-source', 'Keep the clones after a successful build')
  .option('--tests <mode>', 'Optional application suites: none (default), affected, all. Required checks always run.')
  .option('--test-base <sha>', 'Compare with this full project SHA for affected tests (default: selected release)')
  .option('--skip-gates', 'Record every gate as not-run instead of running them — a look, never a release for a stack')
  .option('--for <stack>', "Also build this stack's static gateway bundle. Application archives target the build host.")
  .structuredAction(
    async (
      projectName: string,
      options: { captureFor?: string; previewTests?: boolean; testScope?: string; detach?: boolean; publish?: boolean; journal?: boolean; issuer?: string; runId?: string; projectCommit?: string; omniCommit?: string; frameworkRepository?: string; frameworkRef?: string; keepSource?: boolean; skipGates?: boolean; for?: string;
        registryBundle?: string; registryBundleSha256?: string;
        tests?: 'all' | 'affected' | 'none'; testBase?: string },
    ) => {
      if (options.issuer && options.runId !== undefined) {
        // Only an omitted ID permits a new request. Validate before resolving the test baseline.
        const { validateRunId } = await import('../services/pipeline-admission.js');
        try {
          validateRunId(options.runId);
        } catch (error) {
          const { emitError } = await import('../commands/output.js');
          emitError(error, { outcome: 'not-started' });
          process.exitCode = 1;
          return;
        }
      }
      const { releaseBuildCommand, issuerBuildTests } = await import('../commands/release.js');
      const { parseFrameworkSource } = await import('../shared/framework-source.js');
      const { detach, frameworkRepository, frameworkRef, issuer, runId, previewTests, ...buildOptions } = options;
      const { selectRegistryBundle } = await import('../release/registry-bundle.js');
      selectRegistryBundle(options, detach);
      if (options.captureFor !== undefined && (previewTests || !options.for || detach || options.publish || options.skipGates))
        throw Error('--capture-for requires a foreground or issuer build with --for and required checks');
      if (options.testScope !== undefined && (issuer || !options.journal)) throw Error('Only the issuer can consume --test-scope with --journal');
      if (previewTests) {
        if (issuer || runId !== undefined || detach || options.publish || options.journal || options.keepSource ||
            options.skipGates || options.omniCommit || frameworkRepository || frameworkRef)
          throw Error('--preview-tests accepts only --for, --project-commit, --tests and --test-base');
        const { previewTestsCommand } = await import('../commands/release.js');
        await previewTestsCommand(projectName, { ...buildOptions, ...(options.for && { forStack: options.for }) });
        return;
      }
      if (issuer) {
        if (!options.for || !options.projectCommit || !options.omniCommit || detach || options.publish || options.journal ||
            frameworkRepository || frameworkRef || options.keepSource || options.skipGates)
          throw Error('--issuer requires --for, --project-commit and --omni-commit, committed configuration and mandatory gates');
        const { deploymentBuildDefinition } = await import('../services/deployment-build-pipeline.js');
        const { pipelineRunCommand } = await import('../commands/pipeline.js');
        await pipelineRunCommand(deploymentBuildDefinition({ project: projectName, stack: options.for, nodeId: issuer,
          projectCommit: options.projectCommit, omniCommit: options.omniCommit,
          ...await issuerBuildTests(projectName, options.for, options) }), { ...(runId !== undefined && { runId }) });
        return;
      }
      if (runId !== undefined) throw Error('--run-id requires --issuer');
      if (frameworkRef && !frameworkRepository) throw new Error('--framework-ref requires --framework-repository; use omnitron.framework in package.json for project defaults');
      const frameworkSource = frameworkRepository ? parseFrameworkSource({ repository: frameworkRepository, ...(frameworkRef ? { ref: frameworkRef } : {}) }) : undefined;
      await releaseBuildCommand(projectName, { ...buildOptions, ...(frameworkSource ? { frameworkSource } : {}), ...(options.for ? { forStack: options.for } : {}) }, detach);
    },
  );

release.command('preflight').description('Inspect build tools, available job slots and publication support').structuredAction(async () => {
  const { releaseJobsCommand } = await import('../commands/release.js');
  await releaseJobsCommand('preflight');
});

release.command('builds [project]').description('List controller build jobs, optionally scoped to a project')
  .structuredAction(async projectName => {
    const { releaseJobsCommand } = await import('../commands/release.js');
    await releaseJobsCommand('list', projectName);
  });
release.command('job <id>').description('Read a build job, its gates, progress and last error')
  .option('--follow', 'Follow this job through completion')
  .structuredAction(async (id, options: { follow?: boolean }) => {
    const { releaseJobsCommand } = await import('../commands/release.js');
    await releaseJobsCommand('show', id, options.follow === true);
  });
release.command('stop-build <id>').description('Cancel one queued or running build')
  .structuredAction(async id => { const { releaseJobsCommand } = await import('../commands/release.js'); await releaseJobsCommand('stop', id); });

release
  .command('list')
  .description('Every release built on this machine, newest first')
  .structuredAction(async () => {
    const { releaseListCommand } = await import('../commands/release.js');
    await releaseListCommand();
  });

release
  .command('status <project>')
  .description('Observe stack placement and execution separately from deployment history')
  .option('--inspect-installed', 'Explicitly compare installed entry points with retained release archives (read-only)')
  .structuredAction(async (projectName: string, options: { inspectInstalled?: boolean }) => {
    const { releaseStatusCommand } = await import('../commands/release.js');
    await releaseStatusCommand(projectName, options);
  });

release
  .command('capture-source <project> <stack> <release>')
  .description('Capture portable remote deployment declarations on the isolated qualified producer')
  .requiredOption('--source <directory>', 'Clean qualified source checkout with its build dependencies')
  .requiredOption('--release-root <directory>', 'Canonical release store on this producer')
  .structuredAction(async (projectName, stackName, id, options) => {
    const { captureRemoteSourceCommand } = await import('../commands/release.js');
    await captureRemoteSourceCommand(projectName, stackName, id, options.source, options.releaseRoot);
  });

release
  .command('show <id>')
  .description('One release in full: its commits, its gates, its artifacts')
  .structuredAction(async (id: string) => {
    const { releaseShowCommand } = await import('../commands/release.js');
    await releaseShowCommand(id);
  });

release
  .command('attest <id>')
  .description('Store what a stack measured about this release — production asks for it by name')
  .requiredOption('--stack <name>', 'Which stack ran the probes')
  .option('--from <file>', 'Where the producer printed it; `-` or absent reads standard input')
  .option('--on-node', "Have the daemon run the release's probes on the stack's node, over its own transport")
  .action(async (id: string, options: { stack?: string; from?: string; onNode?: boolean }) => {
    const { releaseAttestCommand } = await import('../commands/release.js');
    await releaseAttestCommand(id, options);
  });

release
  .command('push <id>')
  .description("Put a release in the artifact store (`releaseStore` in ~/.omnitron/config.json, its key in the daemon's vault)")
  .option('--root <dir>', 'Where the release is read from (default: ~/.omnitron/releases)')
  .option('--repair', "Write every object again even where the store's index matches — for a store a pull found damaged")
  .structuredAction(async (id: string, options: { root?: string; repair?: boolean }) => {
    const { releasePushCommand } = await import('../commands/release-store.js');
    await releasePushCommand(id, options);
  });

release
  .command('pull <id>')
  .description('Take a release from the artifact store and check it as a deployment would, before it appears here')
  .option('--root <dir>', 'Where the release is written (default: ~/.omnitron/releases)')
  .structuredAction(async (id: string, options: { root?: string }) => {
    const { releasePullCommand } = await import('../commands/release-store.js');
    await releasePullCommand(id, options);
  });

release
  .command('prune')
  .description('Remove all but the newest releases, never one a stack runs')
  .option('--project <name>', 'Limit retention to releases of this exact project')
  .option('--protect <ids...>', 'Keep these additional release IDs for recovery')
  .option('--keep <n>', 'How many to keep (default: 5)', (v: string) => Number(v))
  .option('--yes', 'Remove them; without this it only says what it would remove')
  .option(
    '--allow-unprotected',
    'Remove even when the daemon cannot say which releases the stacks run (stopped daemon, no audit trail)',
  )
  .action(async (options: { project?: string; protect?: string[]; keep?: number; yes?: boolean; allowUnprotected?: boolean }) => {
    const { releasePruneCommand } = await import('../commands/release.js');
    await releasePruneCommand(options);
  });

// ============================================================================
// Cluster
// ============================================================================

const cluster = program.command('cluster').description('Cluster management — leader election, state');

cluster
  .command('status')
  .description('Show cluster participation, supported controls and controller lease observations')
  .structuredAction(async () => {
    const { clusterStatusCommand } = await import('../commands/cluster.js');
    await clusterStatusCommand();
  });

cluster
  .command('step-down')
  .description('Force the current leader to step down (triggers new election)')
  .action(async () => {
    const { clusterStepDownCommand } = await import('../commands/cluster.js');
    await clusterStepDownCommand();
  });

// ============================================================================
// Secrets
// ============================================================================

const secret = program.command('secret').description('Encrypted secrets management');

secret
  .command('set <key> [value]')
  .description('Set a secret using hidden terminal input or stdin (encrypted at rest)')
  .option('--stdin', 'Read the value from stdin instead of a positional argument')
  .action(async (key: string, value: string | undefined, opts: { stdin?: boolean }) => {
    const { secretSetCommand } = await import('../commands/secret.js');
    await secretSetCommand(key, value, opts);
  });

secret
  .command('get <key>')
  .description('Get a secret value')
  .action(async (key: string) => {
    const { secretGetCommand } = await import('../commands/secret.js');
    await secretGetCommand(key);
  });

secret
  .command('list')
  .description('List all secret keys (values hidden)')
  .action(async () => {
    const { secretListCommand } = await import('../commands/secret.js');
    await secretListCommand();
  });

secret
  .command('generate <key>')
  .description('Make a random secret where it is kept — nothing printed but its name')
  .option('--bytes <n>', 'How many random bytes (16–1024)', '32')
  .option('--encoding <enc>', 'base64, base64url or hex', 'base64')
  .action(async (key: string, opts: { bytes?: string; encoding?: string }) => {
    const { secretGenerateCommand } = await import('../commands/secret.js');
    await secretGenerateCommand(key, opts);
  });

secret
  .command('copy <from> <to>')
  .description('A second key holding the same secret — nothing printed but key names')
  .action(async (from: string, to: string) => {
    const { secretCopyCommand } = await import('../commands/secret.js');
    await secretCopyCommand(from, to);
  });

secret
  .command('sync-probe-netrc <name>')
  .description('Install or atomically refresh a private localhost health probe file from one vault record')
  .requiredOption('--key <key>', 'Vault key holding a JSON object with user and password')
  .action(async (name: string, opts: { key: string }) => {
    const { secretSyncProbeNetrcCommand } = await import('../commands/secret.js');
    await secretSyncProbeNetrcCommand(name, opts.key);
  });

secret
  .command('rotate-rpcauth <passwordKey>')
  .description('A new RPC password and its bitcoind rpcauth value, as a pair — nothing printed but key names')
  .requiredOption('--user-key <key>', 'The secret holding the RPC user')
  .requiredOption('--auth-key <key>', 'The secret to hold the rpcauth value')
  .action(async (passwordKey: string, opts: { userKey: string; authKey: string }) => {
    const { secretRotateRpcauthCommand } = await import('../commands/secret.js');
    await secretRotateRpcauthCommand(passwordKey, opts);
  });

secret
  .command('delete <key>')
  .description('Delete a secret')
  .action(async (key: string) => {
    const { secretDeleteCommand } = await import('../commands/secret.js');
    await secretDeleteCommand(key);
  });

// ============================================================================
// Discovery & Health Check
// ============================================================================

program
  .command('discover')
  .description('Scan Docker + SSH for Omnitron-managed targets')
  .action(async () => {
    const { discoverCommand } = await import('../commands/discover.js');
    await discoverCommand();
  });

program
  .command('health-check [app]')
  .description('Detailed composable health report (HTTP/TCP probes)')
  .structuredAction(async (app) => {
    const { healthCheckCommand } = await import('../commands/health-check.js');
    await healthCheckCommand(app);
  });

// ============================================================================
// Deployment
// ============================================================================

const deploy = program.command('deploy [project]')
  .description('Review and deploy a registered workflow or an immutable release to an exact stack')
  .option('--stack <name>', 'Exact runtime stack')
  .option('--node-id <id>', 'Select the registered workflow for this exact recipient')
  .option('--release <id>', 'Use the native verified release and its return plan')
  .option('--build-run <id>', 'Prepare the immutable release from a successful issuer run with --prepare')
  .option('--source <path>', 'Clean controller source for the issuer run')
  .option('--release-root <path>', 'Controller store containing the captured release')
  .option('--file-transfer <id>', 'Bind an existing completed Files transfer during preparation')
  .option('--recovery-release <id>', 'Qualified return release on the migrated schema')
  .option('--recovery-run <uuid>', 'Qualification run for the return release')
  .option('--recovery-probe <commit>', 'Full application recovery probe commit')
  .option('--dry-run', 'Read the current review without preparing or starting a run')
  .option('--prepare', 'Bind a workflow request or prepare an issuer release and review its return plan')
  .option('--review <digest>', 'Require this exact run admission or native deployment digest')
  .option('--run-id <uuid>', 'Durable request ID for a registered workflow. Reuse after a lost reply')
  .option('--logs', 'Follow the registered worker journal in the terminal')
  .option('--wait-healthy <seconds>', 'Time to confirm stable generations after a native release (default 120)')
  .structuredAction(async (deploymentProject, options) => {
    const { deployProjectCommand } = await import('../commands/deploy-project.js');
    await deployProjectCommand(deploymentProject, options);
  });

// `--strategy rolling|blue-green|canary` and `--version` used to be declared
// here, accepted by the parser, and read by nothing on the way to a command
// that only restarted an app. An accepted flag is a promise — `--help`
// advertised four deploy strategies this system has never implemented — so
// they are gone rather than left decorating a refusal.
//
// `-t, --target` went the same way: it named the alias in an
// `omnitron remote restart` line the message no longer prints (a restart is
// not a deployment, and that registry was empty), and nothing else read it.
deploy
  .command('app <app>')
  .description('Not implemented — prints where deployment is: `omnitron stack start`')
  .action(async (app) => {
    const { deployCommand } = await import('../commands/deploy.js');
    await deployCommand(app);
  });

deploy
  .command('build <app>')
  .description('Build deployment artifact (tarball of app + workspace deps)')
  .action(async (app) => {
    const { projectBuildCommand } = await import('../commands/deploy.js');
    await projectBuildCommand(app);
  });

// `-t, --target` was accepted here and read by nothing (`_opts`).
program
  .command('rollback <app>')
  .description('Not implemented — prints the way back: deploy the previous release')
  .action(async (app) => {
    const { rollbackCommand } = await import('../commands/deploy.js');
    await rollbackCommand(app);
  });

// ============================================================================
// Infrastructure Management
// ============================================================================

// Top-level `tor` command — quick access to onion addresses.
program
  .command('tor [project] [stack]')
  .description('Show Tor hidden service onion addresses (every tor container on this machine, or one stack\'s)')
  .structuredAction(async (projectName?: string, stackName?: string) => {
    const { torCommand } = await import('../commands/tor.js');
    await torCommand(projectName, stackName);
  });

const infra = program.command('infra').description('Manage infrastructure containers (PostgreSQL, Redis, MinIO, etc.)');

const ingress = infra.command('ingress').description('Manage host-owned public ingress independently of application stacks');
for (const operation of ['configure', 'check', 'validate', 'apply', 'restore', 'rollback-takeover', 'remove'] as const) {
  ingress.command(`${operation} <manifest>`)
    .description(`${operation} host ingress using a JSON manifest (host daemon, exact generation CAS)`)
    .structuredAction(async (manifest: string) => {
      const { hostIngressCommand } = await import('../commands/host-ingress.js');
      await hostIngressCommand(operation, manifest);
    });
}
for (const operation of ['status', 'recover'] as const) {
  ingress.command(operation)
    .description(operation === 'status' ? 'Read configured and observed ingress generation' : 'Recover an interrupted host ingress publication')
    .structuredAction(async () => {
      const { hostIngressCommand } = await import('../commands/host-ingress.js');
      await hostIngressCommand(operation);
    });
}

infra
  .command('up')
  .description('Provision and start all infrastructure services')
  .action(async () => {
    const { infraUpCommand } = await import('../commands/infra.js');
    await infraUpCommand();
  });

infra
  .command('down')
  .description('Remove this standalone ecosystem’s declared containers, preserving their volumes')
  .option('--volumes', 'Refuse teardown if volume deletion is required (unsupported)')
  .action(async (opts) => {
    const { infraDownCommand } = await import('../commands/infra.js');
    await infraDownCommand(opts);
  });

infra
  .command('status')
  .aliases(['ps'])
  .description('Show infrastructure container status (this machine, or one stack\'s wherever it runs)')
  .option('--stack <project/stack>', 'One stack\'s containers; a remote stack is asked of its node')
  .action(async (opts: { stack?: string }) => {
    const { infraStatusCommand } = await import('../commands/infra.js');
    await infraStatusCommand(opts.stack ? { stack: opts.stack } : {});
  });

const collect = (value: string, previous: string[] = []) => [...previous, value];
infra
  .command('inspect <project/stack>')
  .description('What each node of a remote stack would find and do on its host — read, never changed')
  .option('--unit <name>', 'Also read this systemd unit (repeatable)', collect)
  .option('--path <path>', 'Also measure this path: owner, size, free space (repeatable)', collect)
  .option('--snap <name>', 'Also read this snap package (repeatable)', collect)
  .option('--config <file:key,key>', 'Also read these keys of a key=value file; credentials refused (repeatable)', collect)
  .structuredAction(async (target: string, opts: { unit?: string[]; path?: string[]; snap?: string[]; config?: string[] }) => {
    const { infraInspectCommand } = await import('../commands/infra.js');
    await infraInspectCommand(target, opts);
  });

infra
  .command('logs [service]')
  .description('View infrastructure service logs')
  .option('-f, --follow', 'Follow log output')
  .option('-n, --lines <N>', 'Number of lines', '50')
  .option('--stack <project/stack>', 'Only this stack\'s containers')
  .action(async (serviceName, opts) => {
    const { infraLogsCommand } = await import('../commands/infra.js');
    await infraLogsCommand(serviceName, opts);
  });

infra
  .command('psql [database]')
  .description('Open psql on this machine or run one SQL command')
  .option('--stack <project/stack>', 'Select the local stack that owns PostgreSQL')
  .option('-c, --command <sql>', 'Run SQL and return its exit status')
  .action(async (database, opts) => {
    const { infraPsqlCommand } = await import('../commands/infra.js');
    await infraPsqlCommand(database, opts);
  });

infra
  .command('redis-cli [arguments...]')
  .description('Open redis-cli on this machine or run one Redis command')
  .option('--stack <project/stack>', 'Select the local stack that owns Redis')
  .option('--db <index>', 'Select a Redis logical database')
  .action(async (args, opts) => {
    const { infraRedisCliCommand } = await import('../commands/infra.js');
    await infraRedisCliCommand(opts, args);
  });

infra
  .command('migrate [app]')
  .description('Review or run migrations through the registered stack owner')
  .option('--stack <project/stack>', 'Registered scope; a bare stack name requires its unique registered checkout')
  .option('--release <id>', 'Use a prepared local release with --ledger while retaining the selected stack bindings')
  .option('--ledger <file>', 'With --release, supply reviewed executed and pending migrations as a JSON array up to 512 KiB')
  .option('--dry-run', 'Read owner bindings and migration programs without database effects')
  .option('--review <sha256>', 'Exact reviewed migration digest, after an infrastructure-preserving application stop')
  .option('--request-id <uuid>', 'One execution identity; an existing request is never replayed')
  .option('--status <uuid>', 'Inspect an existing migration operation without executing or releasing it')
  .structuredAction(async (app, options) => {
    const { infraMigrateCommand } = await import('../commands/infra.js');
    await infraMigrateCommand(app, options);
  });

infra
  .command('reset')
  .description('Recreate this standalone ecosystem’s declared containers with their existing volumes')
  .option('--yes', 'Confirm container recreation')
  .action(async (opts) => {
    const { infraResetCommand } = await import('../commands/infra.js');
    await infraResetCommand(opts);
  });

// ============================================================================
// CI/CD Pipelines
// ============================================================================

const studio = program.command('studio').description('Project development with local agent subscriptions');
studio.command('doctor').description('Check local executables, subscription catalogs and room tool support')
  .option('--provider <name>', 'Check codex, agy, claude or kimi')
  .option('--binary <path>', 'Absolute path to the selected provider CLI')
  .action(async (opts) => (await import('../commands/studio.js')).doctorStudio(opts));
studio.command('connect [project]').description('Connect a local agent to one Console account and workspace')
  .option('--planning', 'Enable project interviews before the first project exists')
  .requiredOption('--account <id>', 'Account shown in Console Agent Studio')
  .requiredOption('--provider <name>', 'codex, agy, claude or kimi')
  .option('--binary <path>', 'Absolute path to the installed provider CLI')
  .option('--model-policy <file>', 'Local model capability and cost declarations')
  .option('--jobs <count>', 'Concurrent provider turns on this subscription (1–8)', '1')
  .action(async (projectName, options) => (await import('../commands/studio.js')).connectStudio(projectName, options));

const pipeline = program.command('pipeline').description('CI/CD pipeline management');

pipeline.command('qualify-recovery <verifier> <input>')
  .allowExcessArguments(false)
  .description('Run the digest-pinned recovery verifier on the enrolled Linux QA host')
  .structuredAction(async (verifier: string, input: string) => {
    const { emitJson } = await import('../commands/output.js');
    const { qualifyRecoveryOnHost } = await import('../services/recovery-qualification.js');
    const abort = new AbortController();
    const cancel = () => abort.abort();
    process.once('SIGINT', cancel);
    process.once('SIGTERM', cancel);
    try {
      const result = await qualifyRecoveryOnHost(verifier, input, abort.signal);
      if (!emitJson(result)) process.stdout.write(JSON.stringify(result) + '\n');
    } finally {
      process.off('SIGINT', cancel);
      process.off('SIGTERM', cancel);
    }
  });

pipeline
  .command('list')
  .description('List pipeline summaries and revisions')
  .structuredAction(async () => {
    const { pipelineListCommand } = await import('../commands/pipeline.js');
    await pipelineListCommand();
  });

pipeline
  .command('show <id>')
  .description('Inspect one saved pipeline including commands and environment values')
  .structuredAction(async (id) => {
    const { pipelineShowCommand } = await import('../commands/pipeline.js');
    await pipelineShowCommand(id);
  });

pipeline
  .command('run <id>')
  .description('Execute a pipeline')
  .option('--params-file <file>', 'JSON parameters, supplied as data to the executor')
  .option('--run-id <uuid>', 'Stable command identity; reuse after a lost reply')
  .option('--expected-revision <sha256>', 'Prepare this saved pipeline UUID at its reviewed revision')
  .option('--prepare', 'Persist the request for review without executing it')
  .structuredAction(async (id, options) => {
    const { pipelineRunCommand } = await import('../commands/pipeline.js');
    await pipelineRunCommand(id, options);
  });

pipeline.command('resume <runId>').description('Continue the reviewed checkpoint without repeating completed or uncertain effects')
  .requiredOption('--expected-digest <sha256>', 'Exact recovery digest returned by status or reconcile')
  .option('--params-file <file>', 'Original parameters as JSON')
  .structuredAction(async (runId: string, options: { expectedDigest: string; paramsFile?: string }) => {
    const { pipelineStartCommand } = await import('../commands/pipeline.js');
    await pipelineStartCommand(runId, options, true);
  });
pipeline.command('physical-restore <verifyRunId> <project> <stack>')
  .description('Verify the native stopped PostgreSQL and MinIO copy on both registered nodes')
  .structuredAction(async (runId: string, projectName: string, stackName: string) => {
    const { pipelinePhysicalRestoreCommand } = await import('../commands/pipeline.js');
    await pipelinePhysicalRestoreCommand(runId, projectName, stackName);
  });
pipeline.command('reconcile <runId>').description('Read remote launch receipts and retain unknown deployment outcomes; never redeploy')
  .structuredAction(async (runId: string) => {
    const { pipelineReconcileCommand } = await import('../commands/pipeline.js');
    await pipelineReconcileCommand(runId);
  });
pipeline.command('start <runId>').description('Start the exact reviewed request, or recover its existing receipt')
  .requiredOption('--expected-digest <sha256>', 'Digest from the prepared run')
  .option('--params-file <file>', 'The same parameters supplied when preparing the run')
  .structuredAction(async (runId, options) => {
    const { pipelineStartCommand } = await import('../commands/pipeline.js');
    await pipelineStartCommand(runId, options);
  });

pipeline
  .command('status <runId>')
  .description('Check pipeline run status')
  .option('--output', 'Include retained stdout and stderr')
  .option('--shell-receipt [sha256]', 'Read the digest of the completed shell steps and optionally verify it')
  .structuredAction(async (runId, options) => {
    const { pipelineStatusCommand } = await import('../commands/pipeline.js');
    await pipelineStatusCommand(runId, options);
  });

pipeline.command('check <file>').description('Validate a local JSON definition and its dependency graph offline')
  .structuredAction(async (file) => {
    const { pipelineCheckCommand } = await import('../commands/pipeline.js');
    await pipelineCheckCommand(file);
  });
pipeline.command('save <file>').description('Create a pipeline from JSON, or update an existing definition')
  .option('--id <id>', 'Existing pipeline ID to update')
  .option('--expected-revision <sha256>', 'Reviewed revision, required with --id')
  .structuredAction(async (file, options) => {
    const { pipelineSaveCommand } = await import('../commands/pipeline.js');
    await pipelineSaveCommand(file, options);
  });
pipeline.command('cancel <runId>').description('Request run cancellation. Verify any remote work on the target node before retrying')
  .structuredAction(async runId => {
    const { pipelineCancelCommand } = await import('../commands/pipeline.js');
    await pipelineCancelCommand(runId);
  });

// ============================================================================
// Backup/Restore
// ============================================================================

const backup = program.command('backup').description('Database backup and restore');

backup.command('acknowledge <id>')
  .description('Keep an unknown backup outcome, allow new backups and retain the restore fence')
  .requiredOption('--revision <number>', 'Exact revision returned by backup operations')
  .requiredOption('--reason <text>', 'Auditable reason for accepting this unknown outcome')
  .option('--offline', 'Use the local journal only after verified clean shutdown of owner and backend')
  .structuredAction(async (id, options) => {
    const { backupAcknowledgeCommand } = await import('../commands/backup.js');
    await backupAcknowledgeCommand(id, options);
  });

backup.command('operations [id]')
  .description('Inspect unfinished backup/restore receipts, or one exact operation UUID')
  .structuredAction(async id => {
    const { backupOperationsCommand } = await import('../commands/backup.js');
    await backupOperationsCommand(id);
  });

for (const action of ['cancel', 'reconcile'] as const) {
  backup.command(`${action} <id>`)
    .description(action === 'cancel' ? 'Cancel only the inspected backup/restore attempt'
      : 'Reconcile an interrupted attempt without repeating its database command')
    .requiredOption('--revision <number>', 'Exact revision returned by backup operations')
    .structuredAction(async (id, options) => {
      const { backupOperationActionCommand } = await import('../commands/backup.js');
      await backupOperationActionCommand(action, id, options);
    });
}

backup.command('artifact <kind>')
  .description('Export current storage object bodies or back up tor-keys of an explicit provisioned stack')
  .requiredOption('--project <name>', 'Project registration')
  .requiredOption('--stack <name>', 'Stack owning this infrastructure')
  .option('--bucket <name>', 'Required for storage-objects')
  .structuredAction(async (kind, options) => {
    const { backupArtifactCommand } = await import('../commands/backup.js');
    await backupArtifactCommand(kind, options);
  });

backup
  .command('create [database]')
  .description('Create a database backup')
  .action(async (database) => {
    const { backupCreateCommand } = await import('../commands/backup.js');
    await backupCreateCommand(database);
  });

backup
  .command('full')
  .description('Full backup: all stack DBs + minio storage + tor keys + daemon-state')
  .action(async () => {
    const { backupFullCommand } = await import('../commands/backup.js');
    await backupFullCommand();
  });

backup
  .command('list')
  .description('List available backups')
  .structuredAction(async () => {
    const { backupListCommand } = await import('../commands/backup.js');
    await backupListCommand();
  });

backup
  .command('restore <id>')
  .description('Restore from a backup')
  .action(async (id) => {
    const { backupRestoreCommand } = await import('../commands/backup.js');
    await backupRestoreCommand(id);
  });

backup
  .command('schedule <target> <cron>')
  .description(
    "Schedule recurring backups (target 'all' = every stack DB; " +
      'cron: "0 3 * * *" | hourly|daily|weekly | <ms>)'
  )
  .action(async (target, cron) => {
    const { backupScheduleCommand } = await import('../commands/backup.js');
    await backupScheduleCommand(target, cron);
  });

backup
  .command('schedules')
  .description('List configured backup schedules')
  .structuredAction(async () => {
    const { backupSchedulesCommand } = await import('../commands/backup.js');
    await backupSchedulesCommand();
  });

backup
  .command('unschedule <target>')
  .description('Remove a backup schedule')
  .action(async (target) => {
    const { backupUnscheduleCommand } = await import('../commands/backup.js');
    await backupUnscheduleCommand(target);
  });

// ============================================================================
// Kubernetes
// ============================================================================

const k8s = program.command('k8s').description('Kubernetes cluster management');

k8s
  .command('pods [namespace]')
  .description('List Kubernetes pods')
  .action(async (namespace) => {
    const { k8sPodsCommand } = await import('../commands/k8s.js');
    await k8sPodsCommand(namespace);
  });

const k8sDeploy = k8s.command('deploy').description('Kubernetes deployment management');

k8sDeploy
  .command('scale <name> <replicas>')
  .description('Scale a deployment')
  .option('-n, --namespace <namespace>', 'Kubernetes namespace')
  .action(async (name, replicas, opts) => {
    const { k8sDeployScaleCommand } = await import('../commands/k8s.js');
    await k8sDeployScaleCommand(name, replicas, opts.namespace);
  });

// ============================================================================
// Node Management (infrastructure machines)
// ============================================================================

const node = program.command('node').description('Manage infrastructure nodes (machines)');

node.command('alert-drill <node>').description('Verify a marked critical incident through the enrolled mesh and local Alerts history')
  .option('--reconnect', 'Require idle daemons and reconnect this node’s management link before delivery')
  .structuredAction(async (name: string, options: { reconnect?: boolean }) => {
    const { alertDrillCommand } = await import('../commands/alert-drill.js');
    await alertDrillCommand(name, options);
  });

node.command('reconcile <node>').description('Inspect historical metric receipts; explicitly restore missing retained payloads')
  .option('--restore', 'Restore missing samples and settle source evidence after the database commits')
  .option('--pages <count>', 'Maximum pages of 256 entries', '1')
  .option('--after <sequence>', 'Resume after this source sequence')
  .option('--through <sequence>', 'Fixed source frontier returned by a previous page')
  .option('--epoch <id>', 'Require the buffer epoch returned by a previous page')
  .structuredAction(async (name: string, options) => {
    const { nodeReconcileCommand } = await import('../commands/node-reconcile.js');
    await nodeReconcileCommand(name, options);
  });

node
  .command('list')
  .alias('ls')
  .description('List all registered nodes')
  .structuredAction(async () => {
    const { nodeListCommand } = await import('../commands/node.js');
    await nodeListCommand();
  });

node
  .command('add')
  .description('Add a remote node')
  .requiredOption('--name <name>', 'Node display name')
  .requiredOption('--host <host>', 'Node hostname or IP')
  .option('--ssh-port <port>', 'SSH port', '22')
  .option('--ssh-user <user>', 'SSH user', 'root')
  .option('--ssh-auth <method>', 'Auth method: password|key', 'key')
  .option('--ssh-key <path>', 'Path to SSH private key')
  .option('--ssh-secret-stdin', 'Read an SSH secret: hidden prompt on a terminal (Enter), or pipe until EOF')
  .option('--runtime <runtime>', 'Runtime: node|bun', 'node')
  .option('--daemon-port <port>', 'Omnitron daemon port', '9700')
  .option('--tags <tags>', 'Comma-separated tags')
  .action(async (opts: any) => {
    const { nodeAddCommand } = await import('../commands/node.js');
    await nodeAddCommand({
      name: opts.name,
      host: opts.host,
      sshPort: parseInt(opts.sshPort, 10),
      sshUser: opts.sshUser,
      sshAuthMethod: opts.sshAuth,
      sshPrivateKey: opts.sshKey,
      runtime: opts.runtime,
      daemonPort: parseInt(opts.daemonPort, 10),
      tags: opts.tags?.split(',').map((t: string) => t.trim()) ?? [],
      secretFromStdin: Boolean(opts.sshSecretStdin),
    });
  });

node
  .command('update <id>')
  .description('Update a node')
  .option('--name <name>', 'Node display name')
  .option('--host <host>', 'Node hostname or IP')
  .option('--ssh-port <port>', 'SSH port')
  .option('--ssh-user <user>', 'SSH user')
  .option('--ssh-auth <method>', 'Auth method: password|key')
  .option('--ssh-key <path>', 'Path to SSH private key')
  .option('--ssh-secret-stdin', 'Read an SSH secret: hidden prompt on a terminal (Enter), or pipe until EOF')
  .option('--runtime <runtime>', 'Runtime: node|bun')
  .option('--daemon-port <port>', 'Omnitron daemon port')
  .option('--tags <tags>', 'Comma-separated tags')
  .action(async (id: string, opts: any) => {
    const { nodeUpdateCommand } = await import('../commands/node.js');
    const input: Record<string, unknown> = {};
    if (opts.name) input['name'] = opts.name;
    if (opts.host) input['host'] = opts.host;
    if (opts.sshPort) input['sshPort'] = parseInt(opts.sshPort, 10);
    if (opts.sshUser) input['sshUser'] = opts.sshUser;
    if (opts.sshAuth) input['sshAuthMethod'] = opts.sshAuth;
    if (opts.sshKey) input['sshPrivateKey'] = opts.sshKey;
    if (opts.runtime) input['runtime'] = opts.runtime;
    if (opts.daemonPort) input['daemonPort'] = parseInt(opts.daemonPort, 10);
    if (opts.tags) input['tags'] = opts.tags.split(',').map((t: string) => t.trim());
    if (opts.sshSecretStdin) input['secretFromStdin'] = true;
    await nodeUpdateCommand(id, input as any);
  });

const access = program.command('access').description('Console roles, effective RPC permissions and human accounts');
access.command('sign-owner-recovery <manifest>').description('Sign a reviewed recovery enrollment on the offline commissioning host')
  .requiredOption('--key-file <file>', 'Private Ed25519 commissioning key file')
  .requiredOption('--output <file>', 'New file for the public signed enrollment')
  .structuredAction(async (manifest, options) => {
    const { signOwnerRecoveryCommand } = await import('../commands/sign-owner-recovery.js');
    await signOwnerRecoveryCommand(manifest, options);
  });
access.command('show').description('Show effective permissions from the running daemon').structuredAction(async () => {
  const { accessCommand } = await import('../commands/access.js'); await accessCommand('show');
});
access.command('users').description('List console accounts without secrets').option('--after <id>', 'Continue after this account ID').structuredAction(async (opts) => {
  const { accessCommand } = await import('../commands/access.js'); await accessCommand('users', opts);
});
access.command('create <username>').description('Create a human console account; password stays out of arguments and output')
  .option('--role <role>', 'viewer, operator or admin', 'viewer').option('--display-name <name>', 'Display name')
  .requiredOption('--password-stdin', 'Read password from a hidden terminal prompt or stdin until EOF').structuredAction(async (username, opts) => {
    const { accessCommand } = await import('../commands/access.js'); await accessCommand('create', { ...opts, username });
  });
access.command('role <id> <role>').description('Change an account role and revoke its sessions')
  .requiredOption('--expect <role>', 'The role you reviewed; refuse if it changed').structuredAction(async (id, role, opts) => {
    const { accessCommand } = await import('../commands/access.js'); await accessCommand('role', { id, role, expect: opts.expect });
  });
access.command('revoke <id>').description('Revoke all sessions for a console account').structuredAction(async (id) => {
  const { accessCommand } = await import('../commands/access.js'); await accessCommand('revoke', { id });
});

program
  .command('audit')
  .description('Who changed this control plane, and what they changed')
  .option('-n, --limit <N>', 'How many entries, newest first (1 to 500)', '50')
  .option('--action <action>', 'Only this action, e.g. stack.start or stack.start.failed')
  .option('--resource <type>', 'Only this resource type, e.g. node')
  .option('--actor <who>', 'Only this actor: user, service or system — or an id, e.g. omnitron-local')
  .option('--before <time>', 'Only entries older than this ISO time, e.g. 2026-09-22T21:20:37Z')
  .option('--before-id <id>', 'Continue after an audit entry without skipping timestamp ties')
  .structuredAction(async (opts: any) => {
    const { auditListCommand } = await import('../commands/audit.js');
    // As typed. `parseInt` here turned `-n abc` into NaN, which reached
    // Postgres as `LIMIT NaN`, and `-n 0` into a request for one row; the
    // command checks them, and can refuse in JSON when --json was asked for.
    await auditListCommand({
      limit: opts.limit,
      action: opts.action,
      resource: opts.resource,
      actor: opts.actor,
      before: opts.before,
      beforeId: opts.beforeId,
    });
  });

node
  .command('remove <id>')
  .alias('rm')
  .description('Remove a node')
  .action(async (id: string) => {
    const { nodeRemoveCommand } = await import('../commands/node.js');
    await nodeRemoveCommand(id);
  });

node
  .command('check [id]')
  .description('Check node connectivity (all nodes if id omitted)')
  .action(async (id?: string) => {
    const { nodeCheckCommand } = await import('../commands/node.js');
    await nodeCheckCommand(id);
  });

node
  .command('ssh-keys')
  .description('List available SSH private keys from ~/.ssh/')
  .action(async () => {
    const { nodeSshKeysCommand } = await import('../commands/node.js');
    await nodeSshKeysCommand();
  });

// ============================================================================
// Webapp Management
// ============================================================================

node.command('ssh <node>').description('Open an audited interactive SSH terminal (Ctrl+] disconnects)')
  .action(async (name: string) => { const { nodeSshCommand } = await import('../commands/terminal.js'); await nodeSshCommand(name); });
node.command('ssh-key <node>').description('Inspect SSH host fingerprint; trust only after independent verification')
  .option('--expect <fingerprint>', 'Require the full registered node ID and matching observed and trusted SHA256 fingerprints')
  .option('--trust <fingerprint>', 'Store an independently verified SHA256 fingerprint')
  .structuredAction(async (name: string, options: { expect?: string; trust?: string }) => { const { nodeHostKeyCommand } = await import('../commands/terminal.js'); await nodeHostKeyCommand(name, options); });
const fileWorkspace = program.command('files').description('Audited multi-node file workspace');
for (const [name, signature, description] of [
  ['archive-formats', '', 'Probe archive formats on source and optional destination'],
  ['roots', '', 'List explicitly exported roots'], ['list', '[path]', 'List a directory page'],
  ['stat', '<path>', 'Inspect metadata and current version'], ['read', '<path>', 'Read a bounded UTF-8 document'],
  ['save', '<path>', 'Save UTF-8 input with an expected version'], ['mkdir', '<path>', 'Create a folder'],
  ['rename', '<path>', 'Rename without overwriting'], ['trash', '<path>', 'Move a versioned item to recoverable trash'],
  ['trash-list', '', 'List this identity’s retained trash'], ['restore', '<id>', 'Restore without overwriting'],
  ['copy', '<path>', 'Start a durable node-to-node copy'], ['transfers', '', 'Inspect this identity’s transfer queue'],
  ['pause', '<id>', 'Pause a transfer'], ['resume', '<id>', 'Reconcile and resume a transfer'], ['cancel', '<id>', 'Cancel uncommitted transfer work'],
  ['upload', '<path>', 'Upload a local file in bounded verified chunks'], ['download', '<path>', 'Download without overwriting a local file'],
  ['upload-status', '<id>', 'Inspect a durable upload receipt'], ['upload-finish', '<id>', 'Reconcile publication after a lost acknowledgement'], ['upload-abort', '<id>', 'Discard an unfinished upload'],
] as const) {
  fileWorkspace.command(`${name} ${signature}`.trim()).description(description)
    .option('--node <id>', 'Registered node ID or local', 'local').option('--root <id>', 'Exported root ID')
    .option('--version <version>', 'Expected version; save accepts new for creation')
    .option('--from <file>', 'Local input file').option('--to <path>', 'Rename destination or local download path')
    .option('--to-node <id>', 'Copy destination node').option('--to-root <id>', 'Copy destination root').option('--to-path <path>', 'Copy destination folder', '')
    .option('--archive-format <format>', 'Source-side archive format; inspect archive-formats')
    .option('--archive-output <mode>', 'Explicit result: archive or directory').option('--archive-name <name>', 'New archive filename or restored directory name')
    .option('--after <name>', 'Directory page cursor').option('--revision <version>', 'Directory revision from first page')
    .structuredAction(async (...args) => {
      const { filesCommand } = await import('../commands/files.js');
      await filesCommand(name, signature ? args[0] : undefined, signature ? args[1] : args[0]);
    });
}

const terminal = program.command('terminal').description('Manage SSH sessions owned by this local CLI identity');
terminal.command('list').description('List this caller’s SSH sessions')
  .structuredAction(async () => { const { terminalSessionsCommand } = await import('../commands/terminal.js'); await terminalSessionsCommand(); });
terminal.command('close <id>').description('Close this caller’s SSH session')
  .structuredAction(async (id: string) => { const { terminalSessionsCommand } = await import('../commands/terminal.js'); await terminalSessionsCommand(id); });

const webapp = program.command('webapp').description('Manage Omnitron Console webapp');

webapp
  .command('build')
  .description('Build webapp (vite build)')
  .structuredAction(async () => {
    const { webappBuildCommand } = await import('../commands/webapp.js');
    await webappBuildCommand();
  });

webapp
  .command('start')
  .description('Start webapp (nginx container serving static + API gateway)')
  .option('-f, --force', 'Force recreate container even if already running')
  .structuredAction(async (opts) => {
    const { webappStartCommand } = await import('../commands/webapp.js');
    await webappStartCommand({ force: opts.force });
  });

webapp
  .command('stop')
  .description('Stop webapp nginx container')
  .structuredAction(async () => {
    const { webappStopCommand } = await import('../commands/webapp.js');
    await webappStopCommand();
  });

webapp
  .command('status')
  .description('Show webapp status')
  .structuredAction(async () => {
    const { webappStatusCommand } = await import('../commands/webapp.js');
    await webappStatusCommand();
  });

webapp
  .command('open')
  .description('Open webapp in browser')
  .structuredAction(async () => {
    const { webappOpenCommand } = await import('../commands/webapp.js');
    await webappOpenCommand();
  });

// ============================================================================
// Utilities
// ============================================================================

program
  .command('ping')
  .description('Check if omnitron daemon is running')
  .action(async () => {
    const { daemonPing } = await import('../commands/daemon-cmd.js');
    await daemonPing();
  });

program
  .command('kill')
  .description('Force kill the daemon process')
  .action(async () => {
    const { daemonKill } = await import('../commands/daemon-cmd.js');
    await daemonKill();
  });

program
  .command('init')
  .description('Create a starter or prepare an existing project for registration')
  .option('--existing', 'Add only a configuration with empty apps and stacks to an existing project')
  .option('--check', 'Preview the existing project declarations and configuration')
  .option('--name <name>', 'Project name (defaults to the directory name)')
  .option('--automation', 'Add a portable Xec automation task')
  .option('--database <engine>', 'Kysera database: none, sqlite, postgresql, mysql')
  .option('--service <runtime>', 'Supervised service: none, node, titan')
  .option('--force', 'Overwrite an existing configuration explicitly')
  .structuredAction(async options => {
    const { initCommand } = await import('../commands/init.js');
    await initCommand(options);
  });

program
  .command('config')
  .description('Show resolved ecosystem configuration')
  .option('--json', 'Output as JSON')
  .structuredAction(async () => {
    const { loadEcosystemConfig } = await import('../config/loader.js');
    const { emitJson } = await import('../commands/output.js');
    const config = await loadEcosystemConfig();
    if (!emitJson(config)) {
      const { log } = await import('@xec-sh/kit');
      log.info(`Project: ${config.project ?? '(unnamed)'}`);
      log.info(`Apps: ${config.apps.map((a: any) => a.name).join(', ')}`);
      if (config.infrastructure) {
        const services = Object.keys(config.infrastructure).filter((k) => k !== 'containers');
        const custom = config.infrastructure.containers ? Object.keys(config.infrastructure.containers) : [];
        log.info(`Infrastructure: ${[...services, ...custom].join(', ')}`);
      }
    }
  });

// ============================================================================
// Knowledge Base
// ============================================================================

const kb = program.command('kb').description('Knowledge base management');

kb.command('mcp')
  .description('Start MCP server for AI assistants (stdio)')
  .action(async () => {
    const { kbMcpCommand } = await import('../commands/kb.js');
    await kbMcpCommand();
  });

kb.command('index')
  .description('Reindex the knowledge base')
  .option('--full', 'Full reindex (ignore manifest cache)')
  .option('--watch', 'Watch for file changes and reindex incrementally')
  .action(async (opts) => {
    const { kbIndexCommand } = await import('../commands/kb.js');
    await kbIndexCommand(opts);
  });

kb.command('status')
  .description('Show KB index health and statistics')
  .action(async () => {
    const { kbStatusCommand } = await import('../commands/kb.js');
    await kbStatusCommand();
  });

kb.command('query <question>')
  .description('Test a query against the knowledge base')
  .action(async (question) => {
    const { kbQueryCommand } = await import('../commands/kb.js');
    await kbQueryCommand(question);
  });

// ============================================================================
// Run
// ============================================================================

// Let the selected command parse its own options. In particular, a file
// version is a write precondition, even when the root also has --version.
// Group-level --json keeps structured output available on either side of
// the command name, including in groups with nested commands.
program.enablePositionalOptions();
const jsonOutputOption = program.options.find((option) => option.long === '--json')!;
for (const command of program.commands) {
  if (!command.options.some((option) => option.long === '--json')) command.addOption(jsonOutputOption);
}

/**
 * Leave when the command is done, whatever the transport is still holding.
 *
 * A CLI process should end when its work ends. This one did not: after
 * talking to the daemon it was kept alive by unix-socket handles that
 * `netron.stop()` had not closed — and it cannot close them, because closing
 * a socket gracefully needs the other end, which is exactly what is missing
 * when the daemon is wedged or starved.
 *
 * Measured 2026-09-15 with the development daemon starved at a load average
 * of 107:
 *
 *     $ omnitron ping
 *     ▲  Daemon is running (PID 69597) but did not answer within 5s
 *     ●  It is most likely busy starting apps…
 *     (then nothing; killed by the shell's timeout at 2:00)
 *
 *     active resources after disconnect: ["PipeWrap","PipeWrap","PipeWrap"]
 *
 * The command had said everything it had to say and still could not return,
 * which is worse for a script than either the hang or the error alone: the
 * output arrived and the exit never did.
 *
 * `process.exitCode` is what the commands set to report failure, so it is
 * what is used — this changes when the process leaves, not what it says.
 *
 * A successful `up --foreground` finishes startup, but its daemon still owns
 * this process. Leave its handles and Titan shutdown lifecycle intact. An
 * already-running refusal or a completed forwarded runtime owns no daemon
 * here, so those calls retain the ordinary CLI completion path.
 */
program.parseAsync().then(
  async () => {
    const { finishJsonModeGuard } = await import('../commands/output.js');
    finishJsonModeGuard();
    if (!foregroundDaemonRunning) await exitAfterOutput(process.exitCode ?? 0);
  },
  async (err: unknown) => {
    // Commander prints its own errors and sets an exit code; anything else
    // reaching here is a bug in a command, and swallowing it would hide it.
    if ((err as { exitCode?: number })?.exitCode == null) {
      const { emitError, isJsonMode } = await import('../commands/output.js');
      if (isJsonMode()) emitError(err, { outcome: 'unknown' });
      else console.error(err instanceof Error ? err.stack ?? err.message : String(err));
    }
    const { finishJsonModeGuard } = await import('../commands/output.js');
    finishJsonModeGuard();
    const exitCode = (err as { exitCode?: number })?.exitCode;
    return exitAfterOutput(exitCode ?? (Number(process.exitCode) || 1));
  },
);
