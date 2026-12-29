/**
 * Shared Netron wire-protocol constants.
 *
 * Single source of truth for values that MUST agree byte-for-byte between the
 * server (@omnitron-dev/titan) and the browser client
 * (@omnitron-dev/netron-browser). Previously each package declared its own copy
 * (with identical values but separate maintenance), inviting silent drift.
 */

/**
 * The maximum value usable for a unique identifier (UID).
 *
 * `Number.MAX_SAFE_INTEGER >>> 0` coerces to a 32-bit unsigned integer, which
 * is what the UID counter and the binary packet header operate on. Both ends of
 * a connection must agree on this bound for UID wrap-around to line up.
 */
export const MAX_UID_VALUE = Number.MAX_SAFE_INTEGER >>> 0;

// These identifiers are part of the wire protocol, even in minified builds.
export const CORE_TASK_EMIT = 'emit';
export const CORE_TASK_EXPOSE_SERVICE = 'expose_service';
export const CORE_TASK_SUBSCRIBE = 'subscribe';
export const CORE_TASK_UNSUBSCRIBE = 'unsubscribe';
export const CORE_TASK_UNEXPOSE_SERVICE = 'unexpose_service';
export const CORE_TASK_UNREF_SERVICE = 'unref_service';
export const CORE_TASK_AUTHENTICATE = 'authenticate';
export const CORE_TASK_QUERY_INTERFACE = 'query_interface';
export const CORE_TASK_INVALIDATE_CACHE = 'invalidate_cache';
