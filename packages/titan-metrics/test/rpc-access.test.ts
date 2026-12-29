import 'reflect-metadata';
import { METADATA_KEYS } from '@omnitron-dev/titan/decorators';
import { describe, expect, it } from 'vitest';
import { MetricsRpcService } from '../src/rpc-service.js';

const authority = (method: keyof MetricsRpcService) =>
  Reflect.getMetadata(METADATA_KEYS.METHOD_AUTH, MetricsRpcService.prototype, method);

describe('Metrics RPC grants', () => {
  it('keeps scraping anonymous and requires an identity for storage diagnostics', () => {
    for (const method of ['getSnapshot', 'querySeries', 'getPrometheusText'] as const) {
      expect(authority(method)).toEqual({ allowAnonymous: true });
    }
    expect(authority('getStorageStatus')).toBe(true);
  });

  it('limits sample removal to administrators and permits operators to flush', () => {
    expect(authority('cleanup')).toEqual({ roles: ['admin'] });
    expect(authority('evictApp')).toEqual({ roles: ['admin'] });
    expect(authority('flush')).toEqual({ roles: ['admin', 'operator', 'service_role'] });
  });
});
