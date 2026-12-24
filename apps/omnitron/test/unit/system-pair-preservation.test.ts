import { expect, it } from 'vitest';
import { backendInfrastructureIntentDigest } from '../../src/daemon/backend-infrastructure-preflight.js';
import { RuntimeObservationConflict } from '../../src/daemon/runtime-observation.js';
import { sha } from './system-pair-fixture.js';
import { example, snapshot } from './system-pair-preservation-fixture.js';

it('accepts one reviewed read-only cold start with whole scopes and service observations in a different order', () => {
  const { old, next, configuration, plan, verify, wire } = example();
  next.reverse();
  for (const group of next) {
    group.state.services = Object.fromEntries(Object.entries(group.state.services).reverse());
    group.state.lastReconciled = new Date(0).toISOString();
  }
  const before = JSON.stringify({ old, next, plan, configuration });
  expect(backendInfrastructureIntentDigest(wire(next))).not.toBe(plan.infrastructure.digest);
  verify();
  expect(JSON.stringify({ old, next, plan, configuration })).toBe(before);
});

it('also recognizes a prior empty janitor list and a live snapshot without frozen observations', () => {
  const { old, bind, verify } = example();
  old[1]!.janitorNetworks = [];
  delete old[1]!.nativeState!.observations;
  bind();
  verify();
});

it('keeps an optional empty daemon group first and checks its entire intent', () => {
  const { old, next, wire, bind, verify } = example();
  const global = snapshot('platform', 'default', true);
  const before = wire(old, global);
  bind(before);
  verify(before, wire(next, global));
  expect(() => verify(before, wire(next))).toThrow(RuntimeObservationConflict);
  expect(() => verify(before, wire([...next, global]))).toThrow(RuntimeObservationConflict);
  global.monitoring = !global.monitoring;
  expect(() => verify(before, wire(next, global))).toThrow(RuntimeObservationConflict);
});

it('never reconstructs a missing or changed original and keeps malformed private input out of errors', () => {
  const { old, next, wire, verify } = example();
  for (const input of ['', '{private-fixture-value', wire(next), wire(old).replace(',"managedDatabase":false', ''),
    wire(old).replace('"protocol":1', '"protocol":2,"protocol":1')]) {
    expect(() => verify(input)).toThrow(RuntimeObservationConflict);
    expect(() => verify(input)).not.toThrow('private-fixture-value');
  }
  for (const after of ['', wire(old), wire(next).replace('"managedDatabase":false', '"managedDatabase":true')])
    expect(() => verify(wire(old), after)).toThrow(RuntimeObservationConflict);
});

it.each(['id', 'truncated', 'missing', 'foreign', 'key', 'swapped', 'duplicate', 'mixed', 'pending', 'retired', 'stopped'] as const)(
  'rejects %s observations on either side even when the plan binds the original projection', fault => {
    for (const side of ['old', 'next'] as const) {
      const data = example();
      const group = data[side][1]!, services = group.state.services;
      const [a, b] = group.containers;
      const first = services[a!.name]!, second = services[b!.name]!;
      switch (fault) {
        case 'id': first.containerId = sha('c'); break;
        case 'truncated': first.containerId = first.containerId!.slice(0, 12); break;
        case 'missing': delete services[a!.name]; break;
        case 'foreign': services['other'] = { ...first, name: 'other', containerId: sha('a') }; break;
        case 'key': first.name = b!.name; break;
        case 'swapped': [first.containerId, second.containerId] = [second.containerId, first.containerId]; break;
        case 'duplicate': data[side][1] = data[side][0]!; break;
        case 'mixed': b!.labels['omnitron.project'] = 'other'; break;
        case 'pending': group.preservationPending = true; break;
        case 'retired': group.retiredStacks = ['example-1/production']; break;
        case 'stopped': group.monitoring = false; break;
        default: throw Error('Unexpected mutation');
      }
      data.bind();
      expect(() => data.verify()).toThrow(RuntimeObservationConflict);
    }
  });

it.each(['monitor', 'declaration', 'order', 'config', 'review', 'fingerprint', 'check', 'scope',
  'missing', 'janitor', 'owner', 'native', 'extra'] as const)('rejects %s drift on the new controller', fault => {
  const { next, verify } = example();
  const group = next[1]!;
  switch (fault) {
    case 'monitor': group.usingGlobalOmnitronPg = true; break;
    case 'declaration': group.containers[0]!.environment['EXAMPLE'] = 'private-fixture-value'; break;
    case 'order': group.containers.reverse(); break;
    case 'config': group.config = { redis: {} }; break;
    case 'review': group.preservation!.digest = sha('a'); break;
    case 'fingerprint': group.preservation!.containers[0]!.fingerprint = sha('d'); break;
    case 'check': group.preservation!.checks[0]!.message = 'different'; break;
    case 'scope': group.preservation = next[0]!.preservation!; break;
    case 'missing': delete group.preservation; break;
    case 'janitor': group.janitorNetworks = ['example-1-production_default']; break;
    case 'owner': group.controlPlaneContainer.image = 'changed'; break;
    case 'native': delete group.nativeState; break;
    case 'extra': Object.assign(group, { rollout: true }); break;
    default: throw Error('Unexpected mutation');
  }
  expect(() => verify()).toThrow(RuntimeObservationConflict);
});

it.each(['janitor', 'many-networks', 'prior-preserve', 'missing-preserve', 'short-id', 'authority', 'plan-id', 'duplicate-id',
  'scope', 'review', 'target', 'tamper', 'two-transitions', 'nonretained', 'database'] as const)(
  'rejects inconsistent %s evidence independently of the intent digest', fault => {
    const { old, next, configuration, plan, bind, verify } = example();
    const group = old[1]!, source = configuration.stacks[1]!, stack = plan.stacks[1]!;
    switch (fault) {
      case 'janitor': group.janitorNetworks = ['foreign_default']; break;
      case 'many-networks': group.janitorNetworks.push(group.janitorNetworks[0]!); break;
      case 'prior-preserve': group.preservation = next[1]!.preservation!; break;
      case 'missing-preserve': delete old[0]!.preservation; break;
      case 'short-id': group.nativeState!.observations![0]!.containerId = '000000000000'; break;
      case 'authority': stack.infrastructureReview = stack.startReview; break;
      case 'plan-id': plan.infrastructure.containers[0]!.id = sha('c'); break;
      case 'duplicate-id': plan.infrastructure.containers[0]!.id = plan.infrastructure.containers[1]!.id; break;
      case 'scope': source.review.stack = 'different'; break;
      case 'review': source.review.digest = sha('e'); break;
      case 'target': source.review.targets[0]!.node = 'remote'; break;
      case 'tamper': configuration.ownerId = 'different'; break;
      case 'two-transitions':
        plan.stacks[0]!.infrastructureMode = 'reconcile';
        plan.stacks[0]!.infrastructureReview = null;
        delete old[0]!.preservation;
        break;
      case 'nonretained': plan.before.backend = sha('f'); break;
      case 'database': plan.infrastructure.database = sha('e'); break;
      default: throw Error('Unexpected mutation');
    }
    bind();
    expect(() => verify()).toThrow(RuntimeObservationConflict);
  });

it('refuses a changed original review even when the new preservation object is identical to the substitution', () => {
  const { configuration, next, verify, bind } = example();
  const native = configuration.stacks[1]!.review.targets[0]!.infrastructure!;
  native.containers[0]!.fingerprint = sha('3');
  next[1]!.preservation = structuredClone(native);
  expect(() => verify()).toThrow(RuntimeObservationConflict);
  bind();
  expect(() => verify()).toThrow(RuntimeObservationConflict);
});

it('rejects a different JSON order within an otherwise equal declaration', () => {
  const { old, next, verify } = example();
  const spec = next[1]!.containers[0]!;
  next[1]!.containers[0] = Object.fromEntries(Object.entries(spec).reverse()) as typeof spec;
  expect(next[1]!.containers).toEqual(old[1]!.containers);
  expect(() => verify()).toThrow(RuntimeObservationConflict);
});

it('checks the complete prior preservation receipt even when its native digest remains the same', () => {
  const { old, bind, verify } = example();
  old[0]!.preservation!.checks[0]!.message = 'changed';
  bind();
  expect(() => verify()).toThrow(RuntimeObservationConflict);
});

it('refuses a display ID in the already preserved scope and incomplete frozen groups', () => {
  const { old, verify } = example();
  const { observations } = old[0]!.nativeState!;
  observations![0]!.containerId = observations![0]!.containerId!.slice(0, 12);
  expect(() => verify()).toThrow(RuntimeObservationConflict);
  observations!.shift();
  expect(() => verify()).toThrow(RuntimeObservationConflict);
});

it('requires the exact authority for one cold observation without a native renewal', () => {
  const { plan, verify } = example();
  plan.stacks[1]!.preservationRenewal = {
    previous: sha('e'), current: sha('f'), savedStart: sha('b'), currentStart: sha('c'), containers: [],
  };
  expect(() => verify()).toThrow(RuntimeObservationConflict);
});
