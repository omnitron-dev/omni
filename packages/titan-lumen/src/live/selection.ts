import { Errors } from '@omnitron-dev/titan/errors';
import type { LiveSelection, LiveSelectionUpdate, LumenEditableDocument } from '../types.js';
import { split } from './range.js';

export type Version = Pick<LiveSelection, 'revision' | 'hash'>;

export function sameVersion(a: Version, b: Version | null | undefined): boolean {
  return !!b && a.revision === b.revision && a.hash === b.hash;
}

const keys = new Set(['revision', 'hash', 'anchor', 'head']);

export function parseSelection(input: LiveSelectionUpdate): LiveSelection | null {
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
    Object.keys(input).some(key => key !== 'subscriptionId' && key !== 'selection'))
    throw Errors.badRequest('Expected a subscription ID and a selection');
  return input.selection === null ? null : checkedSelection(input.selection);
}

export function checkedSelection(selection: LiveSelection): LiveSelection {
  if (!selection || typeof selection !== 'object' || Array.isArray(selection) ||
    Object.keys(selection).some(key => !keys.has(key)))
    throw Errors.badRequest('Invalid live selection');
  const { revision, hash, anchor, head } = selection;
  if (!Number.isSafeInteger(revision) || revision < 0 || typeof hash !== 'string' || !/^[0-9a-f]{64}$/.test(hash) ||
    !Number.isSafeInteger(anchor) || anchor < 0 || !Number.isSafeInteger(head) || head < 0)
    throw Errors.badRequest('Expected a verified revision and two UTF-16 positions');
  return { revision, hash, anchor, head };
}

/** One shared, source-free boundary index per active document. Most Markdown
 * contains neither surrogate pairs nor CRLF and needs only its length. */
export class SelectionIndex implements Version {
  readonly revision: number;
  readonly hash: string;
  private readonly length: number;
  private readonly invalid?: Uint8Array;

  constructor({ revision, hash, content }: LumenEditableDocument) {
    this.revision = revision;
    this.hash = hash;
    this.length = content.length;
    if (!/[\r\uDC00-\uDFFF]/.test(content)) return;
    for (let at = 1; at < content.length; at++) {
      if (!split(content, at)) continue;
      this.invalid ??= new Uint8Array(Math.ceil(content.length / 8));
      this.invalid[at >> 3] = this.invalid[at >> 3]! | (1 << (at & 7));
    }
  }

  validate({ anchor, head }: LiveSelection): void {
    for (const at of [anchor, head]) {
      if (at > this.length || ((this.invalid?.[at >> 3] ?? 0) & (1 << (at & 7))))
        throw Errors.badRequest('Selection is outside the document or splits a Unicode character or CRLF');
    }
  }
}
