/**
 * Process Manager Module for Titan Framework
 *
 * Provides process management capabilities:
 * - Process spawning and lifecycle management
 * - Process pools with load balancing
 * - Supervisor patterns with restart policies
 * - Metrics collection and health monitoring
 * - Service proxy for transparent RPC
 *
 * @module @omnitron-dev/titan-pm
 */

// ============================================================================
// Module
// ============================================================================

export {
  ProcessManagerModule,
  PM_CONFIG_TOKEN,
  PM_MANAGER_TOKEN,
  PM_REGISTRY_TOKEN,
  PM_SPAWNER_TOKEN,
  PM_METRICS_TOKEN,
  PM_HEALTH_TOKEN,
  DEFAULT_PM_CONFIG,
} from './pm.module.js';

// ============================================================================
// Core Classes
// ============================================================================

export { ProcessManager } from './process-manager.js';
export { ProcessRegistry } from './process-registry.js';
export { ProcessSpawner, ProcessSpawnerFactory, killChildAndVerify } from './process-spawner.js';
export { ProcessPool } from './process-pool.js';
export { ProcessSupervisor } from './process-supervisor.js';
export { WorkflowStageUncertainError } from './process-workflow.js';
export { ProcessMetricsCollector } from './process-metrics.js';
export { ProcessHealthChecker } from './process-health.js';
export { ProcessLifecycleQueue, LifecyclePreempted, type LifecycleOp } from './lifecycle-queue.js';
export { computeBackoff, type BackoffConfig, type BackoffType } from '@omnitron-dev/titan/utils';
export { backoffSchedule, sleepBackoff } from './backoff.js';
export { getLiveness, isAlive, verifyPidIdentity, type Liveness } from './liveness.js';
export { discoverManagedProcesses, type DiscoveredProcess } from './discovery.js';
export {
  isChildToParent,
  isParentToChild,
  HEARTBEAT_INTERVAL_MS,
  HEARTBEAT_TIMEOUT_MS,
  type ChildToParentMessage,
  type ParentToChildMessage,
  type ChildReadyMessage,
  type ChildHeartbeatMessage,
  type ChildSnapshotResponseMessage,
  type ChildShutdownIntentMessage,
  type ChildErrorReportMessage,
  type ParentSnapshotRequestMessage,
  type ParentDrainMessage,
  type ParentConfigUpdateMessage,
} from './child-contract.js';

// ============================================================================
// Decorators
// ============================================================================

export {
  // Class decorators
  Process,
  Workflow,
  Actor,

  // Method decorators
  Public,
  Stage,
  Compensate,
  HealthCheck,
  OnShutdown,
  Trace,
  Metric,
  Validate,
  Cache,

  // Supervisor decorators
  Supervisor,
  Child,

  // Resilience decorators
  CircuitBreaker,
  RateLimit,
  Idempotent,

  // Metadata keys (internal — used by worker-runtime and testing)
  PROCESS_METADATA_KEY,
  PROCESS_METHOD_METADATA_KEY,
  SUPERVISOR_METADATA_KEY,
  WORKFLOW_METADATA_KEY,
} from './decorators.js';

// ============================================================================
// Enums
// ============================================================================

export { ProcessStatus, PoolStrategy, SupervisionStrategy, RestartDecision } from './types.js';

// ============================================================================
// Types & Interfaces
// ============================================================================

export type {
  // Core process types
  IProcessOptions,
  IProcessMetadata,
  IProcessMethodMetadata,
  IProcessInfo,

  // Service proxy
  ServiceProxy,
  IServiceProxyControl,

  // Process pool
  IProcessPoolOptions,
  IProcessPool,

  // Supervisor
  ISupervisorOptions,
  ISupervisorChild,
  ISupervisorConfig,
  ISupervisorChildConfig,

  // Events
  IProcessEvents,

  // Metrics & monitoring
  IProcessMetrics,
  IProcessTraffic,
  IProcessTrafficReporter,
  IPoolMetrics,
  ILatencyMetrics,
  IHealthStatus,
  IHealthCheck,

  // Configuration
  IBackoffOptions,
  IRestartPolicy,
  IProcessManager,
  IProcessManagerConfig,
  IProcessManagerModule,

  // Spawner (for testing utilities)
  IProcessSpawner,
  ISpawnOptions,
  IWorkerHandle,
} from './types.js';

// Common types (for testing utilities)
export type { ProcessMethod, AsyncProcessMethod, ServiceMethodMap } from './common-types.js';

export { ControllerHandoff, ControllerFencedError, HandoffBusyError } from './controller-handoff.js';
export type { ExecutionOwnerIdentity, ControllerGrant, HandoffTicket, ControllerHandoffStatus } from './controller-handoff.js';

export { OutputCapture } from './output-capture.js';
export type { ProcessOutputContext, ProcessOutputHandler } from './output-capture.js';

export { RestartWindow } from './restart-window.js';
