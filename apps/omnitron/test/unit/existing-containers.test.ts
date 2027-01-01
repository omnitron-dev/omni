import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LegacyProbePending, existingContainerMismatch, existingContainerProbes, inspectExistingInfrastructure, nativeFingerprint, planLegacyContainer, preservationDigest,
  preservationIssues, reconcileLegacyContainer, recoverPreservedExit, reviewExistingContainers, verifyGatewayCreation } from '../../src/infrastructure/existing-containers.js';
import { InfrastructureService } from '../../src/infrastructure/infrastructure.service.js';
import { stackServiceObservation } from '../../src/infrastructure/provisioning-outcome.js';
import { stackDefinitionFingerprint } from '../../src/project/node-stack-stop.js';
import type { ResolvedContainer } from '../../src/infrastructure/types.js';
import { containerSpecHash } from '../../src/infrastructure/container-runtime.js';

const completed = '2026-11-14T00:00:00Z';
beforeEach(() => {
  const time = vi.spyOn(Date, 'now').mockReturnValue(Date.parse(completed));
  return () => { time.mockRestore(); };
});

function fixture() {
  const desired: ResolvedContainer = {
    name: 'sample-dev-postgres', image: 'postgres:17-alpine', environment: { POSTGRES_PASSWORD: 'private-password' },
    ports: [{ host: 5544, container: 5432, bindHost: '127.0.0.1' }],
    volumes: [{ source: 'sample-dev-postgres-data', target: '/var/lib/postgresql/data' }],
    command: ['postgres', '-c', 'max_connections=40'], shmSize: '256m', restart: 'unless-stopped',
    healthCheck: { test: ['CMD-SHELL', 'psql -tAc "SELECT 1"'], interval: '3s', timeout: '5s', retries: 30, startPeriod: '30s' },
    network: 'sample-dev_default', critical: true,
    labels: { 'omnitron.managed': 'true', 'omnitron.project': 'sample', 'omnitron.stack': 'dev', 'omnitron.service': 'postgres' },
  };
  const image = { Id: 'sha256:' + 'b'.repeat(64), Config: { Env: ['PATH=/bin'], Cmd: ['postgres'], Entrypoint: ['docker-entrypoint.sh'] } };
  const native = {
    Id: 'a'.repeat(64), Name: '/' + desired.name, Image: image.Id,
    State: { Running: true, Status: 'running', StartedAt: '2026-11-10T00:00:00Z',
      Health: { Status: 'healthy', Log: [{ End: new Date(Date.now()).toISOString(), ExitCode: 0 }] } },
    Config: { Image: desired.image, Env: ['PATH=/bin', 'POSTGRES_PASSWORD=private-password'], Cmd: desired.command,
      Entrypoint: image.Config.Entrypoint, Labels: { ...desired.labels, 'omnitron.spec-hash': 'old-version-hash' },
      Healthcheck: { Test: desired.healthCheck!.test, Interval: 3e9, Timeout: 5e9, Retries: 30, StartPeriod: 30e9 } },
    HostConfig: { PortBindings: { '5432/tcp': [{ HostIp: '127.0.0.1', HostPort: '5544' }] },
      RestartPolicy: { Name: 'unless-stopped', MaximumRetryCount: 0 }, NetworkMode: desired.network,
      ExtraHosts: [], ShmSize: 268435456, Memory: 0, MemorySwap: 0, MemoryReservation: 0, NanoCpus: 0, CpuQuota: 0, CpuPeriod: 0 },
    NetworkSettings: { Ports: { '5432/tcp': [{ HostIp: '127.0.0.1', HostPort: '5544' }] },
      Networks: { [desired.network!]: { NetworkID: 'c'.repeat(64), IPAddress: '172.20.0.2' } } },
    Mounts: [{ Type: 'volume', Name: 'sample-dev-postgres-data', Source: '/volumes/sample-dev-postgres-data', Destination: '/var/lib/postgresql/data', RW: true }],
  };
  const probes = { inspect: vi.fn(async () => [native]), image: vi.fn(async () => image),
    inventory: vi.fn<import('../../src/infrastructure/existing-containers.js').ExistingContainerProbes['inventory']>(
      async () => ({ containers: [{ name: desired.name, id: native.Id }] })) };
  return { desired, native, image, probes };
}

describe('retained container after an Engine outage', () => {
  afterEach(() => { vi.restoreAllMocks(); });
  async function lostMember() {
    vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-11-11T00:03:00Z'));
    const { desired, image, native } = fixture();
    const peer = structuredClone(native);
    const sibling = structuredClone(desired);
    sibling.name += '-peer';
    sibling.ports[0]!.host += 1;
    peer.HostConfig.PortBindings['5432/tcp'][0]!.HostPort = '5545';
    peer.NetworkSettings.Ports['5432/tcp'][0]!.HostPort = '5545';
    peer.Name = '/' + sibling.name;
    peer.Id = 'b'.repeat(64);
    const scope = { project: 'sample', stack: 'dev' };
    const members = [native, peer];
    const declarations = [desired, sibling];
    const identities = members.map(c => ({ name: c.Name.slice(1), id: c.Id }));
    const probes = { inspect: vi.fn(async () => members), image: vi.fn(async () => image),
      inventory: vi.fn(async () => ({ containers: identities })) };
    const approved = await reviewExistingContainers(declarations, probes, scope);
    expect(approved.digest).toBeTruthy();
    const prior = new Map(members.map(c => [c.Id, c.State.StartedAt]));
    const exit = Object.assign(native.State, { Status: 'exited', Running: false, ExitCode: 255,
      Error: '', OOMKilled: false, FinishedAt: '2026-11-11T00:00:00Z' });
    Object.assign(native.NetworkSettings, { Ports: {} });
    native.NetworkSettings.Networks[desired.network!]!.NetworkID = '';
    peer.State.StartedAt = '2026-11-11T00:00:19Z';
    peer.State.Health.Status = 'starting';
    const guard = vi.fn(), start = vi.fn(async (_id: string) => {});
    const recover = () => recoverPreservedExit(scope, declarations, approved, prior, guard, probes, start);
    return { desired, native, peer, exit, prior, probes, guard, start, recover };
  }

  it('starts the original full ID under the owner fence while siblings are warming, without accepting an exited review', async () => {
    const { desired, native, probes, recover, start, guard } = await lostMember();
    expect(existingContainerMismatch(desired, native, await probes.image())).toBe('container is not running');
    await expect(recover()).resolves.toBe(native.Id);
    expect(guard).toHaveBeenCalledOnce();
    expect(guard).toHaveBeenCalledBefore(start);
    expect(start).toHaveBeenCalledExactlyOnceWith(native.Id);
  });

  it.each([0, 1, 137, 143])('does not undo a stop with exit code %d', async code => {
    const { exit, recover, start } = await lostMember();
    exit.ExitCode = code;
    expect(await recover()).toBeUndefined();
    expect(start).not.toHaveBeenCalled();
  });

  it.each(['network only', 'other epoch', 'reverse order', 'no earlier start', 'another ID', 'OOM', 'engine error', 'wrong policy',
    'new volume', 'wrong binding', 'lost network', 'changed peer', 'second inspection', 'lost ownership'] as const)(
    'refuses automatic start on %s', async problem => {
      const { desired, native, peer, prior, exit, probes, recover, guard, start } = await lostMember();
      switch (problem) {
        case 'network only':
          peer.State.StartedAt = prior.get(peer.Id)!;
          peer.NetworkSettings.Networks[desired.network!]!.IPAddress = '172.20.0.3';
          break;
        case 'other epoch': peer.State.StartedAt = '2026-11-11T00:02:30Z'; break;
        case 'reverse order':
          exit.FinishedAt = '2026-11-11T00:00:00.000000012Z';
          peer.State.StartedAt = '2026-11-11T00:00:00.000000011Z';
          break;
        case 'no earlier start': prior.delete(peer.Id); break;
        case 'another ID': native.Id = 'f'.repeat(64); break;
        case 'OOM': exit.OOMKilled = true; break;
        case 'engine error': exit.Error = 'unknown'; break;
        case 'wrong policy': native.HostConfig.RestartPolicy.Name = 'no'; break;
        case 'new volume': native.Mounts[0]!.Name = 'other'; break;
        case 'wrong binding': native.HostConfig.PortBindings['5432/tcp'][0]!.HostPort = '1234'; break;
        case 'lost network': native.NetworkSettings.Networks = {}; break;
        case 'changed peer': peer.HostConfig.Memory = 512; break;
        case 'lost ownership': probes.inventory.mockResolvedValue({ containers: [] }); break;
        case 'second inspection':
          probes.inspect.mockResolvedValueOnce(structuredClone([native, peer]));
          exit.ExitCode = 0;
          break;
        default: throw Error(`Unhandled recovery case: ${problem satisfies never}`);
      }
      expect(await recover()).toBeUndefined();
      expect(guard).not.toHaveBeenCalled();
      expect(start).not.toHaveBeenCalled();
    });

  it('does not dispatch after relinquishing ownership', async () => {
    const { recover, guard, start } = await lostMember();
    guard.mockImplementation(() => { throw Error('retired'); });
    await expect(recover()).rejects.toThrow('retired');
    expect(start).not.toHaveBeenCalled();
  });
});

it('verifies the enforced stop timeout separately from first health policy', () => {
  const { desired, native, image } = fixture();
  const slow = { ...desired, stopTimeoutSeconds: 240 };
  expect(containerSpecHash({ ...desired, startupTimeout: 45_000 })).toBe(containerSpecHash(desired));
  expect(containerSpecHash(slow)).not.toBe(containerSpecHash(desired));
  expect(existingContainerMismatch(slow, native, image)).toContain('stop timeout');
  Object.assign(native.Config, { StopTimeout: 240 });
  expect(existingContainerMismatch(slow, native, image)).toBeNull();
});

it.each(['starting', 'unhealthy'])('verifies a %s container identity separately from readiness and checks its full configuration', async health => {
  const { desired, native, probes } = fixture();
  native.State.Health.Status = health;
  const before = await inspectExistingInfrastructure([desired], probes);
  expect(before.verifiedContainers).toEqual([{ name: desired.name, id: native.Id }]);
  expect(before.review.digest).toBeNull();
  expect(before.state.ready).toBe(false);
  native.HostConfig.ShmSize += 1;
  const changed = await inspectExistingInfrastructure([desired], probes);
  expect(changed.verifiedContainers).toBeUndefined();
  expect(changed.review.digest).toBeNull();
});

describe('preservation from actual Docker resources', () => {
  it('drops an earlier success after a restart even within the same millisecond', async () => {
    const { desired, native, probes } = fixture();
    const completedAt = '2026-11-10T03:00:00.123456788+03:00';
    native.State.StartedAt = '2026-11-10T00:00:00.123456787Z';
    Object.assign(native.State.Health, { Log: [{ End: completedAt, ExitCode: 0 }] });
    const initial = await inspectExistingInfrastructure([desired], probes);
    const state = initial.state.services[desired.name]!;
    expect(stackServiceObservation(state)).toMatchObject({ startedAt: native.State.StartedAt, healthCheck: { completedAt, exitCode: 0 } });
    native.State.StartedAt = '2026-11-10T00:00:00.123456789Z';
    expect(Date.parse(native.State.StartedAt)).toBe(Date.parse(completedAt));
    const restarted = await inspectExistingInfrastructure([desired], probes);
    expect(restarted.state.services[desired.name]!.healthCheck).toBeUndefined();
    native.State.Health.Status = 'unhealthy';
    const refused = await inspectExistingInfrastructure([desired], probes);
    expect(refused.review.digest).toBeNull();
    expect(refused.state.services[desired.name]!.healthCheck).toBeUndefined();
    // A remote observation can carry the previous result even when this reader is current.
    expect(stackServiceObservation({ ...state, startedAt: native.State.StartedAt })).not.toHaveProperty('healthCheck');
    expect(stackServiceObservation({ ...state, status: 'exited' })).not.toHaveProperty('healthCheck');
  });

  it('reports the latest Docker completion separately from the aggregate verdict and review digest', async () => {
    const { desired, native, probes } = fixture();
    const baseline = await reviewExistingContainers([desired], probes);
    const completedAt = '2026-11-10T00:00:10.000000001Z';
    const log = [{ End: completedAt, ExitCode: -1, Output: 'private response' }];
    Object.assign(native.State.Health, { Log: log });
    const { review, state } = await inspectExistingInfrastructure([desired], probes);
    expect(review).toEqual(baseline);
    const observed = state.services[desired.name]!;
    expect(observed.health).toBe('healthy');
    expect(stackServiceObservation(observed).healthCheck).toEqual({ completedAt, exitCode: -1 });
    native.State.Health.Status = 'unhealthy';
    log.push({ End: 'invalid', ExitCode: 1, Output: 'private' });
    const invalid = await inspectExistingInfrastructure([desired], probes);
    expect(invalid.review.digest).toBeNull();
    expect(invalid.state.services[desired.name]!.healthCheck).toBeUndefined();
  });

  it('blocks preservation despite healthy aggregate until a fresh success for this generation', async () => {
    const { desired, native, probes } = fixture();
    const baseline = await reviewExistingContainers([desired], probes);
    expect(baseline.digest).toBeTruthy();
    const health = native.State.Health;
    for (const log of [
      [], [{ End: '2026-11-09T00:00:00Z', ExitCode: 0 }],
      [{ End: '2026-11-13T23:58:59Z', ExitCode: 0 }],
      [{ End: '2026-11-14T00:01:00Z', ExitCode: 0 }],
      [health.Log[0]!, { End: completed, ExitCode: -1, Output: 'private response' }],
    ]) {
      health.Log = log;
      probes.inspect.mockClear();
      const refused = await reviewExistingContainers([desired], probes);
      expect(probes.inspect).toHaveBeenCalledOnce();
      expect(refused.digest).toBeNull();
      expect(refused.checks[0]).toMatchObject({ state: 'blocked', message: expect.stringContaining('native probe') });
      expect(JSON.stringify(refused)).not.toContain('private');
    }
    expect((await inspectExistingInfrastructure([desired], probes)).review).toEqual(baseline);
    health.Log.push({ End: completed, ExitCode: 0 });
    expect(await reviewExistingContainers([desired], probes)).toEqual(baseline);
  });

  it('checks the later native observation only for legacy update admission', async () => {
    const { desired, native, probes } = fixture();
    const { state } = await inspectExistingInfrastructure([desired], probes);
    const prior = state.services[desired.name]!;
    native.State.Health.Log.push({ End: completed, ExitCode: -1 });
    await expect(planLegacyContainer(desired, native.Id, probes, prior)).rejects.toBeInstanceOf(LegacyProbePending);
    await expect(planLegacyContainer(desired, native.Id, probes, { ...prior, health: 'unhealthy' })).rejects.not.toBeInstanceOf(LegacyProbePending);
    native.Mounts[0]!.RW = false;
    await expect(planLegacyContainer(desired, native.Id, probes, prior)).rejects.not.toBeInstanceOf(LegacyProbePending);
    native.Mounts[0]!.RW = true;
    expect((await planLegacyContainer(desired, native.Id, probes)).args).toEqual([]);
    native.State.Health.Log.push({ End: completed, ExitCode: 0 });
    native.State.StartedAt = '2026-11-13T00:00:00Z';
    await expect(planLegacyContainer(desired, native.Id, probes, prior)).rejects.toThrow('generation');
  });

  it('uses one inspected generation for both the preservation receipt and monitoring state', async () => {
    const { desired, native, probes } = fixture();
    const first = await inspectExistingInfrastructure([desired], probes);
    expect(probes.inspect).toHaveBeenCalledOnce();
    expect(first.review.containers[0]?.id).toBe(native.Id);
    expect(first.state.services[desired.name]).toMatchObject({ containerId: native.Id, startedAt: native.State.StartedAt, status: 'running' });
    expect(first.state.ready).toBe(true);
    native.State.Status = 'exited';
    const second = await inspectExistingInfrastructure([desired], probes);
    expect(second.review.digest).toBeNull();
    expect(second.state.services[desired.name]).toMatchObject({ status: 'exited', health: 'none', error: 'container is not running' });
    expect(second.state.ready).toBe(false);
    expect(JSON.stringify(first.review)).not.toContain('private-password');
  });

  it('distinguishes a healthy new generation from the approved generation and a replaced container', async () => {
    const { desired, native, probes } = fixture();
    const approved = await reviewExistingContainers([desired], probes);
    native.State.StartedAt = '2026-11-11T00:00:00Z';
    const current = await inspectExistingInfrastructure([desired], probes);
    expect(current.state.services[desired.name]).toMatchObject({ status: 'running', health: 'healthy' });
    expect(current.review.digest).toBeTruthy();
    expect(preservationIssues(approved, current.review)).toEqual([expect.objectContaining({
      resource: desired.name, scope: { project: 'sample', stack: 'dev' }, message: expect.stringContaining('generation'), state: 'blocked',
    })]);
    expect(preservationIssues(current.review, current.review)).toEqual([]);
    native.Id = 'f'.repeat(64);
    expect(preservationIssues(approved, await reviewExistingContainers([desired], probes))[0]?.message).toContain('identity');
  });

  it('uses the same command and entrypoint semantics as docker run', () => {
    const { desired, native, image } = fixture();
    desired.command = [];
    native.Config.Cmd = image.Config.Cmd;
    expect(existingContainerMismatch(desired, native, image)).toBeNull();
    desired.entrypoint = ['/runner'];
    native.Config.Entrypoint = ['/runner'];
    expect(existingContainerMismatch(desired, native, image)).toBe('command or entrypoint differs');
    Object.assign(native.Config, { Cmd: null });
    expect(existingContainerMismatch(desired, native, image)).toBeNull();
    desired.entrypoint = ['/runner', '--verbose'];
    desired.command = ['serve'];
    native.Config.Cmd = ['--verbose', 'serve'];
    expect(existingContainerMismatch(desired, native, image)).toBeNull();
  });

  it('applies the same loopback default during review as during container creation', () => {
    const { desired, native, image } = fixture();
    delete desired.ports[0]!.bindHost;
    expect(existingContainerMismatch(desired, native, image)).toBeNull();
    native.HostConfig.PortBindings['5432/tcp'][0]!.HostIp = '0.0.0.0';
    native.NetworkSettings.Ports['5432/tcp'][0]!.HostIp = '0.0.0.0';
    expect(existingContainerMismatch(desired, native, image)).toBe('published ports differ');
  });

  function imageVolume() {
    const f = fixture();
    Object.assign(f.image.Config, { Volumes: { '/wal': {}, '/var/lib/postgresql/data': {} } });
    Object.assign(f.native.HostConfig, { Binds: ['sample-dev-postgres-data:/var/lib/postgresql/data'] });
    const volume = { Destination: '/wal', Type: 'volume', Driver: 'local', Name: '7'.repeat(64), RW: true, Mode: '', Source: '/volumes/wal' };
    f.native.Mounts.push(volume);
    return { ...f, volume };
  }

  it('binds every mount but ignores Docker inspect enumeration order without mutating the evidence', async () => {
    const f = imageVolume();
    const initial = await reviewExistingContainers([f.desired], f.probes);
    expect(initial.digest).toMatch(/^[a-f0-9]{64}$/);
    const fingerprint = nativeFingerprint(f.native);
    f.native.Mounts.reverse();
    const snapshot = structuredClone(f.native);
    expect(nativeFingerprint(f.native)).toBe(fingerprint);
    expect((await reviewExistingContainers([f.desired], f.probes)).digest).toBe(initial.digest);
    expect(f.native).toEqual(snapshot);
    for (const change of [{ Source: '/other' }, { RW: false }, { Destination: '/other' }, { Propagation: 'shared' }]) {
      const altered = structuredClone(snapshot);
      Object.assign(altered.Mounts[0]!, change);
      expect(nativeFingerprint(altered)).not.toBe(fingerprint);
    }
    f.native.Mounts.push({ ...f.volume });
    expect(nativeFingerprint(f.native)).not.toBe(fingerprint);
    expect(existingContainerMismatch(f.desired, f.native, f.image)).not.toBeNull();
  });

  describe('hot handoff from monitors using Docker mount order', () => {
    afterEach(() => { vi.restoreAllMocks(); });

    async function handoff() {
      const primary = imageVolume(), replica = imageVolume();
      replica.desired.name = 'sample-dev-replica';
      replica.native.Name = '/' + replica.desired.name;
      replica.native.Id = 'd'.repeat(64);
      const members = [primary, replica];
      for (const member of members) member.native.Mounts.reverse();
      const containers = members.map(member => member.desired);
      const inspect = vi.spyOn(existingContainerProbes, 'inspect').mockImplementation(async () =>
        members.map(member => member.native));
      vi.spyOn(existingContainerProbes, 'image').mockResolvedValue(primary.image);
      vi.spyOn(existingContainerProbes, 'inventory').mockImplementation(async () => ({
        containers: members.map(member => ({ name: member.desired.name, id: member.native.Id })),
      }));
      const canonical = await reviewExistingContainers(containers);
      expect(canonical.digest).toBeTruthy();
      // Reproduce the old producer independently of the candidate's verifier.
      const approved = structuredClone(canonical);
      for (const [index, { native }] of members.entries()) {
        const { Labels: labels, ...config } = native.Config;
        const { ['omnitron.spec-hash']: _hash, ...ownership } = labels;
        approved.containers[index]!.fingerprint = stackDefinitionFingerprint([native.Id, native.Image, native.State.StartedAt,
          { ...config, Labels: ownership }, native.HostConfig, native.Mounts, native.NetworkSettings]);
        expect(approved.containers[index]!.fingerprint).not.toBe(canonical.containers[index]!.fingerprint);
      }
      approved.digest = preservationDigest(containers, approved);
      const logger = { warn: vi.fn() } as unknown as ConstructorParameters<typeof InfrastructureService>[0];
      const incumbent = new InfrastructureService(logger, { config: {}, normalizedServices: {}, containers });
      const snapshot = incumbent.captureRecoveryState();
      incumbent.dispose();
      snapshot.preservation = structuredClone(approved);
      inspect.mockClear();
      return { snapshot, approved, canonical, inspect, primary, replica, logger };
    }

    it('retains only the last completed probe in a refused health sweep and stack status', async () => {
      const { snapshot, primary, logger } = await handoff();
      const service = await InfrastructureService.adoptHandoff(logger, snapshot);
      try {
        service.resumeAfterHandoff();
        const completedAt = '2026-11-10T00:00:40.000001Z';
        Object.assign(primary.native.State.Health, { Status: 'unhealthy', Log: [
          { End: '2026-11-10T00:00:01Z', ExitCode: 0 },
          { End: completedAt, ExitCode: -1, Output: 'private probe response' },
        ] });
        await service['healthSweep']();
        const status = service.getState();
        expect(status.ready).toBe(false);
        const failed = status.services[primary.desired.name]!;
        expect(failed.healthCheck).toEqual({ completedAt, exitCode: -1, retries: 30 });
        expect(stackServiceObservation(failed)).toMatchObject({
          status: 'error', nativeStatus: 'running', health: 'unhealthy', startedAt: primary.native.State.StartedAt,
          healthCheck: { completedAt, exitCode: -1 },
        });
        expect(JSON.stringify(status)).not.toContain('private probe response');
        await service['healthSweep']();
        expect(service.getState().services[primary.desired.name]!.healthCheck).toEqual(failed.healthCheck);
        await expect(service.verifyPreservation()).rejects.toThrow('Preserved native infrastructure changed');
      } finally { service.dispose(); }
    });

    it('verifies one complete old observation and keeps the original approval during monitoring', async () => {
      const { snapshot, approved, canonical, inspect, primary, logger } = await handoff();
      const service = await InfrastructureService.adoptHandoff(logger, snapshot);
      try {
        expect(inspect).toHaveBeenCalledOnce();
        expect(snapshot.preservation).toEqual(approved);
        service.resumeAfterHandoff();
        primary.native.Mounts.reverse();
        expect(await service.verifyPreservation()).toEqual(canonical);
        await service['healthSweep']();
        expect(service.getState()).toMatchObject({ ready: true, preservationIssues: [] });
        expect(service.captureRecoveryState().preservation).toEqual(approved);
        primary.volume.Source = '/replaced';
        await expect(service.verifyPreservation()).rejects.toThrow('Preserved native infrastructure changed');
        await service['healthSweep']();
        expect(service.getState().ready).toBe(false);
      } finally { service.dispose(); }
    });

    it('returns the original receipt and rechecks the entire native observation on a return handoff', async () => {
      const { snapshot, approved, canonical, primary, logger, inspect } = await handoff();
      const original = structuredClone(approved);
      const target = await InfrastructureService.adoptHandoff(logger, snapshot);
      expect(() => target.captureRecoveryState()).toThrow('Infrastructure ownership is changing');
      target.resumeAfterHandoff();
      const returning = target.captureRecoveryState();
      target.dispose();
      expect(returning.preservation).toEqual(original);
      const restored = await InfrastructureService.adoptHandoff(logger, structuredClone(returning));
      try {
        expect(inspect).toHaveBeenCalledTimes(2);
        restored.resumeAfterHandoff();
        expect(await restored.verifyPreservation()).toEqual(canonical);
        expect(restored.captureRecoveryState().preservation).toEqual(original);
        primary.volume.RW = false;
        await expect(InfrastructureService.validateHandoff(returning)).rejects.toThrow('changed during handoff');
      } finally { restored.dispose(); }
    });

    it('rejects a mixed approval even with a matching aggregate hash', async () => {
      const { snapshot, canonical, inspect } = await handoff();
      const mixed = snapshot.preservation!;
      mixed.containers[1] = canonical.containers[1]!;
      mixed.digest = preservationDigest(snapshot.containers, mixed);
      await expect(InfrastructureService.validateHandoff(snapshot)).rejects.toThrow('changed during handoff');
      expect(inspect).toHaveBeenCalledOnce();
    });

    it('never infers an old order and still accepts a canonical approval after reordering', async () => {
      const { snapshot, canonical, primary } = await handoff();
      primary.native.Mounts.reverse();
      await expect(InfrastructureService.validateHandoff(snapshot)).rejects.toThrow('changed during handoff');
      snapshot.preservation = canonical;
      await expect(InfrastructureService.validateHandoff(snapshot)).resolves.toMatchObject({ state: { ready: true } });
    });

    it.each([
      ['source', (f: ReturnType<typeof imageVolume>) => { f.volume.Source = '/other'; }],
      ['permissions', (f: ReturnType<typeof imageVolume>) => { f.volume.RW = false; }],
      ['propagation', (f: ReturnType<typeof imageVolume>) => { Object.assign(f.volume, { Propagation: 'shared' }); }],
      ['duplicate destination', (f: ReturnType<typeof imageVolume>) => { f.native.Mounts.push({ ...f.volume }); }],
      ['generation', (f: ReturnType<typeof imageVolume>) => { f.native.State.StartedAt = '2026-11-11T00:00:00Z'; }],
      ['container ID', (f: ReturnType<typeof imageVolume>) => { f.native.Id = 'f'.repeat(64); }],
      ['health', (f: ReturnType<typeof imageVolume>) => { f.native.State.Health.Status = 'unhealthy'; }],
    ])('refuses changed %s on another member', async (_name, change) => {
      const { snapshot, replica, inspect } = await handoff();
      change(replica);
      await expect(InfrastructureService.validateHandoff(snapshot)).rejects.toThrow('changed during handoff');
      expect(inspect).toHaveBeenCalledOnce();
    });
  });

  describe('gateway creation evidence after a retained configuration change', () => {
    afterEach(() => { vi.restoreAllMocks(); });

    async function retainedGateway() {
      const gateway = fixture(), database = fixture(), created = '1'.repeat(16);
      gateway.desired.name = 'sample-dev-gateway';
      gateway.desired.labels['omnitron.service'] = 'gateway';
      gateway.desired.configDigest = created;
      gateway.desired.volumes = [{ source: '/checkout/infra/nginx/lua', target: '/etc/nginx/lua', readonly: true }];
      gateway.native.Name = '/' + gateway.desired.name;
      gateway.native.Id = 'd'.repeat(64);
      gateway.native.Mounts = [{ Type: 'bind', Name: '', Source: '/checkout/infra/nginx/lua', Destination: '/etc/nginx/lua', RW: false }];
      gateway.native.Config.Labels = { ...gateway.desired.labels, 'omnitron.spec-hash': containerSpecHash(gateway.desired) };
      const members = [gateway, database], desired = members.map(member => member.desired);
      vi.spyOn(existingContainerProbes, 'inventory').mockImplementation(async () => ({
        containers: members.map(member => ({ name: member.desired.name, id: member.native.Id })),
      }));
      const inspect = vi.spyOn(existingContainerProbes, 'inspect').mockImplementation(async () => members.map(member => member.native));
      vi.spyOn(existingContainerProbes, 'image').mockResolvedValue(gateway.image);
      const selection = await import('../../src/infrastructure/gateway-lua-selection.js');
      const attest = vi.spyOn(selection, 'attestGatewayModule').mockResolvedValue(false);
      const original = await reviewExistingContainers(desired);
      expect(original.digest).toBeTruthy();
      gateway.desired.configDigest = '2'.repeat(16);
      expect((await reviewExistingContainers(desired)).digest).toBeNull();
      // A prior reload changed the retained declaration, never Docker's label.
      attest.mockResolvedValue(true);
      const baseline = await reviewExistingContainers(desired);
      expect(baseline.digest).toBeTruthy();
      expect(baseline.digest).not.toBe(original.digest);
      expect(baseline.containers).toEqual(original.containers);
      attest.mockClear();
      inspect.mockClear();
      const verify = (digest = created) => verifyGatewayCreation(desired, baseline, digest);
      return { gateway, database, verify, attest, inspect, desired, baseline };
    }

    it('proves the immutable creation label without granting a new preservation receipt', async () => {
      const { verify, attest, inspect, desired, baseline } = await retainedGateway();
      const retained = structuredClone({ desired, baseline });
      const observation = await verify();
      expect(observation.containers).toEqual(baseline.containers);
      expect(observation).not.toHaveProperty('digest');
      expect(inspect).toHaveBeenCalledExactlyOnceWith(desired.map(container => container.name));
      expect(attest).not.toHaveBeenCalled();
      expect({ desired, baseline }).toEqual(retained);
    });

    it('never substitutes a retained digest or a module receipt for the original creation label', async () => {
      const { verify, gateway, attest } = await retainedGateway();
      await expect(verify(gateway.desired.configDigest!)).rejects.toThrow(/creation label/);
      gateway.native.Config.Labels['omnitron.spec-hash'] = containerSpecHash(gateway.desired);
      await expect(verify()).rejects.toThrow(/creation label/);
      expect(attest).not.toHaveBeenCalled();
    });

    it('requires the same approved declaration before inspecting any member', async () => {
      const { verify, database, inspect } = await retainedGateway();
      database.desired.network = 'another_default';
      await expect(verify()).rejects.toThrow(/retained gateway declaration/);
      expect(inspect).not.toHaveBeenCalled();
    });

    for (const member of ['gateway', 'database'] as const) {
      type Native = ReturnType<typeof fixture>['native'];
      it.each([
        ['replacement', (native: Native) => { native.Id = 'e'.repeat(64); }],
        ['restart', (native: Native) => { native.State.StartedAt = '2026-11-11T00:00:00Z'; }],
        ['health failure', (native: Native) => { native.State.Health.Status = 'unhealthy'; }],
      ])('rejects ' + member + ' %s despite the correct creation label', async (_name, change) => {
        const retained = await retainedGateway();
        change(retained[member].native);
        await expect(retained.verify()).rejects.toThrow(/native inventory or health/);
      });
    }
  });

  it('preserves the exact anonymous image volume across a stack restart review', async () => {
    const f = imageVolume();
    const first = await reviewExistingContainers([f.desired], f.probes);
    expect(first.digest).toMatch(/^[a-f0-9]{64}$/);
    f.volume.Name = '8'.repeat(64);
    const second = await reviewExistingContainers([f.desired], f.probes);
    expect(second.digest).toMatch(/^[a-f0-9]{64}$/);
    expect(second.digest).not.toBe(first.digest);
    f.native.HostConfig.Memory = 512 * 1024 * 1024;
    expect(existingContainerMismatch(f.desired, f.native, f.image)).toBe('resource limits differ');
  });

  it('repairs only missing memory limits on the same container and the same image volumes', async () => {
    const { desired, native, probes, volume } = imageVolume();
    desired.resources = { memory: '64m', memoryReservation: '32m' };
    const changed = { Memory: 67108864, MemoryReservation: 33554432, MemorySwap: 134217728 };
    const update = vi.fn(async () => { Object.assign(native.HostConfig, changed); });
    await reconcileLegacyContainer(desired, native.Id, probes, update);
    expect(update).toHaveBeenCalledWith(['--memory', '67108864', '--memory-swap', '134217728', '--memory-reservation', '33554432', native.Id]);
    await reconcileLegacyContainer(desired, native.Id, probes, update);
    expect(update).toHaveBeenCalledTimes(1);
    expect(volume.Name).toBe('7'.repeat(64));
    native.HostConfig.Memory = 0; native.HostConfig.MemorySwap = 0;
    native.Config.Healthcheck.Test = ['CMD-SHELL', 'false'];
    await expect(reconcileLegacyContainer(desired, native.Id, probes, update)).rejects.toThrow('separately reviewed');
    expect(update).toHaveBeenCalledTimes(1);
  });

  it('reports an unverified update when the exact native mount changes during it', async () => {
    const { desired, native, probes, volume } = imageVolume();
    desired.resources = { memory: '64m' };
    const update = vi.fn(async () => {
      native.HostConfig.Memory = 67108864; native.HostConfig.MemorySwap = 134217728; volume.Name = '8'.repeat(64);
    });
    await expect(reconcileLegacyContainer(desired, native.Id, probes, update)).rejects.toThrow('Cannot confirm');
    expect(update).toHaveBeenCalledOnce();
  });

  it.each([
    ['an explicit bind at an image destination', (f: ReturnType<typeof imageVolume>) => Object.assign(f.native.HostConfig, { Binds: ['sample-dev-postgres-data:/var/lib/postgresql/data', f.volume.Name + ':/wal'] })],
    ['an explicit mount', (f: ReturnType<typeof imageVolume>) => Object.assign(f.native.HostConfig, { Mounts: [{ Target: '/wal', Source: f.volume.Name }] })],
    ['a volume inherited from another container', (f: ReturnType<typeof imageVolume>) => Object.assign(f.native.HostConfig, { VolumesFrom: ['another'] })],
    ['a named replacement', (f: ReturnType<typeof imageVolume>) => { f.volume.Name = 'database'; }],
    ['another driver', (f: ReturnType<typeof imageVolume>) => { f.volume.Driver = 'other'; }],
    ['a read-only volume', (f: ReturnType<typeof imageVolume>) => { f.volume.RW = false; }],
    ['a missing image volume', (f: ReturnType<typeof imageVolume>) => f.native.Mounts.pop()],
    ['an undeclared destination', (f: ReturnType<typeof imageVolume>) => { f.volume.Destination = '/elsewhere'; }],
    ['duplicate destinations', (f: ReturnType<typeof imageVolume>) => f.native.Mounts.push(f.volume)],
  ])('rejects %s while preserving image volumes', (_name, change) => {
    const f = imageVolume();
    change(f);
    expect(existingContainerMismatch(f.desired, f.native, f.image)).toBe('volume identity or mount permissions differ');
  });

  it('accepts unchanged native settings despite a historical spec-hash algorithm', async () => {
    const f = fixture();
    expect(existingContainerMismatch(f.desired, f.native, f.image)).toBeNull();
    const before = await reviewExistingContainers([f.desired], f.probes);
    expect(before.digest).toMatch(/^[a-f0-9]{64}$/);
    f.native.Config.Labels['omnitron.spec-hash'] = 'new-version-hash';
    expect((await reviewExistingContainers([f.desired], f.probes)).digest).toBe(before.digest);
    expect(JSON.stringify(before)).not.toContain('private-password');
  });

  it.each([
    ['health check', (f: ReturnType<typeof fixture>) => { f.native.Config.Healthcheck.Test = ['CMD-SHELL', 'true']; }],
    ['native volume', (f: ReturnType<typeof fixture>) => { f.native.Mounts[0]!.Name = 'empty-replacement'; }],
    ['volume permission', (f: ReturnType<typeof fixture>) => { f.native.Mounts[0]!.RW = false; }],
    ['published bind', (f: ReturnType<typeof fixture>) => { f.native.HostConfig.PortBindings['5432/tcp'][0]!.HostIp = '0.0.0.0'; }],
    ['network', (f: ReturnType<typeof fixture>) => { f.native.NetworkSettings.Networks = {}; }],
    ['shared memory', (f: ReturnType<typeof fixture>) => { f.native.HostConfig.ShmSize = 64 * 1024 ** 2; }],
    ['undeclared memory cap', (f: ReturnType<typeof fixture>) => { f.native.HostConfig.Memory = 128 * 1024 ** 2; }],
    ['image tag now resolving to different bytes', (f: ReturnType<typeof fixture>) => { f.image.Id = 'sha256:' + 'e'.repeat(64); }],
    ['environment', (f: ReturnType<typeof fixture>) => { f.native.Config.Env.push('UNDECLARED=private-secret'); }],
    ['ownership', (f: ReturnType<typeof fixture>) => { Object.assign(f.native.Config.Labels, { 'omnitron.project': 'foreign' }); }],
    ['native health', (f: ReturnType<typeof fixture>) => { f.native.State.Health.Status = 'unhealthy'; }],
  ])('refuses %s drift even with the original label', async (_name, change) => {
    const f = fixture(); change(f);
    const report = await reviewExistingContainers([f.desired], f.probes);
    expect(report.digest).toBeNull();
    expect(report.checks).toContainEqual(expect.objectContaining({ state: 'blocked' }));
    expect(JSON.stringify(report)).not.toContain('private-');
  });

  it('detects preset drift before any stop or startup operation', async () => {
    const f = fixture();
    f.desired.healthCheck = { ...f.desired.healthCheck!, test: ['CMD-SHELL', 'new probe'] };
    expect((await reviewExistingContainers([f.desired], f.probes)).digest).toBeNull();
  });

  it('binds a review to the full native identity and restart generation', async () => {
    const f = fixture();
    const before = (await reviewExistingContainers([f.desired], f.probes)).digest;
    f.native.Id = 'd'.repeat(64);
    const replaced = (await reviewExistingContainers([f.desired], f.probes)).digest;
    expect(replaced).not.toBeNull(); expect(replaced).not.toBe(before);
    f.native.State.StartedAt = '2026-11-11T00:00:00Z';
    expect((await reviewExistingContainers([f.desired], f.probes)).digest).not.toBe(replaced);
  });

  it('fails closed on incomplete inspection without exposing native errors', async () => {
    const f = fixture(); f.probes.inspect.mockRejectedValue(Error('password=private-value'));
    const report = await reviewExistingContainers([f.desired], f.probes);
    expect(report.digest).toBeNull();
    expect(report.checks).toMatchObject([{ state: 'unknown', resource: 'Infrastructure', message: expect.stringContaining('container inspection') }]);
    expect(JSON.stringify(report)).not.toContain('private-value');
  });

  it.each(['image inspection', 'configuration verification'])('reports only the interrupted member and stage during %s', async stage => {
    const members = ['a', 'b', 'c'].map(letter => {
      const { desired, native } = fixture();
      desired.name += '-' + letter;
      native.Name = '/' + desired.name;
      native.Id = letter.repeat(64);
      return { desired, native };
    });
    const { probes, image } = fixture();
    const declarations = members.map(m => m.desired).reverse();
    probes.inventory.mockResolvedValue({ containers: members.map(m => ({ name: m.desired.name, id: m.native.Id })) });
    probes.inspect.mockResolvedValue(members.map(m => m.native));
    const approved = await reviewExistingContainers(declarations, probes);
    expect(approved.digest).toBeTruthy();
    probes.inventory.mockClear();
    probes.inspect.mockClear();
    probes.image.mockClear();
    if (stage === 'image inspection') {
      probes.image.mockResolvedValueOnce(image).mockRejectedValueOnce(Error('docker image inspect --config /private-path private-token'));
    } else {
      members[1]!.native.Config.Env.push('PATH=private-value');
    }

    const { review, state, verifiedContainers } = await inspectExistingInfrastructure(declarations, probes);
    expect(probes.inventory).toHaveBeenCalledOnce();
    expect(probes.inspect).toHaveBeenCalledOnce();
    expect(probes.image).toHaveBeenCalledTimes(2);
    expect(review.digest).toBeNull();
    expect(state.ready).toBe(false);
    expect(verifiedContainers).toBeUndefined();
    const issues = preservationIssues(approved, review);
    const message = `Could not complete ${stage}.`;
    expect(issues).toEqual([{ code: 'infrastructure.preservation-unknown', state: 'unknown', resource: members[1]!.desired.name,
      message, scope: { project: 'sample', stack: 'dev' } }]);
    const services = members.map(m => stackServiceObservation(state.services[m.desired.name]!));
    expect(services).toMatchObject([
      { status: 'running' },
      { status: 'error', nativeStatus: 'unknown', error: message },
      { status: 'error', nativeStatus: 'unknown', error: 'Native infrastructure has not been verified' },
    ]);
    expect(JSON.stringify({ review, services, issues })).not.toMatch(/private-|docker image inspect|max_connections|Duplicate native environment|\/volumes\//);
  });

  it('refuses removed declarations and additional native resources before recovery', async () => {
    const f = fixture();
    expect((await reviewExistingContainers([], f.probes, { project: 'sample', stack: 'dev' })).digest).toBeNull();
    f.probes.inventory.mockResolvedValue({ containers: [{ name: f.desired.name, id: f.native.Id }, { name: 'sample-dev-old-db', id: 'f'.repeat(64) }] });
    const report = await reviewExistingContainers([f.desired], f.probes);
    expect(report.digest).toBeNull();
    expect(report.checks[0]?.code).toBe('infrastructure.preservation-footprint');
    expect(f.probes.inspect).not.toHaveBeenCalled();
  });

  it('binds the retained host listener to the review and reports changes without admitting other old containers', async () => {
    const f = fixture(), containers = [{ name: f.desired.name, id: f.native.Id }];
    const retained = { name: 'sample-dev-origin', id: 'c'.repeat(64), generation: '1-0123456789abcdef', fingerprint: '1'.repeat(64) };
    const initial = await reviewExistingContainers([f.desired], f.probes);
    f.probes.inventory.mockResolvedValue({ containers, retained });
    const observed = await reviewExistingContainers([f.desired], f.probes);
    expect(observed.digest).toMatch(/^[a-f0-9]{64}$/);
    expect(observed.digest).not.toBe(initial.digest);
    expect(observed.containers).toEqual(initial.containers);
    expect(observed.retainedIngress).toEqual(retained);
    expect(preservationIssues(observed, initial)).toContainEqual(expect.objectContaining({ code: 'infrastructure.retained-ingress-drift' }));
    f.probes.inventory.mockResolvedValue({ containers: [...containers, { name: 'sample-dev-extra', id: 'e'.repeat(64) }], retained });
    const unexpected = await reviewExistingContainers([f.desired], f.probes);
    expect(unexpected.digest).toBeNull();
    expect(unexpected.checks).toContainEqual(expect.objectContaining({ state: 'blocked', message: expect.stringContaining('sample-dev-extra') }));
  });

  it('refuses replacement between ownership inventory and native inspection', async () => {
    const f = fixture(); f.probes.inventory.mockResolvedValue({ containers: [{ name: f.desired.name, id: 'e'.repeat(64) }] });
    const { state, review } = await inspectExistingInfrastructure([f.desired], f.probes);
    expect(review.digest).toBeNull();
    expect(state.services[f.desired.name]?.status).toBe('unknown');
    expect(state.services[f.desired.name]).not.toHaveProperty('containerId');
  });

  it('requires readable mounted configuration for the gateway template even with a matching creation label', async () => {
    const f = fixture();
    f.desired.labels['omnitron.service'] = 'gateway';
    Object.assign(f.native.Config.Labels, f.desired.labels);
    expect(existingContainerMismatch(f.desired, f.native, f.image)).toBeNull();
    for (const target of ['/docker-entrypoint.sh', '/etc/nginx/templates/nginx.conf']) {
      const source = '/config' + target;
      f.desired.volumes.push({ source, target, readonly: true });
      f.native.Mounts.push({ Type: 'bind', Name: '', Source: source, Destination: target, RW: false });
    }
    f.native.Config.Labels['omnitron.spec-hash'] = containerSpecHash(f.desired);
    const { review } = await inspectExistingInfrastructure([f.desired], f.probes);
    expect(review.digest).toBeNull();
    expect(review.checks).toContainEqual(expect.objectContaining({ state: 'unknown', message: expect.stringContaining('without a content digest') }));
    f.desired.configDigest = 'verified-files';
    f.native.Config.Labels['omnitron.spec-hash'] = containerSpecHash(f.desired);
    expect(existingContainerMismatch(f.desired, f.native, f.image)).toBeNull();
  });

  it('requires evidence for configuration bytes consumed by an existing container', async () => {
    const f = fixture(); f.desired.configDigest = 'mounted-configuration';
    const { review: unknown, state } = await inspectExistingInfrastructure([f.desired], f.probes);
    expect(unknown.digest).toBeNull(); expect(unknown.checks[0]?.state).toBe('unknown');
    expect(state.services[f.desired.name]).toMatchObject({ status: 'running', health: 'healthy', error: expect.stringContaining('mounted configuration') });
    expect(state.services[f.desired.name]).not.toHaveProperty('mounts');
    f.native.Config.Labels['omnitron.spec-hash'] = containerSpecHash(f.desired);
    expect((await reviewExistingContainers([f.desired], f.probes)).digest).toMatch(/^[a-f0-9]{64}$/);
    f.desired.configDigest = 'changed-configuration';
    expect((await reviewExistingContainers([f.desired], f.probes)).digest).toBeNull();
  });
});
