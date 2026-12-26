/**
 * Database Module for Titan Framework
 *
 * Minimal DI wrapper around Kysera. Creates Kysely instances from config,
 * provides AsyncLocalStorage transaction context, and base repository class.
 *
 * ## Singleton Management
 *
 * Uses the DI container's built-in singleton scope. Each container gets its
 * own isolated DatabaseManager instance. Call `container.dispose()` to clean up.
 */

import {
  DynamicModule,
  Provider,
  ProviderDefinition,
  RegistrationOptions,
  ServiceIdentifier,
  IModule,
  Scope,
} from '@omnitron-dev/titan/nexus';
import { Module } from '@omnitron-dev/titan/decorators';
import { DatabaseManager } from './database.manager.js';
import { DatabaseHealthIndicator } from './database.health.js';
// Migrations use the shared engine through the migration entry point.
import {
  getRepositoryMetadata,
  getDecoratorPlugins,
  getSoftDeleteConfig,
  getTimestampsConfig,
  getAuditConfig,
  compileRLSDecorators,
  type CompiledRLSDecorators,
} from './database.decorators.js';
import type { RepositoryConstructor } from './database.internal-types.js';
import {
  DATABASE_HEALTH_INDICATOR,
  DATABASE_MANAGER,
  DATABASE_MODULE_OPTIONS,
  DATABASE_CONNECTION,
  getDatabaseConnectionToken,
  getRepositoryToken,
  DATABASE_DEFAULT_CONNECTION,
} from './database.constants.js';
import type { DatabaseModuleOptions, DatabaseModuleAsyncOptions, DatabaseOptionsFactory } from './database.types.js';
import type { Kysely } from 'kysely';
import type { Plugin as KyseraPlugin } from '@kysera/executor';
import { LOGGER_SERVICE_TOKEN, type ILoggerModule } from '@omnitron-dev/titan/module/logger';

@Module()
export class TitanDatabaseModule {
  name = 'TitanDatabaseModule';

  /**
   * Lifecycle hook: close all database connections on app shutdown.
   * Without this, file-watcher restarts leak PG connections until
   * max_connections is exhausted ("too many clients already").
   */
  async onStop(app: any): Promise<void> {
    try {
      const container = app?.container;
      if (!container?.has?.(DATABASE_MANAGER)) return;
      const manager: DatabaseManager = await container.resolve(DATABASE_MANAGER);
      await manager.closeAll();
    } catch {
      // Best-effort — process may already be tearing down
    }
  }

  static async resetForTesting(): Promise<void> {
    return Promise.resolve();
  }

  // ---------------------------------------------------------------------------
  // Public API
  // ---------------------------------------------------------------------------

  static forRoot(options: DatabaseModuleOptions = {}): DynamicModule {
    return this.createModule(
      [DATABASE_MODULE_OPTIONS, { useValue: options }],
      options
    );
  }

  static forRootAsync(options: DatabaseModuleAsyncOptions): DynamicModule {
    const optionsProviders = this.createAsyncProviders(options);
    return this.createModule(optionsProviders, options);
  }

  private static _featureCounter = 0;

  static forFeature(repositories: RepositoryConstructor[] = []): DynamicModule {
    const providers: Array<[ServiceIdentifier<unknown>, ProviderDefinition<unknown>, RegistrationOptions]> = [];

    for (const repository of repositories) {
      const metadata = getRepositoryMetadata(repository);
      if (!metadata) continue;

      const factoryFn = async (manager: DatabaseManager) => {
        // Build per-repository plugins from decorator metadata
        const decoratorPluginNames = getDecoratorPlugins(repository);
        let db: Kysely<unknown>;
        // Late-bound repository instance for RLS policy predicates: the
        // plugin-aware executor must exist BEFORE the repository does.
        const instanceHolder: { current?: object } = {};
        let compiledRLS: CompiledRLSDecorators | null = null;

        if (decoratorPluginNames.length > 0) {
          // Create executor with decorator-specified plugins merged with global plugins
          const plugins: KyseraPlugin[] = [];

          const softDeleteConfig = getSoftDeleteConfig(repository);
          if (softDeleteConfig) {
            const { softDeletePlugin } = await import('@kysera/soft-delete');
            plugins.push(softDeletePlugin({
              deletedAtColumn: softDeleteConfig.column,
              includeDeleted: softDeleteConfig.includeDeleted,
              tables: softDeleteConfig.tables,
            }));
          }

          const timestampsConfig = getTimestampsConfig(repository);
          if (timestampsConfig) {
            const { timestampsPlugin } = await import('@kysera/timestamps');
            plugins.push(timestampsPlugin({
              createdAtColumn: timestampsConfig.createdAt,
              updatedAtColumn: timestampsConfig.updatedAt,
            }));
          }

          const auditConfig = getAuditConfig(repository);
          if (auditConfig) {
            const { auditPlugin } = await import('@kysera/audit');
            plugins.push(auditPlugin({
              auditTable: auditConfig.table,
              captureOldValues: auditConfig.captureOldValues,
              captureNewValues: auditConfig.captureNewValues,
            }));
          }

          // Compile @Policy/@Allow/@Deny/@Filter metadata into a real
          // rlsPlugin. Before this, the RLS decorators wrote metadata that
          // nothing read — an annotated repository ran with ZERO filtering.
          compiledRLS = compileRLSDecorators(repository, metadata.table, () => instanceHolder.current);
          if (compiledRLS) {
            const { rlsPlugin, defineRLSSchema } = await import('@kysera/rls');
            // Thread module-level RLS defaults (kysera 0.10+): conditional
            // policy activation inputs and the bulk value-check bound.
            const rlsDefaults = manager.getRlsDefaults();
            plugins.push(
              rlsPlugin({
                schema: defineRLSSchema(compiledRLS.schema as never),
                ...(rlsDefaults?.activation ? { activation: rlsDefaults.activation } : {}),
                ...(rlsDefaults?.maxBulkRowChecks !== undefined
                  ? { maxBulkRowChecks: rlsDefaults.maxBulkRowChecks }
                  : {})
              }) as KyseraPlugin
            );
          }

          // Get executor with decorator plugins + global plugins.
          // A live reference: repositories are Singletons and capture `db` in
          // their constructor, so they must not be handed an object that
          // reconnection replaces.
          db = await manager.getRepositoryExecutorRef(metadata.connection, plugins);
        } else {
          // Same, for a repository with no plugins of its own.
          db = manager.getConnectionRef(metadata.connection);
        }

        const instance = new (repository as any)(db, metadata.table);
        instanceHolder.current = instance as object;

        // @BypassRLS methods run under a system context (elevation requires
        // an ambient RLS context to elevate FROM — calling one without a
        // context is an error, matching requireContext semantics).
        if (compiledRLS && compiledRLS.bypassMethods.length > 0) {
          const { rlsContext } = await import('@kysera/rls');
          for (const method of compiledRLS.bypassMethods) {
            const original = (instance as Record<string | symbol, unknown>)[method];
            if (typeof original === 'function') {
              (instance as Record<string | symbol, unknown>)[method] = (...args: unknown[]) =>
                rlsContext.asSystemAsync(async () =>
                  (original as (...a: unknown[]) => unknown).apply(instance, args)
                );
            }
          }
        }

        return instance;
      };

      providers.push([
        repository,
        { useFactory: factoryFn, inject: [DATABASE_MANAGER], scope: Scope.Singleton },
        { override: true },
      ]);

      providers.push([
        getRepositoryToken(repository),
        { useFactory: async (instance: unknown) => instance, inject: [repository], scope: Scope.Singleton },
        { override: true },
      ]);
    }

    // Use a unique module class per forFeature call to avoid name collision
    // with forRoot. The container deduplicates modules by name, so forFeature
    // must have a distinct name from forRoot's TitanDatabaseModule.
    const featureId = ++TitanDatabaseModule._featureCounter;
    @Module()
    class TitanDatabaseFeatureModule {
      name = `TitanDatabaseModule$Feature${featureId}`;
    }

    return {
      module: TitanDatabaseFeatureModule,
      providers,
      exports: providers.map((p) => p[0]),
    };
  }

  // ---------------------------------------------------------------------------
  // Internal: shared module builder
  // ---------------------------------------------------------------------------

  private static createModule(
    optionsProvider: [ServiceIdentifier<unknown>, ProviderDefinition<unknown>] | Array<[ServiceIdentifier<unknown>, ProviderDefinition<unknown>] | Provider<unknown>>,
    moduleOptions: DatabaseModuleOptions | DatabaseModuleAsyncOptions = {}
  ): DynamicModule {
    const providers: Array<[ServiceIdentifier<unknown>, ProviderDefinition<unknown>] | Provider<unknown>> = [];

    // Options provider(s)
    if (Array.isArray(optionsProvider) && Array.isArray(optionsProvider[0])) {
      // Multiple providers from createAsyncProviders
      providers.push(...(optionsProvider as Array<[ServiceIdentifier<unknown>, ProviderDefinition<unknown>]>));
    } else {
      providers.push(optionsProvider as [ServiceIdentifier<unknown>, ProviderDefinition<unknown>]);
    }

    // DatabaseManager — creates Kysely instances, manages pools
    providers.push([
      DATABASE_MANAGER,
      {
        useFactory: async (opts: DatabaseModuleOptions, loggerModule: ILoggerModule) => {
          const logger = loggerModule.create('Database');
          const manager = new DatabaseManager(opts, logger);
          await manager.init();
          return manager;
        },
        inject: [DATABASE_MODULE_OPTIONS, LOGGER_SERVICE_TOKEN],
        scope: Scope.Singleton,
      },
    ]);

    // Class alias for DatabaseManager
    providers.push([
      DatabaseManager,
      {
        useFactory: async (manager: DatabaseManager) => manager,
        inject: [DATABASE_MANAGER],
        scope: Scope.Singleton,
      },
    ]);

    // Default connection.
    //
    // A live reference, not the instance itself: this provider is a Singleton,
    // so whatever it returns is held for the process lifetime, while
    // reconnection destroys the Kysely instance and builds a new one. Handing
    // out the instance meant one reconnect left every consumer holding a
    // destroyed driver for good.
    providers.push([
      DATABASE_CONNECTION,
      {
        useFactory: async (manager: DatabaseManager) => manager.getConnectionRef(DATABASE_DEFAULT_CONNECTION),
        inject: [DATABASE_MANAGER],
        scope: Scope.Singleton,
      },
    ]);

    // Tokens must be known when the module is registered. forRootAsync
    // resolves dynamic names through DatabaseManager.
    const named = 'connections' in moduleOptions ? Object.keys(moduleOptions.connections ?? {}) : [];
    const connectionTokens = named.filter(name => name !== DATABASE_DEFAULT_CONNECTION).map(name => {
      const token = getDatabaseConnectionToken(name);
      providers.push([token, {
        useFactory: async (manager: DatabaseManager) => manager.getConnectionRef(name),
        inject: [DATABASE_MANAGER],
        scope: Scope.Singleton,
      }]);
      return token;
    });

    // Health indicator
    providers.push([
      DATABASE_HEALTH_INDICATOR,
      {
        useFactory: async (manager: DatabaseManager) => new DatabaseHealthIndicator(manager),
        inject: [DATABASE_MANAGER],
        scope: Scope.Singleton,
      },
    ]);

    providers.push([
      DatabaseHealthIndicator,
      {
        useFactory: async (indicator: DatabaseHealthIndicator) => indicator,
        inject: [DATABASE_HEALTH_INDICATOR],
        scope: Scope.Singleton,
      },
    ]);

    // Schema changes are explicit deployment operations, not DI side effects.
    // Use the migration entry point or `omnitron migrate` in Omnitron applications.

    const exports: Array<ServiceIdentifier<unknown>> = [
      DATABASE_MANAGER,
      DatabaseManager,
      DATABASE_CONNECTION,
      ...connectionTokens,
      DATABASE_HEALTH_INDICATOR,
      DatabaseHealthIndicator,
      DATABASE_MODULE_OPTIONS,
    ];

    const result: DynamicModule = {
      module: TitanDatabaseModule,
      imports: ('imports' in moduleOptions ? (moduleOptions as DatabaseModuleAsyncOptions).imports as IModule[] : undefined) || [],
      providers,
      exports,
    };

    if ('isGlobal' in moduleOptions && moduleOptions.isGlobal) {
      result.global = true;
    }

    return result;
  }

  // ---------------------------------------------------------------------------
  // Internal: async options providers
  // ---------------------------------------------------------------------------

  private static createAsyncProviders(
    options: DatabaseModuleAsyncOptions
  ): Array<[ServiceIdentifier<unknown>, ProviderDefinition<unknown>]> {
    const providers: Array<[ServiceIdentifier<unknown>, ProviderDefinition<unknown>]> = [];

    if (options.useFactory) {
      providers.push([
        DATABASE_MODULE_OPTIONS,
        {
          useFactory: async (...args: unknown[]) => Promise.resolve(options.useFactory!(...args)),
          inject: options.inject || [],
          scope: Scope.Singleton,
        },
      ]);
    } else if (options.useExisting) {
      providers.push([
        DATABASE_MODULE_OPTIONS,
        {
          useFactory: async (factory: DatabaseOptionsFactory) => factory.createDatabaseOptions(),
          inject: [options.useExisting],
          scope: Scope.Singleton,
        },
      ]);
    } else if (options.useClass) {
      providers.push([
        options.useClass,
        { useClass: options.useClass, scope: Scope.Singleton },
      ]);
      providers.push([
        DATABASE_MODULE_OPTIONS,
        {
          useFactory: async (factory: DatabaseOptionsFactory) => factory.createDatabaseOptions(),
          inject: [options.useClass],
          scope: Scope.Singleton,
        },
      ]);
    } else {
      providers.push([DATABASE_MODULE_OPTIONS, { useValue: {} }]);
    }

    return providers;
  }
}

// Backward-compatible alias
export { TitanDatabaseModule as DatabaseModule };
