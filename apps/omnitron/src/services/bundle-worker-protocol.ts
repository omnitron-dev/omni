import { lstatSync } from 'node:fs';

/** EX_TEMPFAIL. The worker cannot confirm that a nested pack/build has exited. */
export const UNCONFIRMED_BUILD = 75;

/**
 * How the bundle-build child says why it failed.
 *
 * It printed its error's STACK to stderr, and the daemon reported the last
 * four lines of stderr as the reason — so the reason was the message only
 * while the stack was three frames deep or less. Deeper, the four lines were
 * frames and the words that said what was wrong fell out of the window;
 * shallower, the report still ended in `at buildOwnBundle (/Users/…)`, which
 * is what an operator read in the console on 2026-09-23 beside a refusal
 * that had a perfectly good sentence to say.
 *
 * The child now ends with one JSON line naming the reason, after the stack
 * (which stays for whoever reads the log), and the daemon reports that line.
 */

/** What the child writes last when it fails: its stack, then the reason as JSON. */
export function failureOutput(err: unknown): string {
  const reason = err instanceof Error ? err.message : String(err);
  const stack = err instanceof Error && err.stack ? err.stack : reason;
  return `${stack}\n${JSON.stringify({ failed: reason })}\n`;
}

/** The reason the child gave, or `null` when its output ended some other way. */
export function failureReason(stderr: string): string | null {
  const last = stderr.trim().split('\n').pop() ?? '';
  try {
    const parsed = JSON.parse(last) as { failed?: unknown };
    return typeof parsed?.failed === 'string' && parsed.failed.length > 0 ? parsed.failed : null;
  } catch {
    return null;
  }
}

/** A worker cannot select a different rollout's archive. */
export function readBundleResult(stdout: string, archive: string): string {
  let result: { archive?: unknown; version?: unknown };
  try { result = JSON.parse(stdout.trimEnd().split('\n').pop() ?? ''); }
  catch { throw Error('The bundle build printed no result'); }
  if (!result || typeof result.version !== 'string' || !result.version.trim() || result.archive !== archive) {
    throw Error('The bundle build returned an invalid version or archive');
  }
  const stat = lstatSync(archive, { throwIfNoEntry: false });
  if (!stat?.isFile() || !stat.size) throw Error('The bundle archive is missing, linked or empty');
  return result.version;
}
