import { access, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ReleaseCommandError } from '@xec-sh/ops/release';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { runStep } from '../../src/release/build-step.js';
import { withBuildRootGoneOnFailure } from '../../src/release/build-run.js';
import { gateOutcomesFromGates } from '../../src/release/builder.js';

let cwd: string;
beforeEach(async () => { cwd = await mkdtemp(join(tmpdir(), 'build-step-')); });
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(cwd, { force: true, recursive: true });
});
const options = () => ({ cwd, logFile: join(cwd, 'build.log'), env: { BUILD_MARKER: 'selected' }, timeoutMs: 15_000 });

it('logs the full build with a bounded in-memory gate tail and an isolated environment', async () => {
  vi.stubEnv('OMITTED_BUILD_MARKER', 'ambient');
  await writeFile(join(cwd, 'build.js'), `
    console.log(process.env.BUILD_MARKER, process.env.OMITTED_BUILD_MARKER);
    console.log('x'.repeat(4 * 1024 * 1024));
    console.error('stderr observed');
    console.log(JSON.stringify({gates:[{name:'compile',outcome:'passed'}]}));`);
  const opts = options();
  const result = await runStep(process.execPath, ['build.js', 'private-argv'], opts);
  expect(result).toMatchObject({ code: 0, timedOut: false });
  expect(Buffer.byteLength(result.stdout)).toBeLessThanOrEqual(4 * 1024 * 1024);
  expect(gateOutcomesFromGates(result.stdout, result.code)).toMatchObject([{ name: 'compile', status: 'passed' }]);
  const log = await readFile(opts.logFile, 'utf8');
  expect(log.length).toBeGreaterThan(4 * 1024 * 1024);
  expect(log).toContain('selected undefined');
  expect(log).toContain('stderr observed');
  expect(log).not.toContain('private-argv');
  expect(log).toMatch(/\(exit 0\)\s*$/);
});

it('retains the failure code and the last diagnostics after the log is closed', async () => {
  await writeFile(join(cwd, 'build.js'), "console.error('failure from compiler'); process.exitCode = 4");
  const opts = options();
  await expect(runStep(process.execPath, ['build.js'], opts)).resolves.toMatchObject({
    code: 4, timedOut: false, diagnostic: 'failure from compiler',
  });
  expect(await readFile(opts.logFile, 'utf8')).toMatch(/failure from compiler\s+\(exit 4\)\s*$/);
});

it.each(['deadline', 'cancel'])('bounds a step ignoring TERM on %s and observes process exit', async reason => {
  const abort = new AbortController();
  const opts = { ...options(), signal: abort.signal, timeoutMs: reason === 'deadline' ? 2000 : 15000 };
  await writeFile(join(cwd, 'build.js'), `
    process.on('SIGTERM', () => {});
    console.log('active', process.pid);
    setTimeout(() => {}, 8000);`);
  const result = runStep(process.execPath, ['build.js'], opts);
  const pid = await vi.waitFor(async () => {
    const observed = /active (\d+)/.exec(await readFile(opts.logFile, 'utf8'));
    if (!observed) throw Error('waiting for the step');
    return Number(observed[1]);
  }, { timeout: 3500 });
  if (reason === 'cancel') abort.abort();
  await expect(result).resolves.toMatchObject({ timedOut: reason === 'deadline', code: null });
  expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }));
});

it('refuses a substituted log before starting a command', async () => {
  const original = join(cwd, 'unrelated');
  await writeFile(original, 'untouched');
  await symlink(original, options().logFile);
  await expect(runStep(process.execPath, ['--version'], options())).rejects.toThrow();
  expect(await readFile(original, 'utf8')).toBe('untouched');
});

it('preserves both build directories if command termination is unconfirmed', async () => {
  const error = new ReleaseCommandError('build', 'EXECUTION_OUTCOME_UNKNOWN', '', 'unconfirmed');
  await expect(withBuildRootGoneOnFailure(false, async where => {
    where.root = cwd;
    where.tmp = join(cwd, 'scratch');
    await mkdir(where.tmp);
    await mkdir(join(cwd, 'src'));
    throw error;
  })).rejects.toBe(error);
  for (const dir of ['src', 'scratch']) await access(join(cwd, dir));
});
