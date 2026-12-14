import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setEnvOverride, resetEnvCache } from '../../src/shared/env-config.js';
import { topologyCommand } from '../../src/commands/topology.js';
import { stackReleaseAdmissionCommand, stackRevalidateCommand, stackStartCommand } from '../../src/commands/stack.js';
const api = vi.hoisted(() => ({ getTopologyWorkspace: vi.fn(), saveTopologyDraft: vi.fn(), refreshTopologyMetadata: vi.fn(),
  checkRelease: vi.fn(), reviewStackStart: vi.fn(), revalidateStack: vi.fn(), startStack: vi.fn(), disconnect: vi.fn(async () => {}) }));
vi.mock('../../src/daemon/daemon-client.js', async importOriginal => ({
  ...await importOriginal<typeof import('../../src/daemon/daemon-client.js')>(),
  createDaemonClient: () => ({ service: async () => api, disconnect: api.disconnect }),
}));
afterEach(() => { vi.restoreAllMocks(); resetEnvCache(); });
describe('portable topology CLI documents', () => {
  it('offers an exact health-checked action only after admission, even when no recovery run is needed', async () => {
    setEnvOverride({ OMNITRON_OUTPUT: 'json' });
    const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const digest = '1'.repeat(64);
    const deployment = { digest, release: 'revision', nodeId: 'edge', rollback: { release: 'prior' },
      stop: { applications: ['api'], containers: ['db'] } };
    try {
      for (const ok of [true, false]) {
        api.checkRelease.mockResolvedValueOnce({ ok, deployment, because: ok ? 'reviewed' : 'changed' });
        await stackStartCommand('sample', 'test', { dryRun: true, release: 'revision' });
        const result = JSON.parse(String(output.mock.lastCall?.[0]));
        if (ok) {
          expect(result.data.action).toContain(digest);
          expect(result.data.action).toContain('--wait-healthy 120');
        } else expect(result.data?.action).toBeUndefined();
      }
      expect(api.startStack).not.toHaveBeenCalled();
    } finally { process.exitCode = undefined; }
  });
  it('previews preserved containers and forwards only an explicit review to the same RPC', async () => {
    setEnvOverride({ OMNITRON_OUTPUT: 'json' });
    const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const digest = '1'.repeat(64);
    const scope = { project: 'sample', stack: 'dev' };
    api.revalidateStack.mockResolvedValueOnce({ digest, applied: false }).mockResolvedValueOnce({ digest, applied: true });
    const starts = api.startStack.mock.calls.length;
    await stackRevalidateCommand('sample', 'dev', {});
    expect(api.revalidateStack).toHaveBeenNthCalledWith(1, scope);
    expect(JSON.parse(String(output.mock.calls[0]![0])).data).toEqual({ digest, applied: false });
    await stackRevalidateCommand('sample', 'dev', { review: digest });
    expect(api.revalidateStack).toHaveBeenNthCalledWith(2, { ...scope, review: digest });
    expect(JSON.parse(String(output.mock.calls[1]![0])).data).toEqual({ digest, applied: true });
    expect(api.startStack.mock.calls.length).toBe(starts);
  });

  it('directs a lost start acknowledgement to the deployment progress for its own stack', async () => {
    api.startStack.mockRejectedValueOnce(Object.assign(new Error('Client deadline'), { code: 408 }));
    setEnvOverride({ OMNITRON_OUTPUT: 'json' });
    const output = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const previous = process.exitCode;
    try {
      await stackStartCommand('sample', 'research/local');
      const response = JSON.parse(String(output.mock.lastCall?.[0]));
      expect(response).toMatchObject({ ok: false, outcome: 'unknown', reason: 'client-timeout' });
      expect(response.error).toContain("omnitron stack progress 'sample' 'research/local'");
      expect(api.startStack).toHaveBeenCalledOnce();
    } finally { process.exitCode = previous; }
  });
  it('refreshes declarations for a complete project through the administrative RPC', async () => {
    api.refreshTopologyMetadata.mockResolvedValue({ refreshed: 3, failures: [] });
    setEnvOverride({ OMNITRON_OUTPUT: 'json' });
    let output = '';
    vi.spyOn(process.stdout, 'write').mockImplementation((value: any) => { output += String(value); return true; });
    await topologyCommand('refresh', 'sample');
    expect(api.refreshTopologyMetadata).toHaveBeenCalledWith({ project: 'sample' });
    expect(JSON.parse(output)).toEqual({ ok: true, data: { refreshed: 3, failures: [] } });
  });
  it('sends the selected stack and exact candidate to the same administrative RPC', async () => {
    api.refreshTopologyMetadata.mockResolvedValue({ refreshed: 2, failures: [] });
    setEnvOverride({ OMNITRON_OUTPUT: 'json' });
    const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    await topologyCommand('refresh', 'sample', 'research/local', 'release-b');
    expect(api.refreshTopologyMetadata).toHaveBeenLastCalledWith({ project: 'sample', stack: 'research/local', release: 'release-b' });
    expect(JSON.parse(String(output.mock.lastCall?.[0]))).toEqual({ ok: true, data: { refreshed: 2, failures: [] } });
  });
  it('identifies the same administrative remediation before the stop and during preservation review', async () => {
    const because = 'A stop is required', declarationReason = 'api: bootstrap declarations have not been captured';
    api.checkRelease.mockResolvedValue({ ok: false, state: 'requires-stop', because, declarations: 'refresh-required', declarationReason });
    api.reviewStackStart.mockResolvedValue({ protocol: 1, infrastructure: 'preserve', digest: null,
      targets: [{ node: 'preflight', reason: declarationReason, refreshDeclarations: { release: 'release-b' } }] });
    setEnvOverride({ OMNITRON_OUTPUT: 'json' });
    const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const previous = process.exitCode;
    try {
      await stackReleaseAdmissionCommand('sample', 'research/local', 'release-b', true);
      const admission = JSON.parse(String(output.mock.lastCall?.[0])).data;
      expect(admission).toMatchObject({ state: 'requires-stop', prepared: true, declarationReason,
        action: "omnitron topology refresh 'sample' 'research/local' --release 'release-b'" });
      await stackStartCommand('sample', 'research/local', { release: 'release-b', dryRun: true });
      expect(process.exitCode).toBe(1);
      expect(JSON.parse(String(output.mock.lastCall?.[0])).data.action).toBe(admission.action);
    } finally { process.exitCode = previous; }
  });
  it('exports raw JSON in normal mode and round-trips it through the draft command', async () => {
    const spec = { version: 1, type: 'local', apps: ['api'], nodes: [] };
    api.getTopologyWorkspace.mockResolvedValue({ revision: 'current', desired: spec, draft: null });
    api.saveTopologyDraft.mockResolvedValue({ revision: 1, spec });
    setEnvOverride({ OMNITRON_OUTPUT: 'human' });
    let output = '';
    vi.spyOn(process.stdout, 'write').mockImplementation((value: any) => { output += String(value); return true; });
    await topologyCommand('export', 'sample', 'dev');
    expect(JSON.parse(output)).toEqual(spec);
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'topology-cli-'));
    try {
      const file = path.join(directory, 'target.json');
      await fs.writeFile(file, output);
      await topologyCommand('draft', 'sample', 'dev', file);
      expect(api.saveTopologyDraft).toHaveBeenCalledWith({ project: 'sample', stack: 'dev', baseRevision: 'current', expectedDraft: null, spec });
    } finally { await fs.rm(directory, { recursive: true, force: true }); }
  });
  it('uses the common result envelope when JSON mode is explicitly requested', async () => {
    const spec = { version: 1, type: 'local', apps: [], nodes: [] };
    api.getTopologyWorkspace.mockResolvedValue({ desired: spec, draft: null });
    setEnvOverride({ OMNITRON_OUTPUT: 'json' });
    let output = '';
    vi.spyOn(process.stdout, 'write').mockImplementation((value: any) => { output += String(value); return true; });
    await topologyCommand('export', 'sample', 'dev');
    expect(JSON.parse(output)).toEqual({ ok: true, data: spec });
  });
});
