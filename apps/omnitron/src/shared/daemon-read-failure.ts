// Only these categories may cross the health relay or appear in CLI errors.
// A transport message can contain the full endpoint, request arguments or
// diagnostic details. Even an unrecognised error code is untrusted input.
export const readFailures = {
  ACCESS_DENIED: 'access denied',
  CONNECT_TIMEOUT: 'connection timed out',
  REQUEST_TIMEOUT: 'request timed out',
  OWNER_TIMEOUT: 'execution owner health read timed out',
  DISCONNECTED: 'connection unavailable',
  NO_MESH: 'local mesh unavailable',
  NO_NODE: 'node not registered',
  IDENTITY_CHANGED: 'node identity changed',
  UNSUPPORTED: 'method unavailable',
  INVALID_RESPONSE: 'invalid response',
  RPC_ERROR: 'RPC failed',
} as const;

export type ReadFailure = keyof typeof readFailures;

export function daemonReadFailure(error: unknown): ReadFailure {
  const { code, message } = (error ?? {}) as { code?: unknown; message?: unknown };
  const text = typeof error === 'string' ? error : typeof message === 'string' ? message : '';
  if (typeof error === 'string' && Object.hasOwn(readFailures, text)) return text as ReadFailure;
  switch (code) {
    case 401: case 403: case 'UNAUTHORIZED': case 'FORBIDDEN': return 'ACCESS_DENIED';
    case 408: case 'REQUEST_TIMEOUT': return 'REQUEST_TIMEOUT';
    case 'ETIMEDOUT': case 'CONNECT_TIMEOUT': return 'CONNECT_TIMEOUT';
    case 'ECONNREFUSED': case 'ECONNRESET': case 'EPIPE': return 'DISCONNECTED';
    case 'PEER_METHOD_NOT_FOUND': case 'METHOD_NOT_FOUND': return 'UNSUPPORTED';
    default: break;
  }
  // Older relays returned only a message. Recognise known errors without
  // forwarding any part of the message or its cause.
  if (/^Execution read getHealth timed out/.test(text)) return 'OWNER_TIMEOUT';
  if (/registered mesh identity changed/i.test(text)) return 'IDENTITY_CHANGED';
  if (/no such node/i.test(text)) return 'NO_NODE';
  if (/no mesh connector|local daemon did not answer/i.test(text)) return 'NO_MESH';
  if (/not connected|socket closed|disconnected|ECONNREFUSED|ECONNRESET/i.test(text)) return 'DISCONNECTED';
  if (/not wired|(?:method|service) \S+ not found/i.test(text)) return 'UNSUPPORTED';
  if (/connection timeout|ETIMEDOUT/i.test(text)) return 'CONNECT_TIMEOUT';
  if (code == null && /timed out|timeout|deadline exceeded/i.test(text)) return 'REQUEST_TIMEOUT';
  if (/missing required role|unauthori[sz]ed|forbidden|access denied|service credential/i.test(text)) return 'ACCESS_DENIED';
  return 'RPC_ERROR';
}
