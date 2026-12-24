import assert from 'node:assert/strict';
import type { IStackInfo } from '../../src/shared/dto/project.js';

// The ordinary round trip intentionally has no containers. Only the separate
// disposable forward job provisions infrastructure, one Redis per stack.
export function forwardHost() {
  if (process.env['CHECK_FORWARD'] !== 'true') return false;
  assert(process.env['CHECK_DELIVERY'] === 'false' && process.env['CI'] === 'true' &&
    process.env['GITHUB_ACTIONS'] === 'true' && process.env['RUNNER_ENVIRONMENT'] === 'github-hosted' &&
    process.env['GITHUB_REPOSITORY'] === 'omnitron-dev/omni' && process.env['GITHUB_REF'] === 'refs/heads/main' &&
    process.env['GITHUB_WORKFLOW'] === 'Qualify an isolated system service transition' &&
    process.env['GITHUB_SHA'] === process.env['OPERATOR'] && process.platform === 'linux' && process.arch === 'x64');
  return true;
}

const names = ['transition-alpha', 'transition-beta', 'transition-import'];
export function fixtureInfrastructure(project: string) {
  assert(names.includes(project));
  if (!forwardHost()) return { infrastructureOwnership: 'external' as const };
  return { infrastructureOwnership: 'stack' as const, settings: { portOffsets: { redis: 0 }, redisDbOffset: 0 },
    infrastructure: { redis: { image: 'redis:7-alpine', port: 23351 + names.indexOf(project) } } };
}

export function checkFixtureInfrastructure(info: IStackInfo, imported = false) {
  const managed = forwardHost();
  assert.equal(info.config.infrastructureOwnership, managed ? 'stack' : 'external');
  if (imported && managed) {
    assert.equal(info.infrastructureMode, 'reconcile');
    assert.equal(info.infrastructureReview, null);
  } else {
    assert.equal(info.infrastructureMode, 'preserve');
    assert.match(info.infrastructureReview ?? '', /^[a-f0-9]{64}$/);
  }
  if (!managed) return assert.deepEqual(info.infrastructure.services, {});
  const services = Object.values(info.infrastructure.services);
  assert.equal(info.infrastructure.ready, true);
  assert.equal(services.length, 1);
  assert.equal(services[0]!.status, 'running');
}
