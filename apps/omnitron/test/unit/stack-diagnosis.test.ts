import { beforeEach, describe, expect, it, vi } from 'vitest';
import { diagnoseContainers, localDiagnosisProbes } from '../../src/project/stack-diagnosis.js';
import { diagnosisStatus } from '../../src/shared/dto/stack-diagnosis.js';
import { containerSpecHash, SPEC_HASH_LABEL } from '../../src/infrastructure/container-runtime.js';
import { mergeInferredInfrastructure } from '../../src/infrastructure/merge-config.js';
import type { ResolvedContainer } from '../../src/infrastructure/types.js';
import type { DockerInventory } from '../../src/infrastructure/container-runtime.js';

const docker = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', async original => {
  const { promisify } = await import('node:util');
  return { ...await original<object>(), execFile: Object.assign(vi.fn(), { [promisify.custom]: docker }) };
});
beforeEach(() => { docker.mockReset(); });
const pinned = 'sha256:' + 'b'.repeat(64);
const container = (): ResolvedContainer => ({ name: 'sample-dev-postgres', image: 'postgres:17', ports: [{ host: 5540, container: 5432, bindHost: '127.0.0.1' }], environment: { PASSWORD: 'must-never-leak' }, volumes: [{ source: 'sample-data', target: '/data' }], labels: { 'omnitron.managed': 'true', 'omnitron.project': 'sample', 'omnitron.stack': 'dev', 'omnitron.service': 'postgres' }, restart: 'unless-stopped' });
const inventory = (): DockerInventory => ({ containers: [], images: [], volumes: [] });
const probes = (value = inventory()) => ({ ...localDiagnosisProbes, inventory: vi.fn(async () => value), port: vi.fn(async () => true as boolean | null), mount: vi.fn(async () => 'present' as 'present' | 'missing' | 'unknown') });
describe('stack prerequisite evidence', () => {
  it('explains a first start without classifying provisionable absence as failure', async () => {
    const report = await diagnoseContainers([container()], probes());
    expect(diagnosisStatus(report)).toBe('changes');
    expect(report.map(check => check.code)).toEqual(['docker.available', 'container.create', 'image.pull', 'volume.create']);
    expect(JSON.stringify(report)).not.toContain('must-never-leak');
  });
  it('never interprets Docker refusal as absent services', async () => {
    const probe = probes(); probe.inventory.mockRejectedValue(new Error('denied secret detail'));
    const report = await diagnoseContainers([container()], probe);
    expect(diagnosisStatus(report)).toBe('unknown'); expect(JSON.stringify(report)).not.toContain('secret detail'); expect(probe.port).not.toHaveBeenCalled();
  });
  it('blocks foreign ownership and conflicting ports', async () => {
    const spec = container(); const data = inventory();
    data.containers.push({ name: spec.name, running: true, labels: {}, ports: [{ host: 5540 }], observation: { name: spec.name, status: 'running', image: spec.image, labels: {} } });
    const report = await diagnoseContainers([spec], probes(data));
    expect(report.filter(check => check.state === 'blocked').map(check => check.code)).toEqual(['container.foreign', 'port.conflict']);
  });
  it.each(['postgres:17', pinned])('accepts an owned service using %s even when the local ID is absent from image ls', async image => {
    const spec = { ...container(), image }; const data = inventory(); data.images.push('postgres:17'); data.volumes.push('sample-data');
    docker.mockResolvedValue({ stdout: pinned + '\n' });
    data.containers.push({ name: spec.name, running: true, health: 'healthy', labels: { ...spec.labels, [SPEC_HASH_LABEL]: containerSpecHash(spec) }, ports: [{ host: 5540 }],
      observation: { name: spec.name, containerId: 'a'.repeat(64), image: spec.image, status: 'running', health: 'healthy', labels: spec.labels, specHash: containerSpecHash(spec) } });
    const probe = probes(data); const report = await diagnoseContainers([spec], probe);
    expect(diagnosisStatus(report)).toBe('ready'); expect(probe.port).not.toHaveBeenCalled();
    if (image === pinned) expect(docker).toHaveBeenCalledExactlyOnceWith('docker',
      ['image', 'inspect', '--format', '{{.Id}}', '--', pinned], { timeout: 15_000, maxBuffer: 4096 });
    else expect(docker).not.toHaveBeenCalled();
  });
  it('inspects an unlisted ID once per diagnosis and never treats a local ID as a registry reference', async () => {
    const spec = { ...container(), image: pinned, ports: [] };
    const data = inventory();
    docker.mockRejectedValue({ code: 1, stdout: '', stderr: 'Error response from daemon: No such image: ' + pinned + '\n' });
    const report = await diagnoseContainers([spec, { ...spec, name: 'other' }], probes(data));
    expect(report.filter(check => check.code.startsWith('image.'))).toEqual([spec.name, 'other'].map(resource =>
      expect.objectContaining({ resource, state: 'blocked', code: 'image.missing' })));
    expect(docker).toHaveBeenCalledTimes(1);
    expect(data.images).toEqual([]);
    docker.mockResolvedValue({ stdout: pinned });
    expect(diagnosisStatus(await diagnoseContainers([spec], probes(data)))).toBe('changes');
    expect(docker).toHaveBeenCalledTimes(2);
  });
  it('skips inspect for listed IDs, invalid IDs and registry digests', async () => {
    const data = inventory(); data.images.push(pinned);
    const check = async (image: string) => (await diagnoseContainers([{ ...container(), image }], probes(data)))
      .filter(item => item.code.startsWith('image.')).map(item => [item.code, item.state]);
    expect(await check(pinned)).toEqual([]);
    expect(await check('sha256:abc')).toEqual([['image.invalid', 'blocked']]);
    expect(await check('registry.invalid/pkg@' + pinned)).toEqual([['image.pull', 'change']]);
    expect(docker).not.toHaveBeenCalled();
  });
  it('does not mistake a tag in the sha256 repository for evidence of a local content ID', async () => {
    const other = 'sha256:' + 'f'.repeat(64);
    docker.mockImplementation(async (_command: string, args: string[]) => {
      if (args[0] === 'ps' || args[0] === 'volume') return { stdout: '' };
      if (args[0] === 'image' && args[1] === 'ls') return {
        stdout: JSON.stringify({ ID: other, Repository: 'sha256', Tag: pinned.slice(7), Digest: '<none>' }),
      };
      if (args[0] === 'image' && args[1] === 'inspect') return { stdout: other };
      throw Error('Unexpected Docker request');
    });
    const report = await diagnoseContainers([{ ...container(), image: pinned, volumes: [], ports: [] }], localDiagnosisProbes);
    expect(report).toContainEqual(expect.objectContaining({ code: 'image.mismatch', state: 'blocked' }));
    expect(docker).toHaveBeenCalledTimes(4);
  });
  it('requires an exact ID and distinguishes unavailable evidence from confirmed absence', async () => {
    const check = async () => (await diagnoseContainers([{ ...container(), image: pinned }], probes()))
      .filter(item => item.code.startsWith('image.'));
    docker.mockResolvedValueOnce({ stdout: 'sha256:' + 'f'.repeat(64) });
    expect(await check()).toEqual([expect.objectContaining({ code: 'image.mismatch', state: 'blocked' })]);
    docker.mockResolvedValueOnce({ stdout: 'truncated' });
    expect(await check()).toEqual([expect.objectContaining({ state: 'unknown' })]);
    for (const error of [{ code: 1, stderr: 'No such image: other' }, { code: 1, stderr: 'denied secret detail' },
      { code: 1, killed: true, stderr: 'No such image: ' + pinned }, { code: 'ETIMEDOUT' }]) {
      docker.mockRejectedValueOnce(error);
      const result = await check();
      expect(result).toEqual([expect.objectContaining({ code: 'image.unavailable', state: 'unknown' })]);
      expect(JSON.stringify(result)).not.toContain('secret detail');
    }
  });
  it('blocks replacement when retention of a native volume cannot be established', async () => {
    const spec = container(); const data = inventory();
    data.containers.push({ name: spec.name, running: true, labels: spec.labels, ports: [],
      observation: { name: spec.name, containerId: 'a'.repeat(64), image: 'postgres:16', status: 'running', labels: spec.labels,
        mounts: [{ type: 'volume', name: 'previous-data', source: '/var/lib/docker/volumes/previous-data', target: '/data' }] } });
    const checks = await diagnoseContainers([spec], probes(data));
    expect(checks).toContainEqual(expect.objectContaining({ code: 'container.volumes', state: 'blocked' }));
    expect(checks.some(check => check.code === 'container.recreate')).toBe(false);
  });
  it('blocks missing bind mounts and retains unknown probe outcomes', async () => {
    const spec = container(); spec.volumes = [{ source: '/missing/config', target: '/config' }];
    const probe = probes(); probe.mount.mockResolvedValue('missing'); probe.port.mockResolvedValue(null);
    const report = await diagnoseContainers([spec], probe);
    expect(report).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'mount.unavailable', state: 'blocked' }), expect.objectContaining({ code: 'port.unavailable', state: 'unknown' })]));
  });
  it('detects duplicate planned ports before provisioning', async () => {
    const one = container(); const report = await diagnoseContainers([one, { ...one, name: 'other' }], probes());
    expect(report).toContainEqual(expect.objectContaining({ code: 'port.conflict', state: 'blocked' }));
  });
  it('retains inferred databases and buckets when only ports are overridden', () => {
    expect(mergeInferredInfrastructure({ postgres: { databases: { main: {} } }, minio: { buckets: ['media'] } }, { postgres: { port: 5433, databases: { audit: {} } }, minio: { buckets: ['backup'] } })).toMatchObject({ postgres: { port: 5433, databases: { main: {}, audit: {} } }, minio: { buckets: ['media', 'backup'] } });
  });
});
