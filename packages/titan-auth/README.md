# @omnitron-dev/titan-auth

JWT authentication, session verification and identity propagation for Titan applications. Netron uses the admitted identity to enforce method authorization.

## Capabilities

- Token issuance and verification, HTTP adapters and async invocation context.
- Shared-session authentication with a current revocable authority.
- An optional authenticated Netron session-authority service.

## Quick start

```sh
pnpm add @omnitron-dev/titan-auth
```

```ts
import { TitanAuthModule } from '@omnitron-dev/titan-auth';

export function authentication(jwtSecret: string) {
  return TitanAuthModule.forRoot({ algorithm: 'HS256', jwtSecret });
}
```

Provide the configured module through the application's imports and keep secrets in its configuration boundary. Authentication alone does not grant access: declare roles, permissions or policies on protected Netron methods.

For database-backed revocation, use `createSharedSessionAuthManager` from `./preset/shared-session` with `sessionAuthority(sessionId, userId)`. The authority returns current session ownership, expiry, revocation and grants from one consistent snapshot. Missing or revoked sessions reject; unavailable or malformed authority returns 503. Human sessions cannot claim `service_role`.

`./preset/session-authority` exposes an optional `SessionAuthorityService`; callers require both `service_role` and `sessions.resolve`. The application owns the transport, database and lifecycle. Critical mutations should also check resource ownership inside their transaction.

## Server-to-server HTTP reads

Use the Node-only `@omnitron-dev/titan-auth/preset/service-token` on a dedicated Netron receiver. Configure the same policy independently at each end. Keep the ES256 signing key on the caller and provision only its matching public key on the receiver. Use dedicated keys, separate from session tokens.

```ts
import { issueServiceToken, createServiceTokenAuthManager } from '@omnitron-dev/titan-auth/preset/service-token';
import { HttpConnection } from '@omnitron-dev/titan/netron/transport/http';

const policy = {
  issuer: 'jobs', subject: 'daily-reader', audience: 'reports',
  service: 'Reports@1.0.0', method: 'read', permission: 'reports.read',
};

// Receiver, before publishing Reports or starting HTTP.
netron.configureAuth(createServiceTokenAuthManager(policy, publicKey, logger));
// On Reports.read declare @Public({ transports: ['http'],
//   auth: { roles: ['service_role'], permissions: ['reports.read'] } })

// Caller, once per capture. Use a trusted HTTPS destination.
const token = await issueServiceToken(policy, privateKey);
const client = new HttpConnection(origin, {
  headers: { Authorization: `Bearer ${token}` }, requestTimeout: 10_000,
});
try {
  client.once('message', raw => consume(JSON.parse(raw.toString()).data));
  await client.send(Buffer.from(JSON.stringify({ service: policy.service, method: policy.method, input: [] })));
} finally {
  await client.close();
}
```

Each bearer has a new identifier, a 120-second lifetime, one service subject and one read permission. Only the server-resolved HTTP service and method can receive this identity. A server without that target information denies the credential. Ordinary method authorization still applies. Propagate 401 and 403 to the caller without retrying or falling back to another protocol. The token is reusable until expiry. Single-use enforcement requires application state.

## Documentation

[Public API](src/index.ts) · [Package exports](package.json) · [Omni](../../README.md)

## License

[MIT](../../LICENSE).
