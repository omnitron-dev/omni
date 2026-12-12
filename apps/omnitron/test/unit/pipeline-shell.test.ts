import { describe, it, expect, vi } from 'vitest';
import { mkdir, mkdtemp, readdir, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Pipeline } from '@xec-sh/ops';
import { PipelineOutput, preparePipelineScript } from '../../src/services/pipeline.service.js';
import { inspectRuntimeArtifact, runtimeArtifactDigest } from '../../src/shared/runtime-artifact.js';
import {
  PIPELINE_LIMITS,
  checkPipelineDefinition,
  pipelineCondition,
  validatePipeline,
  validatePipelineParams,
} from '../../src/services/pipeline-definition.js';

const run = async (command: string, timeout = 10_000, signal?: AbortSignal) =>
  (
    await Pipeline.create('step')
      .step('inspect', { run: command, timeout })
      .run({}, { outputLimit: PIPELINE_LIMITS.outputBytes, ...(signal ? { signal } : {}) })
  ).steps[0]!;

describe('Omnitron uses the Xec step executor', () => {
  it('keeps Xec staging outside a sealed service cwd during execution and after disposal', async () => {
    const home = await realpath(await mkdtemp(join(tmpdir(), 'pipeline-instance-')));
    const root = join(home, 'runtime/releases/active');
    const installed = join(root, 'packages/0');
    try {
      await mkdir(installed, { recursive: true, mode: 0o700 });
      await writeFile(join(installed, 'entry.js'), 'export {};', { mode: 0o600 });
      const sha256 = await runtimeArtifactDigest(root);
      await writeFile(join(root, 'RUNTIME.json'), JSON.stringify({
        protocol: 1, sha256, platform: process.platform, arch: process.arch, nodeVersion: process.version, packages: 1,
      }), { mode: 0o600 });
      const inspection = await inspectRuntimeArtifact(root, sha256);
      const cwd = vi.spyOn(process, 'cwd').mockReturnValue(installed);
      const script = await preparePipelineScript('const label: string = params.label; console.log(label, process.cwd());',
        { params: { label: 'ready' } }, home).finally(() => cwd.mockRestore());
      const work = join(home, 'pipeline-workspace');
      try {
        await inspection.assertUnchanged();
        expect(script.command.cwd).toBe(work);
        expect((await stat(work)).mode & 0o777).toBe(0o700);
        const result = await Pipeline.create('workspace').step('read', { run: script.command }).run({});
        expect(result.steps[0]).toMatchObject({ success: true, stdout: 'ready ' + work + '\n' });
      } finally { await script.dispose(); }
      await inspection.assertUnchanged();
      expect(await readdir(work)).toEqual([]);
      const alias = join(home, 'linked');
      await symlink(installed, alias);
      await expect(preparePipelineScript('', {}, join(alias, 'missing'))).rejects.toThrow(/sealed runtime/);
      for (const dir of [installed, alias, root]) {
        await expect(preparePipelineScript('throw Error()', { cwd: dir }, home)).rejects.toThrow(/sealed runtime/);
      }
      await inspection.assertUnchanged();
    } finally { await rm(home, { recursive: true, force: true }); }
  });

  it('preserves explicit project resolution and refuses a redirected default workspace', async () => {
    const home = await realpath(await mkdtemp(join(tmpdir(), 'pipeline-project-')));
    try {
      const project = join(home, 'project');
      await mkdir(project, { mode: 0o700 });
      await symlink(project, join(home, 'pipeline-workspace'));
      await expect(preparePipelineScript('throw Error()', {}, home)).rejects.toThrow();
      expect(await readdir(project)).toEqual([]);
      const script = await preparePipelineScript('console.log(1)', { cwd: project }, home);
      try { expect(script.command.cwd).toBe(project); } finally { await script.dispose(); }
      expect(await readdir(project)).toEqual([]);
      const empty = join(home, 'new', 'instance');
      await expect(preparePipelineScript('', { cwd: empty }, home)).rejects.toMatchObject({ code: 'ENOENT' });
      const first = await preparePipelineScript('console.log(1)', {}, empty);
      try { expect(first.command.cwd).toBe(join(empty, 'pipeline-workspace')); } finally { await first.dispose(); }
    } finally { await rm(home, { recursive: true, force: true }); }
  });
  it('keeps both output streams on success', async () => {
    expect(await run('echo out; echo warning >&2')).toMatchObject({
      success: true,
      stdout: 'out\n',
      stderr: 'warning\n',
    });
  });
  it('does not fail verbose builds and explicitly reports limited retention', async () => {
    const result = await run('yes 0123456789abcdef | head -c 2000000; exit 0');
    expect(result.success).toBe(true);
    expect(result.outputTruncated).toBe(true);
    expect(Buffer.byteLength(result.stdout)).toBeLessThanOrEqual(PIPELINE_LIMITS.outputBytes);
  });
  it('preserves failure stderr and exit status', async () => {
    expect(await run('echo missing-script >&2; exit 3')).toMatchObject({
      success: false,
      exitCode: 3,
      stderr: 'missing-script\n',
    });
  });
  it('classifies timeout and abort as unsuccessful', async () => {
    expect((await run('sleep 5', 100)).success).toBe(false);
    const abort = new AbortController();
    const work = run('sleep 5', 10000, abort.signal);
    setTimeout(() => abort.abort(), 100);
    expect(await work).toMatchObject({ success: false, cancelled: true });
  });
  it('does not report a missing executable as success', async () => {
    expect((await run('definitely-not-an-executable')).success).toBe(false);
  });
});

describe('pipeline admission and diagnostics', () => {
  it('requires explicit parameter values for conditions', () => {
    const params = Object.assign(Object.create({ approved: true }), { selected: 'blue' });
    expect(pipelineCondition('params.approved', params)).toBe(false);
    expect(pipelineCondition('params.selected == "blue"', params)).toBe(true);
  });

  it('checks authored fields and Xec dependencies before saving or executing', async () => {
    const step = { name: 'test', run: 'echo checked' };
    await expect(checkPipelineDefinition({ name: 'CI', steps: [step, { ...step, name: 'publish', dependsOn: ['test'] }] })).resolves.toBeUndefined();
    await expect(checkPipelineDefinition({ name: 'CI', steps: [{ ...step, dependOn: ['build'] }] } as never)).rejects.toThrow('dependOn');
    await expect(checkPipelineDefinition({ name: 'CI', steps: [{ ...step, dependsOn: ['build'] }] })).rejects.toThrow('unknown step');
    await expect(checkPipelineDefinition({ name: 'CI', steps: [{ ...step, dependsOn: ['test'] }] })).rejects.toThrow(/circular/i);
  });

  it('rejects unsupported conditions and unsafe parameter interpolation', () => {
    expect(() => pipelineCondition('runAnything()', {})).toThrow('Unsupported');
    expect(pipelineCondition('params.confirm == "yes"', { confirm: 'yes' })).toBe(true);
    expect(() => validatePipeline({ name: 'unsafe', steps: [{ name: 'one', run: 'echo {{payload}}' }] })).toThrow(
      'interpolation'
    );
    expect(() => validatePipelineParams({ payload: { nested: true } })).toThrow('scalar');
    expect(() => validatePipelineParams({ invalid: NaN })).toThrow('scalar');
  });
  it('redacts secrets even when they span stream boundaries', () => {
    const out = new PipelineOutput(['sensitive-value']);
    out.append('output\nsensitive-');
    expect(out.snapshot()).not.toContain('sensitive-');
    out.append('value\nfinished\n');
    expect(out.snapshot(true)).toBe('output\n***\nfinished\n');
  });
  it('reports retention loss even inside the extra secret-matching buffer', () => {
    const out = new PipelineOutput(['sensitive-value']);
    out.append('a\n'.repeat(PIPELINE_LIMITS.outputBytes / 2 + 1));
    expect(Buffer.byteLength(out.snapshot(true))).toBeLessThanOrEqual(PIPELINE_LIMITS.outputBytes);
    expect(out.truncated).toBe(true);
  });
  it('never releases private key contents after retention removes the opening marker', () => {
    const out = new PipelineOutput([]);
    out.append('-----BEGIN PRIVATE KEY-----\n');
    for (let i = 0; i < 100; i++) out.append('private-material'.repeat(100) + '\n');
    expect(out.snapshot(true)).not.toContain('private-material');
    out.append('-----END PRIVATE ');
    out.append('KEY-----\nsafe-result\n');
    expect(out.snapshot(true)).toContain('safe-result');
    expect(out.snapshot(true)).not.toContain('private-material');
  });
});
