/**
 * @omnitron-dev/omnitron — Public API
 *
 * defineSystem() and defineEcosystem() are the main exports
 * for apps and the root omnitron.config.ts.
 */

export { defineSystem, validateProcessTopology } from './config/define-system.js';
export { defineRequestOnly, type RequestOnlyDefinition, type RequestOnlySpec } from './orchestrator/request-only.js';
export { defineEcosystem } from './config/define-ecosystem.js';
export type { MigrationBinding } from './infrastructure/types.js';

export type {
  IAppDefinition,
  AppHealthAnswer,
  AppHealthHook,
  IProcessEntry,
  ProcessRateLimit,
  /** @deprecated Use IProcessEntry instead */
  IProcessTopologyEntry,
  IEcosystemConfig,
  IEcosystemAppEntry,
  IWatchConfig,
  IHttpTransportConfig,
  IWebSocketTransportConfig,
  ProcessInfoDto,
  SubProcessInfoDto,
  DaemonStatusDto,
  AggregatedMetricsDto,
  AggregatedHealthDto,
  LogEntryDto,
  AppDiagnosticsDto,
  AppStatus,
} from './config/types.js';
