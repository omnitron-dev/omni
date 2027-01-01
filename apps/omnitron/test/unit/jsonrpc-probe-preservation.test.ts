import { describe, expect, it } from 'vitest';

import { containerSpecHash, planContainerAction } from '../../src/infrastructure/container-runtime.js';
import { inspectExistingInfrastructure } from '../../src/infrastructure/existing-containers.js';
import { resolveServiceRequirement, withInfrastructureScope } from '../../src/infrastructure/service-resolver.js';

import type { ExistingContainerProbes } from '../../src/infrastructure/existing-containers.js';
import type { ContainerHealthCheck, IServiceHealthCheck, ResolvedContainer } from '../../src/infrastructure/types.js';

type RpcOptions = Partial<NonNullable<IServiceHealthCheck['jsonrpc']>>;
const basic = { type: 'basic', user: '$RPC_USER', password: '${RPC_TOKEN}' } as const;
const digest = { ...basic, type: 'digest' } as const;
const cookie = { type: 'cookie', file: '/run/rpc.cookie' } as const;
const probeNetrcFile = '/run/secrets/health.netrc';

function resolveProbe(options: RpcOptions, explicit?: ContainerHealthCheck) {
  return withInfrastructureScope('sample', 'dev', () => resolveServiceRequirement('rpc', {
    env: {},
    ports: { rpc: 8081 },
    docker: { image: 'sample-rpc:1', ...(explicit && { healthCheck: explicit }) },
    healthCheck: { type: 'jsonrpc', target: 'get_status', jsonrpc: { method: 'get_status', port: 'rpc', ...options } },
  })!);
}

// Preserve compares the actual command independently of the spec label used by reconciliation.
function installed(spec: ResolvedContainer): ExistingContainerProbes {
  const image = { Id: 'sha256:' + 'b'.repeat(64), Config: {} };
  const ports = { '8081/tcp': [{ HostIp: '127.0.0.1', HostPort: '8081' }] };
  const native = {
    Id: 'a'.repeat(64), Name: '/' + spec.name, Image: image.Id,
    State: { Running: true, Status: 'running', StartedAt: '2026-01-01T00:00:00Z', Health: { Status: 'healthy' } },
    Config: {
      Image: spec.image, Env: [],
      Labels: { ...spec.labels, 'omnitron.spec-hash': containerSpecHash(spec), 'omnitron.spec-hash-schema': '2' },
      Healthcheck: { Test: spec.healthCheck!.test, Interval: 30e9, Timeout: 10e9, Retries: 5, StartPeriod: 30e9 },
    },
    HostConfig: {
      PortBindings: ports, NetworkMode: spec.network, RestartPolicy: { Name: 'unless-stopped', MaximumRetryCount: 0 },
      Memory: 0, MemoryReservation: 0, NanoCpus: 0, ShmSize: 67108864, CpuQuota: 0, CpuPeriod: 0,
    },
    NetworkSettings: { Ports: ports, Networks: { [spec.network!]: { NetworkID: 'c'.repeat(64) } } },
    Mounts: [],
  };
  return {
    inventory: async () => ({ containers: [{ name: spec.name, id: native.Id }] }),
    inspect: async () => [native],
    image: async () => image,
  };
}

describe('JSON-RPC probe creation receipts', () => {
  // Captured from 28d24d985. A platform update alone must not replace a probe.
  it.each([
    [false, false, '76c4cdf506f547ea'], [false, true, '9a92ace2da2bca90'],
    [true, false, '551275e88606aa8d'], [true, true, '6ac1ceae07223038'],
  ] as const)('preserves bounded response=%s digest=%s until explicit opt-in', (requireResult, authenticated, hash) => {
    const spec = resolveProbe({ boundedProbe: true, requireResult, ...(authenticated && { auth: digest, probeNetrcFile }) });
    expect(containerSpecHash(spec)).toEqual(hash);
  });

  it('requires explicit strict-v1 selection and a reviewed replacement in both directions', async () => {
    const options = { boundedProbe: true, requireResult: true };
    const prior = resolveProbe(options);
    const next = resolveProbe({ ...options, resultProfile: 'strict-v1' });
    expect(next.healthCheck!.test[1]).toContain('timeout --signal=KILL 8 /bin/sh');
    expect(next.healthCheck!.test[1]).toContain('--connect-timeout 2 --max-time 7 ');
    for (const [from, to] of [[prior, next], [next, prior]] as const) {
      const probes = installed(from);
      const actual = (await inspectExistingInfrastructure([from], probes)).state.services[from.name]!;
      expect(planContainerAction(to, actual).type).toBe('recreate');
      expect((await inspectExistingInfrastructure([to], probes)).review.digest).toBeNull();
    }
    for (const invalid of [{}, { boundedProbe: true }, { ...options, resultProfile: 'other' }]) {
      expect(() => resolveProbe({ resultProfile: 'strict-v1', ...invalid } as RpcOptions)).toThrow(/resultProfile/);
    }
  });

  // Frozen from a59eed33. Even the spaces around omitted arguments belong to the creation receipt.
  it.each([
    ['anonymous', {}, 'curl -sf  ', '976461cd40d806a1'],
    ['basic', { auth: basic }, 'curl -sf -u $RPC_USER:${RPC_TOKEN}  ', '520e848ac3670481'],
    ['digest', { auth: digest }, 'curl -sf -u $RPC_USER:${RPC_TOKEN} --digest ', '0cd2a8a3e70e39bd'],
    ['cookie', { auth: cookie }, 'curl -sf  ', '976461cd40d806a1'],
  ] as const)('keeps the legacy %s command and spec hash byte-for-byte without opt-in', (_, options, prefix, hash) => {
    const spec = resolveProbe(options);
    expect(spec.healthCheck!.test).toEqual([
      'CMD-SHELL',
      prefix + `-X POST http://localhost:8081/json_rpc -H 'Content-Type: application/json' -d '{"jsonrpc":"2.0","id":"health","method":"get_status"}' || exit 1`,
    ]);
    expect(containerSpecHash(spec)).toBe(hash);
    const disabled = resolveProbe({ ...options, boundedProbe: false });
    expect(disabled.healthCheck).toEqual(spec.healthCheck);
    expect(containerSpecHash(disabled)).toBe(hash);
  });

  it.each([
    ['anonymous', undefined],
    ['basic', basic],
    ['digest', digest],
  ] as const)('requires recreation in both directions for %s', async (_, auth) => {
    const options = auth ? { auth } : {};
    const legacy = resolveProbe(options);
    const bounded = resolveProbe({ ...options, boundedProbe: true, ...(auth && { probeNetrcFile }) });
    const command = bounded.healthCheck!.test.join(' ');
    expect(command).toContain('--max-time');
    if (auth) {
      expect(command).toContain('--' + auth.type);
      expect(command).toContain('--netrc-file');
      expect(command).toContain(probeNetrcFile);
      expect(command).not.toMatch(/RPC_USER|RPC_TOKEN/);
    }
    expect(containerSpecHash(legacy)).not.toBe(containerSpecHash(bounded));
    for (const [prior, next] of [[legacy, bounded], [bounded, legacy]] as const) {
      const probes = installed(prior);
      const retained = await inspectExistingInfrastructure([prior], probes);
      expect(retained.review.digest).toBeTruthy();
      const actual = retained.state.services[prior.name]!;
      expect(planContainerAction(prior, actual).type).toBe('noop');
      expect(planContainerAction(next, actual)).toMatchObject({
        type: 'recreate', reason: expect.stringContaining('config drift'),
      });
      const { review } = await inspectExistingInfrastructure([next], probes);
      expect(review.digest).toBeNull();
      expect(review.checks).toMatchObject([{
        code: 'infrastructure.preservation-blocked', state: 'blocked', message: expect.stringContaining('health-check specification differs'),
      }]);
    }
  });

  it('keeps explicit docker.healthCheck authoritative even when the generated probe would be refused', async () => {
    const explicit = { test: ['CMD-SHELL', 'true'], interval: '30s', timeout: '10s', retries: 5, startPeriod: '30s' };
    const prior = resolveProbe({ auth: basic }, explicit);
    const next = resolveProbe({ auth: basic, boundedProbe: true }, explicit);
    expect(next.healthCheck).toEqual(explicit);
    expect(containerSpecHash(next)).toBe(containerSpecHash(prior));
    const { review, state } = await inspectExistingInfrastructure([next], installed(prior));
    expect(review.digest).toBeTruthy();
    expect(planContainerAction(next, state.services[prior.name]!).type).toBe('noop');
  });
});
