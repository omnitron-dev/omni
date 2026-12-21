/**
 * A command's stdout as DATA, past the transport's masker.
 *
 * Every result the execution engine (xec) returns has passed through its
 * sensitive-data masker: stdout, stderr and the command, for display. That
 * is right for a message and wrong for data. A holder record of a node's
 * deploy lease, `{"token":"<uuid>",…}`, came back as `"token": [REDACTED]` —
 * no longer JSON — on EVERY read, so a refused deployment could never say who
 * held the node. An attestation line whose probe output said `password=…`
 * was cut through its closing quote and refused as «printed no JSON», or
 * edited and stored as evidence. And the first operator account made on
 * sample/test (2026-09-23) arrived as `"password": [REDACTED]` and was lost.
 *
 * The engine has no switch for one call — masking is set per adapter, and
 * turning it off around a call would unmask whatever else runs meanwhile.
 * So the data is carried in a form no rule can match: the node hex-encodes
 * the command's stdout and this side decodes it. Every rule the masker has
 * needs a character outside `[0-9a-f]` — `:` or `=` after a key, `_` or a
 * letter past `f` in a token prefix, `://`, `-----BEGIN` — which is a
 * property of today's rules, not a law: the court that holds this sends a
 * payload carrying every trigger through the real engine and requires it
 * back byte for byte, and a rule that learns long hex strings turns it red.
 * If the channel ever does come back rewritten, it does not decode, and that
 * is said — never read as data.
 *
 * Stderr is not touched: it is words, and stays masked.
 *
 * Use it where stdout is data a caller parses or stores, and name the caller:
 * what comes out of it is unmasked, and a log line that printed it whole
 * would be the masker's bypass.
 */

import { createHash } from 'node:crypto';
import { shellEscape } from '../shared/shell-escape.js';

/**
 * The command, run by `sh`, its stdout hex-encoded on the way out and its own
 * exit code kept — `od`'s would say the encoding worked, not that the command
 * did. `-v`: without it `od` folds repeated lines into `*`. Command
 * substitution drops trailing newlines, which no reader of these outputs
 * depends on.
 */
export function throughDataChannel(command: string): string {
  return `out=$(sh -c ${shellEscape(command)}); code=$?; printf '%s' "$out" | od -An -v -tx1 | tr -d ' \\n'; exit $code`;
}

/** SSH exec requests have a smaller packet budget than channel data. Size the
 * fully quoted command, including the lease guard. A truncated stdin frame
 * must finish verification before the remote shell can execute any of it. */
export function dataChannelRequest(command: string, keepLines = false): { command: string; stdin?: Buffer } {
  // Fleet's independent Xec verifier emits exactly one LF-terminated JSON
  // record. Preserve line endings and the exit status of the leased command.
  if (keepLines) return sshCommandFrame(command, value =>
    `out=$(sh -c ${shellEscape(value)}; rc=$?; printf .; exit "$rc"); code=$?; printf '%s' "\${out%.}" | od -An -v -tx1 | tr -d ' \\n'; exit $code`);
  return sshCommandFrame(command, throughDataChannel);
}

/** Keep ordinary command output on the masked SSH channel. Application input
 * travels on stdin, including when a large command also needs that channel. */
export function sshCommandRequest(command: string, input?: string | Buffer): { command: string; stdin?: Buffer } {
  return sshCommandFrame(command, value => value, input);
}

function sshCommandFrame(command: string, wrap: (value: string) => string, input?: string | Buffer): { command: string; stdin?: Buffer } {
  const inline = wrap(command);
  const bytes = input === undefined ? undefined : Buffer.from(input);
  if (Buffer.byteLength(inline) <= 16 * 1024) return { command: inline, ...(bytes && { stdin: bytes }) };
  // A literal here-document carries arbitrary bytes without putting application
  // input in the SSH command line. Verify the entire frame before running it.
  const feed = bytes === undefined ? '' : `{
base64 -d <<'OMNITRON_SSH_STDIN'
${bytes.toString('base64')}
OMNITRON_SSH_STDIN
} | `;
  const stdin = Buffer.from(feed + '{\n' + command + (bytes === undefined ? '\n} </dev/null\n' : '\n}\n'));
  const digest = createHash('sha256').update(stdin).digest('hex');
  const receive = [
    'body=$(cat && printf .) || exit 1',
    'body=${body%.}',
    'sum=$(printf %s "$body" | (if command -v sha256sum >/dev/null; then sha256sum; else shasum -a 256; fi)) || exit 1',
    'test "${sum%% *}" = ' + digest + " || { echo 'Incomplete SSH command frame' >&2; exit 1; }",
    'printf %s "$body" | /bin/sh',
  ].join('\n');
  return { command: wrap(receive), stdin };
}

/** The stdout the command printed, or why the channel cannot be read. */
export function fromDataChannel(stdout: string): { readonly ok: true; readonly text: string } | { readonly ok: false; readonly because: string } {
  const hex = stdout.trim();
  if (/^(?:[0-9a-f]{2})*$/.test(hex)) return { ok: true, text: Buffer.from(hex, 'hex').toString('utf8') };
  const stray = hex.replace(/[0-9a-f]/g, '').length;
  return {
    ok: false,
    because:
      `the data channel came back as something other than its encoding (${hex.length} characters, ${stray} of them not hex` +
      `${hex.length % 2 === 1 ? ', odd length' : ''}) — rewritten or cut on the way; it was not read as data`,
  };
}
