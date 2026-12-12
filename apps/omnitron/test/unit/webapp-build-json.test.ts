import fs from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetEnvCache, setEnvOverride } from '../../src/shared/env-config.js';
const runtime = vi.hoisted(() => ({ exec: vi.fn() }));
vi.mock('@xec-sh/ops/release', async importOriginal => ({
  ...await importOriginal<typeof import('@xec-sh/ops/release')>(), releaseCommand: runtime.exec,
}));
import { webappBuildCommand } from '../../src/commands/webapp.js';
let output: string[], errors: string[];
beforeEach(() => {
  runtime.exec.mockReset(); setEnvOverride({ OMNITRON_OUTPUT: 'json' }); process.exitCode = undefined;
  const exists = fs.existsSync.bind(fs);
  vi.spyOn(fs, 'existsSync').mockImplementation(file =>
    /\/(\.xec\/commands\/build-console\.js|@xec-sh\/cli\/bin\/xec|webapp\/src|webapp\/dist)$/.test(String(file)) || exists(file));
  output = []; errors = [];
  vi.spyOn(process.stdout, 'write').mockImplementation(chunk => { output.push(String(chunk)); return true; });
  vi.spyOn(process.stderr, 'write').mockImplementation(chunk => { errors.push(String(chunk)); return true; });
});
afterEach(() => { vi.restoreAllMocks(); resetEnvCache(); process.exitCode = undefined; });
describe('build subprocess output stays inside the lifecycle result boundary', () => {
  it('captures Vite and nested builder prose without contaminating stdout', async () => {
    runtime.exec.mockImplementation(async (root, executable, args, options) => {
      expect(executable).toBe(process.execPath);
      expect(args).toEqual([root + '/node_modules/@xec-sh/cli/bin/xec', 'build-console']);
      expect(options).toEqual({ timeoutMs: 30 * 60_000 });
      return '\u001b[32mVite built 50 chunks\u001b[0m\n';
    });
    await webappBuildCommand(); expect(runtime.exec).toHaveBeenCalledOnce(); expect(errors).toEqual([]);
    expect(output).toHaveLength(1);
    expect(JSON.parse(output.join(''))).toMatchObject({ ok: true, data: { operation: 'build', durationMs: expect.any(Number) } });
    expect(output.join('')).not.toContain('Vite');
  });
  it('encodes build stderr inside one structured failure', async () => {
    runtime.exec.mockRejectedValue(Object.assign(Error('Build failed'), { stderr: 'compiler failure\nline two' }));
    await webappBuildCommand(); expect(output).toEqual([]); expect(errors).toHaveLength(1);
    expect(JSON.parse(errors.join(''))).toMatchObject({ ok: false, operation: 'build', error: expect.stringContaining('compiler failure\nline two') });
    expect(process.exitCode).toBe(1);
  });
});
