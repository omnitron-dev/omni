import { createNullLogger } from '@omnitron-dev/titan/module/logger';
import { backendInfrastructureInput, backendInfrastructureIntentDigest } from '../../src/daemon/backend-infrastructure-preflight.js';
import type { BackendHandoffState } from '../../src/daemon/backend-handoff-types.js';
import { assertReviewedPreservation } from '../../src/daemon/system-pair-preservation.js';
import { preservationDigest } from '../../src/infrastructure/existing-containers.js';
import { resolveInfrastructureDefinition } from '../../src/infrastructure/infrastructure-definition.js';
import { InfrastructureService, type InfrastructureHandoffState } from '../../src/infrastructure/infrastructure.service.js';
import { getManagedNetwork, withInfrastructureScope } from '../../src/infrastructure/service-resolver.js';
import { restartConfigurationDigest } from '../../src/project/runtime-restart.js';
import type { ExistingInfrastructureReview } from '../../src/shared/dto/project.js';
import { fixture, sha } from './system-pair-fixture.js';

export function snapshot(project: string, stack: string, empty = false) {
  return withInfrastructureScope(project, stack, () => {
    const service = new InfrastructureService(createNullLogger(), resolveInfrastructureDefinition({
      config: empty ? {} : { redis: {}, postgres: { databases: { app: {} } } },
    }));
    try { return service.captureRecoveryState(); }
    finally { service.dispose(); }
  });
}

export function example(home = '/private/example') {
  const { plan, configuration, scopes } = fixture(home);
  plan.before.backend = plan.target.artifact;
  plan.before.backendCommit = plan.target.commit;
  const old: InfrastructureHandoffState[] = [], next: InfrastructureHandoffState[] = [];
  for (const [index, scope] of scopes.entries()) {
    const start = plan.stacks[index]!, source = configuration.stacks[index]!;
    const group = snapshot(scope.project, scope.stack);
    group.monitoring = true;
    group.state.ready = true;
    const native: ExistingInfrastructureReview = {
      protocol: 1, mode: 'preserve', digest: null, checks: [], containers: [], scope,
    };
    for (const spec of group.containers) {
      const id = sha(String(plan.infrastructure.containers.length + 1));
      const name = spec.name;
      plan.infrastructure.containers.push({ name, id });
      native.containers.push({ name, id, fingerprint: sha('f') });
      native.checks.push({ code: 'infrastructure.preserved', state: 'pass', resource: name, message: 'Verified' });
      group.state.services[name] = { name, image: spec.image, status: 'running', containerId: id, health: 'healthy' };
    }
    native.digest = preservationDigest(group.containers, native);
    start.startReview = source.review.digest = sha(index === 0 ? '7' : '8');
    source.review.selection = { release: source.selection!.id };
    source.review.targets = [{ node: 'local', infrastructure: native }];
    const preserved = { preservation: structuredClone(native), ...group };
    next.push(structuredClone(preserved));
    if (index === 0) {
      start.infrastructureReview = start.startReview;
      preserved.nativeState!.observations = native.containers.map(({ name, id }) => ({ name, containerId: id }));
      old.push(preserved);
    } else {
      start.infrastructureMode = 'reconcile';
      start.infrastructureReview = null;
      group.janitorNetworks = [withInfrastructureScope(scope.project, scope.stack, getManagedNetwork)];
      group.nativeState!.observations = native.containers.map(({ name, id }) => ({ name, containerId: id.slice(0, 12) }));
      old.push(group);
    }
  }

  function projects(groups: InfrastructureHandoffState[]): BackendHandoffState['projects'] {
    const infrastructure = groups.map(item => {
      const labels = item.containers[0]?.labels;
      const project = labels?.['omnitron.project'], stack = labels?.['omnitron.stack'];
      const allocation = { containerPrefix: `${project}-${stack}`, servicePorts: {}, postgresPort: 5432, redisPort: 6379,
        minioPort: 9000, minioConsolePort: 9001, redisDbStart: 0, redisDbEnd: 4 };
      return { key: `${project}/${stack}`, infrastructure: item, allocation };
    });
    return { projects: configuration.projects, stacks: [], bootstrapTopology: [], resumeBackoff: [], reconciling: true, infrastructure };
  }
  const wire = (groups: InfrastructureHandoffState[], global: InfrastructureHandoffState | null = null) =>
    backendInfrastructureInput({ infrastructure: global, projects: projects(groups) }, false);
  function bind(before = wire(old)) {
    plan.infrastructure.digest = backendInfrastructureIntentDigest(before);
    plan.systemPair!.restartSha256 = restartConfigurationDigest(configuration);
    plan.configuration = { basis: 'retained-next-start', sha256: plan.systemPair!.restartSha256 };
  }
  bind();
  const verify = (before = wire(old), after = wire(next)) => assertReviewedPreservation(before, after, plan, configuration);
  return { old, next, plan, configuration, projects, wire, bind, verify };
}
