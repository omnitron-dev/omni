/**
 * Core container implementation for Nexus DI
 *
 * This is the main facade that delegates to internal services for:
 * - Registration (registration.ts)
 * - Factory creation (factory.ts)
 * - Resolution (resolution.ts)
 * - Scoping (scoping.ts)
 * - Async resolution (async-resolution.ts)
 * - Module loading (module-loader.ts)
 * - Lifecycle management (lifecycle.ts)
 *
 * @stable
 * @since 0.1.0
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { ModuleCompiler } from './module.js';
import { ContextManager, ContextProvider, resetContextManager } from './context.js';
import { LifecycleEvent, LifecycleManager } from './lifecycle.js';
import { isMultiToken, getTokenName, isOptionalToken, createToken } from './token.js';
import { Middleware, MiddlewarePipeline } from './middleware.js';
import { isConstructor, isAsyncProvider } from './provider-utils.js';
import { runInModuleScope } from './container/module-scope.js';
import type { ContainerStore } from './container/store.js';
import {
  DisposalError,
  ResolutionError,
  AsyncResolutionError,
  InvalidProviderError,
  ContainerDisposedError,
  CircularDependencyError,
  DependencyNotFoundError,
  DuplicateRegistrationError,
} from './errors.js';
import { Errors, toTitanError } from '../errors/factories.js';
import {
  Scope,
  IModule,
  Provider,
  ProviderDefinition,
  IContainer,
  Constructor,
  InjectionToken,
  ResolutionContext,
  ResolutionState,
  ContainerMetadata,
  RegistrationOptions,
  FactoryProvider,
  hasStreamOptions,
  MiddlewareContext,
} from './types.js';

// Import internal services
import {
  Registration,
  ModuleProviderInfo,
  RegistrationService,
  FactoryService,
  ResolutionService,
  ScopingService,
  AsyncResolutionService,
  ModuleLoaderService,
  LifecycleService,
  generateResolutionId,
  buildInjectionPlan,
  getPath,
  type Dependency,
} from './container/index.js';

import type { ILogger } from '../types/logger.js';

/**
 * The main dependency injection container for Nexus DI.
 * Manages registration, resolution, and lifecycle of dependencies.
 *
 * @stable
 * @since 0.1.0
 *
 * @example
 * ```typescript
 * const container = new Container();
 * container.register(MyService, { useClass: MyServiceImpl });
 * const service = container.resolve(MyService);
 * ```
 */
export class Container implements IContainer {
  private registrations = new Map<InjectionToken<unknown>, Registration | Registration[]>();
  private instances = new Map<InjectionToken<unknown>, unknown>();
  private scopedInstances = new Map<string, Map<InjectionToken<unknown>, unknown>>();
  private parent?: IContainer;
  private disposed = false;
  /** The in-flight `dispose()`, so a concurrent caller joins instead of re-running the teardown. */
  private disposePromise: Promise<void> | null = null;
  private initialized = false;
  private initializableInstances = new Set<unknown>();
  private disposableInstances = new Map<unknown, InjectionToken<unknown>>();
  private cacheGeneration = 0;
  private lifetime = 0;
  private closingInstances = false;
  private resourceLifetimes?: WeakMap<object, number>;
  private failedReclaims?: WeakSet<object>;
  private modules = new Map<string, IModule>();
  private moduleProviders?: Map<string, Map<string, ModuleProviderInfo>>;
  private _pendingEagerInit?: Array<{ moduleName: string; tokens: InjectionToken<unknown>[] }>;
  private moduleImports = new Map<string, Set<string>>();
  private context: ResolutionContext;
  private pendingPromises = new Map<InjectionToken<unknown>, Promise<unknown>>();

  // AsyncLocalStorage for proper async context isolation (fixes race condition)
  private asyncLocalStorage = new AsyncLocalStorage<ResolutionContext>();

  // Phase 2 features
  private middlewarePipeline: MiddlewarePipeline;
  private lifecycleManager: LifecycleManager;
  private contextManager: ContextManager;
  private moduleCompiler: ModuleCompiler;
  private contextProvider: ContextProvider;

  // Internal services
  private registrationService: RegistrationService;
  private factoryService: FactoryService;
  private resolutionService: ResolutionService;
  private scopingService: ScopingService;
  private asyncResolutionService: AsyncResolutionService;
  private moduleLoaderService: ModuleLoaderService;
  private lifecycleService: LifecycleService;

  // Configuration store backing @Value / @InjectConfig decorators.
  // A simple POJO is sufficient — paths are resolved with getPath().
  private config: Record<string, unknown> = {};

  // Optional logger (can be set after construction when DI is ready)
  private logger?: ILogger;

  constructor(parentOrOptions?: IContainer | { environment?: string }, context: Partial<ResolutionContext> = {}) {
    // Initialize internal services
    this.registrationService = new RegistrationService();
    // NX-9: the resolution services (scoping/factory/resolution/asyncResolution)
    // are constructed below, once lifecycleManager exists, so they can be handed
    // a shared ContainerStore instead of taking the container's state/hooks
    // as positional args on every call.
    this.moduleLoaderService = new ModuleLoaderService();
    this.lifecycleService = new LifecycleService();

    // Handle different constructor signatures
    if (parentOrOptions && typeof parentOrOptions === 'object' && 'environment' in parentOrOptions) {
      // Called with options { environment: 'production' }
      this.parent = undefined;
      this.context = {
        container: this,
        scope: Scope.Singleton,
        environment: parentOrOptions.environment,
        ...context,
      };
    } else {
      // Called with parent container
      const parent = parentOrOptions as IContainer | undefined;
      this.parent = parent;
      this.context = {
        container: this,
        scope: Scope.Singleton,
        parent: parent ? ({ container: parent } as ResolutionContext) : undefined,
        ...context,
      };
    }

    // Initialize Phase 2 features
    this.middlewarePipeline = new MiddlewarePipeline();
    this.lifecycleManager = new LifecycleManager();
    this.contextManager = new ContextManager();
    this.moduleCompiler = new ModuleCompiler();

    // NX-9: give the scoping service a typed view over the container's shared
    // resolution state (stable references — these maps are only ever mutated,
    // never reassigned) instead of threading them through every call.
    const store: ContainerStore = {
      instances: this.instances,
      scopedInstances: this.scopedInstances,
      lifecycleManager: this.lifecycleManager,
      moduleImports: this.moduleImports,
      registrations: this.registrations,
      createInstance: (registration) => this.createInstance(registration),
      resolve: <T>(token: InjectionToken<T>): T => this.resolve<T>(token),
      resolveOptional: <T>(token: InjectionToken<T>): T | undefined => this.resolveOptional<T>(token),
      resolveDependency: (dep) => this.resolveDependency(dep),
      getTokenKey: (token) => this.getTokenKey(token),
      getTokenModuleInfo: (tokenKey) => this.moduleLoaderService.getTokenModuleInfo(tokenKey),
      getModuleProviders: () => this.moduleProviders,
      pendingPromises: this.pendingPromises,
      getRegistration: (token) => this.getRegistration(token),
      resolveAsyncInternal: <T>(token: InjectionToken<T>): Promise<T> => this.resolveAsyncInternal<T>(token),
      hasInParent: (token) => this.parent?.has(token) ?? false,
    };
    this.scopingService = new ScopingService(store);
    this.factoryService = new FactoryService(store);
    this.resolutionService = new ResolutionService(store);
    this.asyncResolutionService = new AsyncResolutionService(store);

    // Create context provider (child contexts inherit from parent)
    if (this.parent && 'getContext' in this.parent && typeof this.parent.getContext === 'function') {
      this.contextProvider = this.contextManager.createScopedContext(this.parent.getContext());
    } else {
      this.contextProvider = this.contextManager.createScopedContext();
    }

    // Self-register the Container class so providers can use @Inject(Container)
    // This is standard DI container practice (NestJS, Angular, etc.)
    this.register(Container, { useValue: this } as any);

    // Emit container created event
    this.lifecycleManager.emitSync(LifecycleEvent.ContainerCreated, { context: this.context });
  }

  /**
   * Register a provider - supports multiple formats
   *
   * @template T - The type of the service being registered
   * @param tokenOrProvider - The token, provider, or constructor to register
   * @param providerOrOptions - The provider definition or registration options
   * @param optionsArg - Additional registration options
   * @returns this container for chaining
   */
  register<T>(
    tokenOrProvider: InjectionToken<T> | Provider<T> | Constructor<T>,
    providerOrOptions?: ProviderDefinition<T> | RegistrationOptions,
    optionsArg?: RegistrationOptions
  ): this {
    this.checkDisposed();

    let token: InjectionToken<T>;
    let provider: ProviderDefinition<T>;
    let options: RegistrationOptions;

    // Normalize arguments based on input format
    if (arguments.length === 1) {
      // Single argument - should be a Constructor
      if (isConstructor(tokenOrProvider)) {
        // Direct constructor registration
        token = tokenOrProvider as InjectionToken<T>;
        provider = { useClass: tokenOrProvider as Constructor<T> };
        options = {};
      } else {
        throw new InvalidProviderError(tokenOrProvider as Constructor<T>, 'Single argument must be a constructor');
      }
    } else if (arguments.length >= 2) {
      // Multiple arguments - standard format: register(token, provider, options)
      token = tokenOrProvider as InjectionToken<T>;
      provider = providerOrOptions as ProviderDefinition<T>;
      options = optionsArg || {};
    } else {
      throw new InvalidProviderError(Object as Constructor<unknown>, 'Invalid arguments to register');
    }

    // Process config token validation and defaults
    provider = this.registrationService.processConfigToken(token, provider);

    // Handle multi-token registration
    if (isMultiToken(token) || options.multi) {
      return this.registerMulti(token, provider, options);
    }

    // Check for duplicate registration (allow multi-registration if multi option is set)
    if (this.registrations.has(token) && !options.override && !options.multi) {
      throw new DuplicateRegistrationError(token);
    }

    const registration = this.registrationService.createRegistration(
      token,
      provider,
      options,
      this.registrations,
      (t, p) => this.createFactory(t, p)
    );

    // Handle multi-registration
    if (options.multi) {
      const existing = this.registrations.get(token);
      if (existing) {
        if (Array.isArray(existing)) {
          existing.push(registration);
        } else {
          // Convert single registration to array
          this.registrations.set(token, [existing, registration]);
        }
      } else {
        // First registration with multi flag
        this.registrations.set(token, [registration]);
      }
    } else {
      this.registrations.set(token, registration);
    }

    // Emit after register event
    this.lifecycleManager.emitSync(LifecycleEvent.AfterRegister, {
      token,
      metadata: { provider, registration },
    });

    return this;
  }

  /**
   * Register multiple providers for a multi-token
   */
  private registerMulti<T>(
    token: InjectionToken<T>,
    provider: ProviderDefinition<T>,
    options: RegistrationOptions
  ): this {
    const existing = this.registrations.get(token);
    const registration = this.registrationService.createRegistration(
      token,
      provider,
      options,
      this.registrations,
      (t, p) => this.createFactory(t, p)
    );

    if (Array.isArray(existing)) {
      existing.push(registration);
    } else if (existing) {
      this.registrations.set(token, [existing, registration]);
    } else {
      this.registrations.set(token, [registration]);
    }

    // Emit after register event
    this.lifecycleManager.emitSync(LifecycleEvent.AfterRegister, {
      token,
      metadata: { provider, registration },
    });

    return this;
  }

  /**
   * Create a factory function from a provider
   */
  private createFactory(
    token: InjectionToken<unknown>,
    provider: ProviderDefinition<unknown>
  ): (...args: unknown[]) => unknown {
    return this.factoryService.createFactory(token, provider, this.getCurrentContext());
  }

  /**
   * Resolve a dependency
   * Uses AsyncLocalStorage for proper async context isolation in concurrent calls
   *
   * @template T - The type of the service being resolved
   * @param token - The token identifying the dependency
   * @param context - Optional context to pass to the resolution
   * @returns The resolved instance
   * @throws {DependencyNotFoundError} If the token is not registered
   * @throws {CircularDependencyError} If a circular dependency is detected
   * @throws {AsyncResolutionError} If an async provider is resolved synchronously
   */
  resolve<T>(token: InjectionToken<T>, context?: unknown): T {
    this.checkDisposed();

    // Get current context from AsyncLocalStorage or use default
    const currentContext = this.getCurrentContext();

    // Check if we're in a nested resolution (resolutionState already exists in context)
    const isTopLevel = !currentContext.resolutionState;

    // Create isolated resolution state for top-level calls
    // Nested calls reuse the parent's resolution state
    const resolutionState: ResolutionState = isTopLevel
      ? { chain: [], chainSet: new Set(), resolved: new Map(), id: generateResolutionId() }
      : currentContext.resolutionState!;

    // Create isolated context for this resolution
    const localContext: ResolutionContext = {
      ...currentContext,
      resolutionState,
      ...(context ? { resolveContext: context } : {}),
    };

    // Use AsyncLocalStorage.run() for proper context isolation
    // This ensures concurrent resolutions don't interfere with each other
    return this.asyncLocalStorage.run(localContext, () => {
      try {
        // Emit before resolve event
        this.lifecycleManager.emitSync(LifecycleEvent.BeforeResolve, {
          token,
          context: localContext,
        });

        // Check for circular dependency using O(1) Set lookup (performance optimization)
        if (resolutionState.chainSet.has(token)) {
          throw new CircularDependencyError([...resolutionState.chain, token]);
        }

        // Check resolution cache within this resolution tree
        if (resolutionState.resolved.has(token)) {
          const cached = resolutionState.resolved.get(token);
          this.lifecycleManager.emitSync(LifecycleEvent.CacheHit, { token });
          return cached;
        }

        // Add to resolution chain (both array for error reporting and Set for O(1) lookup)
        resolutionState.chain.push(token);
        resolutionState.chainSet.add(token);

        // Create middleware context
        const middlewareContext: MiddlewareContext<T> = {
          ...localContext,
          token,
          container: this,
          metadata: localContext.metadata || {},
          startTime: Date.now(),
        };

        // Resolve through middleware pipeline
        const result = this.middlewarePipeline.executeSync(middlewareContext, () => this.resolveInternal(token));

        // Cache the result in this resolution tree
        resolutionState.resolved.set(token, result);

        // Emit after resolve event
        this.lifecycleManager.emitSync(LifecycleEvent.AfterResolve, {
          token,
          instance: result,
          context: localContext,
        });

        return result;
      } catch (error: any) {
        // Emit resolve failed event
        this.lifecycleManager.emitSync(LifecycleEvent.ResolveFailed, {
          token,
          error,
          context: localContext,
        });

        throw error;
      } finally {
        // Remove from resolution chain (both array and Set)
        if (resolutionState.chain.length > 0) {
          const removed = resolutionState.chain.pop();
          if (removed) {
            resolutionState.chainSet.delete(removed);
          }
        }
      }
    });
  }

  /**
   * Internal resolution logic
   */
  private resolveInternal<T>(token: InjectionToken<T>): T {
    // Check for cached instance
    if (this.instances.has(token)) {
      // Emit cache hit event for cached singletons
      this.lifecycleManager.emitSync(LifecycleEvent.CacheHit, { token });
      return this.instances.get(token) as T;
    }

    // Get current context from AsyncLocalStorage
    const currentContext = this.getCurrentContext();

    // Check for registration
    const registration = this.getRegistration(token);
    if (!registration) {
      // Check parent container
      if (this.parent) {
        // Check if parent has a conditional or scoped provider
        const parentRegistration = (this.parent as Container).getRegistration(token);
        if (parentRegistration) {
          if ('when' in parentRegistration.provider) {
            // For conditional providers, re-evaluate with current context
            const factory = this.createFactory(token, parentRegistration.provider);
            return factory() as T;
          }
          if (parentRegistration.scope === Scope.Scoped || parentRegistration.scope === Scope.Request) {
            // For scoped/request providers, resolve with current context
            return this.scopingService.resolveWithScope(parentRegistration, currentContext);
          }
        }
        return this.parent.resolve(token);
      }

      // Check if optional
      if (isOptionalToken(token)) {
        return undefined as T;
      }

      // Provide resolution chain in error - use specific error for simple cases
      const chain = currentContext.resolutionState?.chain || [];
      if (chain.length <= 1) {
        // Simple case - just token not found (chain length 1 means only current token)
        throw new DependencyNotFoundError(token);
      }
      // Complex case - resolution chain with dependency not found
      throw new ResolutionError(token, [...chain]);
    }

    // Check module exports
    this.resolutionService.checkModuleAccess(token, currentContext);

    // Check for async provider
    if (registration.isAsync) {
      const error = new AsyncResolutionError(token);
      (error as any).message = this.resolutionService.buildAsyncErrorMessage(token, registration);
      throw error;
    }

    // Resolve based on scope
    return this.scopingService.resolveWithScope(registration, currentContext);
  }

  /**
   * Human-readable dependency list for diagnostics.
   *
   * `getTokenName()` on an `{ token, optional }` wrapper returns 'Unknown',
   * so any list containing optional deps rendered as [Unknown, Unknown] —
   * the two messages that print this exist to say which dependency is
   * missing, and that is exactly the part they lost. Unwrap the token and
   * mark it with '?'.
   */
  private describeDependencies(dependencies: readonly unknown[] | undefined): string[] {
    return (
      dependencies?.map((d) => {
        if (typeof d === 'object' && d !== null && 'token' in (d as Record<string, unknown>)) {
          const wrapped = d as { token: unknown; optional?: boolean };
          return getTokenName(wrapped.token as any) + (wrapped.optional ? '?' : '');
        }
        return getTokenName(d as any);
      }) ?? []
    );
  }

  /**
   * Boot-time guard against positional-inject drift. For useClass
   * providers, compare the resolved-dependency count against the
   * constructor's declared arity (JS `.length` — excludes default-
   * valued params but NOT TS-only `?:` optionals). When fewer deps
   * were resolved than the constructor expects, extra parameters
   * arrive as `undefined` and the first method call on one of them
   * throws a confusing "Cannot read properties of undefined" deep
   * in application code.
   *
   * We log a loud warn rather than throwing — TS-optional (`?:`) and
   * `@Optional` decorator params are indistinguishable from real
   * drift at runtime, so a hard throw would block legitimate boots.
   * The warning names the class, the indices, and the suspected
   * missing token so a real drift is obvious in the boot log; real
   * `undefined` deps still crash at first use, but the trail back is
   * one boot-log line away.
   */
  private validateConstructorArity(registration: Registration, dependencies: readonly unknown[]): void {
    const provider = registration.provider;
    if (!provider || !('useClass' in provider) || !provider.useClass) return;
    const ctor = provider.useClass as Constructor;

    // Order first, because it is the check that can be certain.
    this.validateInjectOrder(registration, ctor);

    const required = ctor.length;
    if (dependencies.length >= required) return;
    const tokenName = getTokenName(registration.token);
    const depNames = this.describeDependencies(registration.dependencies);

    console.warn(
      `[Nexus] DI arity mismatch for ${tokenName} → ${ctor.name}: ` +
        `constructor declares ${required} parameters but inject array supplied ${dependencies.length}. ` +
        `Resolved deps (in order): [${depNames.join(', ') || 'none'}]. ` +
        `If parameter ${dependencies.length} is required, the module's inject:[...] is missing a token. ` +
        `If it is @Optional or TS-optional (?:), this warning is benign.`
    );
  }

  /**
   * The positional half of the same problem, and the half a count cannot see.
   *
   * `inject: [...]` on a `useClass` provider WINS over the parameter
   * decorators — `RegistrationService` reads the array when it is present and
   * only falls back to the decorators when it is absent. The array is
   * positional and typed `any[]`, so inserting a token in the middle shifts
   * every parameter after it and each one silently receives its neighbour's
   * dependency. The arity check above cannot see that: the length is right.
   *
   * But the class usually states the same thing twice. A parameter carrying
   * `@Inject(SOME_TOKEN)` is an author's declaration of what belongs in that
   * slot, and the array is another. When both exist and disagree, one of them
   * is wrong — that is not a heuristic, it is two declarations of one fact
   * contradicting each other, so it THROWS rather than warns.
   *
   * Deliberately narrow, because the rule has to be exactly right to justify
   * a hard failure:
   *
   *   - only slots where the class actually carries a plain `@Inject(token)`
   *     are compared. A slot with no decorator says nothing and is skipped.
   *   - a longer array is not an error. A module may append a token purely to
   *     force that provider to be constructed (an event handler that
   *     registers itself in its constructor, say) — the extra entries sit
   *     past the constructor's parameters and hurt nothing.
   *   - richer decorators (`@InjectAll`, `@InjectConfig`, conditionals) are
   *     skipped: they describe a resolution, not a token to compare.
   */
  private validateInjectOrder(registration: Registration, ctor: Constructor): void {
    const provider = registration.provider;
    if (!provider || !('inject' in provider) || !provider.inject) return;
    const declared = provider.inject as readonly unknown[];

    let plan: ReturnType<typeof buildInjectionPlan>;
    try {
      plan = buildInjectionPlan(ctor);
    } catch {
      // A class whose metadata cannot be read tells us nothing; the arity
      // check still applies.
      return;
    }
    const params = plan.constructorParams;
    if (params.length === 0) return;

    const mismatches: string[] = [];
    for (let i = 0; i < Math.min(params.length, declared.length, ctor.length); i++) {
      const param = params[i];
      if (!param || param.kind !== 'token') continue;

      const fromArray = declared[i];
      const arrayToken =
        typeof fromArray === 'object' && fromArray !== null && 'token' in (fromArray as Record<string, unknown>)
          ? (fromArray as { token: unknown }).token
          : fromArray;

      if (arrayToken === param.token) continue;

      mismatches.push(
        `  parameter ${i}: the class asks for ${getTokenName(param.token as never)}, ` +
          `the module's inject[${i}] supplies ${getTokenName(arrayToken as never)}`
      );
    }

    if (mismatches.length === 0) return;

    const tokenName = getTokenName(registration.token);
    throw Errors.badRequest(
      `[Nexus] inject[] disagrees with the constructor of ${tokenName} → ${ctor.name}:\n` +
        mismatches.join('\n') +
        `\nThe array wins at runtime, so each of those parameters receives the wrong dependency — ` +
        `usually surfacing much later as "Cannot read properties of undefined". ` +
        `Fix the module's inject:[...] to match the constructor, or drop it and let the ` +
        `@Inject decorators speak for themselves.`
    );
  }

  /**
   * Create an instance from registration
   */
  private createInstance(registration: Registration): unknown {
    if (!registration.factory) {
      throw new InvalidProviderError(registration.token, 'No factory function');
    }

    // Get current context from AsyncLocalStorage
    const currentContext = this.getCurrentContext();

    try {
      // Resolve dependencies
      const dependencies = this.resolutionService.resolveDependencies(registration, currentContext);

      this.validateConstructorArity(registration, dependencies);

      // Create instance
      const instance = registration.factory(...dependencies);

      // Apply property injections if it's a class instance
      if (instance && registration.provider && 'useClass' in registration.provider) {
        this.applyPropertyInjections(instance, registration.provider.useClass);
      }

      // Skip lifecycle tracking and initialization for useValue providers.
      // These are pre-constructed values — calling lifecycle methods on them
      // could cause errors (e.g., Container self-registration has initialize()
      // that returns a Promise, triggering AsyncResolutionError).
      const isUseValue = registration.provider && 'useValue' in registration.provider;

      // Track instances for lifecycle management
      // Only track singleton and scoped instances to prevent memory leak for transient instances
      // Transient instances are created fresh each time and cannot be centrally disposed
      const shouldTrackLifecycle = registration.scope !== Scope.Transient && !isUseValue;

      // Check for onInit method OR @PostConstruct decorator
      if (
        shouldTrackLifecycle &&
        instance &&
        (this.lifecycleService.hasRealMethod(instance, 'onInit') || this.lifecycleService.hasPostConstruct(instance))
      ) {
        this.initializableInstances.add(instance);
      }

      // Track for disposal: onDestroy, dispose(), or @PreDestroy
      if (
        shouldTrackLifecycle &&
        instance &&
        (this.lifecycleService.hasRealMethod(instance, 'onDestroy') ||
          this.lifecycleService.isDisposable(instance) ||
          this.lifecycleService.hasPreDestroy(instance))
      ) {
        this.disposableInstances.set(instance, registration.token);
        this.claimAfterRestart(instance);
      }

      // Emit instance created event
      this.lifecycleManager.emitSync(LifecycleEvent.InstanceCreated, {
        token: registration.token,
        instance,
        context: currentContext,
      });

      // Initialize if needed (synchronous only - async init should be done via initialize() method)
      // Skip for useValue providers — they are pre-constructed
      if (!isUseValue && this.lifecycleService.isInitializable(instance)) {
        this.lifecycleManager.emitSync(LifecycleEvent.InstanceInitializing, {
          token: registration.token,
          instance,
          context: currentContext,
        });

        const result = instance.initialize();
        if (result instanceof Promise) {
          throw new AsyncResolutionError(registration.token);
        }

        this.lifecycleManager.emitSync(LifecycleEvent.InstanceInitialized, {
          token: registration.token,
          instance,
          context: currentContext,
        });
      }

      return instance;
    } catch (error: unknown) {
      if (
        error instanceof ResolutionError ||
        error instanceof AsyncResolutionError ||
        error instanceof CircularDependencyError ||
        error instanceof DependencyNotFoundError ||
        error instanceof ContainerDisposedError ||
        error instanceof InvalidProviderError ||
        error instanceof DuplicateRegistrationError ||
        error instanceof DisposalError
      ) {
        throw error;
      }
      // Factory errors should be wrapped as ResolutionError with chain
      const chain = currentContext.resolutionState?.chain || [];
      throw new ResolutionError(registration.token, [...chain], error instanceof Error ? error : undefined);
    }
  }

  /**
   * Resolve a single decorator-derived dependency.
   *
   * Centralized so constructor-param resolution and property resolution share
   * a single path, and adding a new decorator means adding one branch here.
   */
  private resolveDependency(dep: Dependency): unknown {
    switch (dep.kind) {
      case 'token':
        return dep.optional ? this.resolveOptional(dep.token) : this.resolve(dep.token);
      case 'all':
        return this.resolveAll(dep.token);
      case 'value':
        return getPath(this.config, dep.path, dep.defaultValue);
      case 'config':
        return getPath(this.config, dep.path);
      case 'env': {
        const raw = process.env[dep.key];
        return raw === undefined ? dep.defaultValue : raw;
      }
      case 'conditional': {
        let pass: boolean;
        try {
          pass = !!dep.condition();
        } catch {
          pass = false;
        }
        if (pass) return this.resolve(dep.token);
        return typeof dep.fallback === 'function' ? (dep.fallback as () => unknown)() : dep.fallback;
      }
      default: {
        // The switch used to fall off the end, so a decorator kind this
        // container does not know injected `undefined` — silently, and the
        // failure surfaced somewhere else entirely as a missing property.
        // `never` makes adding a kind without a branch a compile error.
        const unknownDep: never = dep;
        throw Errors.badRequest(
          `Unknown dependency kind: ${String((unknownDep as { kind?: unknown }).kind)}`
        );
      }
    }
  }

  /**
   * Apply decorator-driven property injections to an instance.
   *
   * Reads the merged plan produced by {@link buildInjectionPlan} so every
   * decorator (@Inject, @InjectAll, @Value, @InjectConfig, @InjectEnv,
   * @ConditionalInject) is honored uniformly. Inheritance is supported by
   * walking the prototype chain.
   *
   * Also stores a back-reference to this container under the well-known
   * `titan:inject:container` metadata key so @Lazy can resolve through the
   * same container its host was created in.
   */
  private applyPropertyInjections(instance: unknown, classConstructor: Constructor | undefined): void {
    if (!classConstructor || !instance || typeof instance !== 'object') return;

    // Container back-reference for @Lazy. Stored on the instance object —
    // not the prototype — so multiple containers can host instances of the
    // same class without colliding.
    Reflect.defineMetadata('titan:inject:container', this, instance as object);

    const plan = buildInjectionPlan(classConstructor);
    if (plan.properties.length === 0) return;

    type InstanceWithIndex = { [key: string]: unknown; [key: symbol]: unknown };
    const target = instance as InstanceWithIndex;

    for (const prop of plan.properties) {
      try {
        target[prop.property as any] = this.resolveDependency(prop.dependency);
      } catch (error) {
        // Optional token dependencies that fail to resolve are silently
        // skipped (matches Optional() semantics elsewhere in the container).
        if (!(error instanceof DependencyNotFoundError) || prop.dependency.kind !== 'token' || !prop.dependency.optional) {
          throw error;
        }
      }
    }
  }

  /**
   * Build the full constructor-parameter dependency list from decorator
   * metadata. Returns `undefined` when nothing is decorated, so the existing
   * `extractClassDependencies` path can stay as the legacy fallback.
   */
  private extractEnrichedConstructorParams(ctor: Constructor): Array<unknown> | undefined {
    const plan = buildInjectionPlan(ctor);
    if (plan.constructorParams.length === 0) return undefined;
    // Anything beyond plain @Inject(token) needs the descriptor preserved so
    // resolveDependencies / createInstance can interpret it. Plain tokens
    // remain as bare InjectionToken values for backward compatibility with
    // the existing resolution path.
    return plan.constructorParams.map((dep) => {
      if (!dep) return undefined;
      if (dep.kind === 'token' && !dep.optional) return dep.token;
      return { __dep: dep };
    });
  }

  /**
   * Update the configuration store backing @Value / @InjectConfig.
   *
   * Call this before resolving services that depend on configuration. The
   * supplied object replaces any existing configuration; use
   * {@link mergeConfig} to extend it instead.
   */
  setConfig(config: Record<string, unknown>): this {
    this.config = config ?? {};
    return this;
  }

  /**
   * Deep-merge a partial configuration into the existing store.
   *
   * Plain objects are merged recursively; arrays and primitives replace.
   */
  mergeConfig(partial: Record<string, unknown>): this {
    this.config = mergeDeep(this.config, partial);
    return this;
  }

  /**
   * Read a value from the configuration store by dot path. Returns
   * `defaultValue` when missing.
   */
  getConfigValue<T = unknown>(path: string, defaultValue?: T): T | undefined {
    return getPath(this.config, path, defaultValue) as T | undefined;
  }

  /**
   * Snapshot of the current configuration store.
   */
  getConfig(): Readonly<Record<string, unknown>> {
    return this.config;
  }

  /**
   * Resolve a dependency asynchronously
   * Uses AsyncLocalStorage for proper async context isolation in concurrent calls
   *
   * @template T - The type of the service being resolved
   * @param token - The token identifying the dependency
   * @returns Promise that resolves to the instance
   * @throws {DependencyNotFoundError} If the token is not registered
   * @throws {CircularDependencyError} If a circular dependency is detected
   * @throws {AsyncResolutionError} If resolution fails
   */
  async resolveAsync<T>(token: InjectionToken<T>): Promise<T> {
    this.checkDisposed();

    // Get current context from AsyncLocalStorage or use default
    const currentContext = this.getCurrentContext();

    // Check if we're in a nested resolution (resolutionState already exists in context)
    const isTopLevel = !currentContext.resolutionState;

    // Create isolated resolution state for top-level calls
    const resolutionState: ResolutionState = isTopLevel
      ? { chain: [], chainSet: new Set(), resolved: new Map(), id: generateResolutionId() }
      : currentContext.resolutionState!;

    // Create isolated context for this resolution
    const localContext: ResolutionContext = {
      ...currentContext,
      resolutionState,
    };

    // Create middleware context early so it's available in catch blocks
    const middlewareContext: MiddlewareContext<T> = {
      ...localContext,
      token,
      container: this,
      metadata: localContext.metadata || {},
      startTime: Date.now(),
    };

    // Use AsyncLocalStorage.run() for proper context isolation
    // This ensures concurrent async resolutions don't interfere with each other
    return this.asyncLocalStorage.run(localContext, async () => {
      try {
        // Emit before resolve event
        this.lifecycleManager.emitSync(LifecycleEvent.BeforeResolve, {
          token,
          context: localContext,
        });

        // Check for pending promise (handles concurrent async resolutions of same token)
        // Only use cached pending promise for Singleton and Scoped scopes
        // Transient scope must always create a new instance
        const registration = this.getRegistration(token);
        if (registration?.scope !== Scope.Transient && this.pendingPromises.has(token)) {
          return this.pendingPromises.get(token)!;
        }

        // Check for circular dependency using O(1) Set lookup (performance optimization)
        if (resolutionState.chainSet.has(token)) {
          throw new CircularDependencyError([...resolutionState.chain, token]);
        }

        // Check resolution cache within this resolution tree
        if (resolutionState.resolved.has(token)) {
          const cached = resolutionState.resolved.get(token);
          this.lifecycleManager.emitSync(LifecycleEvent.CacheHit, { token });
          return cached;
        }

        // Add to resolution chain (both array for error reporting and Set for O(1) lookup)
        resolutionState.chain.push(token);
        resolutionState.chainSet.add(token);

        // Build the middleware-wrapped resolution promise.
        //
        // Pending-promise ownership lives EXCLUSIVELY inside
        // `resolveAsyncInternal` — see comment there. The outer method
        // used to double-write to `pendingPromises` (here AND in the
        // inner singleton path), which created a race window where
        // inner's cleanup deleted outer's entry and a concurrent caller
        // briefly saw inner's promise instead of the middleware-wrapped
        // outer one. Single ownership eliminates the window entirely.
        const resolutionPromise = this.middlewarePipeline.execute(middlewareContext, () =>
          this.resolveAsyncInternal(token)
        );

        // Resolve through async middleware pipeline.
        const result = await resolutionPromise;

        // Cache the result in this resolution tree.
        resolutionState.resolved.set(token, result);

        // Emit after resolve event.
        this.lifecycleManager.emitSync(LifecycleEvent.AfterResolve, {
          token,
          instance: result,
          context: middlewareContext,
        });

        return result;
      } catch (error: unknown) {
        // Emit resolve failed event.
        this.lifecycleManager.emitSync(LifecycleEvent.ResolveFailed, {
          token,
          error: error instanceof Error ? error : undefined,
          context: middlewareContext,
        });

        throw error;
      } finally {
        // Remove from resolution chain (both array and Set)
        if (resolutionState.chain.length > 0) {
          const removed = resolutionState.chain.pop();
          if (removed) {
            resolutionState.chainSet.delete(removed);
          }
        }
      }
    });
  }

  private async resolveAsyncInternal<T>(token: InjectionToken<T>): Promise<T> {
    // Get current context from AsyncLocalStorage
    const currentContext = this.getCurrentContext();

    // Get registration
    let registration = this.getRegistration(token);
    if (!registration) {
      if (this.parent) {
        // For Scoped/Request registrations in parent, resolve locally with child's scope context
        // to ensure proper per-scope instance isolation
        const parentReg = (this.parent as Container).getRegistration?.(token);
        if (parentReg && (parentReg.scope === Scope.Scoped || parentReg.scope === Scope.Request)) {
          registration = parentReg;
        } else {
          return this.parent.resolveAsync(token);
        }
      } else {
        const tokenName = getTokenName(token);
        const chain = currentContext.resolutionState?.chain?.map((t) => getTokenName(t)).join(' → ');
        this.logger?.error(
          { token: tokenName, chain, registeredTokens: this.registrations.size },
          `DI: Cannot resolve "${tokenName}" — not registered. Resolution chain: ${chain || '(root)'}`
        );
        throw new DependencyNotFoundError(token);
      }
    }

    // Pending-promise dedup — single ownership of the lifecycle lives HERE.
    //
    // Any concurrent caller (top-level via the outer `resolveAsync`, OR a
    // recursive dependency resolution that re-enters this function) joins
    // the in-flight promise instead of re-creating the instance. This was
    // previously duplicated between outer (`resolveAsync`) and inner
    // (this function), with the outer's write OVERWRITING the inner's
    // creation-promise — leaving a brief window where the inner's cleanup
    // could delete the outer's stored entry and a concurrent caller would
    // briefly see no pending promise. Single ownership eliminates that.
    //
    // Transient scope is intentionally skipped — every transient resolution
    // gets its own instance, which is the entire point of the scope.
    if (registration.scope !== Scope.Transient && this.pendingPromises.has(token)) {
      return this.pendingPromises.get(token) as Promise<T>;
    }

    // Check scope-specific caches before creating new instances.
    switch (registration.scope) {
      case Scope.Singleton:
        if (this.instances.has(token)) {
          return this.instances.get(token) as T;
        }
        if (registration.instance !== undefined) {
          return registration.instance as T;
        }
        break;

      case Scope.Scoped:
      case Scope.Request: {
        const scopeId = currentContext.metadata?.['scopeId'] || 'default';
        const scopeCache = this.scopedInstances.get(scopeId);
        if (scopeCache?.has(token)) {
          return scopeCache.get(token) as T;
        }
        break;
      }

      case Scope.Transient:
      default:
        break;
    }

    // For every non-transient scope, wrap creation in a pending promise so
    // concurrent callers share the same in-flight work. Transient always
    // creates afresh.
    if (registration.scope === Scope.Transient) {
      return this.resolveAsyncInternalCreate<T>(token, registration, currentContext);
    }

    const generation = this.cacheGeneration;
    const creationPromise = this.resolveAsyncInternalCreate<T>(token, registration, currentContext);
    // A dependency can synchronously invalidate the cache during creation.
    if (generation === this.cacheGeneration) this.pendingPromises.set(token, creationPromise);
    try {
      return await creationPromise;
    } finally {
      // Always clean up — successful resolution caches the instance in
      // `this.instances` / `this.scopedInstances`, so subsequent callers
      // hit the scope-cache directly. On error, the pending promise
      // already rejected, so dropping it lets the next caller retry.
      if (this.pendingPromises.get(token) === creationPromise) this.pendingPromises.delete(token);
    }
  }

  // First-lifetime containers have no prior teardown to race. Do not add
  // a per-resource index to the ordinary request/child-container path.
  private claimAfterRestart(instance: unknown): void {
    if (this.lifetime > 0 && instance && typeof instance === 'object') {
      (this.resourceLifetimes ??= new WeakMap()).set(instance, this.lifetime);
      this.failedReclaims?.delete(instance);
    }
  }

  private async resolveAsyncInternalCreate<T>(
    token: InjectionToken<T>,
    registration: Registration,
    currentContext: ResolutionContext
  ): Promise<T> {
    const generation = this.cacheGeneration;
    const lifetime = this.lifetime;
    if (this.closingInstances || this.disposed) throw new ContainerDisposedError();
    // Resolve dependencies
    const dependencies = await this.asyncResolutionService.resolveAsyncDependencies(registration, currentContext);
    if (lifetime !== this.lifetime) throw new ContainerDisposedError();

    // Create instance with timeout and retry support
    let instance: T;
    try {
      const asyncProvider = registration.provider as FactoryProvider<T>;
      const isAsync =
        registration.isAsync ||
        (asyncProvider.useFactory && asyncProvider.useFactory.constructor.name === 'AsyncFunction');

      // A plain function can return a Promise without being declared async.
      // Honor an explicit resolution policy here without changing how the
      // synchronous resolve() path classifies the provider.
      const hasFactoryPolicy =
        'useFactory' in registration.provider && (asyncProvider.retry || (asyncProvider.timeout ?? 0) > 0);
      if (isAsync || hasFactoryPolicy) {
        // Apply retry logic if specified
        if (asyncProvider.retry) {
          let firstAttempt = true;
          const operationWithTimeout = async () => {
            if (lifetime !== this.lifetime) throw new ContainerDisposedError();
            // Reuse the dependencies resolved above for the first attempt.
            // Only a subsequent attempt needs a fresh set of transients.
            const freshDependencies = firstAttempt
              ? dependencies
              : await this.asyncResolutionService.resolveAsyncDependencies(registration, currentContext);
            firstAttempt = false;
            if (lifetime !== this.lifetime) throw new ContainerDisposedError();
            this.validateConstructorArity(registration, freshDependencies);
            let result = registration.factory!(...freshDependencies);

            // Apply timeout to individual attempts if specified
            if (asyncProvider.timeout && asyncProvider.timeout > 0) {
              result = this.asyncResolutionService.applyTimeout(result, asyncProvider.timeout);
            }

            return await result;
          };

          instance = await this.asyncResolutionService.applyRetryLogic(
            operationWithTimeout,
            asyncProvider.retry.maxAttempts,
            asyncProvider.retry.delay
          );
        } else {
          // Single attempt with optional timeout
          this.validateConstructorArity(registration, dependencies);
          let factoryResult = registration.factory!(...dependencies);

          if (asyncProvider.timeout && asyncProvider.timeout > 0) {
            factoryResult = this.asyncResolutionService.applyTimeout(factoryResult, asyncProvider.timeout);
          }

          instance = await factoryResult;
        }
      } else {
        // A non-async function can still return a promise. Settle a factory
        // before publishing its instance, so clearCache can detach it too.
        this.validateConstructorArity(registration, dependencies);
        const result = registration.factory!(...dependencies);
        instance = 'useFactory' in registration.provider && result instanceof Promise ? await result : result;
      }

      // Apply property injections to async-built class instances. Mirrors
      // the sync path in createInstance().
      if (lifetime === this.lifetime && instance && registration.provider && 'useClass' in registration.provider) {
        this.applyPropertyInjections(instance, registration.provider.useClass as Constructor);
      }
    } catch (error: unknown) {
      const tokenName = getTokenName(token);
      const depNames = this.describeDependencies(registration.dependencies).join(', ');
      this.logger?.error(
        { err: error, token: tokenName, dependencies: depNames },
        `DI: Failed to create instance of "${tokenName}". Dependencies: [${depNames || 'none'}]`
      );
      const wrappedError = new AsyncResolutionError(token);
      type ErrorWithCauseAndMessage = Error & { cause?: unknown };
      const extendedError = wrappedError as ErrorWithCauseAndMessage;
      extendedError.cause = error;
      extendedError.message = error instanceof Error ? error.message : String(error);
      throw wrappedError;
    }

    // clearCache detaches a creation but its original caller may still use
    // the result. Teardown ends that lifetime, even if a restart intervenes.
    const ownsLifecycle = !Object.is(instance, this);
    try {
      if (lifetime !== this.lifetime) throw new ContainerDisposedError();
      if (ownsLifecycle) {
        // A restarted factory can return the same resource. Claim it before
        // the first await, not only after its initialization has finished.
        this.claimAfterRestart(instance);
        await this.initializeResolvedInstance(token, instance, lifetime);
      }
      if (lifetime !== this.lifetime) throw new ContainerDisposedError();
    } catch (error) {
      if (ownsLifecycle && instance && typeof instance === 'object') {
        const owner = this.resourceLifetimes?.get(instance) ?? 0;
        if (lifetime === this.lifetime) {
          // A failed restart does not publish its instance. Remember this
          // weakly in case a retired factory returns it after the next stop.
          if (owner > 0 && !this.disposableInstances.has(instance)) {
            (this.failedReclaims ??= new WeakSet()).add(instance);
          }
        } else if (owner === this.lifetime) {
          // Transfer the retired claim even if the new hook has not yet
          // succeeded. Its eventual failure must not orphan the resource.
          this.failedReclaims?.delete(instance);
          if (registration.scope !== Scope.Transient) this.disposableInstances.set(instance, token);
        } else if (owner <= lifetime || this.failedReclaims?.delete(instance)) {
          await this.lifecycleService.disposeInstance(token, instance, registration.scope !== Scope.Singleton);
        }
      }
      throw error;
    }

    // Do not add async instances to initializableInstances: the hooks have
    // just run. Keep disposal ownership even for a detached generation.
    if (
      ownsLifecycle && registration.scope !== Scope.Transient && instance &&
      (this.lifecycleService.hasRealMethod(instance, 'onDestroy') ||
        this.lifecycleService.isDisposable(instance) ||
        this.lifecycleService.hasPreDestroy(instance))
    ) {
      this.disposableInstances.set(instance, token);
    }
    if (generation !== this.cacheGeneration) return instance;

    switch (registration.scope) {
      case Scope.Singleton:
        registration.instance = instance;
        this.instances.set(token, instance);
        break;

      case Scope.Scoped:
      case Scope.Request: {
        const scopeId = currentContext.metadata?.['scopeId'] || 'default';
        if (!this.scopedInstances.has(scopeId)) {
          this.scopedInstances.set(scopeId, new Map());
        }
        this.scopedInstances.get(scopeId)!.set(token, instance);
        break;
      }

      default:
        // Transient instances are caller-owned.
        break;
    }
    return instance;
  }

  private async initializeResolvedInstance<T>(token: InjectionToken<T>, instance: T, lifetime: number): Promise<void> {
    // Handle lifecycle hooks: @PostConstruct > onInit > initialize
    //
    // Lifecycle detection uses prototype-based method checking (hasRealMethod)
    // via Object.getOwnPropertyDescriptor, which bypasses JS Proxy get traps.
    // This means:
    // - Class instances (useClass): lifecycle methods detected and called correctly
    // - useValue with real class instances (e.g., ConfigService): lifecycle methods called
    // - useValue with JS Proxy (e.g., TopologyProxy): safely skipped (no real methods)
    // The container is injectable. Its own startup and teardown belong to Application.
    const postConstructMethods = this.lifecycleService.getPostConstructMethods(instance);
    if (postConstructMethods.length > 0) {
      type InstanceWithMethod = { [key: string]: (() => unknown) | undefined };
      const instanceWithMethod = instance as InstanceWithMethod;
      for (const methodName of postConstructMethods) {
        if (lifetime !== this.lifetime) throw new ContainerDisposedError();
        try {
          const method = instanceWithMethod[methodName];
          if (typeof method === 'function') {
            const result = method.call(instance);
            if (result instanceof Promise) {
              await result;
            }
          }
        } catch (error: unknown) {
          const wrappedError = new AsyncResolutionError(token);
          type ErrorWithCauseAndMessage = Error & { cause?: unknown };
          const extendedError = wrappedError as ErrorWithCauseAndMessage;
          extendedError.cause = error;
          extendedError.message =
            "Failed to call @PostConstruct '" +
            methodName +
            "' on '" +
            getTokenName(token) +
            "': " +
            (error instanceof Error ? error.message : String(error));
          throw wrappedError;
        }
      }
    } else if (this.lifecycleService.isAsyncInitializable(instance)) {
      try {
        await instance.onInit();
      } catch (error: unknown) {
        const wrappedError = new AsyncResolutionError(token);
        type ErrorWithCauseAndMessage = Error & { cause?: unknown };
        const extendedError = wrappedError as ErrorWithCauseAndMessage;
        extendedError.cause = error;
        extendedError.message =
          "Failed to initialize async instance '" +
          getTokenName(token) +
          "': " +
          (error instanceof Error ? error.message : String(error));
        throw wrappedError;
      }
    }

    // Initialize if needed (sync initialization)
    // Skip if @PostConstruct already called the same method (e.g., @PostConstruct on initialize())
    if (lifetime !== this.lifetime) throw new ContainerDisposedError();
    if (this.lifecycleService.isInitializable(instance) && !postConstructMethods.includes('initialize')) {
      await instance.initialize();
    }
  }

  /**
   * Resolve many for multi-token
   */
  resolveMany<T>(token: InjectionToken<T>): T[] {
    this.checkDisposed();

    const registrations = this.registrations.get(token);

    if (!registrations) {
      if (this.parent) {
        return this.parent.resolveMany(token);
      }
      return [];
    }

    const regs = Array.isArray(registrations) ? registrations : [registrations];
    return regs.map((reg) =>
      this.scopingService.resolveWithScope(reg, this.getCurrentContext())
    );
  }

  /**
   * Resolve optional.
   *
   * `AsyncResolutionError` is treated as "unavailable from the SYNC
   * path" and lowered to `undefined`. The previous version only
   * forgave `DependencyNotFoundError` / `ResolutionError`, so an
   * optional dependency whose factory was async (or whose initializer
   * returned a Promise) would crash the entire sync resolution chain
   * — for example, an `applyPropertyInjections` step that pulled an
   * optional async-init service. Optional means "may not be present
   * here, in the form the caller expects" — async-only is exactly that
   * shape mismatch, and callers using `resolveOptional` are explicitly
   * opting into "give me what you can on the sync path, else nothing".
   */
  resolveOptional<T>(token: InjectionToken<T>): T | undefined {
    try {
      return this.resolve(token);
    } catch (error) {
      if (
        error instanceof DependencyNotFoundError ||
        error instanceof ResolutionError ||
        error instanceof AsyncResolutionError
      ) {
        return undefined;
      }
      throw error;
    }
  }

  /**
   * Register stream provider
   */
  registerStream<T>(
    token: InjectionToken<AsyncIterable<T>>,
    provider: ProviderDefinition<AsyncIterable<T>>,
    options: RegistrationOptions = {}
  ): this {
    // If streaming options are provided, wrap the provider with stream processing
    if (hasStreamOptions(provider)) {
      type ProviderWithStreamOptions = ProviderDefinition<AsyncIterable<T>> & {
        filter?: (value: T) => boolean;
        batch?: number | { size: number };
        useFactory?: (...args: unknown[]) => AsyncIterable<T>;
      };
      const originalProvider = provider;
      const providerWithOptions = provider as ProviderWithStreamOptions;
      const batchOption = providerWithOptions.batch;
      const streamOptions = {
        filter: providerWithOptions.filter,
        batch: typeof batchOption === 'number' ? { size: batchOption } : batchOption,
      };

      // Create a new provider that applies filtering and batching
      const wrappedProvider = {
        ...originalProvider,
        useFactory: (...args: unknown[]): AsyncIterable<T> => {
          const originalProviderWithFactory = originalProvider as ProviderWithStreamOptions;
          const originalStream = originalProviderWithFactory.useFactory!(...args);
          return this.applyStreamProcessing(originalStream, streamOptions) as AsyncIterable<T>;
        },
      } as ProviderWithStreamOptions;

      // Remove the streaming options from the provider before registering
      delete wrappedProvider.filter;
      delete wrappedProvider.batch;

      return this.register(token, wrappedProvider as ProviderDefinition<AsyncIterable<T>>, options);
    }

    return this.register(token, provider, options);
  }

  /**
   * Resolve stream
   */
  resolveStream<T>(token: InjectionToken<AsyncIterable<T>>): AsyncIterable<T> {
    return this.resolve(token);
  }

  /**
   * Resolve multiple tokens in parallel
   */
  async resolveParallel<T>(tokens: InjectionToken<T>[]): Promise<T[]> {
    const promises = tokens.map((token) => this.resolveAsync(token));
    return Promise.all(promises);
  }

  /**
   * Resolve multiple tokens in parallel with settled results
   */
  async resolveParallelSettled<T>(
    tokens: InjectionToken<T>[]
  ): Promise<Array<{ status: 'fulfilled'; value: T } | { status: 'rejected'; reason: unknown }>> {
    const promises = tokens.map(async (token) => {
      try {
        const value = await this.resolveAsync(token);
        return { status: 'fulfilled' as const, value };
      } catch (reason: unknown) {
        return { status: 'rejected' as const, reason };
      }
    });
    return Promise.all(promises);
  }

  /**
   * Resolve multiple tokens in batch with timeout
   */
  async resolveBatch<T extends Record<string, InjectionToken<unknown>> | InjectionToken<unknown>[]>(
    tokens: T,
    options: { timeout?: number; failFast?: boolean } = {}
  ): Promise<
    T extends InjectionToken<unknown>[]
      ? unknown[]
      : { [K in keyof T]: T[K] extends InjectionToken<infer V> ? V | undefined : never }
  > {
    const { timeout = 5000, failFast = false } = options;

    // Handle object map format
    if (!Array.isArray(tokens)) {
      const keys = Object.keys(tokens);
      type TokenMap = Record<string, InjectionToken<unknown>>;
      const tokensAsMap = tokens as TokenMap;
      const tokenArray = keys.map((key) => tokensAsMap[key]!);

      const resolvePromise = Promise.allSettled(
        tokenArray.map((token) => {
          const resolution = this.resolveAsync(token);
          return timeout > 0 ? this.asyncResolutionService.applyTimeout(resolution, timeout, 'operation') : resolution;
        })
      ).then((results) => {
        type ResultMap = Record<string, unknown>;
        const resultObj: ResultMap = {};
        keys.forEach((key, index) => {
          const result = results[index];
          resultObj[key] =
            result && result.status === 'fulfilled' ? (result as PromiseFulfilledResult<unknown>).value : undefined;
        });
        return resultObj;
      });

      type ObjectBatchResult = T extends InjectionToken<unknown>[]
        ? unknown[]
        : { [K in keyof T]: T[K] extends InjectionToken<infer V> ? V | undefined : never };
      return resolvePromise as unknown as ObjectBatchResult;
    }

    // Handle array format
    const resolvePromise = failFast
      ? this.resolveParallel(tokens)
      : this.resolveParallelSettled(tokens).then((results) =>
          results.map((result) => {
            if (result.status === 'rejected') {
              throw result.reason;
            }
            return result.value;
          })
        );

    type BatchResult = T extends InjectionToken<unknown>[]
      ? unknown[]
      : { [K in keyof T]: T[K] extends InjectionToken<infer V> ? V | undefined : never };

    return (timeout > 0
      ? this.asyncResolutionService.applyTimeout(resolvePromise, timeout, 'batch resolution')
      : resolvePromise) as unknown as BatchResult;
  }

  /**
   * Check if token is registered
   */
  has(token: InjectionToken<unknown>): boolean {
    if (this.registrations.has(token)) {
      return true;
    }
    return this.parent ? this.parent.has(token) : false;
  }

  /**
   * Export the DI graph as a list of nodes (one per registered token) and
   * edges (one per declared dependency).
   *
   * Used by `omnitron inspect <app> --graph` and the Prometheus-format
   * snapshot in metrics-bridge to give operators a topological view of
   * the container. The shape matches `DependencyGraph` in
   * `./dependency-graph.ts` so its Mermaid/DOT/JSON formatters work unchanged.
   *
   * Notes:
   *  - We walk only THIS container's registrations. Parent-container
   *    tokens are not chased — the graph reflects the local module
   *    surface, which is what failed-init triage cares about.
   *  - Multi-bound tokens emit one node per registration (the array
   *    case). Each share an id but the duplicate node IDs are
   *    deliberately preserved so consumers can see the multiplicity;
   *    Mermaid/DOT renderers tolerate duplicate ids by overlaying.
   */
  exportGraph(options: { includeParent?: boolean } = {}): import('./dependency-graph.js').DependencyGraph {
    const seen = new Set<unknown>();
    const nodes: Array<{ id: string; label?: string; type?: string }> = [];
    const edges: Array<{ from: string; to: string; type?: 'dependency' | 'parent' }> = [];

    const walk = (container: Container | undefined): void => {
      if (!container) return;
      for (const [token, regOrArr] of container.registrations) {
        if (seen.has(token)) continue;
        seen.add(token);
        const regs = Array.isArray(regOrArr) ? regOrArr : [regOrArr];
        for (const reg of regs) {
          const id = labelForToken(reg.token);
          nodes.push({ id, label: id, type: String(reg.scope) });
          for (const dep of reg.dependencies ?? []) {
            edges.push({ from: id, to: labelForToken(dep), type: 'dependency' });
          }
        }
      }
      if (options.includeParent && container.parent && container.parent !== container) {
        walk(container.parent as Container);
      }
    };
    walk(this);

    return { nodes, edges };
  }

  /**
   * Get registration
   */
  private getRegistration(token: InjectionToken<unknown>): Registration | undefined {
    const reg = this.registrations.get(token);
    if (reg) {
      return Array.isArray(reg) ? reg[0] : reg;
    }
    return undefined;
  }

  /**
   * Create a child container (alias for createScope)
   */
  createChildContainer(context: Partial<ResolutionContext> = {}): IContainer {
    return this.createScope(context);
  }

  /**
   * Resolve all instances of a multi-registered token
   */
  resolveAll<T>(token: InjectionToken<T>): T[] {
    this.checkDisposed();

    const results: T[] = [];
    const registration = this.registrations.get(token);
    const currentContext = this.getCurrentContext();

    if (registration) {
      if (Array.isArray(registration)) {
        // Multiple registrations - resolve each one
        for (const reg of registration) {
          try {
            const instance = this.scopingService.resolveRegistration(reg, currentContext);
            if (instance !== undefined) {
              results.push(instance);
            }
          } catch (error) {
            // Skip failed resolutions for multi-injection
            this.logger?.warn(
              { err: error, token: String(token) },
              'Failed to resolve one instance in multi-injection'
            );
          }
        }
      } else if (registration.options?.multi) {
        // Single registration marked as multi
        const instance = this.scopingService.resolveRegistration(registration, currentContext);
        if (instance !== undefined) {
          results.push(instance);
        }
      } else {
        // Regular single registration
        const instance = this.scopingService.resolveRegistration(registration, currentContext);
        if (instance !== undefined) {
          results.push(instance);
        }
      }
    }

    // Also check parent container
    if (this.parent && 'resolveAll' in this.parent && typeof this.parent.resolveAll === 'function') {
      const parentResults = this.parent.resolveAll(token);
      results.push(...parentResults);
    }

    return results;
  }

  /**
   * Create a child scope
   */
  createScope(context: Partial<ResolutionContext> = {}): IContainer {
    this.checkDisposed();

    // Get current context (may be from AsyncLocalStorage during resolution)
    const currentContext = this.getCurrentContext();

    // Generate unique scope ID with a counter to ensure uniqueness
    const uniqueId = 'scope-' + Date.now() + '-' + Math.random().toString(36).substr(2, 9);

    const newContext = {
      ...currentContext,
      ...context,
      metadata: {
        ...(currentContext.metadata || {}),
        ...(context.metadata || {}),
        scopeId: context.metadata?.['scopeId'] || uniqueId,
        requestId:
          context.metadata?.['requestId'] ||
          ((context as { request?: { id?: string } }).request?.id as string | undefined),
      },
    };

    return new Container(this, newContext);
  }

  /**
   * Load a module (synchronous registration only).
   * Providers are registered but singletons are NOT eagerly instantiated.
   * Use `loadModuleAsync()` for full NestJS-style eager initialization.
   */
  loadModule(module: IModule): this {
    return this.loadModuleInternal(module, new Set(), false);
  }

  /**
   * Load a module with eager singleton initialization.
   *
   * After registering all providers, resolves every singleton provider in the module.
   * This ensures side-effect providers (event listeners, subscribers, schedulers)
   * are instantiated at module load time — matching NestJS behavior.
   *
   * Errors during eager resolution are thrown immediately with full context,
   * enabling fast diagnosis of DI misconfiguration.
   *
   * @throws {DependencyNotFoundError} If a singleton dependency cannot be resolved
   * @throws {CircularDependencyError} If circular dependencies are detected
   * @throws {AsyncResolutionError} If an async provider fails during initialization
   */
  async loadModuleAsync(module: IModule): Promise<this> {
    this.loadModuleInternal(module, new Set(), false);

    // Collect eager tokens for deferred initialization — don't resolve yet.
    // The Application calls eagerlyInitialize() after ALL modules are registered,
    // ensuring cross-module dependencies are available.
    const eagerTokens = (module as any).__eagerTokens as InjectionToken<unknown>[] | undefined;
    if (eagerTokens && eagerTokens.length > 0) {
      delete (module as any).__eagerTokens;
      if (!this._pendingEagerInit) {
        this._pendingEagerInit = [];
      }
      this._pendingEagerInit.push({ moduleName: module.name, tokens: eagerTokens });
    }

    return this;
  }

  /**
   * Eagerly initialize all pending singleton providers collected during loadModuleAsync().
   *
   * Must be called AFTER all modules are loaded so cross-module dependencies
   * are available. This matches NestJS behavior where all providers are compiled
   * first, then instantiated.
   *
   * @throws {Error} If any singleton fails to initialize (with full diagnostics)
   */
  async eagerlyInitialize(): Promise<void> {
    if (!this._pendingEagerInit || this._pendingEagerInit.length === 0) {
      return;
    }

    const pending = this._pendingEagerInit;
    this._pendingEagerInit = [];

    const allErrors: Array<{ module: string; token: string; error: Error }> = [];

    for (const { moduleName, tokens } of pending) {
      for (const token of tokens) {
        try {
          await this.resolveAsync(token);
        } catch (error) {
          const tokenName = getTokenName(token);
          const err = error instanceof Error ? error : new Error(String(error));
          allErrors.push({ module: moduleName, token: tokenName, error: err });
          this.logger?.error(
            { err, token: tokenName, module: moduleName },
            `Failed to eagerly initialize provider "${tokenName}" in module "${moduleName}"`
          );
        }
      }
    }

    if (allErrors.length > 0) {
      const summary = allErrors.map((e) => `  - ${e.token}: ${e.error.message}`).join('\n');
      const moduleNames = [...new Set(allErrors.map((e) => e.module))].join(', ');
      throw Errors.internal(
        `Module "${moduleNames}" failed to initialize ${allErrors.length} provider(s):\n${summary}`
      );
    }

    const totalCount = pending.reduce((sum, p) => sum + p.tokens.length, 0);
    if (totalCount > 0) {
      this.logger?.info(
        { count: totalCount, modules: pending.map((p) => p.moduleName) },
        `${totalCount} singleton(s) eagerly initialized across ${pending.length} module(s)`
      );
    }
  }

  /**
   * Record an import relationship between two already-registered modules.
   *
   * `loadModuleInternal` builds this index itself while it walks
   * `module.imports`, but that walk also LOADS each import. A caller that
   * has already loaded the imported modules through its own pipeline —
   * the application's `ModuleRegistry`, which recurses through `register()`
   * so that `forRoot()` results, factory modules and dedup all work —
   * cannot hand `imports` to `loadModule` without loading everything a
   * second time. It calls this instead, so the relationship is recorded
   * exactly once.
   *
   * Without it the index stays empty for every module an application
   * registers, and the two rules that read it silently stop working:
   * `checkModuleAccess` denies a module access to a token its own import
   * exports, and re-exports (`exports: [TokenFromAnImportedModule]`) are
   * never forwarded.
   */
  recordModuleImports(moduleName: string, importedNames: readonly string[]): this {
    if (importedNames.length === 0) return this;
    let set = this.moduleImports.get(moduleName);
    if (!set) {
      set = new Set();
      this.moduleImports.set(moduleName, set);
    }
    for (const name of importedNames) {
      if (name && name !== moduleName) set.add(name);
    }
    return this;
  }

  /**
   * Internal module loading with circular dependency detection
   */
  private loadModuleInternal(module: IModule, loadingStack: Set<string>, hasForwardRefs = false): this {
    this.checkDisposed();

    // Check if already loaded
    if (this.modules.has(module.name)) {
      return this;
    }

    // Add to loading stack
    loadingStack.add(module.name);

    // Validate required modules
    if (module.requires) {
      for (const requiredModule of module.requires) {
        if (!this.modules.has(requiredModule)) {
          throw Errors.notFound('Module', requiredModule);
        }
      }
    }

    // Load imports first and track import relationships
    if (module.imports) {
      if (!this.moduleImports.has(module.name)) {
        this.moduleImports.set(module.name, new Set());
      }

      for (const imported of module.imports) {
        const { module: resolvedImport, isForwardRef } = this.moduleLoaderService.resolveModule(imported);
        const newHasForwardRefs = hasForwardRefs || isForwardRef;

        // Check if this creates a circular dependency (but allow if any forward refs are involved)
        if (!newHasForwardRefs && loadingStack.has(resolvedImport.name)) {
          throw Errors.badRequest(
            'Circular module dependency detected: ' +
              Array.from(loadingStack).join(' -> ') +
              ' -> ' +
              resolvedImport.name
          );
        }

        // Skip loading if already in the loading stack (forward reference cycle)
        if (!loadingStack.has(resolvedImport.name)) {
          this.loadModuleInternal(resolvedImport, loadingStack, newHasForwardRefs);
        }

        // Track that this module imports the other module
        this.moduleImports.get(module.name)!.add(resolvedImport.name);
      }
    }

    // Register providers in two passes
    if (module.providers) {
      type ConditionalProvider = {
        token: InjectionToken<unknown>;
        providerObj: ProviderDefinition<unknown>;
        options?: RegistrationOptions;
      };
      const conditionalProviders: ConditionalProvider[] = [];

      // First pass: non-conditional providers
      for (const provider of module.providers) {
        let token: InjectionToken<unknown>;
        let providerObj: ProviderDefinition<unknown>;
        let options: RegistrationOptions = {};

        if (Array.isArray(provider) && provider.length === 3) {
          // Handle [token, provider, options] tuple
          token = provider[0];
          providerObj = provider[1];
          options = provider[2] || {};
        } else if (Array.isArray(provider) && provider.length === 2) {
          token = provider[0];
          providerObj = provider[1];
        } else if (typeof provider === 'function') {
          token = provider;
          providerObj = { useClass: provider };
        } else if (provider && typeof provider === 'object' && 'provide' in provider) {
          const providerWithProvide = provider as Record<string, unknown> & { provide: InjectionToken<unknown> };
          token = providerWithProvide.provide;
          // Extract all properties except 'provide' — preserves useValue, useClass,
          // useFactory, useToken, useExisting, inject, scope, and any future keys.
          // Also extract registration options (override, multi) into the options object.
          const { provide: _, override, multi, ...rest } = providerWithProvide;
          providerObj = rest as ProviderDefinition<unknown>;
          if (override !== undefined) options.override = override as boolean;
          if (multi !== undefined) options.multi = multi as boolean;
        } else {
          throw Errors.badRequest(
            'Module provider must be either [token, provider] tuple, [token, provider, options] tuple, a class constructor, or a provider object with "provide" property'
          );
        }

        // Check if it's conditional
        type ConditionalProviderCheck = ProviderDefinition<unknown> & {
          condition?: (ctx: ResolutionContext) => boolean;
        };
        const providerWithCondition = providerObj as ConditionalProviderCheck;
        if (providerWithCondition && typeof providerWithCondition === 'object' && providerWithCondition.condition) {
          conditionalProviders.push({ token, providerObj, options });
        } else {
          // Register immediately with module context
          type ProviderWithFactory = ProviderDefinition<unknown> & {
            useFactory?: (...args: unknown[]) => unknown;
            inject?: InjectionToken<unknown>[];
          };
          const providerWithFactory = providerObj as ProviderWithFactory;
          if (providerWithFactory.useFactory && providerWithFactory.inject) {
            const originalFactory = providerWithFactory.useFactory;
            const moduleName = module.name;
            // The wrapper is a plain function, so it ERASES the one signal
            // registration uses to tell an async provider from a sync one
            // (`useFactory.constructor.name === 'AsyncFunction'`). Carry the
            // answer across explicitly, before `register()` reads it — see
            // the note in `RegistrationService.createRegistration`.
            const wasAsync = isAsyncProvider(providerObj as never);
            // Module scope propagates via AsyncLocalStorage — no shared
            // context mutation, exception-safe by construction.
            providerWithFactory.useFactory = (...args: unknown[]) =>
              runInModuleScope(moduleName, () => originalFactory(...args));
            if (wasAsync) {
              (providerObj as { async?: boolean }).async = true;
            }
          }
          this.register(token, providerObj, options);
        }
      }

      // Track all providers for export filtering
      if (!this.moduleProviders) {
        this.moduleProviders = new Map();
      }
      if (!this.moduleProviders.has(module.name)) {
        this.moduleProviders.set(module.name, new Map());
      }

      // Track all non-conditional providers
      for (const provider of module.providers) {
        let token: any;
        let isConditional = false;

        if (Array.isArray(provider) && provider.length === 3) {
          // Handle [token, provider, options] tuple
          token = provider[0];
          isConditional = provider[1] && typeof provider[1] === 'object' && (provider[1] as any).conditional;
        } else if (Array.isArray(provider) && provider.length === 2) {
          token = provider[0];
          isConditional = provider[1] && typeof provider[1] === 'object' && (provider[1] as any).conditional;
        } else if (typeof provider === 'function') {
          token = provider;
        } else if (provider && typeof provider === 'object' && 'provide' in provider) {
          token = provider.provide;
          isConditional = (provider as any).conditional;
        } else {
          continue;
        }

        if (isConditional) {
          continue;
        }

        const isExported = this.moduleLoaderService.isTokenExported(module, token);
        this.moduleLoaderService.trackModuleProvider(
          module.name,
          token,
          isExported,
          module.global || false,
          this.moduleProviders
        );
      }

      // Second pass: conditional providers
      for (const { token, providerObj, options } of conditionalProviders) {
        type ConditionalProviderWithOriginal = {
          condition?: (ctx: unknown) => boolean;
          originalProvider?: ProviderDefinition<unknown>;
        };
        const conditionalProviderObj = providerObj as ConditionalProviderWithOriginal;
        const condition = conditionalProviderObj.condition;
        const originalProvider = conditionalProviderObj.originalProvider;

        const isExported = this.moduleLoaderService.isTokenExported(module, token);
        this.moduleLoaderService.trackModuleProvider(
          module.name,
          token,
          isExported,
          module.global || false,
          this.moduleProviders
        );

        // Module scope for conditional registration — AsyncLocalStorage
        // handles save/restore atomically.
        runInModuleScope(module.name, () => {
          if (condition && condition(this)) {
            this.register(token, originalProvider, options);
          }
        });
      }
    }

    // Handle re-exports
    if (module.exports) {
      for (const exportedToken of module.exports) {
        const tokenKey = this.getTokenKey(exportedToken);
        const providesToken = this.moduleProviders?.get(module.name)?.has(tokenKey);

        if (!providesToken) {
          for (const importedModuleName of this.moduleImports.get(module.name) || []) {
            const importedProviders = this.moduleProviders?.get(importedModuleName);

            if (importedProviders?.has(tokenKey)) {
              const providerInfo = importedProviders.get(tokenKey)!;

              if (providerInfo.exported || providerInfo.global) {
                if (!this.moduleProviders!.get(module.name)!.has(tokenKey)) {
                  this.moduleProviders!.get(module.name)!.set(tokenKey, {
                    token: exportedToken,
                    exported: true,
                    global: false,
                  });
                }
              }
            }
          }
        }
      }
    }

    // Store module
    this.modules.set(module.name, module);

    // Initialize module
    if (module.onModuleInit) {
      const result = module.onModuleInit();
      if (result instanceof Promise) {
        result.catch((error) => {
          this.logger?.error({ err: error, module: module.name }, 'Failed to initialize module');
        });
      }
    }

    // Eager singleton initialization — resolve all singleton providers in this module.
    // This ensures side-effect providers (event listeners, subscribers) are instantiated
    // at module load time, matching NestJS behavior. Without this, providers are only
    // created lazily when first requested, meaning standalone handlers never initialize.
    if (this.moduleProviders?.has(module.name)) {
      const moduleProviderMap = this.moduleProviders.get(module.name)!;
      const eagerTokens: InjectionToken<unknown>[] = [];

      for (const [, info] of moduleProviderMap) {
        const reg = this.registrations.get(info.token);
        if (!reg || Array.isArray(reg)) continue;

        // Only eagerly init singletons with useClass or useFactory (not useValue — already resolved)
        if (reg.scope === Scope.Singleton && !('useValue' in reg.provider)) {
          // Skip if already instantiated
          if (!this.instances.has(info.token) && reg.instance === undefined) {
            eagerTokens.push(info.token);
          }
        }
      }

      if (eagerTokens.length > 0) {
        this.logger?.debug(
          { module: module.name, count: eagerTokens.length },
          'Eagerly initializing singleton providers'
        );

        // Store pending init for async resolution in loadModuleAsync
        (module as any).__eagerTokens = eagerTokens;
      }
    }

    // Remove from loading stack
    loadingStack.delete(module.name);

    return this;
  }

  /**
   * Clear cache
   */
  clearCache(): void {
    this.checkDisposed();
    this.cacheGeneration++;
    this.initializableInstances.clear();

    // Clear singleton instances except values
    for (const [, registration] of this.registrations) {
      if (Array.isArray(registration)) {
        for (const reg of registration) {
          if (!('useValue' in reg.provider)) {
            delete reg.instance;
          }
        }
      } else {
        if (!('useValue' in registration.provider)) {
          delete registration.instance;
        }
      }
    }

    // Clear instance cache
    this.instances.clear();

    // Clear scoped instances
    this.scopedInstances.clear();

    // NX-16: also drop in-flight async resolutions. Otherwise a resolution that
    // started before clearCache() would, on completion, re-cache a pre-clear
    // instance (and any concurrent joiner would receive it) — silently undoing
    // the invalidation clearCache() just performed.
    this.pendingPromises.clear();

    // If this is a child container, also clear its scopeId from parent's scoped instances
    if (this.parent && (this.parent as any).scopedInstances) {
      const scopeId = this.context.metadata?.['scopeId'];
      if (scopeId) {
        (this.parent as any).scopedInstances.delete(scopeId);
      }
    }
  }

  /**
   * Initialize container and call onInit on all resolved instances
   */
  async initialize(): Promise<void> {
    if (this.initialized) return;

    this.initialized = true;

    // Symmetric with `destroyInstances()`: an instance about to run
    // `@PostConstruct` again is alive again, so the mark saying it was torn
    // down must go. On a first start the set is empty and this is a no-op.
    this.lifecycleService.resetDisposalMarks();
    if (this.lifetime > 0) {
      for (const instance of this.instances.values()) this.claimAfterRestart(instance);
      for (const scope of this.scopedInstances.values()) {
        for (const instance of scope.values()) this.claimAfterRestart(instance);
      }
    }

    await this.lifecycleService.initializeInstances(this.initializableInstances);

    // Emit container initialized event
    this.lifecycleManager.emitSync(LifecycleEvent.ContainerInitialized, { context: this.context });
  }

  /**
   * The resolved instances, minus the container itself.
   *
   * The constructor does `register(Container, { useValue: this })`, so a
   * container that anything has injected is sitting in its own instance cache
   * — and `Container` has a `dispose()`, which is one of the three shapes the
   * instance teardown calls. Handed the unfiltered map it therefore disposes
   * ITSELF partway through the walk: `registrations` cleared, `disposed` set,
   * and every module `onStop` that follows silently early-returns on
   * `container.has(...)`. Measured on the stand — geo and storage stopped
   * without closing their database, because `TitanDatabaseModule.onStop`
   * could no longer see `DATABASE_MANAGER`.
   *
   * `doDispose` needs the same filter for a sharper reason: re-entering
   * `dispose()` from inside itself returns the in-flight `disposePromise`,
   * and awaiting it from within the walk that promise is waiting on is a
   * deadlock.
   */
  private instancesExceptSelf(): Map<InjectionToken<any>, any> {
    const out = new Map(this.instances);
    for (const [token, instance] of out) {
      if (instance === this) out.delete(token);
    }
    return out;
  }

  /**
   * Run `@PreDestroy` / `onDestroy` / `dispose()` on every tracked instance,
   * leaving the container itself usable.
   *
   * This is the mirror of `initialize()`, and it exists because the two were
   * not mirrored. `Application.start()` ends with `container.initialize()`, so
   * every `@PostConstruct` ran; `Application.stop()` called nothing, and the
   * ONLY caller of `dispose()` was the failed-start rollback. The measurable
   * consequence in the downstream project: across five backends the log lines emitted from
   * `@PreDestroy` bodies appear zero times each, and the two that do appear
   * sit directly under `Failed to start http server`.
   *
   * Full `dispose()` cannot take this job. It clears `registrations` and sets
   * `disposed`, and `Application.stop()` still has work to do afterwards — it
   * resolves `NETRON_TOKEN` and `LOGGER_SERVICE_TOKEN` to shut them down, and
   * `restart()` starts the same container again.
   */
  async destroyInstances(): Promise<void> {
    await this.disposeOwnedInstances(false);

    // A subsequent start() must run @PostConstruct again — the instances it
    // would otherwise reuse have had their timers cleared and their
    // connections closed.
    this.initialized = false;
  }

  private async disposeOwnedInstances(final: boolean): Promise<void> {
    this.closingInstances = true;
    this.lifetime++;
    this.cacheGeneration++;
    this.pendingPromises.clear();
    try {
      await this.lifecycleService.disposeInstances(this.instancesExceptSelf(), this.scopedInstances);
      // An older generation can own resources that no longer occur in the
      // lookup maps. The lifecycle service deduplicates aliases by identity.
      for (const [instance, token] of Array.from(this.disposableInstances).reverse()) {
        if (instance !== this) await this.lifecycleService.disposeInstance(token, instance);
      }
      this.disposableInstances.clear();
    } finally {
      if (!final) this.closingInstances = false;
    }
  }

  /**
   * Dispose container
   */
  async dispose(): Promise<void> {
    // `return undefined`, not a bare `return`: the two paths below hand back
    // the in-flight disposal so a second caller can await it, and a function
    // that returns a value on one path and nothing on another leaves the
    // reader to guess which was meant.
    if (this.disposed) return undefined;

    // A dispose() already under way: join it rather than run the teardown a
    // second time. `this.disposed` is only assigned at the END of the teardown
    // — it has to be, because `checkDisposed()` throws and the onDispose hooks
    // and module disposers below legitimately `resolve()` from the container
    // while it is being torn down — so on its own that flag does not guard a
    // disposal in flight. Two concurrent calls (a signal handler and an
    // explicit shutdown, SIGTERM then SIGINT, a test teardown racing an app
    // stop) both passed it and ran every hook and every user disposer twice.
    // Joining, not throwing: a caller asking for disposal wants it done.
    if (this.disposePromise) return this.disposePromise;

    this.disposePromise = this.doDispose();
    return this.disposePromise;
  }

  private async doDispose(): Promise<void> {
    // NX-6: emit ContainerDisposing BEFORE teardown so `addHook('onDispose', …)`
    // handlers actually run while the container is still usable. The hook was
    // wired to this event (see addHook) but the event was never emitted, leaving
    // every onDispose handler silently dead. `emit` isolates hook errors, so a
    // throwing handler can't abort disposal.
    await this.lifecycleManager.emit(LifecycleEvent.ContainerDisposing, {});

    // Dispose modules in reverse dependency order
    const moduleDisposeOrder = this.moduleLoaderService.getModuleDisposeOrder(this.modules, this.moduleImports);
    await this.lifecycleService.disposeModules(this.modules, moduleDisposeOrder);

    // Dispose instances (lifecycle detection uses prototype-based checks, safe for Proxy values)
    await this.disposeOwnedInstances(true);

    // Clear all caches
    this.registrations.clear();
    this.initializableInstances.clear();
    this.instances.clear();
    this.scopedInstances.clear();
    this.modules.clear();
    this.moduleLoaderService.clear();

    // Reset the per-container context manager. This is safe because the
    // context manager is INSTANCE-owned (recreated on next use), unlike
    // the token cache and the TokenRegistry singleton, which are
    // PROCESS-global (intentionally — Symbol.for-keyed on globalThis to
    // survive the dual-package hazard where tsx loads `src/` and `dist/`
    // copies of token.ts in the same process).
    //
    // Calling `clearTokenCache()` / `TokenRegistry.reset()` here used to
    // wipe that process-global state every time ANY container disposed,
    // breaking every OTHER live container in the process — tests that
    // construct multiple containers, multi-app daemons (omnitron hosting
    // sub-applications), and concurrent integration runs. Subsequent
    // `createToken('Foo')` returned a fresh symbol while the surviving
    // container's `registrations` Map still keyed by the old symbol,
    // producing silent `DependencyNotFoundError` on lookups for tokens
    // that were "obviously" registered.
    //
    // Tokens are intentionally process-global; tearing down a single
    // container is not a license to mutate that state. Tests that need
    // explicit cleanup can still call `clearTokenCache()` /
    // `TokenRegistry.reset()` directly from a teardown hook (both
    // remain exported from `./token.js` for that purpose).
    resetContextManager();

    this.disposed = true;
    this.disposePromise = null;
  }

  /**
   * Get metadata
   */
  getMetadata(): ContainerMetadata {
    return {
      registrations: this.registrations.size,
      cached: this.instances.size,
      scopes: this.scopedInstances.size,
      parent: this.parent as IContainer | undefined,
    };
  }

  /** Inspect already-resolved local providers without constructing lazy services. */
  iterateResolvedInstances(): IterableIterator<unknown> {
    return this.instances.values();
  }

  /**
   * Public-internal iterator over every registration this container owns.
   *
   * The previous way to walk registrations from outside the class — from
   * `Application.exposeServicesToNetron`, `container.ts:exportGraph`, and
   * test helpers — was a cast through `unknown as` to dig into the
   * private `registrations` map. That cast spread responsibility for the
   * internal data shape across consumers; any rename or restructure of
   * the storage broke compilation in multiple files at once.
   *
   * Multi-tokens store an array of registrations under one key, so the
   * iterator yields `[token, Registration | Registration[]]` exactly as
   * the internal Map does. Consumers that need a flat (token, single
   * registration) stream should call this and array-flatten themselves
   * (or use the `iterateRegistrationsFlat` helper below).
   */
  iterateRegistrations(): IterableIterator<[InjectionToken<unknown>, Registration | Registration[]]> {
    return this.registrations.entries();
  }

  /**
   * Flat iterator variant that yields one `[token, Registration]` per
   * registration regardless of multi-token grouping. Convenient for
   * scans that don't care about multi-grouping semantics (e.g. the
   * Netron service-exposure scan in `Application`).
   */
  *iterateRegistrationsFlat(): IterableIterator<[InjectionToken<unknown>, Registration]> {
    for (const [token, regOrArr] of this.registrations) {
      if (Array.isArray(regOrArr)) {
        for (const reg of regOrArr) yield [token, reg];
      } else {
        yield [token, regOrArr];
      }
    }
  }

  /**
   * Check if disposed
   */
  private checkDisposed(): void {
    if (this.disposed) {
      throw new ContainerDisposedError();
    }
  }

  /**
   * Get the current resolution context from AsyncLocalStorage or fall back to default.
   * This provides proper async context isolation for concurrent resolutions.
   */
  private getCurrentContext(): ResolutionContext {
    return this.asyncLocalStorage.getStore() || this.context;
  }

  /**
   * Get a consistent key for a token to use in Maps
   */
  private getTokenKey(token: InjectionToken<any>): string {
    return this.moduleLoaderService.getTokenKey(token);
  }

  /**
   * Install an extension into the container.
   *
   * Extensions are objects with an `install(container)` method.
   * This provides a simple extensibility point without the full plugin system.
   * Use middleware for resolution interception instead.
   *
   * @param extension - Object with install(container) method
   * @returns this container for chaining
   *
   * @example
   * ```typescript
   * const extension = { install(c: IContainer) { ... } };
   * container.use(extension);
   * ```
   */
  use(extension: { install(container: IContainer): void }): this {
    extension.install(this);
    return this;
  }

  /**
   * Set logger instance for container operations.
   * Can be called after construction once the logger is available through DI.
   * Also propagates logger to internal services that support it.
   */
  setLogger(logger: ILogger): this {
    this.logger = logger;
    // Propagate to lifecycle components
    this.lifecycleManager.setLogger(logger);
    this.lifecycleService.setLogger(logger);
    return this;
  }

  /**
   * Add middleware
   */
  addMiddleware(middleware: Middleware): this {
    this.middlewarePipeline.use(middleware);

    // Emit middleware added event
    this.lifecycleManager.emitSync(LifecycleEvent.MiddlewareAdded, {
      metadata: { middlewareName: middleware.name },
    });

    return this;
  }

  /**
   * Remove middleware
   */
  removeMiddleware(name: string): this {
    this.middlewarePipeline.remove(name);
    return this;
  }

  /**
   * Add lifecycle hook
   */
  on(event: LifecycleEvent, hook: (data: any) => void | Promise<void>): this {
    this.lifecycleManager.on(event, hook);
    return this;
  }

  /**
   * Remove lifecycle hook
   */
  off(event: LifecycleEvent, hook: (data: any) => void | Promise<void>): this {
    this.lifecycleManager.off(event, hook);
    return this;
  }

  /**
   * Get context provider
   */
  getContext(): ContextProvider {
    return this.contextProvider;
  }

  /**
   * With context
   */
  withContext<T>(fn: () => T): T {
    return this.contextManager.runWithContext(this.contextProvider, fn);
  }

  /**
   * Add a lifecycle hook.
   *
   * Maps common hook names to lifecycle events. Use middleware for
   * resolution interception with value modification capabilities.
   *
   * @param event - Hook event name (beforeResolve, afterResolve, onError, etc.)
   * @param handler - Handler function to call when event fires
   * @returns this container for chaining
   */
  addHook(event: string, handler: (...args: any[]) => void | Promise<void>): this {
    // Map common hook names to lifecycle events with parameter mapping
    const eventMap: { [key: string]: { event: LifecycleEvent; wrapper: (data: any) => any[] } } = {
      beforeResolve: {
        event: LifecycleEvent.BeforeResolve,
        wrapper: (data) => [data.token, data.context],
      },
      afterResolve: {
        event: LifecycleEvent.AfterResolve,
        wrapper: (data) => [data.token, data.instance, data.context],
      },
      beforeRegister: {
        event: LifecycleEvent.BeforeRegister,
        wrapper: (data) => [data.token, data.metadata?.provider],
      },
      afterRegister: {
        event: LifecycleEvent.AfterRegister,
        wrapper: (data) => [data.token],
      },
      onError: {
        event: LifecycleEvent.ResolveFailed,
        wrapper: (data) => [data.error, data.token, data.context],
      },
      onDispose: {
        event: LifecycleEvent.ContainerDisposing,
        wrapper: () => [],
      },
    };

    const mapping = eventMap[event];
    if (mapping) {
      this.lifecycleManager.on(mapping.event, (data) => {
        const args = mapping.wrapper(data);
        return handler(...args);
      });
    } else {
      this.logger?.warn({ event }, 'Unknown hook event');
    }

    return this;
  }

  /**
   * Load enhanced module
   */
  loadEnhancedModule(module: any): this {
    const moduleRef = this.moduleCompiler.compile(module);

    // Emit module loading event
    this.lifecycleManager.emitSync(LifecycleEvent.ModuleLoading, {
      metadata: { moduleName: moduleRef.name },
    });

    // Register providers from the module
    for (const [token, provider] of moduleRef.providers) {
      // Extract provider definition (without 'provide' field) from Provider
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
      const { provide, ...providerDefinition } = provider as any;
      this.register(token, providerDefinition as ProviderDefinition<any>);
    }

    // Store module reference
    (moduleRef as any).container = this;

    // Emit module loaded event
    this.lifecycleManager.emitSync(LifecycleEvent.ModuleLoaded, {
      metadata: { moduleName: moduleRef.name },
    });

    return this;
  }

  /**
   * Create a lazy proxy that only resolves the dependency when accessed
   */
  resolveLazy<T>(token: InjectionToken<T>): T {
    let instance: T | undefined;
    let error: Error | undefined;

    const handler: ProxyHandler<any> = {
      get: (target, prop) => {
        if (error) {
          throw error;
        }

        if (instance === undefined) {
          try {
            instance = this.resolve(token);
          } catch (e) {
            error = toTitanError(e);
            throw error;
          }
        }

        if (instance && typeof instance === 'object') {
          const value = (instance as any)[prop];
          return typeof value === 'function' ? value.bind(instance) : value;
        }

        return (instance as any)[prop];
      },
    };

    return new Proxy({}, handler) as T;
  }

  /**
   * Create an async lazy proxy that only resolves the dependency when accessed
   */
  async resolveLazyAsync<T>(token: InjectionToken<T>): Promise<T> {
    let instance: T | undefined;
    let error: Error | undefined;

    const handler: ProxyHandler<any> = {
      get: (target, prop) => {
        if (error) {
          throw error;
        }

        if (instance === undefined) {
          return this.resolveAsync(token)
            .then((resolved) => {
              instance = resolved;
              if (instance && typeof instance === 'object') {
                const value = (instance as any)[prop];
                return typeof value === 'function' ? value.bind(instance) : value;
              }
              return (instance as any)[prop];
            })
            .catch((e) => {
              error = toTitanError(e);
              throw error;
            });
        }

        if (instance && typeof instance === 'object') {
          const value = (instance as any)[prop];
          return typeof value === 'function' ? value.bind(instance) : value;
        }

        return (instance as any)[prop];
      },
    };

    return new Proxy({}, handler) as T;
  }

  /**
   * Apply stream processing options like filtering and batching
   */
  private async *applyStreamProcessing<T>(
    stream: AsyncIterable<T>,
    options: { filter?: (value: T) => boolean; batch?: { size: number } }
  ): AsyncIterable<T | T[]> {
    const { filter, batch } = options;

    if (batch) {
      // Apply batching
      let currentBatch: T[] = [];

      for await (const item of stream) {
        if (!filter || filter(item)) {
          currentBatch.push(item);

          if (currentBatch.length >= batch.size) {
            yield currentBatch as any;
            currentBatch = [];
          }
        }
      }

      // Yield remaining items in batch
      if (currentBatch.length > 0) {
        yield currentBatch as any;
      }
    } else if (filter) {
      // Apply filtering only
      for await (const item of stream) {
        if (filter(item)) {
          yield item;
        }
      }
    } else {
      // No processing, just pass through
      for await (const item of stream) {
        yield item;
      }
    }
  }

  /**
   * Auto-register a class based on its decorator metadata
   */
  autoRegister<T>(constructor: Constructor<T>): this {
    // Check for service name metadata
    const serviceName =
      Reflect.getMetadata('nexus:service:name', constructor) ||
      Reflect.getMetadata('service', constructor)?.name ||
      constructor.name;

    // Create a token for the service
    const token = createToken<T>(serviceName);

    // Check for scope metadata
    const scope =
      Reflect.getMetadata('nexus:scope', constructor) || Reflect.getMetadata('scope', constructor) || 'singleton';

    // Extract constructor dependencies
    const METADATA_KEYS = {
      CONSTRUCTOR_PARAMS: 'nexus:constructor-params',
      OPTIONAL: 'nexus:optional',
    };

    const constructorParams = Reflect.getMetadata(METADATA_KEYS.CONSTRUCTOR_PARAMS, constructor);
    const inject = constructorParams && constructorParams.length > 0 ? constructorParams : undefined;

    // Register the class with extracted metadata
    this.register(token, {
      useClass: constructor,
      scope: scope as Scope,
      inject,
    });

    return this;
  }
}

/**
 * Recursive merge for plain object trees. Arrays and primitives are replaced
 * (not concatenated). Used by `Container.mergeConfig`.
 */
function mergeDeep(
  base: Record<string, unknown>,
  partial: Record<string, unknown>
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...base };
  for (const key of Object.keys(partial)) {
    const next = partial[key];
    const cur = out[key];
    if (isPlainObject(cur) && isPlainObject(next)) {
      out[key] = mergeDeep(cur, next);
    } else {
      out[key] = next;
    }
  }
  return out;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (v === null || typeof v !== 'object') return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

/**
 * Best-effort short label for any InjectionToken form. Used by
 * `Container.exportGraph()` to produce stable, human-readable node IDs.
 *
 *   - Token (object with `name`)        → `token.name`
 *   - Constructor/function              → `fn.name` or `<anonymous>`
 *   - String                            → as-is
 *   - Symbol                            → `Symbol(desc)` form
 *   - Anything else                     → `String(value)`
 */
function labelForToken(t: unknown): string {
  if (typeof t === 'string') return t;
  if (typeof t === 'symbol') return t.toString();
  if (typeof t === 'function') return t.name || '<anonymous-class>';
  if (t && typeof t === 'object') {
    const obj = t as Record<string, unknown>;
    if (typeof obj['name'] === 'string') return obj['name'] as string;
    if (typeof obj['toString'] === 'function') {
      const s = obj['toString']();
      if (typeof s === 'string' && s !== '[object Object]') return s;
    }
  }
  return String(t);
}
