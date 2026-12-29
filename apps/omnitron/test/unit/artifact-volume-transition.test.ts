import 'reflect-metadata';
import { createNullLogger } from '@omnitron-dev/titan/module/logger';
import { expect, it } from 'vitest';
import { reviewArtifactVolumeTransition, sameInfrastructureDefinition } from '../../src/infrastructure/artifact-volume-transition.js';
import { containerSpecHash, SPEC_HASH_LABEL, SPEC_HASH_SCHEMA_LABEL } from '../../src/infrastructure/container-runtime.js';
import { resolveInfrastructureDefinition } from '../../src/infrastructure/infrastructure-definition.js';
import { InfrastructureService } from '../../src/infrastructure/infrastructure.service.js';
import { withInfrastructureScope } from '../../src/infrastructure/service-resolver.js';
import { StackInfrastructureManager } from '../../src/infrastructure/stack-infra-manager.js';
import type { PreparedArtifactVolume } from '../../src/shared/dto/project.js';

function fixture(next: boolean, change: Partial<PreparedArtifactVolume> = {}) {
  const volume: PreparedArtifactVolume = {
    service: 'gateway', app: 'site', binding: 'web', directory: 'dist/public', readonly: true, target: '/var/www',
    releaseId: next ? 'second' : 'first', manifestSha256: (next ? 'b' : 'a').repeat(64),
    artifactSha256: (next ? 'd' : 'c').repeat(64), source: '', ...change,
  };
  const { binding, manifestSha256, artifactSha256, directory, target } = volume;
  volume.source = change.source ?? '/store/.installed/' + manifestSha256 + '/' + artifactSha256 + '-' + 'e'.repeat(64) + '/' + directory;
  const definition = withInfrastructureScope('sample', 'production', () => resolveInfrastructureDefinition({
    config: { services: {
      gateway: { type: 'daemon', ports: {}, env: {}, docker: { image: 'example.invalid/gateway:1', volumes: {
        socket: { source: 'shared:gateway', target: '/run/socket' },
        [binding]: { source: volume.source, readonly: volume.readonly, target },
      } } },
      database: { type: 'database', ports: {}, env: {}, docker: { image: 'example.invalid/db:1', volumes: { data: '/data' } } },
    } },
  }));
  const gateway = definition.containers.find(item => item.labels['omnitron.service'] === 'gateway')!;
  const database = definition.containers.find(item => item.labels['omnitron.service'] === 'database')!;
  const bind = gateway.volumes.find(item => item.target === target)!;
  return { definition, gateway, database, bind, volume };
}
type Side = ReturnType<typeof fixture>;
const review = (a: Side, b: Side) => reviewArtifactVolumeTransition(a.definition, b.definition, [a.volume], [b.volume]);

it('compares the live owner declaration and its JSON checkpoint with a fresh stack plan, without provisioning', async () => {
  const logger = createNullLogger();
  const manager = new StackInfrastructureManager(logger);
  const plan = (side: Side) => manager.planStackDefinition('sample', 'production', { type: 'local' }, {
    ...side.definition.config, postgres: { databases: { api: { migrate: true } } }, redis: {},
  });
  const a = fixture(false), b = fixture(true);
  const initial = await plan(a), next = await plan(b);
  const retained = new InfrastructureService(logger, initial).getDefinition();
  expect(Object.hasOwn(retained, 'serviceOverrides')).toBe(true);
  expect(Object.hasOwn(next, 'serviceOverrides')).toBe(false);
  for (const current of [retained, JSON.parse(JSON.stringify(retained)) as typeof retained]) {
    expect(sameInfrastructureDefinition(current, initial)).toBe(true);
    expect(sameInfrastructureDefinition(current, next)).toBe(false);
    expect(reviewArtifactVolumeTransition(current, next, [a.volume], [b.volume]).container).toBe(a.gateway.name);
    const changed = structuredClone(next);
    Object.assign(changed.containers[0]!.environment, { UNDECLARED: undefined });
    expect(() => reviewArtifactVolumeTransition(current, changed, [a.volume], [b.volume])).toThrow();
    const altered = structuredClone(next);
    altered.containers[0]!.command = ['different'];
    expect(() => reviewArtifactVolumeTransition(current, altered, [a.volume], [b.volume])).toThrow();
  }
});

it('accepts only the installed gateway source change, forward and backward, without changing resolver objects', () => {
  const a = fixture(false), b = fixture(true), before = structuredClone([a, b]);
  expect(containerSpecHash(a.gateway)).not.toBe(containerSpecHash(b.gateway));
  const result = review(a, b);
  expect(result).toEqual({ container: 'sample-production-gateway', from: a.volume, to: b.volume });
  expect(review(b, a)).toEqual({ container: result.container, from: b.volume, to: a.volume });
  result.to.source = '/unverified';
  expect([a, b]).toEqual(before);
});

it('permits an unchanged archive under a newly verified manifest and validates both derived labels independently', () => {
  const a = fixture(false), b = fixture(true, { artifactSha256: a.volume.artifactSha256 });
  for (const { gateway } of [a, b]) {
    gateway.labels[SPEC_HASH_SCHEMA_LABEL] = '2';
    gateway.labels[SPEC_HASH_LABEL] = containerSpecHash(gateway);
  }
  expect(review(a, b).to).toEqual(b.volume);
  a.gateway.labels[SPEC_HASH_LABEL] = containerSpecHash(b.gateway);
  expect(() => review(a, b)).toThrow('fingerprint');
  expect(() => review(b, a)).toThrow('fingerprint');
});

it('requires exactly one independently verified volume on each side, paired with the right definition', () => {
  const a = fixture(false), b = fixture(true);
  for (const bad of [[], [a.volume, a.volume], [b.volume]]) {
    expect(() => reviewArtifactVolumeTransition(a.definition, b.definition, bad, [b.volume])).toThrow();
    expect(() => reviewArtifactVolumeTransition(b.definition, a.definition, [b.volume], bad)).toThrow();
  }
  expect(() => review(a, a)).toThrow();
});

it.each([
  { app: 'other' }, { service: 'database' }, { target: '/public' }, { binding: 'assets' }, { directory: 'dist' },
  { releaseId: 'first' }, { releaseId: '../second' }, { manifestSha256: 'a'.repeat(64) },
  { manifestSha256: 'invalid' }, { artifactSha256: 'invalid' },
])('rejects a substituted artifact declaration or selection %o', change => {
  expect(() => review(fixture(false), fixture(true, change))).toThrow();
});

it('refuses even matching Docker declarations when the source is not the reviewed physical installation', () => {
  const a = fixture(false), { source, manifestSha256, artifactSha256 } = fixture(true).volume;
  for (const bad of [
    a.volume.source, source.replace(manifestSha256, 'f'.repeat(64)), source.replace(artifactSha256, 'f'.repeat(64)),
    source.replace('e'.repeat(64), 'truncated'), source.replace('/store', '/another'),
    source.replace('/store', '/tmp/../store'), source.replace('.installed', 'unchecked'),
    source.replace('dist/public', 'dist/private'), '/checkout/dist/public',
  ]) expect(() => review(a, fixture(true, { source: bad }))).toThrow();
});

const tampering: Array<[string, (side: Side) => void]> = [
  ['bind source', b => { b.bind.source = '/checkout'; }],
  ['writable bind', b => { b.bind.readonly = false; }],
  ['duplicate bind', b => { b.gateway.volumes.push({ ...b.bind }); }],
  ['shadowing submount', b => { b.gateway.volumes.push({ source: '/other', target: '/var/www/sub' }); }],
  ['gateway image', b => { b.gateway.image = 'other'; }],
  ['gateway label', b => { b.gateway.labels['omnitron.stack'] = 'another'; }],
  ['mounted config digest', b => { b.gateway.configDigest = '0'.repeat(16); }],
  ['unrelated named volume', b => { b.database.volumes[0]!.source = 'other'; }],
  ['service override', b => { Object.assign(b.definition, { serviceOverrides: { database: { disabled: true } } }); }],
  ['normalized declaration', b => {
    const normalized = b.definition.normalizedServices;
    normalized['gateway'] = { ...normalized['gateway']!, env: { EXTRA: '1' } };
  }],
  ['duplicate gateway', b => { b.database.labels['omnitron.service'] = 'gateway'; }],
  ['additional service', b => { b.definition.normalizedServices['other'] = { ports: {}, env: {} }; }],
];
it.each(tampering)('rejects drift of %s on either side', (_label, tamper) => {
  const a = fixture(false), b = fixture(true);
  tamper(b);
  expect(() => review(a, b)).toThrow();
  expect(() => review(b, a)).toThrow();
});

it.each(['/', '/var', '/var/www', '/var/www/sub', '/other/../var/www'])('refuses a common shadowing mount at %s', target => {
  const a = fixture(false), b = fixture(true);
  for (const { gateway } of [a, b]) gateway.volumes.push({ source: '/other', target });
  expect(() => review(a, b)).toThrow('uniquely');
});

it('rejects a mismatch in the original declaration even when identical overrides would shadow the bind on both sides', () => {
  const a = fixture(false), b = fixture(true);
  for (const side of [a, b]) Object.assign(side.definition, {
    serviceOverrides: { gateway: { docker: { volumes: { web: { ...side.bind, source: '/other' } } } } },
  });
  expect(() => review(a, b)).toThrow('declaration');
});

it('detects an extra reference to the changed mount outside the three admitted paths', () => {
  const a = fixture(false), b = fixture(true);
  for (const { database, bind } of [a, b]) database.volumes.push(bind);
  expect(() => review(a, b)).toThrow('only a change');
});
