/** Operator-side automation primitives shared by CLI, Console pipelines and deployment tools.
 * Credentials stay in the daemon vault; this entry point does not expose them to browser code.
 */
export { createDaemonClient, LONG_REQUEST_TIMEOUT } from './daemon/daemon-client.js';
export { assertExecutionCapabilities, type ExecutionCapabilities } from './daemon/execution-capabilities.js';
export { ExecutionService, type SSHTarget } from './execution/execution.service.js';
export type { InstalledBundle, ApplicationRuntime } from './services/host-upgrade.js';
export { RemoteDeployer, type DeployTarget } from './services/remote-deployer.service.js';
export { buildBundle, archiveBundle } from './services/bundle-builder.js';
export { PLATFORM_PROBE, parsePlatformProbe, planProvisioning } from './services/remote-provisioner.js';
export { StackInfrastructureManager } from './infrastructure/stack-infra-manager.js';
export { summariseProvisioning } from './infrastructure/provisioning-outcome.js';
export type { IOmnitronNodesService, IOmnitronPipelinesService, IOmnitronSecretsService } from './shared/dto/services.js';
export type { INodeWithStatus } from './shared/dto/nodes.js';

export type { HostOperationAllowance } from './services/host-operation-barrier.js';

export { immutableAssetsRoot } from './services/static-carry-forward.js';
export { publishLocalAssets } from './services/local-static-assets.js';
export { verifyLocalAssets, type LocalAssetProof } from './services/verify-static-assets.js';
export type {
  LocalStaticAssetRequest, FleetStaticAssetRequest, FleetStaticAssetSource, FleetStaticAssetReceipt,
  StaticAssetOwner, StaticAssetSource, StaticAssetPublication, StaticAssetReceipt,
} from './shared/dto/static-assets.js';
export { compileCustomRoutes } from './orchestrator/http-routes.js';
export type { RuntimeUpdatePlan, RuntimeUpdateReceipt, RuntimeUpdateStatus, VerifiedRuntimeReference } from './shared/dto/runtime-update.js';
