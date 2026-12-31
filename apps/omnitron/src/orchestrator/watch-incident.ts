import path from 'node:path';
import type { Message } from 'esbuild';
import type { SourceWatchIssue } from '../shared/dto/services.js';

// Never pass through text, lineText, notes, plugin data, or a raw exception.
// Even a valid diagnostic may name another workspace or an arbitrary virtual file.
function sourceLabel(root: string, absolute: string, line: unknown) {
  const file = path.relative(root, absolute).split(path.sep).join('/');
  if (file.length > 200 || !/\.[cm]?[jt]sx?$/i.test(file) ||
      file.split('/').some(part => !/^[\p{L}\p{N}_-][\p{L}\p{N}._-]{0,63}$/u.test(part) || part === 'node_modules')) return {};
  return { file, ...(typeof line === 'number' && Number.isSafeInteger(line) && line > 0 && { line }) };
}

export function compilerIssue(root: string, source: string, error?: Message): SourceWatchIssue {
  const text = error?.text ?? '';
  const reason = /^(Could not resolve |Unknown Node builtin |No matching export )/.test(text) ? 'import'
    : /^(Expected |Unexpected |Unterminated |Syntax error|Invalid assignment)/.test(text) ? 'syntax' : 'compile';
  const location = error?.location;
  if (!location?.file || (location.namespace && location.namespace !== 'file')) return { reason };
  return { reason, ...sourceLabel(root, path.resolve(path.dirname(source), location.file), location.line) };
}

export function classicIssue(root: string, source: string, error: unknown): SourceWatchIssue {
  const failure = error as { errors?: Message[]; cause?: { stderr?: string } } | undefined;
  if (failure?.errors?.length) return compilerIssue(root, source, failure.errors[0]);
  // Node --check prints the input path and line before the source. Only
  // accept the number attached to the known script, never the following text.
  const stderr = failure?.cause?.stderr;
  const line = typeof stderr === 'string' && stderr.startsWith(source + ':')
    ? /^(\d+)\r?\n/.exec(stderr.slice(source.length + 1, source.length + 18))?.[1] : undefined;
  return { reason: line ? 'syntax' : 'compile', ...sourceLabel(root, source, Number(line)) };
}
