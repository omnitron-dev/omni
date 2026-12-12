import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { releaseCommand, ReleaseCommandError } from '@xec-sh/ops/release';

export interface StepResult {
  code: number | null;
  stdout: string;
  timedOut: boolean;
  diagnostic: string;
}

export function uncertainBuildStep(error: unknown): boolean {
  return error instanceof ReleaseCommandError && error.status === 'EXECUTION_OUTCOME_UNKNOWN';
}

/** Xec owns the process tree and serializes both output streams. Keep complete logs
 * on disk and a bounded tail in memory for the final gate report and diagnostics. */
export async function runStep(
  cmd: string,
  args: readonly string[],
  opts: { cwd: string; logFile?: string; timeoutMs: number; env?: NodeJS.ProcessEnv; signal?: AbortSignal },
): Promise<StepResult> {
  if (opts.signal?.aborted) throw Error('The build was stopped');
  const deadline = AbortSignal.timeout(opts.timeoutMs);
  const signal = opts.signal ? AbortSignal.any([opts.signal, deadline]) : deadline;
  const log = opts.logFile ? await open(opts.logFile, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW, 0o600) : undefined;
  try {
    let code: number | null = 0, stdout = '', diagnostic = '';
    // Arguments can contain credentials. The caller already records the build phase.
    await log?.writeFile(`$ ${cmd}\n`);
    try {
      stdout = await releaseCommand(opts.cwd, cmd, args, {
        signal, timeoutMs: 0, outputLimit: 4 * 1024 * 1024,
        env: Object.fromEntries(Object.entries(opts.env ?? process.env).filter((entry): entry is [string, string] => typeof entry[1] === 'string')),
        envMode: 'replace',
        async onEvent(event) {
          if (event.type === 'command-output') await log?.writeFile(event.text);
        },
      });
    } catch (error) {
      if (!(error instanceof ReleaseCommandError) || uncertainBuildStep(error)) throw error;
      code = !signal.aborted && typeof error.status === 'number' ? error.status : null;
      stdout = error.stdout;
      diagnostic = [error.stdout.slice(-4096).trim(), error.stderr.slice(-4096).trim()].filter(Boolean).join('\n').trimEnd().split('\n').slice(-12).join('\n');
    }
    const timedOut = deadline.aborted && signal.reason === deadline.reason;
    if (signal.aborted) code = null;
    await log?.writeFile(`\n(exit ${code === null ? 'by signal' : code}${timedOut ? `, timed out after ${opts.timeoutMs} ms` : ''})\n`);
    return { code, stdout, timedOut, diagnostic };
  } finally { await log?.close(); }
}

/** A failed build never produces an installable release. */
export async function must(what: string, run: Promise<StepResult>, logFile?: string): Promise<StepResult> {
  const result = await run;
  if (result.code !== 0 || result.timedOut) {
    const reason = result.timedOut ? 'timed out' : result.code === null ? 'stopped' : 'exit ' + result.code;
    throw new Error(`${what} failed (${reason})${logFile ? ' — ' + logFile : ''}\n${result.diagnostic}`);
  }
  return result;
}
