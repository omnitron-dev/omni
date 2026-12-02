import type { Writable } from 'node:stream';
import type { EntryData } from 'tar';

export function inspectTarMembers(select: (entry: EntryData) => void | {
  retain?: boolean;
  finish(sha256: string, content: Buffer | undefined): void;
}): Writable;
