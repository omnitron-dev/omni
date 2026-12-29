#!/usr/bin/env node
/**
 * Destructive operations recognized in Omnitron TypeScript and their scope.
 *
 * The daemon kills processes, removes containers, deletes files and drops
 * rows. Four defects found on 2026-09-12 shared one shape: a destructive path
 * read ABSENCE as permission.
 *
 *   - `ProcessJanitor.coldStartSweep` asked "is this parented by ME?" and
 *     reaped every fork-worker of the live stand whenever anything else
 *     constructed an orchestrator — one unit test did.
 *   - `daemonStop`/`daemonKill` asked "is SOMETHING alive at this pid?" and
 *     would SIGKILL whatever inherited a recycled pid.
 *   - `reconcileOrphanContainers` asked "is this in my expected set?" while
 *     computing that set from configs it had not loaded, so the set was
 *     empty and every running infra container qualified as an orphan.
 *   - the MinIO backup interpolated a secret into a `/bin/sh -c` string.
 *
 * In each case the safe rule already existed a few lines away, so another
 * heuristic would not have helped. What helps is a LIST somebody has to
 * answer for: every destructive site below is named with what bounds it, and
 * new functions appear on the review worklist until their bounds are checked.
 *
 * WHAT IT REPORTS: a call to a destroying API inside `apps/omnitron/src`,
 * keyed `<file>::<enclosing function>`. A site absent from EXPECTED is the
 * finding; an EXPECTED line with no site behind it any more is also a
 * finding. The scan is scoped by function. It cannot certify dynamic targets,
 * delegated native operations or changes inside an already reviewed function.
 *
 * THE QUESTIONS TO ANSWER for a new one, in this order:
 *   1. What names the target — an id the caller passed, or a set this code
 *      computed?
 *   2. If computed: what happens when it comes back EMPTY? "Everything
 *      qualifies" is the bug. "Do nothing" is the answer.
 *   3. Can another process legitimately own the same thing? Then identity,
 *      not liveness or absence, has to decide. A pid is alive is not a pid
 *      is ours.
 *
 * Usage: pnpm exec xec check-scans
 */
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { completeScan } from './lib/scan-receipt.js';
import { sitesIn } from './lib/destructive-operations.js';

/**
 * Every destructive site, with what bounds its target set.
 *
 * A line here is a claim somebody checked by reading the code. Adding one
 * without reading is the only way this file can lie.
 */
const EXPECTED = {
  'commands/files.ts::filesCommand':
    'Only the temporary file for this Files download.',
  'commands/infra.ts::removeStandalone':
    'The inspected standalone service container ID, with a graceful stop.',
  'commands/legacy-stage-recovery.ts::recoverStageUnderGuards':
    'The deploy lease and execution marker inside the guarded legacy stage directory.',
  'commands/service.ts::removeService':
    'One job file associated with the selected service.',
  'commands/service.ts::serviceInstall':
    'Temporary service installation file, removed even on error.',
  'commands/service.ts::serviceUninstall':
    'The managed runtime selector for the service being uninstalled.',
  'commands/sign-owner-recovery.ts::signOwnerRecoveryManifest':
    'The temporary file used to sign this recovery manifest.',
  'commands/studio.ts::connectStudio':
    'The scratch directory allocated for this connection attempt.',
  'commands/studio.ts::doctorStudio':
    'The working directory created by this Studio diagnostic, only if allocated.',
  'commands/studio.ts::handleStudioTask':
    'Per-task scratch directory, after finishing the Studio operation.',
  'commands/systemd-pair.ts::replace':
    'One temporary replacement for the selected systemd unit.',
  'config/saved.ts::writeSavedDaemonConfig':
    'Temporary sibling of the saved daemon configuration.',
  'daemon/backend-supervisor.ts::stop':
    'Only child handles tracked by this backend supervisor.',
  'daemon/backend-upgrade.ts::stopFailedCandidate':
    'The spawned candidate child, escalating only if still attached and running.',
  'daemon/daemon-state-store.service.ts::deleteBackupSync':
    'one backup by id',
  'daemon/daemon-state-store.service.ts::deleteNodeSync':
    'one node by id',
  'daemon/daemon-state-store.service.ts::deleteProjectSync':
    'one project by name',
  'daemon/daemon-state-store.service.ts::kvDelete':
    'one key',
  'daemon/daemon-state-store.service.ts::kvDeleteSync':
    'one key',
  'daemon/daemon.ts::reconcileOrphanContainers':
    'omnitron.managed containers outside the expected stack prefixes — and it ABORTS when that expected set is incomplete (fixed 2026-09-12)',
  'daemon/execution-journal.ts::writePrivateFile':
    'Temporary sibling for the private execution journal write.',
  'daemon/execution-launcher.ts::connectExecutionOwner':
    'The boot file handed to this execution owner launcher.',
  'daemon/owner-reconciliation.ts::acknowledgeOwnerReconciliation':
    'The instance owner socket after receipt, control fence and native owner checks, with socket type and UID required.',
  'daemon/pid-manager.ts::cleanupStale':
    'The stale daemon marker and its instance socket, after checking ownership, socket type and the recorded PID again.',
  'daemon/pid-manager.ts::remove':
    'this pidfile',
  'daemon/pid-manager.ts::signal':
    'Only a recorded daemon with a positively verified executable and the same native process lifetime observed before waiting.',
  'daemon/runtime-installation.ts::install':
    'The staged runtime directory of this installation.',
  'daemon/runtime-installation.ts::recoverAbandonedInstallation':
    'Only the runtime lease matching the observed key, value and timestamp in a conditional delete.',
  'daemon/runtime-launcher.ts::runRuntimeEntry':
    'The current launcher forwards the terminating signal of its own entry process to itself.',
  'daemon/state-store.ts::init':
    'the one legacy json file it has just imported into sqlite',
  'daemon/supervisor-transition.ts::replaceUnit':
    'The temporary unit file created by this supervisor transition.',
  'database/migration-runner.ts::remove':
    'One named Kysely migration history entry on the selected database.',
  'database/migrations/011_alerts_nobody_had_to_write.ts::down':
    'Only the seeded alert rules selected in this down migration.',
  'database/migrations/012_a_disk_nobody_watched.ts::down':
    'The disk alert rule seeded by this migration.',
  'database/migrations/018_host_storage_alert.ts::removeStorageAlert':
    'The host storage rule matching its recorded identifier and definition.',
  'files/archive-codec.ts::createArchive':
    'Only the private encoder directory, including on failure to publish an exclusive link.',
  'files/archive-codec.ts::probe':
    'The temporary format probe directory allocated for this attempt.',
  'files/archive-node.ts::build':
    'The input tree staged for encoding this archive.',
  'files/archive-node.ts::invoke':
    'One actor-owned archive cache, after awaiting its active worker during abort or release.',
  'files/archive-node.ts::prepare':
    'Per-request private cache or work directory for the archive being prepared.',
  'files/archive-publication.ts::publishArchiveDirectory':
    'The private extraction tree used by this publication.',
  'files/file-node.ts::abortWrite':
    'Only staging for the requested upload, including its private extraction tree.',
  'files/file-node.ts::acknowledgeWrite':
    'Staging for one final, actor-bound write receipt.',
  'files/file-node.ts::commitWrite':
    'The upload staging link after publication or a retry identifying the staged inode.',
  'files/file-node.ts::saveText':
    'Only the temporary upload file used for this text save.',
  'files/file-node.ts::startArchiveCommit':
    'Staging for this directory transfer, after the completed receipt is recorded.',
  'flows/flow-ledger.ts::change':
    'Source links for the flow being changed, selected by flow ID.',
  'flows/flow-ledger.ts::handleEvent':
    'Only sample events selected within the current flow.',
  'health/heartbeat.ts::writeHealthHeartbeat':
    'The temporary heartbeat file for this write.',
  'infrastructure/apt-packages.ts::withFreshAptPackages':
    'The working directory allocated for this package check, if created.',
  'infrastructure/bare-metal-runner.ts::writeFile':
    'A UUID sibling created for this target file by the bare-metal runner.',
  'infrastructure/container-runtime.ts::provisionContainer':
    'The container ID being reconciled, including cleanup of the newly created ID on failure.',
  'infrastructure/container-runtime.ts::removeContainer':
    'the primitive — takes a name or id from its caller',
  'infrastructure/container-runtime.ts::requestReviewedContainerRemoval':
    'The actual container ID after its removal has been acknowledged.',
  'infrastructure/container-runtime.ts::stopContainer':
    'the primitive — takes a name or id from its caller',
  'infrastructure/host-config-installer.ts::prepare':
    'Unjournaled staging files only when device, inode and birth time still match.',
  'infrastructure/host-config-installer.ts::publish':
    'The staged object named in the host configuration journal, after checking object identity.',
  'infrastructure/host-config-installer.ts::receiveHostConfigs':
    'The listener path for this transfer, required to be a root-owned socket before removing it.',
  'infrastructure/host-config-installer.ts::save':
    'One temporary ticket journal file.',
  'infrastructure/host-ingress-runtime.ts::remove':
    'The inspected ingress ID after label, mount, image and runtime checks and a successful stop if running.',
  'infrastructure/host-ingress.service.ts::clearJournal':
    'Only the pending transition journal under the ingress service root.',
  'infrastructure/host-ingress.service.ts::durableFile':
    'The temporary file used by a durable ingress write.',
  'infrastructure/host-ingress.service.ts::pointer':
    'Only the ingress current pointer for a null generation, or the temporary pointer created for a switch.',
  'infrastructure/infrastructure.service.ts::reconcileServiceLocked':
    'one container: the desired spec being reconciled, or the id computeAction returned for it',
  'infrastructure/infrastructure.service.ts::teardown':
    'this.desiredContainers — the set this service built from config; empty means nothing is removed',
  'infrastructure/phantom-endpoint-janitor.ts::runDocker':
    'the `docker` child it just spawned, on a 10s timeout',
  'infrastructure/private-host-config.ts::attestInstalledHostConfig':
    'A temporary attestation file for the selected host binding.',
  'infrastructure/retained-binding-consumer.ts::prepareConsumer':
    'Only the child process started for this binding probe when its output limit is exceeded.',
  'infrastructure/server-registry.ts::save':
    'The temporary server registry file from this save.',
  'infrastructure/stack-infra-manager.ts::teardownStackScoped':
    'Only the IDs in the reviewed stack inspection. An empty set issues no removal requests.',
  'mcp/tool-groups/infra.tools.ts::createInfraTools':
    'The managed container selected via the authorized infrastructure service.',
  'monitoring/log-journal.ts::acknowledge':
    'File intent by ID and journal row by ID after both mirror and delivery acknowledgments.',
  'monitoring/log-manager.ts::compressFile':
    'The compressed log source after publication and the partial file if encoding failed.',
  'monitoring/log-manager.ts::rotateFile':
    'The last retention slot in the rotation for a single log path.',
  'orchestrator/bootstrap-loader.ts::loadBootstrapConfig':
    'the temp file esbuild wrote for this import',
  'orchestrator/process-janitor.ts::constructor':
    'The signal implementation is injected into the reaper. Candidate selection and lifetime checks are in reap.',
  'orchestrator/process-janitor.ts::reap':
    'Unclaimed workers of this process or a dead parent. Recheck ownership, birth time, command and parent before each escalation.',
  'owner-recovery/authority.ts::constructor':
    'All codes for this authority only during a signed generation advance with no unresolved claimed attempt.',
  'project/artifact-builder.ts::buildAll':
    'The pack directory of this build session, retained if worker termination is uncertain.',
  'project/artifact-builder.ts::cleanOldArtifacts':
    'artifacts past `keep` (default 3) per app, newest first',
  'project/artifact-builder.ts::createFrozenTarball':
    'The temporary directory allocated for this frozen tarball.',
  'project/artifact-builder.ts::createTarball':
    'One private packaging directory, kept on an uncertain execution outcome.',
  'project/artifact-builder.ts::runBuild':
    'The dist output of the validated application root before its build.',
  'project/node-stack-stop.ts::executeNow':
    'Only reviewed placement IDs. Preserving infrastructure passes an empty list.',
  'project/operator-account.ts::stageOperatorTool':
    'Temporary operator tool archive and staging directory for this invocation.',
  'project/registry.ts::migrateLegacyJsonIfPresent':
    'the one legacy registry file it has just imported',
  'project/starter.ts::writeStarter':
    'Files created by this starter and its own temporary file during cleanup.',
  'release/artifact-inspection.ts::inspectReleaseArtifact':
    'Temporary directory created for the inspection of one artifact.',
  'release/artifact-store.ts::pullRelease':
    'Partial downloads and the private staging directory of this release pull.',
  'release/attest-on-node.ts::stageAttestation':
    'The attestation archive and its staging directory on failure.',
  'release/attest-on-node.ts::stageSources':
    'The source archive used by this attestation stage.',
  'release/build-run.ts::buildRelease':
    'Scratch source snapshots of this release only, honoring the source retention option.',
  'release/build-run.ts::withBuildRootGoneOnFailure':
    'Source and temporary build roots for this operation. Unconfirmed termination retains both.',
  'release/canonical-archive.ts::removeOwn':
    'Only the output with the recorded device and inode.',
  'release/frozen-installation.ts::installFrozenApplicationCommand':
    'The archive inside the installation root before verifying the expanded application.',
  'release/import-artifacts.ts::importReleaseArtifacts':
    'The import workspace allocated for these artifacts.',
  'release/installed-artifacts.ts::tar':
    'Only the spawned tar process if inspection fails.',
  'release/installed-origin.ts::writeInstalledReleaseReceipt':
    'Temporary sibling created for this installed release receipt.',
  'release/local-installation.ts::inspectLocalReleaseInstallation':
    'Scratch copy inspected for one installed release.',
  'release/local-installation.ts::inspectLocalReleasePayloads':
    'Scratch copy for inspection of this release payload.',
  'release/portable-archive.ts::normalizeBundledDeclarations':
    'Only regular declaration maps inside the opted-in package/node_modules tree of a private unpacked archive.',
  'release/portable-archive.ts::normalizePackedWorkspace':
    'The temporary file used to normalize the packed workspace.',
  'release/portable-archive.ts::writePortableArchive':
    'Private staging for the portable archive being written.',
  'release/source-capture.ts::captureRemoteSource':
    'The temporary capture file and scratch directory for one remote source snapshot.',
  'release/store.ts::pruneReleases':
    'Only release IDs selected for pruning under this release store.',
  'release/vendored-framework.ts::verifyReproducedFramework':
    'The reproduced archive for this framework package.',
  'services/access.rpc-service.ts::revokeSessions':
    'Sessions belonging to the explicitly selected user.',
  'services/access.rpc-service.ts::setRole':
    'Sessions of the account whose role was changed, within the transaction.',
  'services/alert.service.ts::deleteRule':
    'one rule by id',
  'services/auth.service.ts::changePassword':
    'one user\'s sessions, optionally excluding the caller\'s current one',
  'services/auth.service.ts::cleanupExpiredSessions':
    'sessions past their expiry',
  'services/auth.service.ts::refreshSession':
    'the one session it just read and found past the 5-minute grace',
  'services/auth.service.ts::signOut':
    'one session by id',
  'services/auth.service.ts::validateSession':
    'the one session it just read and found expired',
  'services/backup-pipeline.ts::cleanup':
    'The private staging link of this backup operation.',
  'services/backup-pipeline.ts::publish':
    'The staging link after publishing the backup, leaving the published destination intact.',
  'services/backup-storage.ts::backupStorageObjects':
    'The partial archive for this storage backup.',
  'services/backup-storage.ts::withStorageStage':
    'The local and in-container temporary directories for this storage operation.',
  'services/backup.service.ts::captureSecrets':
    'The private stage for this secrets capture.',
  'services/backup.service.ts::deleteBackup':
    'The requested backup and its associated files, as resolved from the selected backup record.',
  'services/backup.service.ts::migrateLegacyMetaIfPresent':
    'a legacy metadata file it has just indexed into sqlite',
  'services/backup.service.ts::sweepBackupLeftovers':
    'Recognized unfinished staging and orphaned sidecars in the backup directory, preserving active staging when requested.',
  'services/bundle-builder.ts::buildBundle':
    'Only private staging of this bundle attempt, retained if worker termination is uncertain.',
  'services/bundle-builder.ts::cleanup':
    'The allocated Fleet session directory, after matching device and inode.',
  'services/bundle-builder.ts::clearBuildInfo':
    'Validated build metadata files under the selected package, after checking parent directories.',
  'services/bundle-overrides.ts::copyBundleOverride':
    'The single output of this bundle override in the destination package.',
  'services/bundle-retention.ts::retainInstalledBundles':
    'Only older physical installations with matching contents under a verified upgrade receipt. Protect the active and previous directories.',
  'services/fleet.service.ts::removeNode':
    'one node by id',
  'services/host-upgrade.ts::runtimeStartCommand':
    'A temporary file in the runtime start command of this host transition.',
  'services/infrastructure.rpc-service.ts::removeContainer':
    'The mutable ID returned by the managed target check, with graceful removal under the mutation tracker.',
  'services/infrastructure.rpc-service.ts::stopContainer':
    'The mutable ID of the managed target validated for this operator request.',
  'services/infrastructure.rpc-service.ts::writeStackConfigs':
    'The staged stack configuration path provided by the publisher.',
  'services/kernel-catalog.ts::importKernelBuild':
    'Only the temporary directory used for this kernel import.',
  'services/log-collector.service.ts::pruneOldLogs':
    'rows past the retention cutoff, selected by id in batches of plan.batchSize, capped at batchesPerPass',
  'services/node-health.repository.ts::deleteHistory':
    'All history for one removed node, selected by its ID.',
  'services/node-manager.service.ts::load':
    'the one legacy nodes.json it has just imported',
  'services/node-registration.ts::restoreNodeConfigCommand':
    'The node configuration path in the restore operation, when the saved state indicates absence.',
  'services/pipeline.service.ts::deletePipeline':
    'one pipeline and its runs, by id',
  'services/project.service.ts::attestOnNode':
    'Private local and remote directories and marker of this node attestation.',
  'services/project.service.ts::constructor':
    'Only the supplied container ID, via the graceful removal port for reviewed node stops.',
  'services/project.service.ts::withOperatorTool':
    'Remote operator tool staging directory and its delivery marker.',
  'services/recovery-inputs.ts::stageRecoveryInputs':
    'The partial file for one recovery input.',
  'services/recovery-qualification.ts::qualifyRecoveryOnHost':
    'The private host qualification directory after disposal of the execution engine.',
  'services/remote-deployer.service.ts::carryPreviousBuildForward':
    'The staged previous build and marker of this static transfer.',
  'services/remote-deployer.service.ts::deployToNode':
    'The selected dependency binding paths inside the target application before relinking.',
  'services/remote-deployer.service.ts::uploadStaticBundle':
    'Temporary staging for this static bundle.',
  'services/retained-bindings.ts::ownerKeys':
    'The temporary publication file for this binding owner.',
  'services/secrets.service.ts::load':
    'The legacy secrets file after its envelope is persisted to the daemon store.',
  'services/static-carry-forward.ts::carryForwardScript':
    'Old static versions and companion files chosen by the carry-forward retention policy.',
  'services/static-carry-forward.ts::immutableAssetProgram':
    'Pending marker and staging for the current immutable asset program.',
  'services/sync.service.ts::dropOldest':
    'Oldest sync records, selected by explicit ID.',
  'services/sync.service.ts::enforceBufferBounds':
    'synced rows past retention, then an eviction plan by explicit id (warns when undelivered rows are dropped)',
  'services/sync.service.ts::pruneLedger':
    'Ingestion ledger rows selected by the retention policy.',
  'shared/fresh-module-reader.ts::readInFreshProcess':
    'The child spawned for this module read when its limits are reached.',
  'studio/adapters.ts::runStudioTurn':
    'The model file allocated for this Studio turn, only if created.',
  'studio/ledger.ts::disconnect':
    'The selected Studio connection record by ID.',
  'studio/team-ledger.ts::cancelBranch':
    'Gather records in the cancelled turn branch.',
  'studio/team-ledger.ts::collect':
    'Gathers of failed, cancelled or interrupted origins and the particular ready origin being collected.',
  'webapp/webapp.service.ts::startLocked':
    'Only the prior Console container ID after its ownership check.',
  'webapp/webapp.service.ts::stop':
    'The full container ID from the Console ownership inspection.',
  'workers/health-monitor.service.ts::cleanupOldRows':
    'health checks past retentionDays, LIMIT 10000 per pass',
  'workers/system-worker-manager.ts::stop':
    'The process manager handle of the selected registered system worker.',
};

// --- self-check ------------------------------------------------------------
{
  const fixture = `
class Thing {
  async safeRead(): Promise<void> {
    await this.db.selectFrom('logs').execute();
  }

  async removeIt(id: string): Promise<void> {
    await this.db.deleteFrom('logs').where('id', '=', id).execute();
  }

  async killIt(pid: number): Promise<void> {
    process.kill(pid, 'SIGKILL');
  }
}
`;
  const commented = `
class Thing {
  async mentionsOnly(): Promise<void> {
    // this used to call process.kill(pid) and deleteFrom('logs')
    await this.nothing();
  }
}
`;
  // The two shapes that made the first run lie: a bare declaration counted as
  // a call, and a 2-space-indented call counted as a declaration.
  const declarations = `
export interface Runtime {
  removeContainer(nameOrId: string): Promise<void>;
  stopContainer(data: { name: string; timeout?: number }): Promise<{ ok: boolean }>;
}
export async function removeContainer(nameOrId: string): Promise<void> {
  await adapter.removeContainer(nameOrId, true);
}
`;
  const indentedCall = `
export async function uninstall(): Promise<void> {
  bootout();
  fs.rmSync(plistPath(), { force: true });
}
`;
  const got = sitesIn('x.ts', fixture);
  const bad = [];
  const asynchronous = sitesIn('async.ts', `
    import { unlink as discard } from 'node:fs/promises';
    export const release = async (target: string) => {
      await discard(target);
    };
    class Store {
      async prune() { await Promise.all(items.map(item => fs.promises.rm(item))); }
      async check(pid: number) { process.kill(pid, 0); }
      kill(pid: number) { process.kill(pid, 'SIGTERM'); }
    }
    const script = 'await fs.unlink(archive);';
    async function clean() { await run(['rm', '-rf', scratch]); }
  `);
  if (asynchronous.join() !== ['release', 'prune', 'kill', 'script', 'clean'].map(k => 'async.ts::' + k).join()) {
    bad.push('incorrect scopes for asynchronous operations, callbacks or signal probes');
  }
  if (!got.includes('x.ts::removeIt')) bad.push('missed a row delete');
  if (!got.includes('x.ts::killIt')) bad.push('missed a process kill');
  if (got.includes('x.ts::safeRead')) bad.push('reported a plain read');
  if (sitesIn('y.ts', commented).length !== 0) bad.push('reported a destroyer named in a comment');

  const decl = sitesIn('z.ts', declarations);
  if (decl.length !== 1 || decl[0] !== 'z.ts::removeContainer') {
    bad.push(`declarations: expected only the inner call, got ${JSON.stringify(decl)}`);
  }
  const indented = sitesIn('w.ts', indentedCall);
  if (indented.length !== 1 || indented[0] !== 'w.ts::uninstall') {
    bad.push(`indented call: expected w.ts::uninstall, got ${JSON.stringify(indented)}`);
  }
  if (bad.length) { console.error('SELF-CHECK FAILED: ' + bad.join('; ')); process.exit(2); }
}

const root = fileURLToPath(new URL('../', import.meta.url));
const files = execFileSync('git', ['ls-files', '-z', '--', ':(glob)apps/omnitron/src/**/*.ts'], { cwd: root, encoding: 'utf8', timeout: 60_000 })
  .split('\0').filter(Boolean)
  .filter((f) => !/\.(test|spec)\.ts$/.test(f));
if (!files.length) throw Error('No tracked Omnitron TypeScript sources to examine');

const seen = new Set();
for (const f of files) {
  const rel = f.replace('apps/omnitron/src/', '');
  for (const site of sitesIn(rel, readFileSync(join(root, f), 'utf8'))) seen.add(site);
}

const recorded = new Set(Object.keys(EXPECTED));
const unreviewed = [...seen].filter((s) => !recorded.has(s)).sort();
const stale = [...recorded].filter((s) => !seen.has(s)).sort();
const matched = seen.size - unreviewed.length;

console.log(`${seen.size} detected file/function keys in ${files.length} source files. ${matched} match recorded reviews, ${unreviewed.length} await review. ${stale.length} of ${recorded.size} recorded keys are absent.\n`);

if (unreviewed.length) {
  console.log('=== NOT REVIEWED — answer the three questions above, then add a line to EXPECTED ===');
  for (const s of unreviewed) console.log(`  ${s}`);
  console.log('');
}
if (stale.length) {
  console.log('=== REVIEWED BUT GONE — remove these lines, they no longer describe the code ===');
  for (const s of stale) console.log(`  ${s}`);
  console.log('');
}

console.log(
  'self-check OK: sees a row delete and a process kill; ignores a plain read, a destroyer named in a\n' +
  'comment, an interface member and a function declaring its own name; attributes a 2-space-indented\n' +
  'call to the function around it',
);
completeScan(import.meta.url, unreviewed.length || stale.length ? 'findings' : 'complete',
  { files: files.length, detected: seen.size, matched, unreviewed: unreviewed.length, recorded: recorded.size, stale: stale.length });
