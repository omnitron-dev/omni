import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { stackExecutionKey } from '../shared/dto/stack-execution.js';
import { stackDefinitionFingerprint } from '../project/node-stack-stop.js';
import { topologyRevision } from '../project/topology-plan.js';
import { meshManagementIdentity } from '../cluster/mesh-link.js';
import type { SlaveConnector } from '../cluster/slave-connector.js';
import type { ManagedHandoff } from '../config/managed-handoff.js';
import type { GatewayPublication } from '../infrastructure/gateway-publisher.js';
import { readPreservationReview } from '../shared/release-reading.js';
import { deploymentProgressKey } from '../shared/release-reading.js';
/**
 * Ship and verify application artifacts on remote nodes. ExecutionService supplies
 * Xec SSH connections and the registered credentials. ProjectService attaches a
 * stack operation to provisioning and delivery so polling and events share identity.
 */

import type { ILogger } from '@omnitron-dev/titan/module/logger';
import { redactDiagnosticText } from '@omnitron-dev/titan/diagnostics';
import { assertFrozenLaunch, installFrozenApplicationCommand } from '../release/frozen-installation.js';
import { checkCanonicalArchivesCommand, stageCanonicalArchivesCommand } from '../release/canonical-archive.js';
import type { ReleaseLaunch } from '../release/manifest.js';
import { assertRequestOnlyLaunch } from '../release/origin.js';
import { assertReleaseTarget, releaseOptionsForEnv } from '../release/target-runtime.js';
import { installedReleaseCheckCommand, validOrigin } from '../release/runtime-provenance.js';
import type { StaticAssetPublication, StaticAssetReceipt } from '../shared/dto/static-assets.js';
import { checkPublicGatewayTree, GATEWAY_STATIC_ROOT } from './static-carry-forward.js';
import { writePortableArchive } from '../release/portable-archive.js';
import type { MaintenanceLock as HeldLock } from './maintenance-lock.js';
import type { IStackNode } from '../config/types.js';
import type { ArtifactInfo } from '../project/artifact-builder.js';
import type { ExecutionService, SSHTarget } from '../execution/execution.service.js';
import {
  PLATFORM_PROBE,
  parsePlatformProbe,
  planProvisioning,
  describePlan,
} from './remote-provisioner.js';
import { bundleRetentionCommand } from './bundle-retention.js';
import { installSteps, installPreflightCommand, versionDir, activateSteps } from './bundle-builder.js';
import { reachabilityRule, reachabilityCommand } from '../infrastructure/gateway-reachability.js';
import { onlineNodeApps, projectNodeApps, readNodeHealth, readNodeStatus, registeredReleaseAction } from '../project/node-app-health.js';
import {
  decideRedeploy,
  decideNodeStackStart,
  decideSlaveDaemonRestart,
  artifactChanged,
  readChecksumCommand,
  parseRecordedChecksum,
  ARTIFACT_CHECKSUM_FILE,
} from './redeploy-decision.js';
import {
  deliveredProbeCommand,
  parseDeliveredProbe,
  checkDelivered,
} from '../release/delivered.js';
import crypto from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { DeployProgressRecord } from '../shared/dto/services.js';
export type { DeployProgressRecord } from '../shared/dto/services.js';
import {
  assertControlledDaemonPort, assertServingBundle, bundleProbeCommand, contractPreflightCommand, executeHostUpgrade,
  hookCommand, inventoryCommand, planHostUpgrade, receiptCommand, verifyRestoredInventory,
  updateContractBindingsCommand, runtimeProbeCommand, runtimeStartCommand, runtimeStopCommand,
  appHealthCommand, pendingReceiptsCommand, recoverHostUpgrade, stoppedDaemonCommand,
  bootstrapPreflightCommand, HOST_BOOTSTRAP_PREFLIGHT_TIMEOUT_MS,
  assertResidentApplicationRuntime, assertSameApplicationRuntime, type ApplicationRuntime, type InstalledBundle, type ManagedApplicationAccount, type HostInventory, type HostRuntime, type HostUpgradePlan, type HostUpgradeActions, type HostUpgradeReceipt,
} from './host-upgrade.js';
import { gunzipSync } from 'node:zlib';
import { shellEscape } from '../shared/shell-escape.js';
import { dataChannelRequest, fromDataChannel, sshCommandRequest } from '../execution/data-channel.js';
import { commandFailure } from '../execution/command-failure.js';
import { activateManagedTarget, managedApplicationCommand, managedHostCommand, observeSupersedingRuntime, planManagedRollout, reconcileManagedTarget, workingTreeConnectionProbe,
  type ManagedHostEvidence, type ManagedHostRequest, type ManagedRolloutObservation, type ManagedSelection, type RolloutOwnerPolicy } from './managed-rollout.js';

/** A node that could not be asked at all — the SSH call itself failed. */
const UNREADABLE = -3;
const serviceAccount = Symbol('verified deployment account');
const requestOnlyFor = Symbol('paired application bootstrap');
// One pinned service account per batch. A write always reacquires the owner.
const batchProbe = Symbol('release installation probe');

interface PreparedMember { app: string; directory: string; treeSha256: string; requestDirectory?: string; requestTreeSha256?: string }
export interface VerifiedPair extends PreparedMember { requestDirectory: string; requestTreeSha256: string }
type PublicationScope = TransferScope & { releaseId: string; manifestSha256: string };
type PublishedApplication = { artifact: ArtifactInfo; nodeOptions: string; requestOnly?: ArtifactInfo };

export function installationKey(origin: NonNullable<ArtifactInfo['release']>, owner: Pick<ApplicationRuntime, 'root'>, nodeOptions: string) {
  return crypto.createHash('sha256').update(JSON.stringify({ origin, ownerPackage: owner.root, nodeOptions })).digest('hex');
}

export interface PreparedApplications {
  accountDigest: string;
  members: readonly PreparedMember[];
}
interface RetainedPublication {
  digest: string;
  applications: PreparedApplications;
  pair: string | null;
}

export function matchesInstallation(directory: string, base: string) {
  return directory === base || directory.startsWith(base + '-') &&
    /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(directory.slice(base.length + 1));
}
import { withNodeLeases, type LeaseCandidate, type LeaseRunner } from './node-deploy-lease.js';
import { hostOperationBarrierCommand, type HostOperationAllowance } from './host-operation-barrier.js';
import { migrationOutput } from './migration-output.js';
import { prepareRemoteMigration } from './migration-process.js';
import { migrationDatabaseEnvironment, migrationExecutionTimeout, migrationOwners, validateMigrationDestinations, validateMigrationOwners, orderMigrationPlacements, type MigrationRequest } from './migration-target.js';
import { nodeStackActivationIssue, nodeStackActivationCommand, NodeRegistrationUnconfirmed, prepareNodeConfigPublication, restoreNodeConfigCommand } from './node-registration.js';
import { LONG_REQUEST_TIMEOUT } from '../shared/dto/services.js';


/**
 * A name that is safe to place in a remote filesystem path.
 *
 * Project, app and version names are interpolated into
 * `/opt/omnitron/artifacts/<project>/<app>/<version>` and the result is sent
 * to a remote shell running as the SSH user, which defaults to root. Quoting
 * makes that safe against injection but not against the path itself: a
 * project literally named `../..` resolves outside the artifact root, and
 * `mkdir -p` then creates it there. Quoting is not a substitute for the
 * value meaning what the path assumes it means.
 *
 * These names come from the project registry and the console's own forms —
 * operator-supplied, not attacker-supplied in the ordinary case. It is
 * defence in depth, and the cost of it is a regular expression.
 *
 * @throws Error naming the segment and what is allowed.
 */
export function assertRemotePathSegment(kind: string, value: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value) || value.includes('..')) {
    throw new Error(
      `Refusing to deploy: ${kind} ${JSON.stringify(value)} is not usable in a remote path. ` +
        `Allowed: letters, digits, dot, dash and underscore, starting with a letter or digit, and no "..".`
    );
  }
  return value;
}

/**
 * Where an app's artifact lives on a node — one place, because the install
 * writes there and the step that starts the app records there.
 */
export function artifactDirOnNode(project: string, app: string, version: string): string {
  return (
    `/opt/omnitron/artifacts/${assertRemotePathSegment('project name', project)}` +
    `/${assertRemotePathSegment('app name', app)}` +
    `/${assertRemotePathSegment('version', version)}`
  );
}

// =============================================================================
// Types
// =============================================================================

/**
 * A machine this deployer can reach, and how.
 *
 * `IStackNode` cannot be this: its `ISSHConfig` holds `user`, `port` and
 * `privateKey`, so a node whose credential is a password — the console's
 * default, and what the operator is offered first — has nowhere to be
 * expressed. Both registries project into this one shape:
 * `stackNodeToDeployTarget` for a node declared in a project's `stacks.nodes`,
 * and `NodeManagerService.nodeToDeployTarget` for one an operator registered
 * in the console, which resolves its secrets from the vault on the way.
 */
export interface DeployTarget {
  host: string;
  /** Identity of a Fleet registration, distinct from its mutable label. */
  registrationId?: string;
  [serviceAccount]?: ManagedApplicationAccount;
  /**
   * SSH port. Default 22.
   *
   * Spelled out rather than inherited as `port` from `SSHTarget`, because the
   * other port on this type is the daemon's and both are numbers. An
   * `IStackNode` — whose `port` IS the daemon's — is structurally assignable
   * to any type whose only required field is `host`, so inheriting `port`
   * meant a node passed by mistake would have its daemon port dialled as SSH,
   * and the compiler would agree. With the field named for what it is, the
   * same mistake reaches SSH's default instead of the wrong number.
   */
  sshPort?: number;
  expectedHostFingerprint?: string;
  username?: string;
  /** Path to a private key file, read by the SSH engine. */
  privateKey?: string;
  /** Passphrase for that key, resolved from the vault by the caller. */
  passphrase?: string;
  /** SSH password, resolved from the vault by the caller. */
  password?: string;
  /** Omnitron daemon (fleet) port on this node. Default 9700. */
  daemonPort?: number;
  /** Restrict deployment to these apps; absent means every app. */
  apps?: string[];
  /** What to call this node in logs and progress events. */
  label?: string;
}

/** Trusted Fleet inputs. Neither the policy nor a credential is part of a
 * receiver request. Changing the pinned endpoint invalidates this review. */
export interface InitialGatewayReview {
  project: string;
  stack: string;
  policy: ManagedHandoff;
  definition: string;
  membership: string;
  binding: GatewayPublication['binding'];
  expiresAt: number;
}

function gatewayEndpoint(target: DeployTarget) {
  const { host, sshPort: port, username, expectedHostFingerprint, registrationId } = target;
  if (!registrationId || !expectedHostFingerprint || target[serviceAccount])
    throw Error('Initial gateway adoption requires a registered administrative endpoint');
  return { identity: meshManagementIdentity(registrationId, { host, port: port ?? 22, username: username ?? 'root', expectedHostFingerprint }),
    port: target.daemonPort ?? 9700, nodeId: registrationId };
}

export function initialGatewayDigest(target: DeployTarget, review: InitialGatewayReview) {
  return topologyRevision(['omnitron/fleet-initial-gateway/v1', gatewayEndpoint(target), review]);
}

function administrativeTarget(target: DeployTarget): DeployTarget {
  if (!target[serviceAccount]) return target;
  const admin = { ...target };
  delete admin[serviceAccount];
  return admin;
}

function applicationTarget(target: DeployTarget, bundle: InstalledBundle): DeployTarget {
  const pinned = target[serviceAccount];
  const current = bundle.managed?.applicationAccount;
  if (pinned && (!current || pinned.uid !== current.uid || pinned.gid !== current.gid || pinned.instanceHome !== current.instanceHome))
    throw Error('The registered deployment account changed');
  return current && !pinned ? { ...target, [serviceAccount]: current } : target;
}

/** The credentials half, in the shape `ExecutionService` takes. */
function sshTargetOf(target: DeployTarget): SSHTarget {
  const ssh: SSHTarget = { host: target.host };
  if (target.sshPort != null) ssh.port = target.sshPort;
  if (target.expectedHostFingerprint) ssh.expectedHostFingerprint = target.expectedHostFingerprint;
  if (target.username) ssh.username = target.username;
  if (target.privateKey) ssh.privateKey = target.privateKey;
  if (target.passphrase) ssh.passphrase = target.passphrase;
  if (target.password) ssh.password = target.password;
  return ssh;
}

/** Project a node declared in a project config into a deploy target. */
export function stackNodeToDeployTarget(node: IStackNode): DeployTarget {
  const target: DeployTarget = { host: node.host };
  if (node.port != null) target.daemonPort = node.port;
  if (node.ssh?.port != null) target.sshPort = node.ssh.port;
  if (node.ssh?.user) target.username = node.ssh.user;
  // A path, read by the engine. `ISSHConfig` has no passphrase field, so a
  // key declared here must be one that needs none — which is worth knowing
  // when a deployment from a config fails and the same node works from the
  // console.
  if (node.ssh?.privateKey) target.privateKey = node.ssh.privateKey;
  if (node.apps) target.apps = node.apps;
  if (node.label) target.label = node.label;
  return target;
}

/**
 * Fill a stack node's connection details from the node registry.
 *
 * A stack says WHICH host an app runs on; the node registry says HOW to
 * reach it — the user, the port, and the key or password, which are held
 * encrypted in the daemon's vault because they are credentials and a config
 * file in a repository is not where those go.
 *
 * Nothing joined the two. `stackNodeToDeployTarget` read only the stack's
 * own `ssh` block, so deploying to a machine that the console had already
 * registered, provisioned and been connected to failed at the first
 * connection:
 *
 *     Invalid SSH options: Either privateKey or password must be provided
 *
 * — for a node the same daemon was, at that moment, holding an SSH tunnel to.
 *
 * The stack's explicit values win where it has them: an operator who wrote
 * `ssh.user` in the stack config meant it, and a registry entry is the
 * default, not an override. Everything the stack leaves out comes from the
 * registry.
 */
export function withNodeCredentials(target: DeployTarget, registered: SSHTarget | null): DeployTarget {
  if (!registered) return target;

  const merged: DeployTarget = { ...target };
  if (merged.sshPort == null && registered.port != null) merged.sshPort = registered.port;
  if (!merged.username && registered.username) merged.username = registered.username;
  // Vault credentials and approval belong to one registered SSH account and port.
  if (target.host !== registered.host || (merged.sshPort ?? 22) !== (registered.port ?? 22)
      || (merged.username ?? 'root') !== (registered.username ?? 'root')) return merged;
  if (registered.expectedHostFingerprint) merged.expectedHostFingerprint = registered.expectedHostFingerprint;
  if (!merged.privateKey && registered.privateKey) merged.privateKey = registered.privateKey;
  if (!merged.passphrase && registered.passphrase) merged.passphrase = registered.passphrase;
  if (!merged.password && registered.password) merged.password = registered.password;
  return merged;
}

/** What a provisioning run may do to a host. */
export interface ProvisionOptions {
  /**
   * Allow the host's package manager to be used for missing tools. Default
   * true — preparing a node is meant to be automatic.
   *
   * It is a much smaller permission than it was. The runtime itself now comes
   * from nodejs.org as a tarball under omnitron's own prefix, so the package
   * manager is reached only for `curl` and `tar` when a host has neither, and
   * a host that has them is never touched by it at all.
   */
  installRuntime?: boolean;
  /** Runtime version for a host that has none. Defaults to the pinned LTS. */
  nodeVersion?: string;
}

/**
 * How long a freshly provisioned slave has to answer.
 *
 * A daemon start is an application boot: a DI container, a module graph, a
 * SQLite open. On a loaded host this is tens of seconds, and the old
 * three-second sleep was shorter than the work by an order of magnitude.
 */
const SLAVE_START_TIMEOUT_MS = 120_000;
/** How often it is asked, while it is starting. */
const DAEMON_POLL_MS = 3_000;

/**
 * What a deployment is doing, for a console watching it.
 *
 * `installing` is its own value because it is the longest phase by a wide
 * margin — `npm install` on the node takes minutes where the transfer takes
 * seconds — and reporting it as `extracting` leaves an operator watching a
 * message that stopped being true.
 */
export type DeployStatus = DeployProgressRecord['status'];

interface NodeRegistration {
  changed: boolean;
  /** Present only after the recipient confirmed a stack start. Null denotes an unavailable prior observation. */
  startedFrom?: ReturnType<typeof projectNodeApps> | null;
}

export interface DeployResult {
  node: string;
  app: string;
  version: string;
  status: DeployStatus;
  duration: number;
  error?: string;
  /** Set only once the whole node's transfer batch has settled without entering migrations or registration. */
  installationIncomplete?: true;
  /**
   * The node already had this exact artifact, so nothing was transferred.
   *
   * Reported rather than inferred from a duration: the caller decides
   * whether to restart the app, and "the files are the same" is half of
   * that decision.
   */
  unchanged?: boolean;
  /**
   * The artifact's own checksum, carried so the step that STARTS the app can
   * record it — see `recordRunningArtifact`.
   */
  checksum?: string;
  /** Immutable installation directory segment; the application version may be reused. */
  directory?: string;
  /** Verified executable, used by pre-activation migrations for frozen releases. */
  migrationNode?: string;
  /** Every explicit migration program for this owner confirmed its sealed history. */
  migrationsVerified?: true;
  /** Actual installed bytes, independent of the writable receipt on the node. */
  treeSha256?: string;
}

export type DeployProgress = Omit<DeployProgressRecord, 'at'>;
type TransferScope = Required<Pick<DeployProgressRecord, 'project' | 'stack' | 'operationId'>> &
  Pick<DeployProgressRecord, 'releaseId' | 'manifestSha256' | 'deploymentReview'>;
const transferScope = new AsyncLocalStorage<TransferScope>();

export function withDeploymentProgress<T>(scope: TransferScope, work: () => Promise<T>): Promise<T> {
  return transferScope.run(scope, work);
}

// =============================================================================
// RemoteDeployer
// =============================================================================

/**
 * Is this a gzip stream of a COMPLETE tar archive?
 *
 * Two ways to be short, told apart: a gzip stream cut off fails to
 * decompress («unexpected end of file»), and a tar cut off inside a gzip
 * that finished — `tar` killed, `gzip` still closing its own stream —
 * decompresses to something that is not a whole number of 512-byte blocks,
 * or does not end in the two zero blocks every tar writer closes an archive
 * with. Answers `true` or the reason it is not.
 */
export function wholeTarGz(archive: Buffer): true | string {
  let tar: Buffer;
  try {
    tar = gunzipSync(archive);
  } catch (err) {
    return `the gzip stream is broken: ${(err as Error).message}`;
  }
  if (tar.length < 1024 || tar.length % 512 !== 0) return `the tar inside is ${tar.length} bytes, not whole blocks`;
  return tar.subarray(tar.length - 1024).every((b) => b === 0) ? true : 'the tar inside has no end-of-archive marker';
}

export class RemoteDeployer {
  private readonly deploymentLeases = new AsyncLocalStorage<ReadonlyMap<string, {
    confirm(step: string): Promise<void>;
    guard(command: string, timeoutMs?: number, kernelInstallScope?: string): string;
  }>>();
  /** Active deployment progress handlers */
  private readonly progressHandlers: Array<(progress: DeployProgress) => void> = [];

  /**
   * The last thing that happened to each app on each node.
   *
   * A deployment publishes progress as it goes and the console polls; without
   * somewhere for an event to WAIT, those two never meet, and a deployment
   * that takes a quarter of an hour showed the operator one row that said
   * `deploying` from beginning to end. Everything that said WHERE it was —
   * transferring, installing, the message naming the failing step — reached a
   * handler that re-emitted it to nobody.
   *
   * Each project, stack, node and app retains its latest observation across retries.
   */
  private readonly lastProgress = new Map<string, DeployProgressRecord>();

  constructor(
    private readonly logger: ILogger,
    private readonly execution: ExecutionService,
  ) {}

  /**
   * Register a progress handler for real-time deployment updates.
   */
  onProgress(handler: (progress: DeployProgress) => void): () => void {
    this.progressHandlers.push(handler);
    return () => {
      const idx = this.progressHandlers.indexOf(handler);
      if (idx >= 0) this.progressHandlers.splice(idx, 1);
    };
  }

  /**
   * Deploy an artifact to a single remote node.
   */
  async deployToNode(
    target: DeployTarget,
    artifact: ArtifactInfo,
    project: string,
    options?: {
      /**
       * Whether to start the app once its artifact is in place.
       *
       * False for a stack deployment, which installs everything, writes the
       * app definitions, and only then starts — because a node cannot start
       * an app it has no definition for, and the definitions are written from
       * the set of artifacts that landed.
       */
      startAfterInstall?: boolean;
      /**
       * Transfer even when the node records the same artifact.
       *
       * For an operator with reason to doubt the record — a half-finished
       * install, a file edited on the node by hand.
       */
      force?: boolean;
      /** Effective settings from the same app definition used for registration. */
      launchEnv?: Readonly<Record<string, unknown>>;
      [requestOnlyFor]?: ReleaseLaunch;
      [batchProbe]?: { owner: ApplicationRuntime; member?: PreparedMember; compareRunning: boolean; verifyOnly?: true };
    },
  ): Promise<DeployResult> {
    const startTime = Date.now();
    const nodeKey = `${target.host}:${target.daemonPort ?? 9700}`;

    this.logger.info(
      { node: nodeKey, app: artifact.app, version: artifact.version },
      'Starting deployment to node'
    );

    try {
      if (artifact.release && (!validOrigin(artifact.release) || artifact.release.app !== artifact.app ||
          artifact.release.artifactSha256 !== artifact.tarballSha256 || artifact.release.artifactBytes !== artifact.size))
        throw new Error('Release origin does not identify the supplied artifact');
      const nodeOptions = artifact.release ? releaseOptionsForEnv(options?.launchEnv) : '';
      let inspected: InstalledBundle | undefined;
      const probe = options?.[batchProbe];
      const prepared = probe?.member;
      let treeSha256: string | undefined;
      // 1. Verify SSH connectivity
      this.emitProgress(nodeKey, artifact.app, 'pending', 0, 'Connecting via SSH...');
      if (!probe) await this.verifySSH(target, !artifact.release);

      if (artifact.release) {
        assertFrozenLaunch(artifact.launch, artifact.release);
        if (!probe) {
          inspected = await this.inspectInstalledBundle(target);
          assertResidentApplicationRuntime(inspected.applicationRuntime);
          target = applicationTarget(target, inspected);
        }
      }

      // 2. Ensure remote directory structure
      // Identical tarballs may belong to different releases. The seal binds the
      // full origin, owner package and launch options, so a second manifest must
      // not collide with the serving directory or lose its staged path on retry.
      const binding = probe?.owner ?? inspected?.applicationRuntime;
      const installation = target[serviceAccount] && artifact.release && binding
        ? installationKey(artifact.release, binding, nodeOptions)
        : artifact.tarballSha256 ?? crypto.randomUUID();
      let directory = `${artifact.version}-${installation}`;
      if (prepared && prepared.directory !== directory) {
        // Only the private collision suffix allocated below may differ. Never
        // let a saved path select another origin, owner package or NODE_OPTIONS.
        if (!matchesInstallation(prepared.directory, directory))
          throw Error('Prepared directory does not match the release and execution binding');
        directory = prepared.directory;
      }
      let remotePath = artifactDirOnNode(project, artifact.app, directory);

      // Only incremental restarts use the last running checksum. Passive
      // installation verifies the tree. Preserve requires a live generation.
      if (options?.force !== true) {
        const sameInputs = probe?.compareRunning !== false && artifactChanged(
          parseRecordedChecksum(await this.sshExec(target, readChecksumCommand(shellEscape(remotePath)))), artifact.checksum) === false;
        // A stopped stack may already have a complete installation even though startup never recorded health.
        // Stack activation verifies the launch separately. Standalone install-and-start still owns that step here.
        if (artifact.release && binding && (sameInputs || options?.startAfterInstall === false)) {
          const command = installedReleaseCheckCommand(remotePath, artifact.release, binding, nodeOptions,
            { measure: true, ...(prepared && { expectedTree: prepared.treeSha256 }) });
          const measured = (await this.sshExec(target, command, 120_000)).trim();
          if (/^[a-f0-9]{64}$/.test(measured) && (!prepared || measured === prepared.treeSha256)) treeSha256 = measured;
          else if (measured !== 'stale') throw Error('Invalid installed release verification reply');
        }
        const installed = artifact.release ? !!treeSha256 : sameInputs;
        if (installed) {
          const duration = Date.now() - startTime;
          this.emitProgress(nodeKey, artifact.app, 'success', 75, sameInputs ? 'Already installed — unchanged' : 'Installation verified; awaiting activation');
          this.logger.info(
            { node: nodeKey, app: artifact.app, version: artifact.version, runningChecksumMatched: sameInputs },
            'Reusing the installed application',
          );
          return {
            node: nodeKey,
            app: artifact.app,
            version: artifact.version,
            status: 'success',
            duration,
            unchanged: sameInputs,
            directory,
            ...(treeSha256 && { treeSha256 }),
            ...(artifact.checksum ? { checksum: artifact.checksum } : {}),
            ...(artifact.release && binding ? { migrationNode: binding.executable } : {}),
          };
        }
      }

      if (prepared || probe?.verifyOnly) throw Error('Prepared application failed verification; prepare the release again');
      if (probe) {
        // No prior Files installation. Re-observe host operations, account and
        // owner before entering the ordinary installation path.
        inspected = await this.inspectInstalledBundle(target);
        assertSameApplicationRuntime(probe.owner, inspected.applicationRuntime);
      }
      // Never clear a version directory: a running process can still load files from it.
      // A failed attempt, or an explicit reinstall, gets another private directory.
      if (options?.force === true ||
          (await this.sshExec(target, `test -e ${shellEscape(remotePath)} && echo occupied || echo absent`)).trim() !== 'absent') {
        directory += `-${crypto.randomUUID()}`;
        remotePath = artifactDirOnNode(project, artifact.app, directory);
      }
      const parent = artifactDirOnNode(project, artifact.app, artifact.version).replace(/\/[^/]+$/, '');
      await this.sshExec(target, `umask 077; mkdir -p ${shellEscape(parent)} && mkdir ${shellEscape(remotePath)}`);

      // 3. Transfer artifact
      const remoteFile = `${remotePath}/${artifact.app}-${artifact.version}.tar.gz`;
      if (target[serviceAccount] && inspected?.applicationRuntime) {
        this.emitProgress(nodeKey, artifact.app, 'transferring', 20, "Installing from the node's verified release store");
        const primary = options?.[requestOnlyFor];
        const command = stageCanonicalArchivesCommand(project, [{
          artifact, directory: remotePath, ...(primary && { requestOnlyFor: primary }),
        }], inspected.applicationRuntime, inspected.root);
        const receipt = JSON.parse(await this.sshExecData(target, command, 240_000));
        const file = receipt.files?.[0];
        if (receipt.state !== 'staged' || receipt.files?.length !== 1 || file?.app !== artifact.app || file.file !== remoteFile ||
            file.bytes !== artifact.size || file.sha256 !== artifact.tarballSha256)
          throw Error('Recipient did not confirm the staged application archive');
      } else {
        this.emitProgress(nodeKey, artifact.app, 'transferring', 20, 'Transferring artifact...');
        await this.scpTransfer(target, artifact.path, remoteFile);
      }

      // The service-store receipt already includes the on-disk digest. SFTP
      // delivery needs its own physical check before the installer opens it.
      if (artifact.tarballSha256 && !target[serviceAccount]) {
        const delivery = await this.sshExec(target, deliveredProbeCommand(remoteFile));
        const verdict = checkDelivered(
          { sha256: artifact.tarballSha256, bytes: artifact.size },
          parseDeliveredProbe(delivery),
        );
        if (!verdict.ok) {
          const duration = Date.now() - startTime;
          this.emitProgress(nodeKey, artifact.app, 'failed', 30, verdict.because);
          this.logger.error(
            { node: nodeKey, app: artifact.app, file: remoteFile },
            `Artifact transfer failed verification — ${verdict.because}`,
          );
          return {
            node: nodeKey,
            app: artifact.app,
            version: artifact.version,
            status: 'failed',
            duration,
            error: verdict.because,
          };
        }
      } else if (!artifact.tarballSha256) {
        this.logger.warn(
          { node: nodeKey, app: artifact.app },
          'Artifact carries no tarball hash — the transfer was not verified',
        );
      }

      // This newly reserved directory is not referenced by any registered application.
      this.emitProgress(nodeKey, artifact.app, 'extracting', 50, 'Extracting candidate artifact...');
      const archiveName = `${artifact.app}-${artifact.version}.tar.gz`;
      if (!artifact.release) await this.sshExec(target, `cd ${shellEscape(remotePath)} && tar -xzf ${shellEscape(archiveName)}`);
      const daemonBundle = inspected ?? await this.inspectInstalledBundle(target);
      const runtime = daemonBundle.applicationRuntime;
      if (artifact.release) {
        assertResidentApplicationRuntime(runtime);
        assertFrozenLaunch(artifact.launch, artifact.release);
        assertSameApplicationRuntime(runtime, (await this.inspectInstalledBundle(target)).applicationRuntime);
        this.emitProgress(nodeKey, artifact.app, 'extracting', 65, 'Verifying the unchanged application SDK and execution target');
        const result = await this.sshExec(target, installFrozenApplicationCommand(remotePath, archiveName,
          artifact.launch, artifact.release, runtime, nodeOptions, daemonBundle.root), 240_000);
        const receipt = JSON.parse(result.trim());
        if (receipt?.nodeOptions !== nodeOptions || typeof receipt.treeSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(receipt.treeSha256))
          throw new Error('Release Node options or installed tree evidence differ from the effective application definition');
        treeSha256 = receipt.treeSha256;
      } else {
        // 5. Install the dependencies ON THE NODE.
        //
        // Three shapes of this step, and the two that were wrong are worth
        // keeping written down because each looked finished.
        //
        // It first ran `npm install --production --ignore-scripts 2>/dev/null
        // || true`. That could not work even once — the manifests use pnpm's
        // `workspace:` protocol, npm answers `EUNSUPPORTEDPROTOCOL` — and the
        // `|| true` meant nobody found out.
        //
        // It then trusted the artifact to arrive complete, from `pnpm deploy`,
        // and checked `test -d node_modules`. The artifact was NOT complete:
        // every `@omnitron-dev/*` package was a symlink into a home directory
        // on the master, twenty-three of them, and a directory of dangling
        // symlinks passes `test -d`. A symlink to `/opt/omnitron/current`
        // patched the one the first import happened to name; the other
        // twenty-two were waiting behind it.
        //
        // Now the artifact carries `vendor/*.tgz` and a manifest that installs
        // them, exactly like the daemon's own bundle, and the install runs
        // here. That is not a cost to be minimised — it is the only step that
        // happens on a machine that knows it is Linux, which is what decides
        // between `@esbuild/darwin-arm64` and `@esbuild/linux-x64`.
        this.emitProgress(nodeKey, artifact.app, 'installing', 60, 'Installing dependencies on the node...');
        try {
          await this.sshExec(
            target,
            `cd ${shellEscape(remotePath)} && npm install --omit=dev --engine-strict --no-audit --no-fund`,
            900_000,
          );
        } catch (err) {
          const duration = Date.now() - startTime;
          const detail = `dependency install failed on the node: ${(err as Error).message.slice(0, 400)}`;
          this.emitProgress(nodeKey, artifact.app, 'failed', 60, detail);
          this.logger.error({ node: nodeKey, app: artifact.app, path: remotePath }, detail);
          return { node: nodeKey, app: artifact.app, version: artifact.version, status: 'failed', duration, error: detail };
        }

        // 5a. One physical copy of every package the daemon shares with the app.
        //
        // A supervised app does not run alone in its process: omnitron's own
        // `bootstrap-process.js` is the entry point, and the app's modules are
        // loaded into it. Titan keeps identities at module scope — the
        // `Container` class among them — so two physical installations of
        // `@omnitron-dev/titan` in one process means `@Inject(Container)`
        // resolves against a class that is not the one the daemon registered,
        // and the failure reads `Dependency 'Container' not found`.
        //
        // `bootstrap-process.ts` checks for exactly this and refuses to start,
        // which is how a freshly installed artifact answered:
        //
        //     Titan package identity mismatch detected between omnitron daemon
        //     and app 'geo'. Daemon resolves @omnitron-dev/titan from
        //     /opt/omnitron/versions/…; App resolves … from /opt/omnitron/
        //     artifacts/sample/geo/0.0.1/node_modules/@omnitron-dev/titan
        //
        // That is the correct refusal, and the answer is not to install less:
        // the vendored copies are what let `npm install` resolve a coherent
        // tree in the first place. They are replaced afterwards by links to
        // the daemon's own, computed ON THE NODE from what the daemon actually
        // has, so the set stays right as the daemon's closure changes rather
        // than being a list here that drifts from it.
        //
        // `@omnitron-dev/omnitron` is deliberately NOT one of them, and this is
        // the second time that lesson has been paid for. The daemon IS that
        // package, so it is not inside its own `node_modules`, and linking to
        // the install root instead gives node a directory whose package.json
        // carries `name`, `version`, `type` and `dependencies` and NO `main`
        // and NO `exports` — `bundleRootManifest` writes an install manifest,
        // not a library manifest. Resolution then falls back to `index.js`,
        // which is not there:
        //
        //     Cannot find package
        //     '.../node_modules/@omnitron-dev/omnitron/index.js'
        //
        // — the exact error this whole line of work started from. The vendored
        // copy that `pnpm pack` produces from `apps/omnitron` has the real
        // manifest, so it is left alone. Its identity is not shared across the
        // process boundary the way titan's is: `defineSystem` returns data that
        // the daemon's bootstrap reads, not a class anything does `instanceof`
        // against.
        //
        // `rm -rf` before each `ln -sfn`: linking onto an existing DIRECTORY
        // puts the link INSIDE it, leaving a directory with no package.json
        // that node reports as a missing `index.js` — a message about a file
        // that was never the problem.
        const daemonRoot = runtime?.root ?? daemonBundle.root;
        await this.sshExec(
          target,
          `set -e; APP=${shellEscape(`${remotePath}/node_modules/@omnitron-dev`)}; ` +
            `mkdir -p "$APP"; ` +
            `for p in ${shellEscape(daemonRoot)}/node_modules/@omnitron-dev/*; do ` +
            `[ -e "$p" ] || continue; n=$(basename "$p"); ` +
            `rm -rf "$APP/$n"; ln -sfn "$p" "$APP/$n"; done`,
        );
      }

      // The install either produced a tree that resolves or it did not, and
      // `test -d node_modules` cannot tell those apart — it was true for the
      // whole time nothing worked. Asking node to RESOLVE the package the
      // app imports first is the smallest question with a real answer.
      //
      // The package, not a file inside it: my first version of this resolved
      // `@omnitron-dev/omnitron/package.json` and a correct install answered
      // `ERR_PACKAGE_PATH_NOT_EXPORTED`, because a package with an `exports`
      // map publishes what it lists and nothing else. A probe that fails on
      // a healthy tree is worse than none — it would have failed every
      // deployment from here on, for the one reason that is not a fault.
      if (!artifact.release) {
        this.emitProgress(nodeKey, artifact.app, 'extracting', 70, 'Checking dependencies...');
        const resolved = await this.sshExec(target,
          `cd ${shellEscape(remotePath)} && node -e ${shellEscape(
            "const r=require('module').createRequire(process.cwd()+'/package.json');" +
            "r.resolve('@omnitron-dev/omnitron');r.resolve('@omnitron-dev/titan')",
          )} >/dev/null 2>&1 && echo resolves || echo broken`,
        ).catch(() => 'broken');
        if (resolved.trim() !== 'resolves') {
          const duration = Date.now() - startTime;
          const detail = 'The installed tree cannot resolve @omnitron-dev/omnitron or @omnitron-dev/titan';
          this.emitProgress(nodeKey, artifact.app, 'failed', 70, detail);
          this.logger.error({ node: nodeKey, app: artifact.app, path: remotePath }, detail);
          return { node: nodeKey, app: artifact.app, version: artifact.version, status: 'failed', duration, error: detail };
        }
      }

      // 5b. No record yet. The next deployment reads `.artifact-sha256` as
      // «the app runs this», and at this point it does not: the files are
      // unpacked, the process still runs what it started with. The record
      // used to be written here, and on sample/test (2026-09-24) a deployment
      // that stalled after installing three artifacts left them recorded;
      // the retry read «installed, running» and left all three on the code
      // they had started with an hour earlier. It is written once the app
      // has come up healthy on these files — `recordRunningArtifact`.

      // 6. Installed. Starting is a SEPARATE phase, and the order matters:
      // a node cannot start an app it has no definition for, and the
      // definitions are written once all the artifacts have landed. Starting
      // here made the two mutually exclusive — the restart failed with
      // `Unknown app`, the result was marked failed, and the registration,
      // which only writes apps whose deployment succeeded, wrote nothing.
      if (options?.startAfterInstall === false) {
        const duration = Date.now() - startTime;
        this.emitProgress(nodeKey, artifact.app, 'success', 75, 'Installed');
        return {
          node: nodeKey,
          app: artifact.app,
          version: artifact.version,
          status: 'success',
          duration,
          directory,
          ...(treeSha256 && { treeSha256 }),
          ...(artifact.checksum ? { checksum: artifact.checksum } : {}),
          ...(artifact.release && runtime ? { migrationNode: runtime.executable } : {}),
        };
      }

      throw new Error('Artifact installed in a new directory; activate it through deployToStack with application definitions');
    } catch (err) {
      const duration = Date.now() - startTime;
      const error = (err as Error).message;

      this.emitProgress(nodeKey, artifact.app, 'failed', 0, error);
      this.logger.error(
        { node: nodeKey, app: artifact.app, error, duration },
        'Deployment failed'
      );

      return { node: nodeKey, app: artifact.app, version: artifact.version, status: 'failed', duration, error };
    }
  }

  private publicationBinding(admin: DeployTarget, bundle: InstalledBundle, scope: PublicationScope,
    applications: readonly PublishedApplication[], requirePairs: boolean) {
    const owner = bundle.applicationRuntime;
    assertResidentApplicationRuntime(owner);
    if (!bundle.managed?.applicationAccount || !admin.expectedHostFingerprint || !applications.length ||
        (admin.apps && admin.apps.length !== applications.length) ||
        new Set(applications.map(({ artifact }) => artifact.app)).size !== applications.length)
      throw Error('Passive installation requires a pinned service account and unique release applications');
    const target = applicationTarget(admin, bundle);
    const paired = requirePairs || applications.some(item => item.requestOnly);
    for (const { artifact, nodeOptions, requestOnly } of applications) {
      const consumer = artifact.release?.runtimeOrigin?.consumer;
      if (!consumer || !validOrigin(artifact.release) || artifact.release.artifactSha256 !== artifact.tarballSha256 ||
          artifact.release.artifactBytes !== artifact.size || consumer.releaseId !== scope.releaseId || consumer.manifestSha256 !== scope.manifestSha256 ||
          consumer.app !== artifact.app || (admin.apps && !admin.apps.includes(artifact.app)))
        throw Error('Application does not belong to the published release placement');
      assertFrozenLaunch(artifact.launch, artifact.release);
      if (paired) {
        if (!requestOnly || !requestOnly.release?.runtimeOrigin) throw Error('Incomplete request-only installation group');
        assertFrozenLaunch(requestOnly.launch, requestOnly.release);
        const { launch, release: origin, ...archive } = requestOnly;
        if (origin.releaseId !== consumer.releaseId || origin.manifestSha256 !== consumer.manifestSha256 ||
            origin.runtimeOrigin?.producerApp !== artifact.app ||
            launch.mode !== 'bootstrap' || artifact.launch.mode !== 'bootstrap' || launch.file === artifact.launch.file ||
            launch.closureSha256 !== artifact.launch.closureSha256 ||
            !isDeepStrictEqual(artifact, { ...archive, launch: artifact.launch, release: { ...origin,
              runtimeOrigin: { ...origin.runtimeOrigin, entry: artifact.release?.runtimeOrigin?.entry } } }))
          throw Error('A request-only installation requires a distinct bootstrap from the same sealed artifact');
        assertRequestOnlyLaunch({ ...artifact, requestOnlyLaunch: launch });
      }
      releaseOptionsForEnv({ NODE_OPTIONS: nodeOptions });
    }
    return { owner, target };
  }

  /** A refused gateway upload has no retained installation paths. Only the
   * canonical pair can be proved without guessing a private collision suffix.
   * This path never enters deployToNode, even when a receipt is stale. */
  async verifyPublishedApplications(
    admin: DeployTarget, bundle: InstalledBundle, scope: PublicationScope,
    applications: readonly PublishedApplication[], checkRegistration: () => void,
  ): Promise<readonly VerifiedPair[]> {
    const { owner, target } = this.publicationBinding(admin, bundle, scope, applications, true);
    const checkOwner = async () => {
      const current = await this.inspectInstalledBundle(target);
      assertSameApplicationRuntime(owner, current.applicationRuntime);
      assertReleaseTarget(owner.target, current.applicationRuntime?.target);
      if (!isDeepStrictEqual(current.managed?.applicationAccount, target[serviceAccount]))
        throw Error('The registered deployment account changed');
      checkRegistration();
    };
    gatewayEndpoint(admin);
    const request = { protocol: 1, project: scope.project, releaseId: scope.releaseId, manifestSha256: scope.manifestSha256,
      ownerSha256: stackDefinitionFingerprint(owner), accountSha256: stackDefinitionFingerprint(target[serviceAccount]),
      members: applications.map(({ artifact, nodeOptions }) => ({ app: artifact.app, nodeOptions })) };
    const payload = Buffer.from(JSON.stringify(request)).toString('base64url');
    if (payload.length > 65536) throw Error('Oversized publication verification request');
    checkRegistration();
    return this.underLease(admin, `verify ${scope.project}/${scope.stack}`, async () => {
      await checkOwner();
      const reply = JSON.parse(await this.sshExec(target, 'omnitron --json fleet verify-published ' + payload, 600_000));
      const members = reply?.data?.members;
      if (reply?.ok !== true || reply.data?.protocol !== 1 || reply.data.requestSha256 !== stackDefinitionFingerprint(request) ||
          !Array.isArray(members) || members.length !== applications.length)
        throw Error('Invalid installed application proof');
      const hash = (value: unknown) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
      const verified = applications.map(({ artifact, nodeOptions, requestOnly }, index): VerifiedPair => {
        const directory = artifact.version + '-' + installationKey(artifact.release!, owner, nodeOptions);
        const requestDirectory = artifact.version + '-' + installationKey(requestOnly!.release!, owner, nodeOptions);
        const member = members[index];
        if (member?.app !== artifact.app || member.directory !== directory || member.requestDirectory !== requestDirectory ||
            requestDirectory === directory || !hash(member.treeSha256) || !hash(member.requestTreeSha256))
          throw Error('Invalid installed application proof for ' + artifact.app);
        return { app: artifact.app, directory, treeSha256: member.treeSha256, requestDirectory, requestTreeSha256: member.requestTreeSha256 };
      });
      await checkOwner();
      return verified;
    });
  }

  /** Expand only a published, admitted release in the registered service account.
   * The ordinary activation path rechecks the complete installation including its
   * tree digest. An installation receipt never records a successful launch. */
  async preparePublishedApplications(
    admin: DeployTarget, bundle: InstalledBundle, scope: PublicationScope,
    applications: readonly PublishedApplication[], checkRegistration: () => void,
    retained?: RetainedPublication,
  ): Promise<readonly PreparedMember[]> {
    const { owner, target } = this.publicationBinding(admin, bundle, scope, applications, false);
    checkRegistration();
    const installed: PreparedMember[] = [];
    const checkOwner = async () => {
      const current = await this.inspectInstalledBundle(target);
      if (retained && !isDeepStrictEqual(current.managed?.applicationAccount, target[serviceAccount]))
        throw Error('Retained application account changed');
      assertSameApplicationRuntime(owner, current.applicationRuntime);
    };
    await withDeploymentProgress(scope, () => this.underLease(admin, `prepare ${scope.project}/${scope.stack}`, async () => {
      await checkOwner();
      // A machine has one exclusive remote execution fence. Do not queue a
      // second writer behind an extraction that can outlive the guard wait.
      // A second Files preparation for the same source cannot replace an
      // already committed pair. Validate its entire directory map before
      // reaching any installation, including the first application.
      const prior = new Map<string, PreparedMember>();
      if (retained) {
        const { members, accountDigest } = retained.applications;
        const hash = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
        if (!hash(retained.digest) || accountDigest !== stackDefinitionFingerprint(target[serviceAccount]) ||
            !Array.isArray(members) || members.length !== applications.length ||
            applications.some(item => !!item.requestOnly !== (retained.pair !== null)))
          throw Error('Retained application account or authority changed');
        const paths = applications.map(({ artifact, nodeOptions, requestOnly }) => {
          const member = members.find(item => item.app === artifact.app);
          const base = (item: ArtifactInfo) => item.version + '-' + installationKey(item.release!, owner, nodeOptions);
          if (!member || typeof member.directory !== 'string' || !matchesInstallation(member.directory, base(artifact)) ||
              !hash(member.treeSha256) || (!requestOnly && (member.requestDirectory !== undefined || member.requestTreeSha256 !== undefined)))
            throw Error('Retained application directory or tree changed');
          prior.set(member.app, member);
          const primary = { app: member.app, directory: member.directory };
          if (!requestOnly) return primary;
          const canonical = base(requestOnly);
          // Legacy records retained just the primary plus the hash of both
          // names. Only a canonical second path can be reconstructed. The
          // original group digest must prove it before any node call.
          const requestDirectory = member.requestDirectory === undefined ? canonical : member.requestDirectory;
          if (typeof requestDirectory !== 'string' || !matchesInstallation(requestDirectory, canonical) ||
              (member.requestDirectory === undefined ? member.requestTreeSha256 !== undefined : !hash(member.requestTreeSha256)))
            throw Error('Retained request-only installation changed');
          return { ...primary, requestDirectory };
        });
        if (retained.pair !== null) {
          const { installationDigest } = await import('../project/managed-handoff.js');
          if (installationDigest({ release: scope.releaseId, manifestSha256: scope.manifestSha256, prepared: retained.digest }, paths) !== retained.pair)
            throw Error('Retained installation pair changed before preparation');
        }
      }
      const install = async (artifact: ArtifactInfo, nodeOptions: string, primary?: ReleaseLaunch) => {
        checkRegistration();
        const previous = prior.get(artifact.app);
        const member = primary ? previous?.requestDirectory && previous.requestTreeSha256 && {
          app: previous.app, directory: previous.requestDirectory, treeSha256: previous.requestTreeSha256,
        } : previous;
        const result = await this.deployToNode(target, artifact, scope.project, {
          startAfterInstall: false, launchEnv: { NODE_OPTIONS: nodeOptions }, [batchProbe]: { owner, compareRunning: false,
            ...(retained && { verifyOnly: true }), ...(member && { member }) },
          ...(primary && { [requestOnlyFor]: primary }),
        });
        if (result.status !== 'success' || !result.directory || result.migrationNode !== owner.executable || !result.treeSha256 ||
            (member && (result.directory !== member.directory || result.treeSha256 !== member.treeSha256)))
          throw Error('Passive installation failed for ' + artifact.app + ': ' + (result.error ?? 'missing installation proof'));
        return { directory: assertRemotePathSegment('application directory', result.directory), treeSha256: result.treeSha256 };
      };
      for (const { artifact, nodeOptions, requestOnly } of applications) {
        const { directory, treeSha256 } = await install(artifact, nodeOptions);
        const listener = requestOnly && await install(requestOnly, nodeOptions, artifact.launch);
        if (listener?.directory === directory) throw Error('A passive bootstrap requires a separate installation');
        installed.push({ app: artifact.app, directory, treeSha256,
          ...(listener && { requestDirectory: listener.directory, requestTreeSha256: listener.treeSha256 }) });
      }
      await checkOwner();
      checkRegistration();
    }));
    return installed;
  }

  /**
   * Deploy artifacts to all nodes in a stack (parallel).
   */
  async deployToStack(
    targets: DeployTarget[],
    artifacts: ArtifactInfo[],
    project: string,
    options?: {
      concurrency?: number;
      /**
       * The app definitions these artifacts belong to.
       *
       * Without them a node receives artifacts and never learns what to do
       * with them: its daemon says `No projects registered` and
       * `omnitron restart main` answers `Unknown app: main`. Optional so the
       * existing callers keep working, and every one of them should pass it.
       */
      apps?: readonly import('../config/types.js').IEcosystemAppEntry[];
      /**
       * What each app connects to, resolved by this master for this node.
       *
       * Per app rather than as an infrastructure block: a block is a stack
       * the node PROVISIONS, and writing one made the node build a second
       * complete set of containers beside the master's and sweep the
       * master's away. See `NodeConfigInput.appEnv`.
       */
      appEnv?: Readonly<Record<string, Record<string, string>>> | undefined;
      managedServiceGroups?: import('../config/types.js').IStackConfig['managedServiceGroups'];
      /** Explicit normalized ownership; absence never authorizes filesystem discovery. */
      migrations?: readonly MigrationRequest[];
      /** The source stack that owns these applications. */
      stack?: string | undefined;
      /** Derived from the admitted gateway declaration. */
      gatewayNeedsHostTcp?: boolean;
      /** Controller-pinned owner of an application-only replacement. */
      preservedOwner?: string;
      /** Controller-private Files output for this exact selected source. */
      prepared?: PreparedApplications;
      confirmLease?: () => Promise<void>;
      /** Ship and restart every app past the node's record — `stack start --reinstall`. */
      force?: boolean | undefined;
      /** The project's alert sink, for the node's own alert engine — see `NodeConfigInput.alertSink`. */
      alertSink?: import('../config/types.js').IAlertSink | undefined;
    },
  ): Promise<DeployResult[]> {
    if (options?.apps?.length) {
      if (!options.stack) throw new Error('Application deployment requires an explicit source stack before transferring artifacts');
      stackExecutionKey({ project, stack: options.stack });
    }
    const migrations = options?.migrations ?? [];
    const prepared = options?.prepared;
    const directories = new Map<string, PreparedMember>();
    if (prepared !== undefined) {
      const apps = options?.apps;
      if (!Array.isArray(prepared?.members) || options?.force || !apps?.length || targets.length !== 1 ||
          !targets[0]?.expectedHostFingerprint || prepared.members.length !== artifacts.length || apps.length !== artifacts.length)
        throw Error('Prepared applications require a complete pinned release placement');
      for (const member of prepared.members) {
        if (!member?.app || typeof member.directory !== 'string' || directories.has(member.app) ||
            typeof member.treeSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(member.treeSha256))
          throw Error('Invalid prepared application directory list');
        assertRemotePathSegment('application directory', member.directory);
        directories.set(member.app, member);
      }
      const names = new Set(apps.map(app => app.name));
      if (names.size !== apps.length || artifacts.some(a => !a.release || !directories.has(a.app) || !names.delete(a.app)))
        throw Error('Prepared applications differ from the selected release placement');
    }
    if (options?.preservedOwner !== undefined && (!/^[a-f0-9]{64}$/.test(options.preservedOwner) || targets.length !== 1 ||
        !options.apps?.length || migrations.length || options.gatewayNeedsHostTcp || !artifacts.length || artifacts.some(a => !a.release)))
      throw Error('A preserved deployment requires immutable applications, one owner and no infrastructure changes');
    validateMigrationOwners(migrations, options?.apps ?? []);
    const pendingOwners = migrationOwners(migrations);
    targets = orderMigrationPlacements(migrations, targets.map(target => ({ target,
      apps: (options?.apps ?? []).filter(app => !target.apps || target.apps.includes(app.name)),
    }))).map(placement => placement.target);
    const destinations = migrations.map(request => {
      if (!artifacts.some(artifact => artifact.app === request.app)) throw Error(`No artifact for migration owner ${request.app}`);
      const app = options?.apps?.find(entry => entry.name === request.app);
      if (!app) throw Error(`Missing migration owner ${request.app}`);
      const env = { ...app.env, ...options?.appEnv?.[request.app] };
      const database = migrationDatabaseEnvironment(request.app, env['DATABASE_URL'] ?? '', request.database, request.mode);
      if (request.mode === 'config' && !artifacts.find(artifact => artifact.app === request.app)?.release)
        throw Error(`Explicit migration config for ${request.app} requires a verified release artifact`);
      return { app: request.app, database };
    });
    validateMigrationDestinations(destinations);
    const concurrency = options?.concurrency ?? 3;
    const results: DeployResult[] = [];

    // Build deployment matrix: each app to each node (or node-specific apps)
    const tasks: Array<{ target: DeployTarget; artifact: ArtifactInfo }> = [];
    const owners = new Map<DeployTarget, ApplicationRuntime>();
    targets = [...targets];
    for (const [index, admin] of targets.entries()) {
      const assigned = artifacts.filter(artifact => !admin.apps || admin.apps.includes(artifact.app));
      if (prepared && assigned.length !== artifacts.length) throw Error('Incomplete prepared application placement');
      let target = admin;
      if (assigned.some(artifact => artifact.release)) {
        const bundle = await this.inspectInstalledBundle(admin);
        assertResidentApplicationRuntime(bundle.applicationRuntime);
        if (options?.preservedOwner && stackDefinitionFingerprint(bundle.applicationRuntime) !== options.preservedOwner)
          throw Error('The execution owner changed before preserved application delivery');
        target = applicationTarget(admin, bundle);
        if (prepared && (!target[serviceAccount] || stackDefinitionFingerprint(target[serviceAccount]) !== prepared.accountDigest))
          throw Error('Prepared application account changed');
        if (target[serviceAccount] && assigned.some(artifact => !artifact.release))
          throw Error('A dedicated service account requires a verified release for every assigned application');
        targets[index] = target;
        owners.set(target, bundle.applicationRuntime);
      }
      for (const artifact of assigned) tasks.push({ target, artifact });
    }

    // Execute with concurrency limit
    const executing = new Set<Promise<void>>();
    for (const task of tasks) {
      const promise = (async () => {
        // Install only when the definitions are coming: the app cannot be
        // started before the node knows it exists.
        const owner = owners.get(task.target);
        const member = directories.get(task.artifact.app);
        const result = await this.deployToNode(task.target, task.artifact, project, {
          startAfterInstall: !options?.apps?.length,
          ...(owner && options?.apps?.length && !options.force && task.target.expectedHostFingerprint && task.target[serviceAccount] &&
            { [batchProbe]: { owner, compareRunning: !options.preservedOwner, ...(member && { member }) } }),
          ...(task.artifact.release ? { launchEnv: {
            ...options?.apps?.find(app => app.name === task.artifact.app)?.env,
            ...options?.appEnv?.[task.artifact.app],
          } } : {}),
          ...(options?.force === true ? { force: true } : {}),
        });
        results.push(result);
      })();

      executing.add(promise);
      promise.finally(() => executing.delete(promise));

      if (executing.size >= concurrency) {
        await Promise.race(executing);
      }
    }

    await Promise.all(executing);

    // Tell each node what it now has. After the transfers, because a config
    // naming an artifact that has not landed yet is a config the node will
    // fail on — and only for the apps that actually arrived, which is what
    // `results` knows and the artifact list does not.
    if (options?.apps?.length) {
      for (const target of targets) {
        // The SAME key `deployToNode` builds — `host:daemonPort`. Comparing
        // against the SSH port here matched nothing, so the registration and
        // the start phase would both have run over an empty list and reported
        // nothing wrong.
        const nodeKey = `${target.host}:${target.daemonPort ?? 9700}`;
        const batch = results.filter(r => r.node === nodeKey);
        const landed = batch
          .filter(r => r.status === 'success')
          .map((r) => ({ app: r.app, version: r.version, ...(artifacts.find(a => a.app === r.app)?.launch ? { launch: artifacts.find(a => a.app === r.app)!.launch } : {}), ...(r.migrationNode ? { migrationNode: r.migrationNode } : {}), ...(r.directory ? { directory: r.directory } : {}) }));
        const expected = tasks.filter(task => task.target === target).length;
        // The explicit owners are co-located and ordered first. A failed
        // transfer or missing migration result must also fence later readers.
        const missingOwner = [...pendingOwners].some(app => !landed.some(entry => entry.app === app));
        if (landed.length !== expected || missingOwner) {
          for (const result of batch) {
            if (result.status !== 'success') continue;
            result.status = 'failed';
            result.error = missingOwner ? 'Shared migration owner unconfirmed; candidate applications were not activated'
              : 'Another artifact failed installation; existing node configuration and processes were retained';
            this.emitProgress(nodeKey, result.app, 'failed', 75, result.error);
          }
          if (batch.length === expected && batch.every(result => result.status === 'failed')) {
            for (const result of batch) result.installationIncomplete = true;
          }
          continue;
        }
        // Do not publish a new boot configuration until every candidate is installed and migrated.
        if (migrations.length) await options.confirmLease?.();
        const migrationFailed = options.preservedOwner ? new Map<string, string>() :
          await this.migrateNodeApps(target, project, landed, migrations.filter(request => landed.some(entry => entry.app === request.app)), artifacts,
            Object.fromEntries(options.apps.map(app => [app.name, { ...app.env, ...options.appEnv?.[app.name] }])), owners.get(target), directories);
        if (migrationFailed.size) {
          const causes = [...migrationFailed].map(([app, message]) => `${app}: ${message}`).join('; ');
          for (const result of results.filter(r => r.node === nodeKey && r.status === 'success')) {
            result.status = 'failed'; result.error = `Database migration phase incomplete; candidate applications were not activated. ${causes}`;
            this.emitProgress(nodeKey, result.app, 'failed', 80, result.error);
          }
          continue;
        }
        let registration: NodeRegistration;
        try { registration = await this.registerNodeApps(target, project, options.apps, landed, options.appEnv, options.alertSink, options.stack,
          owners.get(target), !!options.preservedOwner, options.confirmLease, options.managedServiceGroups); }
        catch (error) {
          for (const result of results.filter(r => r.node === nodeKey && r.status === 'success')) {
            result.status = error instanceof NodeRegistrationUnconfirmed ? 'unconfirmed' : 'failed';
            result.error = error instanceof NodeRegistrationUnconfirmed ? error.message : `Node registration failed: ${(error as Error).message}`;
            this.emitProgress(nodeKey, result.app, result.status, 85, result.error);
          }
          continue;
        }

        // And the path from the gateway to them, which is the one crossing
        // no configuration can open by itself. See `gateway-reachability`.
        if (options.stack && options.gatewayNeedsHostTcp) await this.openGatewayPath(administrativeTarget(target), project, options.stack);

        // What the node is running right now, asked once for the whole node
        // rather than once per app: the decision below needs it for every
        // app, and `omnitron status --json` answers about all of them.
        const expectedOwner = owners.get(target);
        const registeredStart = registration.startedFrom !== undefined && !!expectedOwner;
        if (options.preservedOwner && !registeredStart)
          throw new NodeRegistrationUnconfirmed('Preserved application launch has no registration receipt');
        const observed = registeredStart ? await this.deploymentInventory(target, project, expectedOwner) : null;
        const runningNow = registeredStart ? onlineNodeApps(observed) : await this.appsOnline(target, project);

        // Now that the node knows what these apps are, start them. Their
        // result is upgraded in place, so a caller reading `results` sees
        // running apps rather than installed files.
        for (const entry of landed) {
          const result = results.find((r) => r.app === entry.app && r.node === nodeKey);
          if (!result) continue;
          const origin = artifacts.find(artifact => artifact.app === entry.app)?.release;
          if (options.preservedOwner && !origin)
            throw new NodeRegistrationUnconfirmed('Preserved application launch has no immutable origin');
          const existing = observed?.get(entry.app);
          if (registeredStart && origin) {
            const prior = registration.startedFrom ? registration.startedFrom.get(entry.app) : null;
            const action = registeredReleaseAction(project, entry.app, origin, registration.changed, prior, existing);
            if (action === 'confirmed') {
              await this.recordRunningArtifact(target, artifactDirOnNode(project, entry.app, entry.directory ?? entry.version), entry.app, result.checksum);
              this.emitProgress(result.node, entry.app, 'success', 100, 'Stack start confirmed this running release generation');
              continue;
            }
            if (action === 'unconfirmed' || options.preservedOwner) {
              result.status = 'unconfirmed';
              result.error = 'The node acknowledged stack start. The running release generation could not be confirmed. Inspect stack status before retrying.';
              this.emitProgress(result.node, entry.app, result.status, 90, result.error);
              continue;
            }
          }

          // An app whose artifact did not move, whose configuration did not
          // move, and which is running, has nothing that a restart would
          // change — and a restart is downtime. See `decideRedeploy`.
          const decision = decideRedeploy({
            // `unchanged` is set by `deployToNode` when the node's recorded
            // checksum matched the artifact's; anything else means files
            // were written.
            artifactChanged: result.unchanged === true ? false : true,
            online: runningNow.has(entry.app),
            configChanged: registration.changed || (registeredStart && !!origin),
          });
          if (decision.action === 'leave') {
            this.emitProgress(result.node, entry.app, 'success', 100, 'Running — nothing to change');
            this.logger.info(
              { node: result.node, app: entry.app, version: entry.version, because: decision.because },
              'Left running — this deployment changes nothing for this app',
            );
            continue;
          }

          if (expectedOwner) {
            try { assertSameApplicationRuntime(expectedOwner, (await this.inspectInstalledBundle(target)).applicationRuntime); }
            catch (error) {
              result.status = 'unconfirmed'; result.error = (error as Error).message;
              this.emitProgress(result.node, entry.app, result.status, 90, result.error);
              continue;
            }
          }
          const started = await this.signalRemoteDaemon(target, entry.app);
          let health = { online: false, detail: started.detail };
          if (started.ok && existing && origin && expectedOwner) {
            const current = (await this.deploymentInventory(target, project, expectedOwner))?.get(entry.app);
            health = { online: registeredReleaseAction(project, entry.app, origin, true, existing, current) === 'confirmed',
              detail: 'Requested release generation is unconfirmed' };
          } else if (started.ok) health = await this.verifyHealth(target, entry.app, project);
          if (!health.online && started.ok && registeredStart && origin) {
            result.status = 'unconfirmed'; result.error = health.detail;
            this.emitProgress(result.node, entry.app, 'unconfirmed', 90, result.error);
            continue;
          }
          if (health.online) {
            await this.recordRunningArtifact(
              target,
              artifactDirOnNode(project, entry.app, entry.directory ?? entry.version),
              entry.app,
              result.checksum,
            );
            this.emitProgress(result.node, entry.app, 'success', 100, 'Running');
            // Said, because its opposite is. «Left running» above logs when
            // this deployment leaves an application alone; restarting one
            // logged nothing at all, so a log full of six «Left running»
            // lines and a log of six silent restarts differ only by the
            // absence of something — and absence is what a reader cannot
            // see. Measured 2026-09-22: six artifacts delivered and every
            // application restarted, with nothing in the log between
            // «Opened the gateway's path» and «Stack started» to say so.
            this.logger.info(
              {
                node: result.node,
                app: entry.app,
                version: entry.version,
                because: decision.because,
              },
              'Restarted onto the artifact this deployment installed',
            );
            continue;
          }

          // Installed and not running is a failure, and it is the state this
          // fleet reported as success for as long as it has existed.
          result.status = 'failed';
          result.error = `artifact installed, app not running: ${started.ok ? health.detail : started.detail}`;
          this.emitProgress(result.node, entry.app, 'failed', 90, result.error);
          this.logger.error(
            { node: result.node, app: entry.app, version: entry.version, detail: result.error },
            'Artifact installed, but the app is not running on the node',
          );
        }
        // A lost registration acknowledgement also stops a shared wave.
        if (pendingOwners.size && batch.every(result => result.status === 'success')) {
          for (const result of batch) if (pendingOwners.has(result.app)) result.migrationsVerified = true;
          pendingOwners.clear();
        }
      }
    }

    return results;
  }

  /**
   * Give a node the config that tells it what to run.
   *
   * Written, then registered. Registering a path with no config in it leaves
   * the daemon with a project it cannot read, which reports as a broken
   * project rather than a missing file.
   *
   * Reported and not thrown: artifacts that transferred are on the node
   * either way, and failing the whole deployment over the registration would
   * discard a transfer that succeeded. The operator needs to know the apps
   * are not runnable, which is what the error says.
   */
  /**
   * Let the gateway reach the applications it proxies to.
   *
   * The gateway is a container and the apps are host processes, so every
   * `/api/*` request crosses out of docker and into the host's INPUT chain.
   * On a hardened host that chain drops it, and the gateway answers a
   * correct, unhelpful `503` three seconds later while the upstream it could
   * not reach is listening and healthy on the same machine.
   *
   * Measured on the test node with everything else already right: apps on
   * `0.0.0.0:3001-3007`, answering `404` to the host itself, timing out from
   * the gateway, `ufw` active with `22/tcp` its only rule and INPUT policy
   * DROP.
   *
   * Derived, not configured: the subnet comes from the network the gateway
   * is actually on, so a stack cannot be given a rule for the wrong one, and
   * a subnet that is not a private range is refused outright rather than
   * turned into a firewall rule nobody can explain.
   *
   * Never fatal. A host whose firewall cannot be read is a host that gets a
   * message; stopping a deployment over it would trade a visible 503 for an
   * invisible one.
   */
  private async openGatewayPath(target: DeployTarget, project: string, stack: string): Promise<void> {
    const network = `${project}-${stack}_default`;
    try {
      // No `2>/dev/null || true`: a network that cannot be inspected is the
      // reason the path stays shut, and discarding it leaves an operator
      // with a 503 and no sentence. The failure is caught below and named.
      const subnet = (
        await this.sshExec(
          target,
          `docker network inspect ${shellEscape(network)} --format '{{range .IPAM.Config}}{{.Subnet}}{{end}}'`,
        )
      ).trim();
      if (!subnet) {
        this.logger.warn(
          { node: target.host, network },
          'The stack network reports no subnet — the gateway’s path to the applications was left as it was',
        );
        return;
      }

      const rule = reachabilityRule(subnet, project, stack);
      if (!rule) {
        this.logger.warn(
          { node: target.host, network, subnet },
          'Refusing to open a path from this subnet — it is not a private range',
        );
        return;
      }

      const outcome = (await this.sshExec(target, reachabilityCommand(rule))).trim();
      if (outcome === 'allowed') {
        this.logger.info(
          { node: target.host, subnet: rule.subnet, ports: `${rule.fromPort}-${rule.toPort}` },
          'Opened the gateway’s path to the applications on this host',
        );
      } else if (outcome === 'failed') {
        this.logger.error(
          { node: target.host, subnet: rule.subnet },
          'Could not open the gateway’s path — every /api/* request will answer 503 while the apps are healthy',
        );
      } else if (outcome.startsWith('ufw-unreadable')) {
        // Not `ufw-inactive`: nothing is known about the firewall, and if it
        // is active it is dropping the gateway's traffic right now.
        this.logger.warn(
          { node: target.host, subnet: rule.subnet, reason: outcome.slice('ufw-unreadable'.length).replace(/^:\s*/, '') },
          'Could not read the node’s firewall — if it is active, the gateway’s path to the applications is closed and /api/* will answer 503',
        );
      }
    } catch (err) {
      this.logger.warn(
        { node: target.host, network, error: (err as Error).message.slice(0, 200) },
        'Could not check the gateway’s path to the applications',
      );
    }
  }

  /** Explicit owners only. Preflight every program and destination before the first
   * migration; recheck sealed origin immediately before execution. No discovery,
   * source fallback or retry after an ambiguous database outcome. */
  private async migrateNodeApps(
    target: DeployTarget,
    project: string,
    landed: ReadonlyArray<{ app: string; version: string; directory?: string; migrationNode?: string }>,
    requests: readonly MigrationRequest[],
    artifacts: readonly ArtifactInfo[],
    appEnv: Readonly<Record<string, Record<string, string>>>,
    expectedOwner?: ApplicationRuntime,
    prepared?: ReadonlyMap<string, PreparedMember>,
  ): Promise<Map<string, string>> {
    const failed = new Map<string, string>();
    const planned: Array<{ request: MigrationRequest; directory: string; script: string;
      node?: string; env: Record<string, string>; verify?: () => Promise<void>; verifiedRoot?: string }> = [];
    let runtime: InstalledBundle['applicationRuntime'];
    for (const request of requests) {
      try {
        const entry = landed.find(candidate => candidate.app === request.app);
        if (!entry) throw Error(`Migration owner ${request.app} did not install`);
        const directory = artifactDirOnNode(project, entry.app, entry.directory ?? entry.version);
        const script = `${directory}/${request.release}`;
        const artifact = artifacts.find(candidate => candidate.app === entry.app);
        let verify: (() => Promise<void>) | undefined;
        let nodeOptions = '', environmentApp = request.app;
        if (artifact?.release) {
          runtime ??= (await this.inspectInstalledBundle(target)).applicationRuntime;
          if (expectedOwner) assertSameApplicationRuntime(expectedOwner, runtime);
          if (!runtime || runtime.executable !== entry.migrationNode) throw Error('Migration execution runtime changed');
          const binding = runtime, origin = artifact.release;
          nodeOptions = releaseOptionsForEnv(appEnv[request.app]);
          environmentApp = origin.runtimeOrigin?.producerApp ?? request.app;
          verify = async () => {
            const member = prepared?.get(request.app);
            const command = installedReleaseCheckCommand(directory, origin, binding, nodeOptions, member && { expectedTree: member.treeSha256 });
            if ((await this.sshExec(target, command, 120_000)).trim() !== 'verified')
              throw Error(`Migration release origin changed for ${request.app}`);
          };
          await verify();
        } else if (request.mode === 'config') throw Error('Explicit migration config requires a verified release artifact');
        const database = migrationDatabaseEnvironment(environmentApp, appEnv[request.app]?.['DATABASE_URL'] ?? '', request.database, request.mode);
        // test -f alone accepts escaping parent symlinks. Every path component must
        // identify the physical program inside the selected artifact directory.
        const check = `const fs=require('node:fs');if(fs.realpathSync(${JSON.stringify(directory)})!==${JSON.stringify(directory)}||fs.realpathSync(${JSON.stringify(script)})!==${JSON.stringify(script)})process.exit(1)`;
        const executable = entry.migrationNode ? `env -u NODE_OPTIONS -u NODE_PATH ${shellEscape(entry.migrationNode)}` : 'node';
        const present = await this.sshExec(target, `test -f ${shellEscape(script)} && ${executable} -e ${shellEscape(check)} && echo yes || echo no`);
        if (present.trim() !== 'yes') throw Error(`Declared migration program is unavailable: ${request.app}/${request.release}`);
        const env = { ...appEnv[request.app], ...database.env, ...(artifact?.release ? { NODE_OPTIONS: nodeOptions, NODE_PATH: '' } : {}) };
        if (request.mode === 'config') {
          const preflight = prepareRemoteMigration({ cwd: directory, script, mode: 'config', validate: true,
            ...(artifact?.release ? { verifiedRoot: directory } : {}),
            ...(entry.migrationNode ? { node: entry.migrationNode } : {}) }, env);
          const checked = await this.sshExec(target, preflight.command, 60_000, preflight.stdin);
          if (!preflight.confirmation || migrationOutput(checked).at(-1) !== preflight.confirmation)
            throw Error('The migration owner did not confirm the configuration');
        }
        planned.push({ request, directory, script, ...(entry.migrationNode ? { node: entry.migrationNode } : {}),
          ...(artifact?.release ? { verifiedRoot: directory } : {}),
          env, ...(verify ? { verify } : {}) });
      } catch (error) {
        const message = redactDiagnosticText((error as Error).message);
        failed.set(request.app, message);
        this.logger.error({ node: target.host, app: request.app, database: request.database, error: message },
          'Migration preparation failed — no database migrations were executed');
      }
    }
    if (failed.size) return failed;
    for (const item of planned) {
      const { request } = item;
      this.emitProgress(`${target.host}:${target.daemonPort ?? 9700}`, request.app, 'installing', 75,
        `Applying ${request.service}/${request.database} migrations...`);
      let submitted = false;
      try {
        await item.verify?.();
        const migration = prepareRemoteMigration({ cwd: item.directory, script: item.script, mode: request.mode,
          ...(item.verifiedRoot ? { verifiedRoot: item.verifiedRoot } : {}),
          ...(item.node ? { node: item.node } : {}) }, item.env);
        const timeout = migrationExecutionTimeout(request.migrationTimeoutMs);
        submitted = true;
        const said = await this.sshExec(target, migration.command, timeout, migration.stdin);
        const lines = migrationOutput(said);
        if (request.mode === 'config' && (!migration.confirmation || lines.pop() !== migration.confirmation))
          throw Error('The migration owner did not confirm the resulting schema history');
        for (const line of lines.map(redactDiagnosticText))
          this.logger.info({ node: target.host, app: request.app, database: request.database, line }, 'Migration said');
        this.logger.info({ node: target.host, app: request.app, database: request.database }, 'Database migrations applied on the node');
      } catch (error) {
        const message = redactDiagnosticText((error as Error).message);
        const diagnostic = submitted
          ? `${message}. Check active migration sessions and the ${request.service}/${request.database} migration ledger before retrying; the database may already have committed changes.`
          : message;
        failed.set(request.app, diagnostic);
        this.logger.error({ node: target.host, app: request.app, database: request.database, error: message },
          'Migration phase did not finish on the node');
        break;
      }
    }
    return failed;
  }

  /**
   * Write the node's app definitions, and say whether they changed.
   *
   * The caller decides whether to restart the applications, and "the
   * configuration moved" is half of that decision — identical files with a
   * different environment is a different deployment. Compared by the hash of
   * the rendered body against one written beside it, rather than by reading
   * the file back: the body holds every generated credential on the node,
   * and it should cross the wire once, in the direction it has to.
   */
  private async registerNodeApps(
    target: DeployTarget,
    project: string,
    apps: readonly import('../config/types.js').IEcosystemAppEntry[],
    landed: ReadonlyArray<{ app: string; version: string; directory?: string; launch?: import('../release/manifest.js').ReleaseLaunch }>,
    appEnv?: Readonly<Record<string, Record<string, string>>> | undefined,
    alertSink?: import('../config/types.js').IAlertSink | undefined,
    sourceStack?: string,
    expectedOwner?: ApplicationRuntime,
    preserve = false,
    confirmLease?: () => Promise<void>,
    managedServiceGroups?: import('../config/types.js').IStackConfig['managedServiceGroups'],
  ): Promise<NodeRegistration> {
    if (landed.length === 0) {
      this.logger.warn({ host: target.host, project }, 'No artifact reached this node — nothing to register');
      return { changed: false };
    }

    if (!sourceStack) throw new Error('Node registration requires an explicit source stack');
    const { renderNodeAppConfig } = await import('../project/node-app-config.js');
    const dir = `/opt/omnitron/projects/${assertRemotePathSegment('project name', project)}`;
    const body = renderNodeAppConfig({
      project,
      artifactRoot: '/opt/omnitron/artifacts',
      sourceStack,
      apps,
      artifacts: landed,
      managedServiceGroups,
      appEnv,
      alertSink,
    });

    const operation = crypto.randomUUID();
    let published = false, publicationAttempted = false, activationSubmitted = false;
    try {
      if (expectedOwner) assertSameApplicationRuntime(expectedOwner, (await this.inspectInstalledBundle(target)).applicationRuntime);
      const publication = prepareNodeConfigPublication({ directory: dir, project, body, operation, artifacts: landed });
      await confirmLease?.();
      publicationAttempted = true;
      const result = await this.sshExec(target, publication.command, 60_000, publication.stdin);
      published = true;
      const { changed } = JSON.parse(result.trim()) as { changed: boolean };
      const added = await this.sshExec(target, `omnitron project add ${shellEscape(project)} ${shellEscape(dir)} 2>&1`);

      // Registering the project is not starting it. The node reads the
      // definitions and waits: measured, `omnitron status` answered
      // `appsTotal: 0` with all six apps listed in the file it had just been
      // given, and `omnitron restart main` still said `Unknown app: main`.
      //
      // `startStack` is how a project's apps are started, which is why the
      // generated config carries a stack for them to be in.
      const { NODE_STACK } = await import('../project/node-app-config.js');

      // ...and whether it has to be told at all. This command starts
      // everything the node's config lists, so it overruled the per-app
      // decision taken below it — measured 2026-09-22, six «Left running»
      // lines about six applications this same deployment had restarted
      // twenty seconds earlier. See `decideNodeStackStart`.
      const prior = expectedOwner ? await this.deploymentInventory(target, project, expectedOwner) : null;
      const start = decideNodeStackStart({
        configChanged: changed,
        apps: landed.map((l) => l.app),
        online: expectedOwner ? onlineNodeApps(prior) : await this.appsOnline(target, project),
      });
      if (expectedOwner) assertSameApplicationRuntime(expectedOwner, (await this.inspectInstalledBundle(target)).applicationRuntime);
      // Older project-add clients printed a refusal and exited zero.
      if (/\bno .*found\b|\bfailed\b|\berror\b|not found|cannot/i.test(added)) {
        throw new Error('Node CLI refused project registration');
      }
      if (preserve && (start.action !== 'start' || !expectedOwner || !prior || onlineNodeApps(prior).size))
        throw Error('The retained application allocation is no longer stopped');
      if (start.action === 'start') {
        // The controller's review covers the immutable source. Only the recipient can
        // bind its generated application-only registration to the installed paths.
        let review: string | undefined;
        if (preserve) {
          const command = ['omnitron', '--json', 'stack', 'start', shellEscape(project), shellEscape(NODE_STACK),
            '--dry-run', '--infrastructure', 'preserve'].join(' ');
          const response = JSON.parse(await this.sshExec(target, command, LONG_REQUEST_TIMEOUT));
          const report = response?.data as import('../shared/dto/project.js').StackStartReview | undefined;
          if (response?.ok !== true || !report?.digest || report.targets?.length !== 1 || report.targets[0]?.node !== 'local' ||
              report.targets[0].applicationOnly !== true || !report.selection?.workingTree || report.selection.release ||
              readPreservationReview(report, { project, stack: NODE_STACK, workingTree: true }).status !== 'verified')
            throw Error('The receiver did not verify its generated application-only registration');
          review = report.digest;
          assertSameApplicationRuntime(expectedOwner!, (await this.inspectInstalledBundle(target)).applicationRuntime);
        }
        try { await confirmLease?.(); }
        catch (error) {
          // A different writer may already own the node. Do not restore the
          // previous registration or submit a start without the same lease.
          throw new NodeRegistrationUnconfirmed('Deployment lease unconfirmed after publication', { cause: error });
        }
        activationSubmitted = true;
        let receipt: string;
        try {
          receipt = await this.sshExec(target, nodeStackActivationCommand(dir, operation, project, NODE_STACK, false, review), LONG_REQUEST_TIMEOUT + 30_000);
        } catch {
          // This command only reads the first request's result on the same node.
          receipt = await this.sshExec(target, nodeStackActivationCommand(dir, operation, project, NODE_STACK, true, review));
        }
        const issue = nodeStackActivationIssue(receipt, operation, project, NODE_STACK, landed.map(entry => entry.app));
        if (issue) throw new NodeRegistrationUnconfirmed(issue);
      }

      this.logger.info(
        {
          host: target.host,
          project,
          dir,
          apps: landed.map((l) => l.app),
          changed,
          started: start.action === 'start',
          because: start.because,
          operation,
        },
        start.action === 'start'
          ? 'The node now knows what to run'
          : 'The node is already running these apps with this configuration — its stack was not restarted',
      );
      return { changed, ...(activationSubmitted && expectedOwner && { startedFrom: prior }) };
    } catch (err) {
      if (activationSubmitted || err instanceof NodeRegistrationUnconfirmed || (err as { code?: string } | null)?.code === 'EXECUTION_OUTCOME_UNKNOWN') {
        const detail = err instanceof NodeRegistrationUnconfirmed ? ` ${err.message}.` : '';
        const message = `Node registration ${operation} is unconfirmed.${detail} Inspect omnitron stack progress ${project} ${sourceStack} and omnitron stack status ${project} ${sourceStack} before retrying.`;
        this.logger.warn({ host: target.host, project, operation }, message);
        throw new NodeRegistrationUnconfirmed(message, { cause: err });
      }
      this.logger.error(
        { host: target.host, project, dir, error: (err as Error).message },
        'Could not tell the node what to run — its artifacts are installed and its daemon does not know the apps',
      );
      // Restore durable boot definitions if publication or registration was interrupted.
      // Do not claim process rollback: some applications may already have started.
      try {
        if (publicationAttempted) {
          await confirmLease?.();
          await this.sshExec(target, restoreNodeConfigCommand(dir, operation));
        }
        if (published) await this.sshExec(target, `omnitron project add ${shellEscape(project)} ${shellEscape(dir)} 2>&1`);
      } catch (restoreError) {
        throw new Error(`Registration and configuration recovery failed; inspect ${dir}/.registration-${operation}`, { cause: restoreError });
      }
      throw err;
    }
  }

  /**
   * Provision a remote node as a slave daemon.
   *
   * Full bootstrap sequence:
   *   1. Install Node.js/Bun if missing
   *   2. Install omnitron CLI globally
   *   3. Generate slave omnitron.config.ts with role:'slave' + master address
   *   4. Start omnitron daemon on the remote node
   *
   * After this, the node runs an autonomous slave daemon that:
   * - Supervises apps locally
   * - Collects all metrics/logs/events
   * - Syncs to master when connectivity is available
   *
   * @param masterHost - The master daemon's reachable address (from slave's perspective)
   * @param masterPort - The master daemon's fleet TCP port
   */
  async provisionSlaveNode(
    target: DeployTarget,
    /**
     * Where this node should dial to reach the master, or null when there is
     * nowhere — a master behind NAT, which is where remote stacks are
     * started from.
     *
     * Null is not a failure. Replication is master-PULL: the master opens
     * the connection, over SSH when the node's daemon port is closed, and
     * drains the node's buffer. `omnitron up --slave` takes the address
     * optionally for exactly this reason.
     */
    masterHost: string | null,
    masterPort: number,
    project: string,
    options: ProvisionOptions = {},
  ): Promise<boolean> {
    const nodeKey = `${target.host}:${target.daemonPort ?? 9700}`;

    try {
      // 1. Verify SSH access
      this.emitProgress(nodeKey, '*', 'pending', 0, 'Connecting via SSH...');
      await this.verifySSH(target);

      // 2-3. Prepare the host: whatever it is, and whatever it is missing.
      //
      // This was two probes and a `||` chain of package-manager installs that
      // only worked on three Linux families, added a vendor repository to the
      // host as a side effect, and on failure reported the error from the
      // LAST alternative — `apk` on a Debian machine that has never had it.
      //
      // Now the host is asked what it is in one round trip, a plan is derived
      // from the answer, and the plan is a value: it can be logged before it
      // runs and read in a test without a machine. See
      // `remote-provisioner.ts` for what it decides and why.
      this.emitProgress(nodeKey, '*', 'extracting', 10, 'Inspecting the host...');
      const facts = parsePlatformProbe(await this.sshExec(target, PLATFORM_PROBE, 60_000));
      const plan = planProvisioning(facts, {
        ...(options.nodeVersion ? { nodeVersion: options.nodeVersion } : {}),
        ...(options.installRuntime === false ? { usePackageManager: false } : {}),
      });

      this.logger.info(
        {
          host: target.host,
          os: facts.os,
          arch: facts.arch,
          distro: facts.distro,
          packageManager: facts.packageManager,
          node: facts.node,
          omnitron: facts.omnitron,
          plan: describePlan(plan),
        },
        'Host inspected',
      );

      if (plan.refusal) {
        this.logger.error({ host: target.host, reason: plan.refusal }, 'Cannot prepare this host');
        this.emitProgress(nodeKey, '*', 'failed', 0, plan.refusal);
        return false;
      }

      let progress = 15;
      const stride = plan.steps.length > 0 ? Math.floor(30 / plan.steps.length) : 0;
      for (const step of plan.steps) {
        this.emitProgress(nodeKey, '*', 'extracting', progress, step.what);
        if (step.touchesPackageManager) {
          // Said at warning level: this is the one kind of step that changes
          // how the machine gets its software, and the machines this reaches
          // are not blank.
          this.logger.warn({ host: target.host, step: step.what }, 'Using the host package manager');
        }
        try {
          await this.sshExec(target, step.command, step.timeoutMs);
        } catch (err) {
          // The step that failed, by name, rather than the last alternative's
          // error message.
          this.logger.error(
            { host: target.host, step: step.what, error: (err as Error).message },
            'Host preparation step failed',
          );
          this.emitProgress(nodeKey, '*', 'failed', progress, `${step.what}: ${(err as Error).message}`);
          return false;
        }
        progress += stride;
      }

      // 4. Configure and start the slave, through omnitron's own setup path.
      //
      // This wrote `/etc/omnitron/omnitron.config.ts` containing `role`,
      // `master` and a `daemon` block, then ran a bare `omnitron up` beside
      // it. Every one of those keys was read by nothing.
      //
      // `IEcosystemConfig` — the schema of that file — has no `role`, no
      // `master` and no `daemon`. The daemon boots from
      // `~/.omnitron/config.json`, whose `SavedDaemonConfig` carried role and
      // master and nothing about transports. So a provisioned slave would
      // have come up as a MASTER, bound to loopback, with no master address
      // and no sync: three of the four things this step exists to arrange,
      // silently not arranged.
      //
      // `omnitron up --slave <host>:<port>` is the path that writes what the
      // daemon reads, and it is the same one an operator uses by hand. One
      // way to configure a slave instead of two, and the one that is
      // exercised.
      this.emitProgress(nodeKey, '*', 'extracting', 50, 'Configuring slave daemon...');
      assertRemotePathSegment('project name', project);
      const masterAddr = masterHost ? `${masterHost}:${masterPort}` : null;

      // 5. Start the slave daemon — if it is not already the one we want.
      //
      // `omnitron down` stops the daemon AND every application under it, so
      // this step is the most expensive thing a deployment does to a node
      // that needed nothing. See `decideSlaveDaemonRestart`: it took three
      // deployments to attribute, because the node-side `stack start` was
      // restarting them too and either one alone explains the pids.
      const daemonNow = readNodeStatus((await this.askNodeStatus(target)).raw);
      const daemonDecision = decideSlaveDaemonRestart({
        hostChanged: plan.steps.length > 0,
        daemon: daemonNow
          ? {
              running: typeof daemonNow.pid === 'number' || typeof daemonNow.uptime === 'number',
              ...(daemonNow.role ? { role: daemonNow.role } : {}),
            }
          : null,
      });

      if (daemonDecision.action === 'leave') {
        this.emitProgress(nodeKey, '*', 'restarting', 70, 'Slave daemon already running');
        this.logger.info(
          { host: target.host, because: daemonDecision.because, apps: daemonNow?.apps.length ?? 0 },
          'The node daemon was left alone — this deployment changes nothing under it',
        );
      } else {
        // Said as loudly as the other branch. A decision that only speaks
        // when it declines is a decision an operator cannot audit: this one
        // took three deployments to attribute and a fourth to explain,
        // because «restart» left nothing behind but the restart itself.
        this.logger.info(
          {
            host: target.host,
            because: daemonDecision.because,
            steps: plan.steps.length,
            role: daemonNow?.role ?? null,
            pid: daemonNow?.pid ?? null,
            uptime: daemonNow?.uptime ?? null,
          },
          'Taking the node daemon down and back up — and everything under it',
        );
        this.emitProgress(nodeKey, '*', 'restarting', 70, 'Starting slave daemon...');
        await this.sshExec(
          target,
          masterAddr
            ? `omnitron down 2>/dev/null; omnitron up --slave ${shellEscape(masterAddr)} --no-infra`
            // `--slave` with no address still sets the role; the node buffers
            // locally and waits to be pulled from, which is what it would do
            // with an address it cannot reach anyway.
            : 'omnitron down 2>/dev/null; omnitron up --slave --no-infra',
          180_000,
        ).catch((err) => {
          // Reported, not swallowed. The verification below tells us whether the
          // daemon came up; this tells us what it said on the way.
          this.logger.warn(
            { host: target.host, error: (err as Error).message },
            'Slave start command did not return cleanly — verifying anyway',
          );
        });
      }

      // 6. Verify the daemon is running, and mean it.
      //
      // This slept three seconds, pinged once, and on `unreachable` logged
      // "may still be starting" — then reported success regardless. Measured
      // on the first real run: the start command failed with
      // `omnitron: command not found`, the ping found nothing, and the
      // function returned `true`. A caller that trusts that goes on to ship
      // artifacts to a node with no daemon, and the console shows a node
      // that was "provisioned" and answers nothing.
      //
      // A daemon that is starting will answer within the window; one that is
      // not there will not answer within any window. Polling tells them
      // apart, which one sample cannot.
      this.emitProgress(nodeKey, '*', 'verifying', 90, 'Verifying slave daemon...');
      const started = await this.awaitDaemon(target, SLAVE_START_TIMEOUT_MS);
      if (!started.ok) {
        this.logger.error(
          { host: target.host, waitedMs: SLAVE_START_TIMEOUT_MS, detail: started.detail },
          'Slave daemon did not come up',
        );
        this.emitProgress(
          nodeKey, '*', 'failed', 90,
          `the slave daemon did not answer within ${Math.round(SLAVE_START_TIMEOUT_MS / 1000)}s: ${started.detail}`,
        );
        return false;
      }

      this.emitProgress(nodeKey, '*', 'success', 100, `Slave provisioned — ${started.detail}`);
      this.logger.info(
        { host: target.host, masterHost, masterPort, daemon: started.detail },
        'Slave node provisioned',
      );
      return true;
    } catch (err) {
      this.emitProgress(nodeKey, '*', 'failed', 0, (err as Error).message);
      this.logger.error({ host: target.host, error: (err as Error).message }, 'Failed to provision slave node');
      return false;
    }
  }

  // ===========================================================================
  // Private — SSH Operations
  // ===========================================================================

  /**
   * Wait for the remote daemon to answer, or report why it did not.
   *
   * `omnitron ping` on the far side prints its pid, uptime and version when
   * the daemon is up, and fails otherwise. The last failure is carried out of
   * the loop so a caller can say what the host said rather than only that
   * time ran out.
   */
  private async awaitDaemon(
    target: DeployTarget,
    timeoutMs: number,
  ): Promise<{ ok: boolean; detail: string }> {
    const deadline = Date.now() + timeoutMs;
    let last = 'no answer';
    while (Date.now() < deadline) {
      try {
        const answer = await this.sshExec(target, 'omnitron ping', 15_000);
        // "It printed something" is not "it is running". `omnitron ping`
        // used to exit 0 while printing that the daemon is not running —
        // fixed, but a node runs whatever version it has, and this code
        // upgrades nodes from older ones. The answer is read, not assumed.
        if (/daemon is running/i.test(answer)) {
          return { ok: true, detail: answer.split('\n').filter(Boolean).pop()!.trim() };
        }
        last = answer.split('\n').filter(Boolean).pop()?.trim() || 'the ping printed nothing';
      } catch (err) {
        last = (err as Error).message;
      }
      await new Promise((resolve) => setTimeout(resolve, DAEMON_POLL_MS));
    }
    return { ok: false, detail: last };
  }

  /**
   * Install a locally built omnitron on a node, beside whatever it is
   * running.
   *
   * The counterpart to installing from the registry, and the only channel
   * that can put THIS tree on a node: the published package is whatever was
   * last released, which on 2026-09-14 was five months and 224 commits
   * behind, under the same version number.
   *
   * Nothing is made live here. The archive is transferred, unpacked into its
   * own version directory, installed, and run — and `activate` is a separate
   * call, so a caller that stops after this has spent disk and changed
   * nothing about what the node is serving.
   */
  async installBundle(
    target: DeployTarget,
    archivePath: string,
    version: string,
    prefix = '/opt/omnitron',
  ): Promise<boolean> {
    const nodeKey = `${target.host}:${target.daemonPort ?? 9700}`;
    const layout = { prefix, version };
    try {
      // Reject path traversal before any connection, upload or filesystem mutation.
      versionDir(layout);
      const fs = await import('node:fs/promises');
      const archiveSha256 = crypto.createHash('sha256').update(await fs.readFile(archivePath)).digest('hex');
      // Content-addressed transfer cannot replace an earlier archive with different bytes.
      const remoteArchive = `${prefix}/releases/${version}.${archiveSha256}.tar.gz`;
      this.emitProgress(nodeKey, '*', 'pending', 0, 'Connecting via SSH...');
      await this.verifySSH(target);

      this.emitProgress(nodeKey, '*', 'transferring', 10, `Transferring ${version}...`);
      await this.sshExec(target, installPreflightCommand(layout));
      await this.scpTransfer(target, archivePath, remoteArchive);

      let progress = 30;
      for (const step of installSteps(layout, remoteArchive, archiveSha256)) {
        this.emitProgress(nodeKey, '*', 'extracting', progress, step.what);
        const output = await this.sshExec(target, step.command, step.timeoutMs);
        if (step.what.includes('runs')) {
          // The version the node reports has to be the version we shipped.
          // A mismatch means the archive, the directory and the manifest
          // disagree — and the one thing a fleet upgrade cannot tolerate is
          // a node that reports a version it is not running.
          const reported = output.trim().split('\n').pop()?.trim();
          if (reported !== version) {
            throw new Error(
              `The installed copy reports ${JSON.stringify(reported)}, not ${JSON.stringify(version)}.`,
            );
          }
        }
        progress += 20;
      }

      this.emitProgress(nodeKey, '*', 'success', 100, `${version} installed (not yet current)`);
      this.logger.info({ host: target.host, version, prefix }, 'Bundle installed beside the running version');
      return true;
    } catch (err) {
      const message = (err as Error).message;
      this.emitProgress(nodeKey, '*', 'failed', 0, message);
      this.logger.error({ host: target.host, version, error: message }, 'Bundle install failed');
      return false;
    }
  }

  /**
   * `activateBundle` with the platform held. `omnitron down; up` stops every
   * app on the node, so each stack gateway there holds its platform
   * (`maintenance-lock.ts`) — warned first — until its apps answer through it
   * again, for up to three minutes after the restart; past that the lock is
   * left to expire by itself. A node with no gateway activates as before.
   */
  async activateBundleHeld(
    target: DeployTarget,
    version: string,
    prefix = '/opt/omnitron',
    keepVersions = 3,
  ): Promise<boolean> {
    assertControlledDaemonPort(target.daemonPort);
    return this.underLease(target, `held host upgrade to ${version}`, async () => {
      await this.assertNoPendingHostOperations(target, prefix);
      const { runningGatewaySites, MaintenanceLock, DEFAULT_MAINTENANCE_TIMING, MAINTENANCE_PROBE_PATHS,
        maintenanceFailure, MaintenanceReleaseError } = await import('./maintenance-lock.js');
      const run = (script: string) => this.sshExecData(target, script, 30_000);
      const locks: Array<{ prefix: string; lock: HeldLock }> = [];
      const nodeKey = `${target.host}:${target.daemonPort ?? 9700}`;
      try {
        for (const site of await runningGatewaySites(run, `omnitron ${version}`)) {
          const lock = await MaintenanceLock.open(site, this.logger, { ...DEFAULT_MAINTENANCE_TIMING, probeWithinMs: 180_000 });
          if (!lock) throw Error('Gateway changed while opening maintenance');
          locks.push({ prefix: site.prefix, lock });
        }
        const activated = await this.activateBundle(target, version, prefix, keepVersions, async () => {
          for (const { lock } of locks) {
            const failed = await lock.probe(MAINTENANCE_PROBE_PATHS);
            if (failed.length) throw new Error(`Gateway verification failed: ${failed.join(', ')}`);
          }
        });
        // Every gateway must get its own verification, even after another failed.
        const failures: string[] = [];
        while (locks.length > 0) {
          const { prefix: gateway, lock } = locks.shift()!;
          const lifted = await lock.liftWhenAnswering(MAINTENANCE_PROBE_PATHS);
          if (!lifted.lifted) {
            const detail = gateway + ': ' + maintenanceFailure(lifted);
            failures.push(detail);
            this.logger.error({ host: target.host, version, reason: lifted.reason, failed: lifted.failed }, detail);
          }
        }
        if (failures.length) throw new MaintenanceReleaseError(failures);
        if (activated) this.emitProgress(nodeKey, '*', 'success', 100, 'Host upgrade confirmed');
        return activated;
      } catch (error) {
        this.emitProgress(nodeKey, '*', 'failed', 0, error instanceof MaintenanceReleaseError ? error.message : 'Host upgrade not confirmed');
        throw error;
      } finally {
        for (const { lock } of locks) await lock.lift('failed').catch(() => undefined);
      }
    });
  }

  /** Check all durable operator workflows; a recovery can allow only its exact active journal. */
  async assertNoPendingHostOperations(target: DeployTarget, prefix = '/opt/omnitron', allowance?: HostOperationAllowance): Promise<void> {
    await this.sshExecData(target, hostOperationBarrierCommand(prefix, allowance));
  }

  private async readManagedHost(target: DeployTarget, request: ManagedHostRequest): Promise<ManagedHostEvidence | null> {
    return JSON.parse(await this.sshExecData(target, managedHostCommand(request), 480_000)) as ManagedHostEvidence | null;
  }

  private assertManagedTarget(target: DeployTarget): void {
    assertControlledDaemonPort(target.daemonPort);
    if (!target.expectedHostFingerprint) throw Error('Managed kernel rollout requires a pinned SSH host key');
  }

  async admitMaintenanceRuntime(target: DeployTarget, inspectorArtifact: string) {
    this.assertManagedTarget(target);
    if (!target.registrationId || target[serviceAccount]) throw Error('Maintenance requires a registered administrative endpoint');
    if (!/^[a-f0-9]{64}$/.test(inspectorArtifact)) throw Error('Select a qualified Linux inspector artifact by SHA-256');
    const { listKernelBuilds, resolveKernelBuild } = await import('./kernel-catalog.js');
    const entry = (await listKernelBuilds()).find(build => build.platform === 'linux' && build.artifact === inspectorArtifact);
    if (!entry) throw Error('The inspector artifact has not been admitted to the controller Linux catalog');
    const confirmed = await resolveKernelBuild(entry.commit, entry);
    if (confirmed.entry.artifact !== inspectorArtifact) throw Error('The catalog inspector artifact changed during verification');
  }

  async inspectLegacyStageFence(target: DeployTarget, inspectorArtifact: string) {
    await this.admitMaintenanceRuntime(target, inspectorArtifact);
    const { inspectRegisteredStageFence, stageFenceRecipient } = await import('./legacy-stage-fence.js');
    return inspectRegisteredStageFence(stageFenceRecipient(target), inspectorArtifact,
      command => this.readFromNodeRaw(target, command, 15_000));
  }

  async recoverLegacyStageFence(target: DeployTarget, inspector: string, request: import('../shared/dto/nodes.js').StageRecoveryRequest, beforeDispatch: () => Promise<void>) {
    await this.admitMaintenanceRuntime(target, inspector);
    const { recoverRegisteredStageFence } = await import('./legacy-stage-fence.js');
    await beforeDispatch();
    return recoverRegisteredStageFence(inspector, request, command => this.readFromNodeRaw(target, command, 45_000));
  }

  private async checkManagedTarget(target: DeployTarget): Promise<void> {
    await this.assertNoPendingHostOperations(target, '/opt/omnitron');
    const pending = JSON.parse(await this.sshExecData(target, pendingReceiptsCommand('/opt/omnitron'))) as HostUpgradeReceipt[];
    if (pending.length) throw Error('An unfinished host upgrade must be reconciled before kernel rollout');
  }

  async inspectManagedRollout(target: DeployTarget, commit: string,
    options: RolloutOwnerPolicy & { stage?: boolean; beforeStage?: () => Promise<void> } = {}): Promise<ManagedRolloutObservation> {
    this.assertManagedTarget(target);
    if (!/^[0-9a-f]{40}$/.test(commit)) throw Error('A full lowercase Git commit is required');
    const inspect = () => planManagedRollout(request => this.readManagedHost(target, request), commit);
    if (!options.stage) {
      await this.checkManagedTarget(target);
      return inspect();
    }
    const { stageCatalogRuntime } = await import('./kernel-distribution.js');
    return this.underLease(target, 'stage managed kernel', async () => {
      await this.checkManagedTarget(target);
      await options.beforeStage?.();
      const expected = await stageCatalogRuntime(this, target, commit, options);
      const plan = await inspect();
      if (plan.candidate !== expected) throw Error('Installed runtime differs from the qualified catalog artifact');
      return plan;
    }, async scope => {
      await stageCatalogRuntime(this, target, commit, options, scope);
      await options.beforeStage?.();
    });
  }

  async activateManagedRollout(target: DeployTarget, plan: ManagedRolloutObservation, beforeDispatch?: () => Promise<void>): Promise<void> {
    this.assertManagedTarget(target);
    return this.underLease(target, 'managed kernel handoff', async () => {
      await this.checkManagedTarget(target);
      await activateManagedTarget(request => this.readManagedHost(target, request), plan, beforeDispatch);
    });
  }

  async observeSupersedingRuntime(target: DeployTarget, plan: ManagedRolloutObservation, commit: string) {
    this.assertManagedTarget(target);
    return this.underLease(target, 'verify replacement of an uncertain kernel rollout', async () => {
      await this.checkManagedTarget(target);
      return observeSupersedingRuntime(request => this.readManagedHost(target, request), plan, commit);
    });
  }

  async reconcileManagedRollout(target: DeployTarget, plan: ManagedRolloutObservation): Promise<'previous' | 'candidate'>;
  async reconcileManagedRollout(target: DeployTarget, plan: ManagedRolloutObservation, options: { detailed: true }): Promise<ManagedSelection>;
  async reconcileManagedRollout(target: DeployTarget, plan: ManagedRolloutObservation, options?: { detailed: true }): Promise<ManagedSelection | 'previous'> {
    this.assertManagedTarget(target);
    return this.underLease(target, 'reconcile managed kernel handoff', async () => {
      await this.checkManagedTarget(target);
      const selection = await reconcileManagedTarget(request => this.readManagedHost(target, request), plan);
      return options?.detailed || selection === 'candidate' ? selection : 'previous';
    });
  }

  /** Check the complete assigned release in the service's store before admitting a source stop. */
  async checkRecipientApplicationArchives(target: DeployTarget, bundle: InstalledBundle, artifacts: readonly ArtifactInfo[]): Promise<void> {
    assertResidentApplicationRuntime(bundle.applicationRuntime);
    if (!bundle.managed?.applicationAccount) throw Error('Checking recipient archives requires a verified service account');
    const command = checkCanonicalArchivesCommand(artifacts, bundle.applicationRuntime, bundle.root);
    const receipt = JSON.parse(await this.sshExecData(applicationTarget(target, bundle), command, 120_000));
    if (receipt.state !== 'present' || !Array.isArray(receipt.files) || receipt.files.length !== artifacts.length ||
        artifacts.some((artifact, index) => {
          const file = receipt.files[index];
          return file?.app !== artifact.app || file.bytes !== artifact.size || file.sha256 !== artifact.tarballSha256;
        })) throw Error('Recipient canonical release inventory differs from the admitted artifacts');
  }

  /** Require a settled host and the actual serving immutable daemon build. */
  async inspectInstalledBundle(target: DeployTarget, prefix = '/opt/omnitron', allowance?: HostOperationAllowance): Promise<InstalledBundle> {
    if (target[serviceAccount]) {
      const bundle = await this.inspectInstalledBundle(administrativeTarget(target), prefix, allowance);
      applicationTarget(target, bundle);
      return bundle;
    }
    assertControlledDaemonPort(target.daemonPort);
    await this.assertNoPendingHostOperations(target, prefix, allowance);
    const pending = JSON.parse(await this.sshExecData(target, pendingReceiptsCommand(prefix))) as HostUpgradeReceipt[];
    if (pending.length) throw new Error(`Unfinished host upgrade ${pending.map(r => r.id).join(', ')}; recover it before deploying an app`);
    const managed = await this.readManagedHost(target, { operation: 'inspect' });
    if (managed) return managed.bundle;
    const bundle = JSON.parse(await this.sshExecData(target, bundleProbeCommand(prefix))) as InstalledBundle;
    const status = JSON.parse(await this.sshExecData(target, inventoryCommand(bundle, false))) as HostInventory['status'];
    assertServingBundle(bundle, status);
    const host = JSON.parse(await this.sshExecData(target, runtimeProbeCommand(bundle, status.pid))) as HostRuntime;
    const execution = host.applicationRuntime ?? (host.kind !== 'managed' && host.executable ? {
      root: bundle.root, executable: host.executable, commit: bundle.commit,
    } : undefined);
    if (execution && (!path.isAbsolute(execution.root) || !path.isAbsolute(execution.executable) || !/^[a-f0-9]{40}$/.test(execution.commit)))
      throw new Error('Invalid execution owner identity');
    return { ...bundle, ...(execution ? { applicationRuntime: execution } : {}) };
  }

  async activateBundle(
    target: DeployTarget,
    version: string,
    prefix = '/opt/omnitron',
    keepVersions = 3,
    verifyPlatform?: () => Promise<void>,
    allowance?: HostOperationAllowance,
  ): Promise<boolean> {
    assertControlledDaemonPort(target.daemonPort);
    if (!/^[A-Za-z0-9][A-Za-z0-9._+-]*$/.test(version) || version.includes('..')) throw new Error('Invalid installed bundle version');
    if (!Number.isSafeInteger(keepVersions) || keepVersions < 1) throw new Error('keepVersions must be a positive integer');
    return this.underLease(target, `host upgrade to ${version}`, async () => {
      const nodeKey = `${target.host}:${target.daemonPort ?? 9700}`;
      try {
        await this.assertNoPendingHostOperations(target, prefix, allowance);
        const pending = JSON.parse(await this.sshExecData(target, pendingReceiptsCommand(prefix))) as HostUpgradeReceipt[];
        if (pending.length) {
          if (pending.length !== 1) throw new Error('Multiple unfinished host upgrades; recover an explicit receipt ID first');
          const recovered = await this.recoverBundleUpgrade(target, pending[0]!.id, prefix, verifyPlatform, allowance);
          this.logger.warn({ receipt: pending[0]!.id, recovered }, 'Recovered the unfinished host upgrade; retry the requested upgrade separately');
          return false;
        }
        const previous = await this.inspectInstalledBundle(target, prefix, allowance);
        if (previous.managed) throw Error('Independent owner detected. Use a sealed managed kernel rollout for this node');
        const candidate = JSON.parse(await this.sshExecData(target, bundleProbeCommand(prefix, version))) as InstalledBundle;
        await this.sshExec(target, `${shellEscape(`${candidate.root}/dist/cli/omnitron.js`)} --version`, 120_000);
        const inventory = JSON.parse(await this.sshExecData(target, inventoryCommand(previous, true))) as HostInventory;
        inventory.runtime = JSON.parse(await this.sshExecData(target, runtimeProbeCommand(previous, inventory.status.pid))) as HostRuntime;
        const plan = planHostUpgrade(previous, candidate, inventory);
        await this.sshExec(target, contractPreflightCommand(plan.apps));
        for (const app of plan.apps) {
          await this.sshExec(target, hookCommand(app, previous, 'verify'), 330_000);
          if (plan.online.includes(app.name)) await this.sshExec(target, appHealthCommand(app, previous), 330_000);
        }
        this.emitProgress(nodeKey, '*', 'verifying', 0, 'Checking candidate bootstrap readers before stopping applications');
        await this.sshExecData(target, bootstrapPreflightCommand(plan), HOST_BOOTSTRAP_PREFLIGHT_TIMEOUT_MS + 10_000);
        const id = `${new Date().toISOString().replace(/[:.]/g, '-')}-${crypto.randomUUID()}`;
        const receiptPath = `${prefix}/upgrade-receipts/${id}.json`;
        const receipt = await executeHostUpgrade(plan, id, this.hostUpgradeActions(target, prefix, keepVersions, plan, verifyPlatform));
        const ok = receipt.outcome === 'upgraded';
        if (ok && verifyPlatform) this.emitProgress(nodeKey, '*', 'verifying', 99, `Checking maintenance release; recovery receipt: ${receiptPath}`);
        else this.emitProgress(nodeKey, '*', ok ? 'success' : 'failed', 100, `${receipt.outcome}; recovery receipt: ${receiptPath}`);
        this.logger[ok ? 'info' : 'error']({ host: target.host, version, receipt: receiptPath, outcome: receipt.outcome }, 'Controlled host upgrade finished');
        return ok;
      } catch (error) {
        const message = (error as Error).message;
        this.emitProgress(nodeKey, '*', 'failed', 0, message);
        this.logger.error({ host: target.host, version, error: message }, 'Host upgrade refused or preparation failed');
        return false;
      }
    });
  }

  /** Recover a recorded interrupted upgrade under the same node lease; never prunes or changes app release versions. */
  async recoverBundleUpgrade(target: DeployTarget, id: string, prefix = '/opt/omnitron', verifyPlatform?: () => Promise<void>, allowance?: HostOperationAllowance): Promise<boolean> {
    assertControlledDaemonPort(target.daemonPort);
    return this.underLease(target, `recover host upgrade ${id}`, async () => {
      await this.assertNoPendingHostOperations(target, prefix, allowance);
      const records = JSON.parse(await this.sshExecData(target, pendingReceiptsCommand(prefix, id))) as HostUpgradeReceipt[];
      if (records.length !== 1 || records[0]!.id !== id) throw new Error('No unfinished host upgrade with that receipt ID');
      const receipt = records[0]!;
      const plan = planHostUpgrade(receipt.plan.previous, receipt.plan.candidate, receipt.plan.inventory);
      const installed = JSON.parse(await this.sshExecData(target, bundleProbeCommand(prefix, plan.previous.version))) as InstalledBundle;
      if (JSON.stringify(installed) !== JSON.stringify(plan.previous)) throw new Error('Recorded previous bundle changed; recovery refused');
      await this.sshExec(target, contractPreflightCommand(plan.apps));
      const result = await recoverHostUpgrade(receipt, this.hostUpgradeActions(target, prefix, 3, plan, verifyPlatform));
      this.logger[result.outcome === 'rolled-back' ? 'info' : 'error']({ receipt: `${prefix}/upgrade-receipts/${id}.json`, outcome: result.outcome }, 'Host upgrade recovery finished');
      return result.outcome === 'rolled-back';
    });
  }

  private hostUpgradeActions(target: DeployTarget, prefix: string, keepVersions: number, plan: HostUpgradePlan, verifyPlatform?: () => Promise<void>): HostUpgradeActions {
    return {
      save: async receipt => { await this.sshExec(target, receiptCommand(prefix, receipt)); },
      stop: async bundle => {
        await this.sshExec(target, runtimeStopCommand(plan.inventory.runtime, bundle), 180_000);
        await this.sshExec(target, stoppedDaemonCommand(bundle), 30_000);
      },
      activate: async bundle => {
        for (const step of activateSteps({ prefix, version: bundle.version })) await this.sshExec(target, step.command, step.timeoutMs);
      },
      rebind: async (app, bundle) => { await this.sshExec(target, hookCommand(app, bundle, 'rebind'), 330_000); },
      start: async bundle => {
        await this.sshExec(target, runtimeStartCommand(plan.inventory.runtime, plan.previous, bundle, [plan.previous.root, plan.candidate.root]), 180_000);
      },
      verify: async bundle => {
        const deadline = Date.now() + 180_000;
        let lastError: unknown;
        do {
          try {
            const status = JSON.parse(await this.sshExecData(target, inventoryCommand(bundle, false), 30_000)) as HostInventory['status'];
            verifyRestoredInventory(plan, bundle, status);
            const runtime = JSON.parse(await this.sshExecData(target, runtimeProbeCommand(bundle, status.pid))) as HostRuntime;
            if (runtime.kind !== plan.inventory.runtime.kind || (runtime.kind === 'systemd' && plan.inventory.runtime.kind === 'systemd' &&
                (runtime.scope !== plan.inventory.runtime.scope || runtime.enabled !== plan.inventory.runtime.enabled))) throw new Error('Supervisor state was not restored');
            for (const app of plan.apps) {
              await this.sshExec(target, hookCommand(app, bundle, 'verify'), 330_000);
              if (plan.online.includes(app.name)) await this.sshExec(target, appHealthCommand(app, bundle), 330_000);
            }
            if (verifyPlatform) await verifyPlatform();
            await this.sshExec(target, updateContractBindingsCommand(plan, bundle));
            return;
          } catch (error) { lastError = error; }
          if (Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 2_000));
        } while (Date.now() < deadline);
        throw new Error(`Host and application verification failed: ${String(lastError)}`);
      },
      prune: async receipt => {
        await this.sshExec(target, bundleRetentionCommand(receipt, keepVersions), 120_000);
      },
    };
  }

  private async verifySSH(target: DeployTarget, workingTree = false): Promise<void> {
    const command = workingTree && (target.username ?? 'root') === 'root' ? workingTreeConnectionProbe() : 'echo ok';
    await this.sshExec(target, command, 10_000);
  }

  /**
   * Run a command on the node, through the daemon's one SSH implementation.
   *
   * Throws on a non-zero exit, which is what the callers above are written
   * against — they use `|| echo ""` where they want to see a failure as an
   * answer, and expect a throw everywhere else. `ExecutionService.ssh` reports
   * failure in `exitCode` rather than raising, so the check has to be here;
   * without it every `if (!result.trim())` in this file would read a failed
   * command as an empty answer, and the two probes in `provisionSlaveNode`
   * would install a runtime onto a host that already has one.
   */
  /**
   * How a node deploy lease reaches its node: the lease module writes the
   * scripts, the deployer owns the SSH. See `node-deploy-lease.ts`.
   */
  leaseRunner(target: DeployTarget): LeaseRunner {
    // Through the data channel: a lease answer carries the holder's record,
    // `{"token":…}`, which the masker rewrote into `"token": [REDACTED]` on
    // every read — a refusal could never say who held the node.
    return async (script) => {
      // Confirmation itself must use the raw channel, never recursively ask
      // for another confirmation of the lease being acquired or renewed.
      const result = await this.readFromNodeRaw(target, script, 30_000);
      if (result.code !== 0) throw new Error(`Lease transport failed: ${result.stderr || result.stdout}`);
      return result.stdout.trim();
    };
  }

  /**
   * Run `work` holding the machine's deploy lease — for what changes a node
   * outside a stack deployment. `fleet upgrade`'s install and activate went
   * to the node with no lease at all, and are exactly a second writer: the
   * activation restarts the node's daemon under whatever else is deploying.
   */
  async underLease<T>(target: DeployTarget, purpose: string, work: () => Promise<T>,
    verifyKernelInstall?: LeaseCandidate['verifyKernelInstall'], authorizeRenewal?: LeaseCandidate['authorizeRenewal']): Promise<T> {
    const machine = `${target.host}:${target.sshPort ?? 22}`;
    const held = this.deploymentLeases.getStore();
    if (held?.has(machine)) {
      if (authorizeRenewal) throw Error('A separately authorized deployment needs its own lease');
      return work();
    }
    return withNodeLeases(
      [{ node: machine, machine, run: this.leaseRunner(target), ...(verifyKernelInstall && { verifyKernelInstall }),
        ...(authorizeRenewal && { authorizeRenewal }) }],
      purpose,
      this.logger,
      async (leases) => {
        if (!leases.has(machine)) {
          throw new Error(`Could not reach ${machine} to lease it for ${purpose}: ${leases.unreachable.get(machine) ?? 'no answer'}`);
        }
        const context = new Map(held);
        context.set(machine, { confirm: step => leases.confirm(machine, step), guard: leases.guard.bind(leases, machine) });
        return this.deploymentLeases.run(context, work);
      },
    );
  }

  /** Confirm a held lease before the next node operation; outside a lease this is a no-op. */
  async confirmLease(target: DeployTarget, step: string): Promise<void> {
    const machine = `${target.host}:${target.sshPort ?? 22}`;
    await this.deploymentLeases.getStore()?.get(machine)?.confirm(step);
  }

  /** The node holds its execution fence for the command lifetime, beyond a lost controller. */
  private guardedCommand(target: DeployTarget, command: string, timeout: number, kernelInstallScope?: string): { command: string; timeout: number } {
    const lease = this.deploymentLeases.getStore()?.get(`${target.host}:${target.sshPort ?? 22}`);
    const account = target[serviceAccount];
    if (account) command = managedApplicationCommand(account, command);
    // A clean installation carries its own Node. Only registered administrator
    // probes use this private path, leaving the host's global PATH unchanged.
    else if (target.username === 'root' && target.registrationId && command.startsWith('node '))
      command = 'PATH="/root/.omnitron/bin:$PATH" ' + command;
    if (!lease) {
      if (kernelInstallScope !== undefined) throw Error('A witnessed kernel installation requires the deployment lease');
      return { command, timeout };
    }
    const guarded = kernelInstallScope === undefined ? lease.guard(command, timeout) : lease.guard(command, timeout, kernelInstallScope);
    return { command: guarded, timeout: timeout + 45_000 };
  }

  private async sshExec(target: DeployTarget, command: string, timeout = 60_000, stdin?: string): Promise<string> {
    await this.confirmLease(target, 'remote command');
    const guarded = this.guardedCommand(target, command, timeout);
    const request = sshCommandRequest(guarded.command, stdin);
    const result = await this.execution.ssh(sshTargetOf(target), request.command, { timeout: guarded.timeout, ...(request.stdin && { stdin: request.stdin }) });
    if (result.exitCode !== 0) {
      const detail = result.stderr || result.stdout || `exit ${result.exitCode}`;
      throw new Error(`ssh ${target.username ?? 'root'}@${target.host}: ${detail}`);
    }
    return result.stdout.trim();
  }

  /** `sshExec` for a command whose stdout is data — see `readFromNode`. */
  private async sshExecData(target: DeployTarget, command: string, timeout = 60_000): Promise<string> {
    const result = await this.readFromNode(target, command, timeout);
    if (result.code !== 0) {
      const reason = redactDiagnosticText(commandFailure(result.stderr, `exit ${result.code}`));
      throw new Error(`ssh ${target.username ?? 'root'}@${target.host}: ${reason}`);
    }
    return result.stdout.trim();
  }

  /**
   * Run a command on a node and hand back what it said, exit code included.
   *
   * `sshExec` turns every non-zero exit into a throw, which is right for a
   * deployment step — a step either happened or it did not. A PROBE's exit
   * code is information: the attestation producer exits 1 when probes failed
   * (a fact to keep) and 2 when it could not measure at all (nothing to
   * keep), and a throw would flatten the two into one.
   */
  async runOnNode(
    target: DeployTarget,
    command: string,
    timeoutMs = 600_000,
    stdin?: Buffer,
  ): Promise<{ stdout: string; stderr: string; code: number }> {
    await this.confirmLease(target, 'remote command');
    const guarded = this.guardedCommand(target, command, timeoutMs);
    const request = sshCommandRequest(guarded.command, stdin);
    const result = await this.execution.ssh(sshTargetOf(target), request.command, { timeout: guarded.timeout, ...(request.stdin && { stdin: request.stdin }) });
    return { stdout: result.stdout, stderr: result.stderr, code: result.exitCode ?? -1 };
  }

  /**
   * `runOnNode` for a command whose stdout is DATA — a record to parse, a
   * line to store — carried past the transport's masker
   * (`execution/data-channel.ts`). Its callers are named there and here: the
   * lease runner (holder records), the attestation (the producer's line), the
   * operator tool (its answer line). What it returns is unmasked; none of
   * them logs it whole.
   *
   * A channel that came back as something other than its encoding is a
   * failure with its own code, -2, and its words on stderr — never data.
   */
  async readFromNode(
    target: DeployTarget,
    command: string,
    timeoutMs = 600_000,
    kernelInstallScope?: string,
  ): Promise<{ stdout: string; stderr: string; code: number }> {
    await this.confirmLease(target, 'remote data command');
    const guarded = this.guardedCommand(target, command, timeoutMs, kernelInstallScope);
    return this.readFromNodeRaw(target, guarded.command, guarded.timeout);
  }

  /** Line-sensitive Xec attestations must not be trimmed by the SSH data channel. */
  async readReceiverOutput(target: DeployTarget, command: string, timeoutMs: number) {
    await this.confirmLease(target, 'receiver attestation');
    const guarded = this.guardedCommand(target, command, timeoutMs);
    return this.readFromNodeRaw(target, guarded.command, guarded.timeout, true);
  }

  private async readFromNodeRaw(
    target: DeployTarget, command: string, timeoutMs: number, keepLines = false,
  ): Promise<{ stdout: string; stderr: string; code: number }> {
    const request = dataChannelRequest(command, keepLines);
    const result = await this.execution.ssh(sshTargetOf(target), request.command, { timeout: timeoutMs, ...(request.stdin && { stdin: request.stdin }) });
    const data = fromDataChannel(result.stdout);
    if (!data.ok) {
      return { stdout: '', stderr: [data.because, result.stderr].filter(Boolean).join(' | '), code: result.exitCode === 0 ? -2 : (result.exitCode ?? -1) };
    }
    return { stdout: data.text, stderr: result.stderr, code: result.exitCode ?? -1 };
  }

  /** Use this inside underLease so uploads share the command confirmation boundary. */
  async uploadToNode(target: DeployTarget, localPath: string, remotePath: string): Promise<void> {
    if (target[serviceAccount]) throw Error('Service-owned application files must be installed from the verified recipient release store');
    await this.confirmLease(target, 'file upload');
    const lease = this.deploymentLeases.getStore()?.get(`${target.host}:${target.sshPort ?? 22}`);
    if (!lease) {
      await this.execution.uploadFile(sshTargetOf(target), localPath, remotePath);
      return;
    }
    await this.execution.uploadFile(sshTargetOf(target), localPath, remotePath, {
      runControl: async (command, timeout) => {
        const result = await this.runOnNode(target, command, timeout);
        return { stdout: result.stdout, stderr: result.stderr, exitCode: result.code };
      },
    });
  }

  private async scpTransfer(target: DeployTarget, localPath: string, remotePath: string): Promise<void> {
    await this.uploadToNode(target, localPath, remotePath);
  }

  /**
   * Ask the node's daemon to run the app whose artifact just landed.
   *
   * This was `omnitron restart <app> 2>/dev/null || true`, and the `|| true`
   * was hiding the whole of the remote deployment's last mile.
   *
   * Measured on the test node, running the command by hand:
   *
   *     omnitron restart main  →  Failed: Unknown app: main
   *
   * The node's daemon has no app definitions — its own log says `No projects
   * registered`, and `omnitron status --json` answers `appsTotal: 0` — because
   * nothing in this deployment ever tells it about the apps. Artifacts land
   * at `/opt/omnitron/artifacts/<project>/<app>/<version>/` complete with
   * `config`, `dist` and `package.json`, and a project is "a directory with
   * omnitron.config.ts", which an artifact is not.
   *
   * That gap is not closed here — it is a design question about how a node
   * learns what to run. What is closed here is its INVISIBILITY: the shell
   * discarded the only sentence that said so, and the caller reported
   * `Deployment successful`.
   */
  /**
   * Ship a built frontend to a node and say where it landed.
   *
   * The gateway's config travels inside the provisioning RPC — six files, 65
   * KB. A frontend build is 32 MB, and an RPC argument is the wrong shape for
   * that: it is held whole in memory on both sides and blocks the call it
   * rides on. So it goes the way artifacts already go — tar over SSH, extract
   * on the far side — which is the mechanism this class exists for.
   *
   * Idempotent by content: the archive's hash names the directory, so a build
   * that has not changed is transferred once and every later provisioning pass
   * finds it already there. A build that HAS changed lands beside the old one
   * and the gateway's spec hash changes with the path, which is what makes the
   * container pick it up.
   */
  async uploadStaticBundle(
    target: DeployTarget,
    localDir: string,
    remoteRoot: string,
    /**
     * The stack's link inside `remoteRoot`, `current-<project>-<stack>`
     * (`gatewayStaticLinkName`). Given, the delivery points it at the build it
     * just unpacked — which is what lets the gateway mount the ROOT once and
     * never be recreated for a new build. Omitted, nothing is linked and the
     * delivery is exactly what it was.
     */
    link?: string,
  ): Promise<{ remoteDir: string; bytes: number }> {
    const fsp = await import('node:fs/promises');
    const stat = await fsp.stat(localDir).catch(() => null);
    if (!stat?.isDirectory()) throw new Error(`No such directory to serve: ${localDir}`);
    if (link) {
      if (remoteRoot !== GATEWAY_STATIC_ROOT) throw Error('A gateway selector requires the managed static root');
      await this.reviewStaticSelector(target, link);
    }

    return this.withStaticArchive(localDir, remoteRoot === GATEWAY_STATIC_ROOT, async (archive, bytes, sha256) =>
      this.deliverStaticArchive(target, remoteRoot, archive, bytes, sha256.slice(0, 16), link));
  }

  /** Prepare the physical pair before stopping applications. Selection is a
   * separate reviewed operation. The receiving CLI only creates a new build. */
  async stageDirectGateway(target: DeployTarget, absoluteDir: string, bundle: InstalledBundle, expectedArchive?: string): Promise<string> {
    const machine = { ...target };
    gatewayEndpoint(machine);
    const account = bundle.managed?.applicationAccount;
    if (!account || ![account.uid, account.gid].every(id => Number.isSafeInteger(id) && id > 0))
      throw Error('Gateway staging requires the registered application account');
    const { uid, gid } = account;
    const receiver = applicationTarget(machine, bundle);
    const fs = await import('node:fs/promises');
    if (!path.isAbsolute(absoluteDir) || await fs.realpath(absoluteDir) !== absoluteDir || !(await fs.lstat(absoluteDir)).isDirectory())
      throw Error('Expected a physical directory for the admitted gateway build');
    const { releaseTreeDigest } = await import('../release/runtime-provenance.js');
    const { gatewayUploadPath } = await import('../infrastructure/gateway-static-selector.js');
    const { GatewayPublicationRefused, MAX_GATEWAY_UPLOAD_BYTES } = await import('../infrastructure/gateway-upload.js');
    const expected = await releaseTreeDigest(absoluteDir, true);
    return this.withStaticArchive(absoluteDir, true, async (_archive, bytes, sha256, content) => {
      if (expectedArchive !== undefined && expectedArchive !== sha256)
        throw Error('Gateway archive differs from the reviewed upload');
      if (bytes > MAX_GATEWAY_UPLOAD_BYTES) throw Error('Gateway upload exceeds the size limit');
      return this.underLease(machine, 'prepare direct gateway build', async () => {
        await this.assertNoPendingHostOperations(machine);
        const digest = sha256.slice(0, 16);
        const receive = async (upload?: string) => {
          const command = 'omnitron --json fleet ' + (upload ? 'receive-static ' : 'probe-static ') +
            sha256 + ' --tree ' + expected + ' --uid ' + uid + ' --gid ' + gid +
            (upload ? ' --upload ' + shellEscape(upload) + ' --bytes ' + bytes : '');
          const reply = await this.runOnNode(receiver, command, 300_000, upload ? content : undefined);
          if (reply.code !== 0) {
            if (upload && reply.code === 1 && !reply.stdout) {
              let refusal;
              try { refusal = JSON.parse(reply.stderr); }
              catch { throw Error('The gateway did not confirm the staging command'); }
              if (refusal?.ok === false && refusal.code === 'GATEWAY_UPLOAD_REFUSED' &&
                  typeof refusal.error === 'string' && refusal.error.length > 0 &&
                  isDeepStrictEqual(refusal.details, { archive: sha256, tree: expected, upload }))
                throw new GatewayPublicationRefused(sha256, refusal.error);
            }
            throw Error('The gateway did not confirm the staging command');
          }
          const result = JSON.parse(reply.stdout);
          if (result?.ok !== true || result.data?.digest !== digest || result.data.archive !== sha256 ||
              result.data.tree !== expected || result.data.uid !== uid || result.data.gid !== gid ||
              (result.data.ready !== true && (upload || result.data.ready !== false)))
            throw Error('The gateway did not confirm the staged build');
          return result.data;
        };
        const probe = await receive();
        if (!probe.ready) {
          // Validate the ticket before sending any bytes. Only the enrolled
          // CLI may create the upload inside its private directory.
          gatewayUploadPath(GATEWAY_STATIC_ROOT, probe.upload);
          await receive(probe.upload);
        }
        return digest;
      });
    });
  }

  async reviewGatewayRefusal(target: DeployTarget, bundle: InstalledBundle, link: string, directory: string,
    legacy?: { startedAt: string; finishedAt: string }) {
    gatewayEndpoint(target);
    if (!bundle.managed?.applicationAccount || (legacy && (target.username ?? 'root') !== 'root'))
      throw Error('Gateway refusal requires the enrolled publisher');
    const { uid, gid } = bundle.managed.applicationAccount;
    await this.assertNoPendingHostOperations(target);
    const receiver = applicationTarget(target, bundle);
    await this.reviewStaticSelector(receiver, link);
    return this.withStaticArchive(directory, true, async (_path, bytes, archive) => {
      const command = ['omnitron', '--json', 'fleet', 'review-static', archive, '--link', shellEscape(link),
        '--bytes', String(bytes), '--uid', shellEscape(String(uid)), '--gid', shellEscape(String(gid)),
        ...(legacy ? ['--started', shellEscape(legacy.startedAt), '--finished', shellEscape(legacy.finishedAt)] : [])];
      const result = JSON.parse(await this.sshExec(receiver, command.join(' '), 120_000));
      const proof = result?.data?.proof;
      if (result?.ok !== true || typeof proof !== 'string' || !/^[a-f0-9]{64}$/.test(proof))
        throw Error('Invalid gateway refusal observation');
      return { archive, proof };
    });
  }

  private async withStaticArchive<T>(localDir: string, publicGateway: boolean,
    consume: (archive: string, bytes: number, sha256: string, content: Buffer) => Promise<T>): Promise<T> {
    const fsp = await import('node:fs/promises');
    const os = await import('node:os');
    const staging = await fsp.mkdtemp(path.join(os.tmpdir(), 'omnitron-static-'));
    const archive = path.join(staging, 'static.tar.gz');
    try {
      // `-C` so the archive holds the directory's CONTENTS, not a path from
      // this machine: the node mounts what is inside, and a leading
      // `apps/portal/dist/` would put every file one level too deep.
      // `COPYFILE_DISABLE=1`: macOS `tar` writes an AppleDouble sidecar for
      // every file with an extended attribute, and this archive is unpacked
      // straight into the gateway's web root. Measured there:
      // `._index.html`, `._assets`, `._docs-static` — 163 bytes each, served
      // to anyone who asks for them.
      // `--no-xattrs` for the same reason as `COPYFILE_DISABLE`, one layer
      // down. macOS stamps `com.apple.provenance` on files it has seen, and
      // bsdtar carries it as a `LIBARCHIVE.xattr.*` header that GNU tar on
      // the node does not know. Measured: 29 319 characters of
      // `tar: Ignoring unknown extended header keyword` in one error, with
      // the four lines that named the actual failure at the very end. The
      // warnings were harmless and the noise was not — it is what a reader
      // sees first, and it says nothing.
      // `| gzip -n` rather than tar's own `-z`, for the digest below.
      //
      // gzip writes the time of compression into its header, so the same
      // directory packed twice a second apart produces two different sums —
      // and this sum is what the remote directory is NAMED after. Measured:
      // two archives of one file, one second apart, gave 2 distinct sha256
      // with `-czf` and 1 with `| gzip -n`.
      //
      // Two consequences, and the second is the load-bearing one. A peer
      // repacking the bundle to check what the node holds could compare
      // only its LENGTH, because the sums were guaranteed to differ — an
      // «almost proof» where a proof was one flag away. And the skip on an
      // unchanged build never fired: every deployment minted a new digest,
      // so `test -d <digest>` was always false and the same bytes crossed
      // the link again. (omni-74, after their size-matched, sum-mismatched
      // comparison.)
      // The gateway may run under a different UID on a different OS. Only
      // public web assets use canonical archive metadata. Operator inputs
      // keep their original access modes.
      let packed: { exitCode: number; stderr: string } | undefined;
      if (publicGateway) {
        await writePortableArchive(localDir, archive, { regularFilesOnly: true });
      } else {
        packed = await this.execution.exec(
          `COPYFILE_DISABLE=1 tar --no-xattrs -cf - -C ${shellEscape(localDir)} . | gzip -n > ${shellEscape(archive)}`,
        );
      }
      // Read, and judged whole, BEFORE it is summed. `exec` never throws, and
      // this pipeline's status is gzip's alone, so a `tar` that stopped
      // halfway left a short archive that was then summed, sent, checked
      // against its own short sum — and failed only on the node: «gzip:
      // stdin: unexpected end of file» (sample-202609221949-23dce2f6 to test,
      // 2026-09-22). The sum proves the file ARRIVED as it left; nothing
      // proved it left whole.
      const content = await fsp.readFile(archive).catch(() => null);
      const verdict = content ? wholeTarGz(content) : 'no archive was written';
      if ((packed?.exitCode ?? 0) !== 0 || verdict !== true) {
        const words = (packed?.stderr || '').trim().split('\n').slice(-3).join(' | ');
        throw new Error(
          `Packing ${localDir} for the node failed (exit ${packed?.exitCode ?? 0}; ${verdict === true ? 'archive whole' : verdict})` +
            (words ? `: ${words}` : '') +
            ' — nothing was sent',
        );
      }
      return await consume(archive, content!.length, crypto.createHash('sha256').update(content!).digest('hex'), content!);
    } finally {
      await fsp.rm(staging, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  private async deliverStaticArchive(target: DeployTarget, remoteRoot: string, archive: string, bytes: number,
    digest: string, link?: string) {
      const publicGateway = remoteRoot === GATEWAY_STATIC_ROOT;
      const remoteDir = `${remoteRoot}/${digest}`;
      const remoteFile = `${remoteDir}.tar.gz`;

      // Already there: the same build was sent before. Transferring it again
      // costs 32 MB over a link that may be an SSH tunnel, for no change.
      //
      // The question is «is the BUNDLE there», and `test -d` answered «is
      // the DIRECTORY there» — two different statements, and the first
      // deployment made them disagree. `mkdir -p` had succeeded, the
      // transfer had landed short, and `tar` had died on the truncated
      // stream: the directory existed, holding nothing or part of a tree.
      // The next run would have seen it, answered «the node already has
      // this build», and skipped the delivery — reporting a saved transfer
      // where there was a missing portal. (omni-74 saw this coming before
      // the second attempt reached the step.)
      //
      // So readiness is a RECORD, written last, exactly as the app
      // artifacts do it with `.artifact-sha256`: a marker that cannot
      // outlive a failed unpack because it is written after one succeeds.
      //
      // Not `test -s index.html` either, which was the first idea: that is
      // a sign the CONTENT is present, and half a tree contains an
      // index.html too. The marker is a sign the OPERATION completed.
      // (omni-74 drew that distinction.)
      // It sits beside the directory rather than inside it — everything
      // inside is served to anyone who asks.
      const marker = `${remoteDir}.delivered`;
      const exists = await this.sshExec(
        target,
        `test -s ${shellEscape(marker)} && test -d ${shellEscape(remoteDir)} && echo yes || echo no`,
      ).catch(() => 'no');
      //
      // What «already there» excuses is the TRANSFER, not the deployment.
      // This used to `return` here, and under the old mount that was exact:
      // the gateway mounted the build directory itself, so a container
      // recreated with this digest as its source served this digest, and
      // nothing else had to happen. Serving through
      // `current-<project>-<stack>` moves that fact into the link, and a
      // deployment that does not point the link has not deployed.
      //
      // The case is a ROLLBACK, and only a rollback: forward releases carry
      // new content, so a new digest, so this is false. Deploy A, deploy B,
      // then ask for A again — A's bundle and its marker are still on the
      // node, the early return fired, and the link stayed on B. The gateway
      // went on serving B while the release said A, with nothing anywhere
      // saying so. Which is the version you least want wrong.
      const alreadyThere = exists.trim() === 'yes';

      // Whatever a previous attempt left half-written is not a starting
      // point: unpacking onto it would merge two trees.
      if (!alreadyThere) {
        await this.sshExec(target, `rm -rf ${shellEscape(remoteDir)} ${shellEscape(marker)}`).catch(() => undefined);

        await this.sshExec(target, `${publicGateway ? 'umask 022 && ' : ''}mkdir -p ${shellEscape(remoteDir)}`);
        await this.uploadToNode(target, archive, remoteFile);

        // `uploadFile` already refuses a file that landed SHORT. That catches
        // the likely failure and not the other one: a transfer that completes
        // and corrupts in the middle has the right length and the wrong
        // bytes, and `tar` would report it three steps later as a broken
        // archive rather than as a bad transfer.
        //
        // The sum costs nothing to obtain here, because it is already the
        // name of the directory this is going into. `sha256sum` on the node,
        // `shasum -a 256` where that is what exists — asking for both and
        // taking whichever answers beats assuming the platform.
        // (omni-74's objection: the size check was one class of failure, and
        // the stronger check needed no new information.)
        const sum = await this.sshExec(
          target,
          `sha256sum ${shellEscape(remoteFile)} 2>/dev/null || shasum -a 256 ${shellEscape(remoteFile)}`,
        );
        const landed = sum.trim().split(/\s+/)[0]?.slice(0, 16);
        if (landed !== digest) {
          await this.sshExec(target, `rm -f ${shellEscape(remoteFile)}`).catch(() => undefined);
          throw new Error(
            `The static bundle arrived corrupt: sent sha256 ${digest}, the node has ${landed ?? 'no readable sum'}. ` +
              'Nothing was unpacked and the partial file was removed.',
          );
        }

        const access = publicGateway ? ' --no-same-owner --same-permissions' : '';
        await this.sshExec(target, `tar -xzf ${shellEscape(remoteFile)}${access} -C ${shellEscape(remoteDir)} && rm -f ${shellEscape(remoteFile)}`);
      }
      // A tab opened before this deployment asks for chunks of the build it
      // loaded; they are carried into this one, and builds nobody serves go
      // (`static-carry-forward.ts`). Before the marker: it is part of what
      // «delivered» means now.
      await this.carryPreviousBuildForward(target, remoteRoot, remoteDir);
      if (publicGateway) await this.sshExec(target, checkPublicGatewayTree(remoteRoot, remoteDir));
      // AFTER the carry-forward, because that reads the link to find the build
      // open tabs loaded — the one being replaced.
      if (link) await this.pointStaticLinkAt(target, link, digest);
      // Last, and only now: the unpack is what this records.
      if (!alreadyThere) await this.sshExec(target, `printf %s ${shellEscape(digest)} > ${shellEscape(marker)}`);

      this.logger.info(
        { host: target.host, remoteDir, bytes: alreadyThere ? 0 : bytes, transferred: !alreadyThere },
        alreadyThere ? 'The node already had this build — pointed at it' : 'Static bundle delivered to the node',
      );
      return { remoteDir, bytes: alreadyThere ? 0 : bytes };
  }

  /** Adopt only the already-serving route. Fleet and the pinned node
   * independently reconstruct the same plan. The receiver consumes the
   * administrative grant through its local one-shot publication service. */
  async adoptInitialGateway(target: DeployTarget, connector: Pick<SlaveConnector, 'pinnedService'>,
    review: InitialGatewayReview, digest: string) {
    const machine = { ...target };
    this.assertManagedTarget(machine);
    const { nodeId, port, identity } = gatewayEndpoint(machine);
    const fixed = structuredClone(review);
    const { project, stack, definition, membership, policy, binding, expiresAt } = fixed;
    const scope = { project, stack };
    const { initial, slots } = policy;
    if (initialGatewayDigest(machine, fixed) !== digest || policy.nodeId !== nodeId || !initial ||
        expiresAt > initial.expiresAt || policy.sockets.container !== binding.container ||
        policy.sockets.volume !== binding.volume || ![definition, membership].every(s => /^[a-f0-9]{64}$/.test(s)))
      throw Error('Initial gateway approval does not match the registered recipient and socket review');
    const { incumbentRoute } = await import('../project/initial-route.js');
    const { managedInstallationDigest } = await import('../project/managed-handoff.js');
    const { gatewayPublicationDigest, reviewGatewayPublication } = await import('../infrastructure/gateway-publisher.js');
    const { id: route, generation: source } = incumbentRoute(scope, policy);
    const installations = managedInstallationDigest(slots.b);
    const admission = topologyRevision(['omnitron/initial-route/v1', project, stack, policy, membership]);
    const grant: GatewayPublication = { protocol: 1, ...scope, operation: 'adopt', admission, source, binding, expiresAt };
    const publication = gatewayPublicationDigest(grant);
    reviewGatewayPublication(grant, publication);
    const receipt = { protocol: 1 as const, ...scope, route };
    const expected = { ...receipt, membership, installations, definition, digest: admission,
      source: slots.a.identity, target: slots.b.identity };
    const selected = { ...receipt, membership, installations, definition, runtime: initial.source.stack,
      revision: initial.source.revision, owner: source.owner, inventory: source.inventory, manifestSha256: source.manifestSha256 };
    return this.underLease(machine, 'initial gateway ' + project + '/' + stack, async () => {
      const rpc = connector.pinnedService(machine.host, port, nodeId, identity, 'OmnitronProject');
      const confirm = async () => {
        await this.confirmLease(machine, 'confirm initial gateway review');
        reviewGatewayPublication(grant, publication);
      };
      if (!isDeepStrictEqual(await rpc('reviewNodeInitialRoute', scope, confirm), expected))
        throw Error('The recipient did not confirm this initial gateway review');
      // The operation can complete before the RPC reply reaches the controller.
      // Never issue a second mutation. Require both a verified Fleet receipt
      // and a new read of the exact selected generation on the pinned node.
      const reply = await this.withGatewayPublication(machine, grant, publication, async () => {
        try { return { result: await rpc('adoptNodeInitialRoute', { ...scope, digest: admission }, confirm) }; }
        catch (error) { return { error }; }
      });
      const observed = await rpc('inspectNodeHandoff', scope, confirm);
      if (('result' in reply && !isDeepStrictEqual(reply.result, receipt)) || !isDeepStrictEqual(observed, selected))
        throw Error('Initial gateway publication is unconfirmed. Inspect the retained operation before continuing',
          { cause: 'error' in reply ? reply.error : undefined });
      return { ...expected, publication, reconciled: 'error' in reply };
    });
  }

  /** Only the registered administrative connection can hold the publication
   * lock. The recipient's authenticated project RPC performs the live checks
   * concurrently. Neither result by itself is a successful publication. */
  async withGatewayPublication<T>(target: DeployTarget, grant: GatewayPublication,
    digest: string, invoke: () => Promise<T>): Promise<T> {
    this.assertManagedTarget(target);
    if (!target.registrationId || target[serviceAccount]) throw Error('Gateway publication requires a registered administrative endpoint');
    const publication = structuredClone(grant);
    const { reviewGatewayPublication } = await import('../infrastructure/gateway-publisher.js');
    reviewGatewayPublication(publication, digest);
    const payload = Buffer.from(JSON.stringify(publication)).toString('base64url');
    if (payload.length > 96 * 1024) throw Error('Oversized Fleet gateway publication');
    return this.underLease(target, 'gateway ' + publication.project + '/' + publication.stack, async () => {
      const bundle = await this.inspectInstalledBundle(target);
      const runtime = bundle.applicationRuntime;
      assertResidentApplicationRuntime(runtime);
      if (!runtime.execution?.lifetime || bundle.managed?.applicationAccount?.uid !== publication.binding.uid ||
          stackDefinitionFingerprint(runtime) !== publication.source.owner)
        throw Error('Gateway publication does not match the service account and resident owner');
      reviewGatewayPublication(publication, digest);
      const [administration, receiver] = await Promise.allSettled([
        this.sshExec(target, 'omnitron --json fleet gateway-operation ' + shellEscape(payload) + ' --review ' + shellEscape(digest), 200_000),
        Promise.resolve().then(invoke),
      ]);
      if (receiver.status === 'rejected') throw receiver.reason;
      if (administration.status === 'rejected') throw administration.reason;
      const receipt = JSON.parse(administration.value);
      if (receipt?.ok !== true || receipt.data?.digest !== digest || receipt.data?.operation !== publication.operation)
        throw Error('The reviewed Fleet gateway operation was not confirmed');
      assertSameApplicationRuntime(runtime, (await this.inspectInstalledBundle(target)).applicationRuntime);
      return receiver.value;
    });
  }

  /** Recheck under the receiver's gateway lock before publishing. A generation
   * selector is never replaced by a direct link, including during a rollback. */
  async reviewStaticSelector(target: DeployTarget, link: string): Promise<void> {
    await this.directSelector(target, link);
  }

  /** The same receiver validates the pair at review and at publication.
   * A missing acknowledgement is recoverable only with the original pair. */
  async directGatewayPair(target: DeployTarget, link: string,
    pair: Pick<import('../shared/dto/project.js').DirectGatewayPair, 'sourceTree' | 'targetTree' | 'digest'>,
    commit?: { previous: string; sourceGeneration: string; verify: () => Promise<void>; check: () => void }): Promise<import('../shared/dto/project.js').DirectGatewayPair> {
    const { sourceTree, targetTree, digest } = pair;
    gatewayEndpoint(target);
    const build = (value: string) => typeof value === 'string' && /^[0-9a-f]{16}$/.test(value);
    if (!target.expectedHostFingerprint || !/^current-[a-zA-Z0-9_.-]+$/.test(link) ||
        !build(digest) || ![sourceTree, targetTree].every(value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)) ||
        sourceTree === targetTree || (commit && (!build(commit.previous) || digest === commit.previous ||
          typeof commit.sourceGeneration !== 'string' || !/^[a-f0-9]{64}$/.test(commit.sourceGeneration))))
      throw Error('Invalid direct gateway publication authority');
    const run = async () => {
      if (commit) await this.assertNoPendingHostOperations(target);
      const command = ['omnitron', '--json', 'fleet', 'select-static', shellEscape(link),
        '--source-tree', shellEscape(sourceTree), '--target-tree', shellEscape(targetTree), '--target-build', shellEscape(digest),
        ...(commit ? ['--previous', shellEscape(commit.previous), '--source-generation', shellEscape(commit.sourceGeneration)] : ['--check'])];
      await commit?.verify();
      commit?.check();
      const result = JSON.parse(await this.sshExec(target, command.join(' '), 120_000));
      const previous = commit ? commit.previous : result?.data?.previous;
      const sourceGeneration = commit ? commit.sourceGeneration : result?.data?.sourceGeneration;
      const expected = { mode: 'direct' as const, link, previous, digest, sourceTree, targetTree, sourceGeneration };
      if (result?.ok !== true || !build(previous) || previous === digest || typeof sourceGeneration !== 'string' ||
          !/^[a-f0-9]{64}$/.test(sourceGeneration) || !isDeepStrictEqual(result.data, expected))
        throw Error('The receiver did not confirm the exact direct gateway pair');
      return expected;
    };
    return commit ? this.underLease(target, 'select reviewed gateway ' + link, run) : run();
  }

  private async directSelector(target: DeployTarget, link: string, digest?: string) {
    const command = ['omnitron', '--json', 'fleet', 'select-static', shellEscape(link), digest ? shellEscape(digest) : '--check'];
    const result = JSON.parse(await this.sshExec(target, command.join(' ')));
    if (result?.ok !== true || result.data?.link !== link || result.data.mode !== 'direct' || result.data.digest !== digest)
      throw Error('The gateway did not confirm the direct selector. Inspect its active generation before continuing');
  }

  private async pointStaticLinkAt(target: DeployTarget, link: string, digest: string): Promise<void> {
    await this.directSelector(target, link, digest);
    this.logger.info({ host: target.host, link, digest }, 'The gateway now serves this build through its link');
  }

  /**
   * The owner-scoped overload publishes a retained asset pool and fails closed.
   * The legacy positional overload retains its previous best-effort gateway
   * carry-forward behavior; it does not provide the owner-scoped guarantee.
   */
  async carryPreviousBuildForward(target: DeployTarget, input: StaticAssetPublication): Promise<StaticAssetReceipt>;
  async carryPreviousBuildForward(target: DeployTarget, root: string, fresh: string): Promise<void>;
  async carryPreviousBuildForward(target: DeployTarget, input: string | StaticAssetPublication, fresh?: string): Promise<void | StaticAssetReceipt> {
    if (typeof input !== 'string') {
      const { immutableAssetsRoot, immutableAssetsScript, verifiedAssetReceipt } = await import('./static-carry-forward.js');
      immutableAssetsRoot(input.owner);
      // The native execution fence serializes every publisher, including reentrant calls.
      return this.underLease(target, 'retain immutable public assets', async () => {
        await this.assertNoPendingHostOperations(target);
        const fs = await import('node:fs/promises');
        const { tmpdir } = await import('node:os');
        const { join } = await import('node:path');
        const { randomUUID } = await import('node:crypto');
        const temporary = await fs.mkdtemp(join(tmpdir(), 'omnitron-static-assets-'));
        const local = join(temporary, 'request.json');
        const remote = '/tmp/omnitron-static-assets-' + randomUUID() + '.json';
        try {
          await fs.writeFile(local, JSON.stringify(input), { mode: 0o600, flag: 'wx' });
          await this.uploadToNode(target, local, remote);
          const output = await this.sshExec(target, immutableAssetsScript(remote), 300_000);
          const receipt = verifiedAssetReceipt(input, output);
          this.logger.info({ host: target.host, owner: input.owner, ...receipt }, 'Immutable public asset bytes retained');
          return receipt;
        } finally {
          await fs.rm(temporary, { recursive: true, force: true });
          await this.sshExec(target, 'rm -f -- ' + shellEscape(remote)).catch(() => undefined);
        }
      });
    }
    const root = input;
    if (!fresh) throw new Error('Missing legacy static build');
    try {
      const { GATEWAY_MOUNTS_COMMAND, readGatewayMounts, carryForwardScript } = await import('./static-carry-forward.js');
      const mounts = readGatewayMounts(await this.sshExec(target, GATEWAY_MOUNTS_COMMAND).catch(() => ''));
      const script = carryForwardScript({ root, fresh, serving: mounts.serving, mounted: mounts.mounted, keep: 5 });
      const said = await this.sshExec(target, `bash -c ${shellEscape(script)}`, 300_000);
      this.logger.info(
        { host: target.host, fresh, serving: mounts.serving, said: said.trim() },
        'The build open tabs loaded is carried forward; builds nobody serves are removed',
      );
    } catch (err) {
      this.logger.warn(
        { host: target.host, fresh, error: (err as Error).message.slice(0, 400) },
        'Could not carry the previous build forward — open tabs will reload onto the new one',
      );
    }
    return undefined;
  }

  private async signalRemoteDaemon(target: DeployTarget, appName: string): Promise<{ ok: boolean; detail: string }> {
    try {
      // No `2>/dev/null`, no `|| true`: the failure IS the information.
      const out = await this.sshExec(target, `omnitron restart ${shellEscape(appName)} 2>&1`);
      const failed = /unknown app|failed|not found|no such/i.test(out);
      if (failed) {
        this.logger.error(
          { host: target.host, app: appName, detail: out.trim().slice(0, 300) },
          'The node refused to start this app — its artifact is installed and its daemon does not know the app',
        );
        return { ok: false, detail: out.trim().slice(0, 300) };
      }
      return { ok: true, detail: out.trim().slice(0, 200) };
    } catch (err) {
      const detail = (err as Error).message;
      this.logger.error({ host: target.host, app: appName, error: detail }, 'Could not reach the node to start this app');
      return { ok: false, detail };
    }
  }

  /**
   * Record that the app now runs this artifact — written only after it came
   * up healthy on it, never at unpack time, so a deployment interrupted
   * between installing and starting leaves the old record and the next one
   * ships and starts again. No checksum, no record: the next deployment then
   * cannot tell, and «cannot tell» deploys.
   *
   * A write that fails is said and not fatal: the app runs; the next
   * deployment transfers once more than it needed to.
   */
  private async recordRunningArtifact(
    target: DeployTarget,
    remotePath: string,
    app: string,
    checksum: string | undefined,
  ): Promise<void> {
    if (!checksum) return;
    try {
      await this.sshExec(target, `printf %s ${shellEscape(checksum)} > ${shellEscape(`${remotePath}/${ARTIFACT_CHECKSUM_FILE}`)}`);
    } catch (err) {
      this.logger.warn(
        { node: target.host, app, error: (err as Error).message },
        'The app runs its new artifact and the node could not record which — the next deployment ships it again',
      );
    }
  }

  private async deploymentInventory(target: DeployTarget, project: string, owner: ApplicationRuntime): Promise<ReturnType<typeof projectNodeApps> | null> {
    const answer = await this.askNodeStatus(target);
    const status = answer.code === 0 ? readNodeStatus(answer.raw, owner) : null;
    return status ? projectNodeApps(status, project) : null;
  }

  /**
   * The apps this node reports as online, by their bare names.
   *
   * One question for the whole node. The per-app check beside this one asks
   * the same command, and asking it six times to decide six restarts is six
   * SSH round trips for one answer.
   *
   * An empty set on any failure: not knowing what is running is not a claim
   * that nothing is, and the caller's fallback — restart it — is the safe
   * reading of "we could not tell".
   */
  private async appsOnline(target: DeployTarget, project: string): Promise<Set<string>> {
    try {
      const answer = await this.askNodeStatus(target);
      const status = readNodeStatus(answer.raw);
      if (!status) {
        this.logger.warn(
          { node: target.host, project, said: answer.words },
          'The node did not answer what it is running — every app will be restarted',
        );
        return new Set();
      }
      return onlineNodeApps(projectNodeApps(status, project));
    } catch (err) {
      this.logger.warn(
        { node: target.host, project, error: (err as Error).message },
        'Could not read what this node is running — every app will be restarted',
      );
      return new Set();
    }
  }

  /**
   * Whether the app is actually running on the node.
   *
   * This returned `void` on every path — a match, a mismatch, a parse failure,
   * an unreachable node — under a comment reading "Health check is
   * best-effort". A verification that cannot fail is not a verification, and
   * it is worse than none: its presence in the sequence is what persuades a
   * reader that the deployment was checked.
   *
   * The reading itself is in `readNodeHealth`, where the test can reach it.
   */
  private async verifyHealth(
    target: DeployTarget,
    appName: string,
    project: string,
  ): Promise<{ online: boolean; detail: string }> {
    const answer = await this.askNodeStatus(target);
    if (answer.code === UNREADABLE) {
      return { online: false, detail: `could not read the node's status: ${answer.words}` };
    }

    const health = readNodeHealth(answer.raw, appName, project);
    return health.online || !answer.words ? health : { online: false, detail: `${health.detail}: ${answer.words}` };
  }

  /**
   * `omnitron status --json` on a node: its stdout is DATA, so it comes
   * through the data channel — past the transport's masker, which rewrites a
   * value such as `"token": …` into something that is no longer JSON — and
   * its stderr stays words, masked, and separate. `2>&1` used to fold the two
   * together, so an answer that could not be parsed was quoted into the log
   * whole. Three readers: the daemon check before a restart, `appsOnline`,
   * `verifyHealth`. None logs `raw`.
   *
   * `UNREADABLE` when the node could not be asked at all, with the reason as
   * the words.
   */
  private async askNodeStatus(target: DeployTarget): Promise<{ raw: string; words: string; code: number }> {
    try {
      const answer = await this.readFromNode(target, 'omnitron status --json', 15_000);
      return { raw: answer.stdout, words: answer.stderr.trim().split('\n')[0] ?? '', code: answer.code };
    } catch (err) {
      return { raw: '', words: (err as Error).message, code: UNREADABLE };
    }
  }

  // ===========================================================================
  // Private — Progress
  // ===========================================================================

  emitProgress(node: string, app: string, status: DeployStatus, progress: number, message: string): void {
    const event: DeployProgressRecord = { ...transferScope.getStore(), node, app, status, progress, message: redactDiagnosticText(message), at: new Date().toISOString() };
    this.lastProgress.set(deploymentProgressKey(event), event);
    for (const handler of this.progressHandlers) {
      try {
        handler(event);
      } catch {
        // Handler failure must not break deployment
      }
    }
  }

  /**
   * What each app on each node is doing, newest first.
   *
   * For a console that polls. Returned as a list rather than the map so a
   * caller cannot hold a reference that keeps changing underneath it while
   * it renders.
   */
  getProgress(): DeployProgressRecord[] {
    return [...this.lastProgress.values()].sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
  }
}
