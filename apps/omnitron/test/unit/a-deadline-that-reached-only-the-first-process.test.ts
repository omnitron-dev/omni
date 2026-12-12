/**
 * A deadline that reached only the first process in the tree.
 *
 * The artifact build ran `promisify(execFile)(pnpm, ['build'], { timeout:
 * 300_000 })`. On `sample-test`, 2026-09-22, the build of `main` ran 21 minutes
 * and nothing reported that the limit had passed. The two ways a
 * direct-child-only deadline fails are driven below against a REAL process
 * tree — a shell that starts a grandchild — because a one-level fake is the
 * one case where the old code also worked.
 */

import { describe, it, expect } from 'vitest';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { must, runStep } from '../../src/release/build-step.js';

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** The grandchild's pid is the first line the shell prints. */
const grandchildOf = (stdout: string) => Number.parseInt(stdout.trim().split('\n')[0] ?? '', 10);

const EXITS_ON_TERM = 'sleep 8 & echo $!; wait';
const WAITS_ON_ITS_CHILDREN = 'trap "" TERM; sleep 8 & echo $!; wait';

describe('the old deadline, measured', () => {
  // Not a test of the new code: the record of what it replaced. Each asserts
  // the defect, so if a Node upgrade ever makes execFile kill the group,
  // these go red and say the helper may no longer be needed.
  const oldExec = promisify(execFile);

  it('left the real work running when the first process obeyed', async () => {
    const err: any = await oldExec('sh', ['-c', EXITS_ON_TERM], { timeout: 300 }).catch((e) => e);
    const g = grandchildOf(err.stdout ?? '');
    expect(alive(g)).toBe(true);
    process.kill(g, 'SIGKILL');
  });

  it('bounded nothing when the first process waited', async () => {
    const t0 = Date.now();
    await oldExec('sh', ['-c', WAITS_ON_ITS_CHILDREN], { timeout: 300 }).catch(() => undefined);
    // It settled when the grandchild finished on its own, not at 300 ms.
    expect(Date.now() - t0).toBeGreaterThan(7_000);
  }, 20_000);
});

describe('a deadline that reaches the whole tree', () => {
  const sh = (script: string, timeoutMs = 5000) => runStep('sh', ['-c', script], { cwd: process.cwd(), timeoutMs });
  it.each([EXITS_ON_TERM, WAITS_ON_ITS_CHILDREN])('stops the grandchild of %s', async script => {
    const start = Date.now();
    const result = await sh(script, 500);
    expect(result).toMatchObject({ timedOut: true, code: null });
    expect(Date.now() - start).toBeLessThan(3500);
    const pid = grandchildOf(result.stdout);
    expect(pid).toBeGreaterThan(1);
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(alive(pid)).toBe(false);
  });

  it('names the deadline and retains what the build said', async () => {
    await expect(must('Compile', sh('echo compiling; sleep 5', 500))).rejects.toThrow(/timed out[\s\S]*compiling/);
  });

  it('returns output after a successful command', async () => {
    await expect(must('Compile', sh('echo done'))).resolves.toMatchObject({ stdout: 'done', code: 0 });
  });

  it('reports the compiler and package manager diagnostics with the exit code', async () => {
    await expect(must('Compile', sh('echo "TS2307: cannot find"; echo failed >&2; exit 2')))
      .rejects.toThrow(/exit 2[\s\S]*TS2307[\s\S]*failed/);
  });
});

describe('the artifact build uses it', () => {
  // Structural, and knowingly so: the helper's behaviour is pinned above
  // against a real process tree; what is left to hold is that the build goes
  // THROUGH it. A revert to `exec(…)` would keep every test above green and
  // bring back a 30-minute limit that stops nothing.
  it('runs `pnpm build` through the whole-tree deadline', async () => {
    const fs = await import('node:fs');
    const src = fs.readFileSync(new URL('../../src/project/artifact-builder.ts', import.meta.url), 'utf8');
    const { stripComments } = await import('../../../../scripts/lib/strip-comments.mjs');
    const code = stripComments(src);
    expect(code).toMatch(/runStep\(resolvePnpm\(\), \['build'\]/);
    expect(code).not.toMatch(/[^A-Za-z]exec\(resolvePnpm\(\), \['build'\]/);
  });
});
