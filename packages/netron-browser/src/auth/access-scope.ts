import type { AuthenticationClient } from './client.js';

/** Keep only public authorization fields, never a credential or arbitrary metadata.
 * Opaque credentials and custom claims cannot prove continuity across a refresh. */
function accessScope(auth: AuthenticationClient): string | undefined {
  const { authenticated, context, sessionMetadata } = auth.getState();
  if (!authenticated || !sessionMetadata?.sessionId || !context?.userId) return undefined;
  if (context.metadata && Object.keys(context.metadata).length) return undefined;
  const { userId, roles, permissions, scopes, token } = context;
  return JSON.stringify([sessionMetadata.sessionId, userId, roles, permissions, scopes,
    token?.type, token?.issuer, token?.audience]);
}

/** A token refresh already emits authenticated. The token-refreshed event can
 * also mean a refresh is merely due, so it must not trigger another reset. */
export function watchAuthScope(auth: AuthenticationClient, onChange: () => void): () => void {
  let previous = accessScope(auth);
  const observe = () => {
    const next = accessScope(auth);
    if (next !== undefined && next === previous) return;
    previous = next;
    onChange();
  };
  const events = ['authenticated', 'unauthenticated', 'cross-tab-sync'] as const;
  for (const event of events) auth.on(event, observe);
  return () => {
    for (const event of events) auth.off(event, observe);
  };
}
