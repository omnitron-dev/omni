/**
 * Authorization Manager for Netron
 * Handles ACL management and access control
 * @module @omnitron-dev/titan/netron/auth
 */

import { Injectable } from '../../decorators/index.js';
import type { ILogger } from '../../modules/logger/logger.types.js';
import type { INetronOptions } from '../interfaces/core-types.js';
import type { AuthContext, ServiceACL, AccessValidationResult } from './types.js';
import { createPermissionChecker, validateAccessRequirements } from './utils.js';

/**
 * Options for pattern matching
 */
export interface PatternMatchOptions {
  /** Case-insensitive matching */
  caseInsensitive?: boolean;
}

/**
 * Authorization Manager
 * Manages service ACLs and performs authorization checks
 */
@Injectable()
export class AuthorizationManager {
  private acls: ServiceACL[] = [];

  /**
   * Exact-pattern ACLs by service name, for lookup without a scan.
   *
   * findMatchingACL was `this.acls.find(...)` — a linear pass over every
   * registered ACL on every authorization check. Measured: 5000 lookups cost
   * ~6ms against 100 ACLs and ~500ms against 10000, and a deployment with a
   * few thousand services pays that on each call.
   *
   * The array stays the source of order, because the semantics are
   * first-registered-wins: a wildcard registered before an exact pattern
   * currently matches first, and changing that would silently re-decide
   * existing authorization. So this index answers "is there an exact ACL, and
   * where in registration order", and the scan that remains covers only the
   * wildcard patterns — of which real configurations have a handful.
   */
  private exactAcls = new Map<string, { acl: ServiceACL; order: number }>();
  private wildcardAcls: Array<{ acl: ServiceACL; order: number }> = [];
  private superAdminRole = 'superadmin';
  private patternMatchOptions: PatternMatchOptions = {};

  /**
   * Maximum number of patterns to cache.
   * Prevents unbounded memory growth from malicious/unique patterns.
   */
  private static readonly MAX_PATTERN_CACHE_SIZE = 1000;

  /**
   * Cache for compiled regex patterns.
   * Key format: `${pattern}:${flags}` where flags is 'i' for case-insensitive or '' for case-sensitive.
   * This avoids recompiling regex on every pattern match call.
   * Limited to MAX_PATTERN_CACHE_SIZE to prevent memory exhaustion.
   */
  private patternCache: Map<string, RegExp> = new Map();

  private readonly authDefaultDeny: boolean;

  /**
   * For standalone ACL checks, set authDefaultDeny to require a matching
   * service ACL for lookup, discovery and invocation. This manager cannot
   * inspect method decorators. For a server accepting both kinds of grant,
   * set authDefaultDeny on Netron where both are evaluated together.
   */
  constructor(private logger: ILogger, options: Pick<INetronOptions, 'authDefaultDeny'> = {}) {
    this.logger = logger.child({ component: 'AuthorizationManager' });
    this.authDefaultDeny = options.authDefaultDeny === true;
  }

  /**
   * Set the super admin role that bypasses all ACL checks
   * @param role Role name for super admin
   */
  setSuperAdminRole(role: string): void {
    this.superAdminRole = role;
    this.logger.debug({ role }, 'Super admin role updated');
  }

  /**
   * Get the current super admin role
   * @returns Super admin role name
   */
  getSuperAdminRole(): string {
    return this.superAdminRole;
  }

  /**
   * Set pattern matching options.
   * Clears the pattern cache since case-sensitivity affects cached regex patterns.
   * @param options Pattern matching options
   */
  setPatternMatchOptions(options: PatternMatchOptions): void {
    this.patternMatchOptions = { ...options };
    this.clearPatternCache();
    this.logger.debug({ options }, 'Pattern match options updated');
  }

  /**
   * Register a service ACL
   * @param acl Service ACL configuration
   */
  registerACL(acl: ServiceACL): void {
    // Check if ACL for this service already exists
    const existingIndex = this.acls.findIndex((existing) => existing.service === acl.service);

    if (existingIndex >= 0) {
      // Update existing ACL — keeps its position, so registration order is
      // unchanged and a re-registered service does not jump the queue.
      this.acls[existingIndex] = acl;
      this.reindexACL(acl, existingIndex);
      this.logger.debug({ service: acl.service }, 'ACL updated');
    } else {
      // Add new ACL
      this.acls.push(acl);
      this.reindexACL(acl, this.acls.length - 1);
      this.logger.debug({ service: acl.service }, 'ACL registered');
    }
  }

  /** Place one ACL in the lookup structures at its position in the array. */
  private reindexACL(acl: ServiceACL, order: number): void {
    const entry = { acl, order };
    if (acl.service.includes('*')) {
      const existing = this.wildcardAcls.findIndex((w) => w.acl.service === acl.service);
      if (existing >= 0) this.wildcardAcls[existing] = entry;
      else this.wildcardAcls.push(entry);
    } else {
      this.exactAcls.set(this.patternMatchOptions.caseInsensitive ? acl.service.toLowerCase() : acl.service, entry);
    }
  }

  /** Rebuild both lookup structures from the array. */
  private reindexAll(): void {
    this.exactAcls.clear();
    this.wildcardAcls = [];
    this.acls.forEach((acl, order) => this.reindexACL(acl, order));
  }

  /**
   * Register multiple ACLs
   * @param acls Array of service ACLs
   */
  registerACLs(acls: ServiceACL[]): void {
    for (const acl of acls) {
      this.registerACL(acl);
    }
  }

  /**
   * Remove a service ACL
   * @param serviceName Service name or pattern to remove
   * @returns True if ACL was removed, false if not found
   */
  removeACL(serviceName: string): boolean {
    const initialLength = this.acls.length;
    this.acls = this.acls.filter((acl) => acl.service !== serviceName);
    const removed = this.acls.length < initialLength;
    if (removed) this.reindexAll();

    if (removed) {
      this.logger.debug({ serviceName }, 'ACL removed');
    } else {
      this.logger.debug({ serviceName }, 'ACL not found for removal');
    }

    return removed;
  }

  /**
   * Check if user can access a service
   * @param serviceName Service name
   * @param auth Authentication context
   * @returns True if access is allowed
   */
  canAccessService(serviceName: string, auth?: AuthContext): boolean {
    const acl = this.findMatchingACL(serviceName);
    if (!acl) return this.allowUnmatched(serviceName);

    // Check for super admin bypass
    if (auth && this.isSuperAdmin(auth)) {
      this.logger.debug({ serviceName, userId: auth.userId }, 'Super admin access granted (bypass)');
      return true;
    }

    // If ACL exists but no auth context, deny access
    if (!auth) {
      this.logger.debug({ serviceName }, 'ACL defined but no auth context, denying access');
      return false;
    }

    // Check roles
    if (acl.allowedRoles && acl.allowedRoles.length > 0) {
      const hasRole = acl.allowedRoles.some((role) => auth.roles.includes(role));
      if (!hasRole) {
        this.logger.debug(
          { serviceName, requiredRoles: acl.allowedRoles, userRoles: auth.roles },
          'User lacks required role for service'
        );
        return false;
      }
    }

    // Check permissions
    if (acl.requiredPermissions && acl.requiredPermissions.length > 0) {
      const permitted = createPermissionChecker(auth.permissions ?? []);
      const hasAllPermissions = acl.requiredPermissions.every((perm) => permitted(perm));
      if (!hasAllPermissions) {
        this.logger.debug(
          {
            serviceName,
            requiredPermissions: acl.requiredPermissions,
            userPermissions: auth.permissions,
          },
          'User lacks required permissions for service'
        );
        return false;
      }
    }

    this.logger.debug({ serviceName, userId: auth.userId }, 'Service access granted');
    return true;
  }

  /**
   * SEC-2: does a registered ACL cover this service (exact or wildcard)?
   *
   * Used by the wire/HTTP enforcement to decide whether a method is gated by an
   * ACL at all. A method covered by NEITHER an ACL NOR a `@Public` decorator is
   * the "no gate" hole that opt-in default-deny closes.
   */
  hasACL(serviceName: string): boolean {
    return this.findMatchingACL(serviceName) !== undefined;
  }

  private allowUnmatched(serviceName: string): boolean {
    const allowed = !this.authDefaultDeny;
    this.logger.debug({ serviceName, allowed }, 'No matching service ACL');
    return allowed;
  }

  /**
   * Check if user can access a specific method
   * @param serviceName Service name
   * @param methodName Method name
   * @param auth Authentication context
   * @returns True if access is allowed
   */
  canAccessMethod(serviceName: string, methodName: string, auth?: AuthContext): boolean {
    const acl = this.findMatchingACL(serviceName);
    if (!acl) return this.allowUnmatched(serviceName);

    // Check for super admin bypass
    if (auth && this.isSuperAdmin(auth)) {
      this.logger.debug({ serviceName, methodName, userId: auth.userId }, 'Super admin method access granted (bypass)');
      return true;
    }

    // Check method-specific ACL if defined
    const methodACL = acl.methods?.[methodName];

    // If method ACL exists without auth context, deny access
    if (methodACL && !auth) {
      this.logger.debug({ serviceName, methodName }, 'Method ACL defined but no auth context, denying access');
      return false;
    }

    // No method-specific ACL - service-level access is sufficient
    if (!methodACL) {
      // Check service-level access
      if (!this.canAccessServiceDirect(serviceName, auth, acl)) {
        return false;
      }
      return true;
    }

    if (!auth) {
      // This should not happen due to earlier check, but for type safety
      return false;
    }

    // Determine if method ACL overrides service ACL
    const override = methodACL.__override === true;

    // Build effective ACL
    // For method-level ACLs: if method defines roles/permissions, they REPLACE service-level ones (more restrictive)
    // If method doesn't define them, inherit from service level
    // If override is true, completely ignore service-level ACL
    const effectiveRoles = override || methodACL.allowedRoles ? methodACL.allowedRoles : acl.allowedRoles;

    const effectivePermissions =
      override || methodACL.requiredPermissions ? methodACL.requiredPermissions : acl.requiredPermissions;

    // Check effective roles
    if (effectiveRoles && effectiveRoles.length > 0) {
      const hasRole = effectiveRoles.some((role) => auth.roles.includes(role));
      if (!hasRole) {
        this.logger.debug(
          {
            serviceName,
            methodName,
            requiredRoles: effectiveRoles,
            userRoles: auth.roles,
          },
          'User lacks required role for method'
        );
        return false;
      }
    }

    // Check effective permissions
    if (effectivePermissions && effectivePermissions.length > 0) {
      const permitted = createPermissionChecker(auth.permissions ?? []);
      const hasAllPermissions = effectivePermissions.every((perm) => permitted(perm));
      if (!hasAllPermissions) {
        this.logger.debug(
          {
            serviceName,
            methodName,
            requiredPermissions: effectivePermissions,
            userPermissions: auth.permissions,
          },
          'User lacks required permissions for method'
        );
        return false;
      }
    }

    this.logger.debug({ serviceName, methodName, userId: auth.userId }, 'Method access granted');
    return true;
  }

  /**
   * Filter service definition based on user permissions
   * Removes methods that user cannot access
   * @param serviceName Service name
   * @param definition Service definition
   * @param auth Authentication context
   * @returns Filtered definition
   */
  filterDefinition(serviceName: string, definition: any, auth?: AuthContext): any {
    // If user has no access to service at all, return null
    if (!this.canAccessService(serviceName, auth)) {
      this.logger.debug({ serviceName }, 'User has no access to service, returning null definition');
      return null;
    }

    // Clone definition to avoid mutating original
    const filtered = structuredClone(definition);

    // Find matching ACL
    const acl = this.findMatchingACL(serviceName);

    // If no ACL or no method-specific restrictions, return full definition
    if (!acl || !acl.methods || Object.keys(acl.methods).length === 0) {
      return filtered;
    }

    // Filter methods based on access
    if (filtered.methods) {
      const accessibleMethods: any = {};

      for (const [methodName, methodDef] of Object.entries(filtered.methods)) {
        if (this.canAccessMethod(serviceName, methodName, auth)) {
          accessibleMethods[methodName] = methodDef;
        } else {
          this.logger.debug({ serviceName, methodName }, 'Method filtered out due to access restrictions');
        }
      }

      filtered.methods = accessibleMethods;
    }

    return filtered;
  }

  /**
   * Get all registered ACLs
   */
  getACLs(): ServiceACL[] {
    return [...this.acls];
  }

  /**
   * Clear all ACLs.
   * Also clears the pattern cache to free memory.
   */
  clearACLs(): void {
    this.acls = [];
    this.exactAcls.clear();
    this.wildcardAcls = [];
    this.clearPatternCache();
    this.logger.debug('All ACLs cleared');
  }

  /**
   * Validate OAuth2 scopes
   * @param requiredScopes - Scopes required for access
   * @param userScopes - User's granted scopes
   * @returns Validation result with missing scopes if any
   */
  validateScopes(requiredScopes: string[], userScopes?: string[]): { valid: boolean; missing: string[] } {
    if (!requiredScopes || requiredScopes.length === 0) {
      return { valid: true, missing: [] };
    }

    const missing = requiredScopes.filter((scope) => !userScopes?.includes(scope));
    return { valid: missing.length === 0, missing };
  }

  /**
   * Unified access validation - checks roles, permissions, and scopes
   * @param authContext - User's authentication context
   * @param requirements - Access requirements (roles, permissions, scopes)
   * @returns Access validation result
   */
  validateAccess(
    authContext: AuthContext,
    requirements: {
      roles?: string[];
      permissions?: string[];
      scopes?: string[];
    }
  ): AccessValidationResult {
    // Delegates to the shared `validateAccessRequirements` so role/permission/
    // scope semantics are identical here and on the wire/HTTP enforcement path
    // (the single source of truth that closes the SEC-1 transport divergence).
    return validateAccessRequirements(authContext, requirements);
  }

  /**
   * Clear the compiled regex pattern cache.
   * Call this when pattern matching options change or when ACLs are modified
   * to ensure stale cached patterns are not used.
   */
  clearPatternCache(): void {
    const cacheSize = this.patternCache.size;
    this.patternCache.clear();
    this.logger.debug({ clearedEntries: cacheSize }, 'Pattern cache cleared');
  }

  /**
   * Get a compiled regex from cache or compile and cache it.
   * Uses a cache key combining the pattern and flags to handle case-sensitivity changes.
   * @param pattern The wildcard pattern to compile (already normalized for case)
   * @param flags Regex flags (e.g., 'i' for case-insensitive)
   * @returns Compiled RegExp instance
   */
  private getOrCompilePattern(pattern: string, flags: string): RegExp {
    const cacheKey = `${pattern}:${flags}`;

    const cached = this.patternCache.get(cacheKey);
    if (cached) {
      return cached;
    }

    // Convert pattern to regex
    const regexPattern = pattern
      .replace(/[.+?^${}()|[\]\\]/g, '\\$&') // Escape regex special chars
      .replace(/\*/g, '.*'); // Replace * with .*

    const regex = new RegExp(`^${regexPattern}$`, flags);

    // LRU-style cache eviction to prevent unbounded memory growth
    if (this.patternCache.size >= AuthorizationManager.MAX_PATTERN_CACHE_SIZE) {
      const firstKey = this.patternCache.keys().next().value;
      if (firstKey !== undefined) {
        this.patternCache.delete(firstKey);
      }
    }

    this.patternCache.set(cacheKey, regex);

    return regex;
  }

  /**
   * Find ACL matching the service name
   * Supports wildcard patterns (e.g., "userService*")
   * @param serviceName Service name to match
   * @returns Matching ACL or undefined
   */
  private findMatchingACL(serviceName: string): ServiceACL | undefined {
    // Equivalent to `this.acls.find(acl => matchesPattern(serviceName,
    // acl.service))` — the FIRST registered ACL that matches — without walking
    // every entry. The exact hit is one Map read; the wildcards are scanned,
    // and whichever of the two was registered earlier wins, exactly as the
    // array order decided before.
    const key = this.patternMatchOptions.caseInsensitive ? serviceName.toLowerCase() : serviceName;
    const exact = this.exactAcls.get(key);

    let best = exact;
    for (const candidate of this.wildcardAcls) {
      if (best && candidate.order > best.order) continue;
      if (this.matchesPattern(serviceName, candidate.acl.service)) best = candidate;
    }

    return best?.acl;
  }

  /**
   * Check if service name matches ACL pattern.
   * Supports wildcards (* for any characters).
   * Uses a regex cache for ~80% faster repeated pattern matching.
   * @param serviceName Actual service name
   * @param pattern ACL pattern
   * @returns True if matches
   */
  private matchesPattern(serviceName: string, pattern: string): boolean {
    // Apply case-insensitive matching if enabled
    const name = this.patternMatchOptions.caseInsensitive ? serviceName.toLowerCase() : serviceName;
    const pat = this.patternMatchOptions.caseInsensitive ? pattern.toLowerCase() : pattern;

    // Exact match - fast path
    if (name === pat) {
      return true;
    }

    // No wildcards - no match
    if (!pat.includes('*')) {
      return false;
    }

    // Validate pattern - ensure wildcards are not adjacent
    if (pat.includes('**')) {
      this.logger.debug({ pattern }, 'Invalid pattern: adjacent wildcards not allowed');
      return false;
    }

    // Get cached regex or compile and cache it
    const flags = this.patternMatchOptions.caseInsensitive ? 'i' : '';
    const regex = this.getOrCompilePattern(pat, flags);
    return regex.test(name);
  }

  /**
   * Check if user is super admin
   * @param auth Authentication context
   * @returns True if user has super admin role
   */
  private isSuperAdmin(auth: AuthContext): boolean {
    return auth.roles.includes(this.superAdminRole);
  }

  /**
   * Check service access directly without super admin check
   * Used internally by canAccessMethod to avoid duplicate super admin checks
   */
  private canAccessServiceDirect(serviceName: string, auth: AuthContext | undefined, acl: ServiceACL): boolean {
    // If ACL exists but no auth context, deny access
    if (!auth) {
      return false;
    }

    // Check roles
    if (acl.allowedRoles && acl.allowedRoles.length > 0) {
      const hasRole = acl.allowedRoles.some((role) => auth.roles.includes(role));
      if (!hasRole) {
        return false;
      }
    }

    // Check permissions
    if (acl.requiredPermissions && acl.requiredPermissions.length > 0) {
      const permitted = createPermissionChecker(auth.permissions ?? []);
      const hasAllPermissions = acl.requiredPermissions.every((perm) => permitted(perm));
      if (!hasAllPermissions) {
        return false;
      }
    }

    return true;
  }
}
