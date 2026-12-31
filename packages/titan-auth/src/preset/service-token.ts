import { randomUUID } from 'node:crypto';
import { jwtVerify, SignJWT, type CryptoKey } from 'jose';
import { AuthenticationManager, type AuthResult } from '@omnitron-dev/titan/netron/auth';
import type { NetronInvocationContext } from '@omnitron-dev/titan/netron';
import type { ILogger } from '@omnitron-dev/titan/module/logger';
import { InvalidTokenError } from '../auth.jwt.service.js';

/** Local deployment configuration, never values supplied by an RPC caller. */
export interface ServiceTokenPolicy {
  issuer: string;
  subject: string;
  audience: string;
  /** Exact published name including its version, when versioned. */
  service: string;
  method: string;
  /** One concrete read permission, for example reports.read. */
  permission: string;
}

const lifetime = 120;
const type = 'netron-service+jwt';
const claims = ['iss', 'sub', 'aud', 'iat', 'exp', 'jti', 'role', 'service', 'method', 'permission'];

function policy({ issuer, subject, audience, service, method, permission }: ServiceTokenPolicy) {
  const binding = { issuer, subject, audience, service, method, permission };
  if (Object.values(binding).some(value => typeof value !== 'string' || !value || value.length > 512 || /[\s*]/u.test(value)) ||
      !/^(?:[\w-]+[.:])*read$/.test(permission)) {
    throw new TypeError('A service token requires an exact issuer, subject, audience, service, method and read permission');
  }
  return binding;
}

/** Issue a separate short-lived bearer for a single server-side read operation. */
export async function issueServiceToken(config: ServiceTokenPolicy, privateKey: CryptoKey): Promise<string> {
  const { issuer, subject, audience, service, method, permission } = policy(config);
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({ role: 'service_role', service, method, permission })
    .setProtectedHeader({ alg: 'ES256', typ: type })
    .setIssuer(issuer).setSubject(subject).setAudience(audience).setJti(randomUUID())
    .setIssuedAt(now).setExpirationTime(now + lifetime).sign(privateKey);
}

/** Dedicated HTTP receiver. Other transports and untargeted calls receive no service identity. */
export function createServiceTokenAuthManager(
  config: ServiceTokenPolicy, publicKey: CryptoKey, logger: ILogger,
): AuthenticationManager {
  const { issuer, subject, audience, service, method, permission } = policy(config);
  if (publicKey.type !== 'public') throw new TypeError('A service token receiver requires a public key');

  // Check the server-selected target before validation, including on cached reads.
  // Older servers which supply no target cannot accept this credential.
  class ScopedManager extends AuthenticationManager {
    override async validateToken(token: string, target?: Pick<NetronInvocationContext, 'transport' | 'serviceName' | 'methodName'>): Promise<AuthResult> {
      if (target?.transport !== 'http' || target.serviceName !== service || target.methodName !== method)
        return { success: false, error: 'Service token requires the configured HTTP operation' };
      return super.validateToken(token);
    }
  }

  return new ScopedManager(logger, {
    authenticate: () => { throw new InvalidTokenError(); },
    tokenCache: { enabled: false },
    async validateToken(token) {
      const { payload } = await jwtVerify(token, publicKey, {
        algorithms: ['ES256'], typ: type, issuer, subject, audience, requiredClaims: claims, maxTokenAge: lifetime,
      });
      const { iat, exp } = payload;
      if (payload.aud !== audience || payload['role'] !== 'service_role' || payload['service'] !== service ||
          payload['method'] !== method || payload['permission'] !== permission ||
          Object.keys(payload).some(name => !claims.includes(name)) ||
          !Number.isSafeInteger(iat) || !Number.isSafeInteger(exp) || !iat || !exp || exp <= iat || exp - iat > lifetime ||
          typeof payload.jti !== 'string' || !payload.jti) throw new InvalidTokenError();
      return {
        userId: subject, roles: ['service_role'], permissions: [permission],
        token: { type: 'bearer', expiresAt: new Date(exp * 1000), issuer, audience: [audience] },
        metadata: { isServiceRole: true },
      };
    },
  });
}
