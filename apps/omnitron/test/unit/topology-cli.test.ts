import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setEnvOverride, resetEnvCache } from '../../src/shared/env-config.js';
import { topologyCommand } from '../../src/commands/topology.js';
import { deployProjectCommand } from '../../src/commands/deploy-project.js';
import { readCommandResult, CommandResultError } from '../../src/shared/command-result.js';
import { stackReleaseAdmissionCommand, stackRevalidateCommand, stackStartCommand } from '../../src/commands/stack.js';
const api = vi.hoisted(() => ({ getTopologyWorkspace: vi.fn(), saveTopologyDraft: vi.fn(), refreshTopologyMetadata: vi.fn(),
  checkRelease: vi.fn(), reviewStackStart: vi.fn(), reviewPreparedStackStart: vi.fn(), revalidateStack: vi.fn(), startStack: vi.fn(), disconnect: vi.fn(async () => {}) }));
vi.mock('../../src/daemon/daemon-client.js', async importOriginal => ({
  ...await importOriginal<typeof import('../../src/daemon/daemon-client.js')>(),
  createDaemonClient: () => ({ service: async () => api, disconnect: api.disconnect }),
}));
afterEach(() => { vi.restoreAllMocks(); resetEnvCache(); });
describe('portable topology CLI documents', () => {
  it('reads capacity without writes, and explicitly stages only against the same base', async () => {
    setEnvOverride({OMNITRON_OUTPUT:'json'});
    const output = vi.spyOn(process.stdout,'write').mockImplementation(() => true);
    const suggested = {version:1, type:'cluster', apps:['api'], nodes:[]};
    const workspace = {revision:'base', draft:{revision:3,baseRevision:'base'},capacity:{required:2,suggested}};
    api.saveTopologyDraft.mockClear();
    api.getTopologyWorkspace.mockResolvedValueOnce(workspace).mockResolvedValueOnce(workspace)
      .mockResolvedValueOnce({...workspace,revision:'changed'});
    api.saveTopologyDraft.mockResolvedValueOnce({revision:4,spec:suggested});
    try {
      await topologyCommand('capacity','demo','prod');
      expect(JSON.parse(String(output.mock.lastCall?.[0]))).toEqual({ok:true,data:workspace.capacity});
      expect(api.saveTopologyDraft).not.toHaveBeenCalled();
      await topologyCommand('capacity','demo','prod','draft');
      expect(api.saveTopologyDraft).toHaveBeenCalledWith({project:'demo',stack:'prod',expectedDraft:3,baseRevision:'base',spec:suggested});
      await topologyCommand('capacity','demo','prod','draft');
      expect(process.exitCode).toBe(1);
      expect(api.saveTopologyDraft).toHaveBeenCalledOnce();
    } finally {
      process.exitCode = undefined;
      api.getTopologyWorkspace.mockReset();
      api.saveTopologyDraft.mockReset();
    }
  });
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
        expect(result.ok).toBe(ok);
        if (ok) {
          expect(result.data.action).toContain(digest);
          expect(result.data.action).toContain('--wait-healthy 120');
        } else {
          expect(result.error).toBe('changed');
          expect(result.data?.action).toBeUndefined();
        }
      }
      expect(api.startStack).not.toHaveBeenCalled();
    } finally { process.exitCode = undefined; }
  });

  const accepted = { node: 'west', infrastructure: { protocol: 1, mode: 'preserve', digest: '2'.repeat(64), checks: [] } };
  const blocked = { node: 'east', reason: 'No verifiable preservation identity' };
  const digest = '1'.repeat(64);
  it.each([
    { targets: [blocked], digest: null, status: 'blocked', verified: 0, reason: blocked.reason },
    { targets: [accepted, blocked], digest: null, status: 'partial', verified: 1, reason: blocked.reason },
    { targets: [accepted, blocked], digest, status: 'partial', verified: 1, reason: blocked.reason },
    { targets: [], digest, status: 'blocked', verified: 0, reason: 'no preservation targets' },
    { targets: [accepted], digest: null, status: 'blocked', verified: 1, reason: 'complete review digest' },
    { targets: [accepted, accepted], digest, status: 'partial', verified: 1, reason: 'repeated target' },
    { targets: [accepted], digest, status: 'blocked', verified: 1, reason: 'Release refused', admission: false },
    { targets: [accepted], digest, status: 'blocked', verified: 1, reason: 'this selection', release: 'previous' },
    { targets: [accepted], digest, status: 'verified', verified: 1, reason: undefined },
  ])('reports $status for deploy dry run ($reason) on stdout and to Xec', async test => {
    setEnvOverride({ OMNITRON_OUTPUT: 'json' });
    const previous = process.exitCode;
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const starts = api.startStack.mock.calls.length;
    const { targets, status, verified, reason } = test;
    const ok = status === 'verified';
    api.checkRelease.mockResolvedValueOnce({ ok: test.admission ?? true, because: test.admission === false ? 'Release refused' : 'Release verified' });
    api.reviewStackStart.mockResolvedValueOnce({ protocol: 1, infrastructure: 'preserve', project: 'sample', stack: 'test',
      selection: { release: test.release ?? 'revision' }, digest: test.digest, targets });
    try {
      await deployProjectCommand('sample', { stack: 'test', release: 'revision', dryRun: true });
      expect(process.exitCode).toBe(ok ? previous : 1);
      expect(stdout).toHaveBeenCalledOnce();
      expect(stderr).not.toHaveBeenCalled();
      const line = String(stdout.mock.lastCall?.[0]);
      const reply = JSON.parse(line);
      expect(reply).toMatchObject({ ok, data: { digest: ok ? digest : null, targets, preservation: { status, verified, total: targets.length } } });
      expect(reply.data.action).toBeUndefined();
      expect(api.startStack.mock.calls.length).toBe(starts);
      if (ok) {
        expect(readCommandResult(line, 'deploy')).toEqual(reply.data);
        return;
      }
      expect(reply.error).toContain(reason);
      for (const code of [0, 1]) {
        const read = () => readCommandResult(line, 'deploy', code);
        expect(read).toThrow(CommandResultError);
        expect(read).toThrow(expect.objectContaining({ message: reply.error, exitCode: 1,
          details: expect.objectContaining({ result: reply.data }) }));
      }
    } finally { process.exitCode = previous; }
  });
  it.each([true, false])('binds a prepared review of a resolved allocation to its exact source (matches=%s)', async matches => {
    setEnvOverride({ OMNITRON_OUTPUT: 'json' });
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const previous = process.exitCode, starts = api.startStack.mock.calls.length;
    const prepared = 'c'.repeat(64);
    api.reviewPreparedStackStart.mockResolvedValueOnce({ protocol: 1, infrastructure: 'preserve', project: 'sample', stack: 'resolved',
      selection: { release: 'next', preparedSource: matches ? prepared : 'b'.repeat(64) }, digest, targets: [accepted] });
    try {
      await stackStartCommand('sample', 'logical', { release: 'next', prepared, dryRun: true });
      expect(api.reviewPreparedStackStart).toHaveBeenLastCalledWith({ project: 'sample', stack: 'logical', release: 'next', digest: prepared });
      expect(JSON.parse(String(stdout.mock.lastCall?.[0]))).toMatchObject({ ok: matches, data: { digest: matches ? digest : null } });
      expect(process.exitCode).toBe(matches ? previous : 1);
      expect(api.startStack.mock.calls.length).toBe(starts);
    } finally { process.exitCode = previous; }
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
    api.reviewStackStart.mockResolvedValue({ project: 'sample', stack: 'research/local', protocol: 1, infrastructure: 'preserve', digest: null,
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
