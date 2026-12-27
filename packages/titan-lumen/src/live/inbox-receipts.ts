import type { LiveEditSignal, LiveInboxItem, LiveReadReceipt } from '../types.js';
import { DIGEST, sha256 } from './channels.js';

export type ReadSignal = Extract<LiveEditSignal, { type: 'inbox-read' }>;

/** Both views already have these coordinates, including document-local reads
 * before the corpus inbox has been opened. Never send a cursor to the bus. */
export function readReceipt(docId: string, threadId: number | null, version: number,
  kind?: 'reminder' | 'escalation'): LiveReadReceipt {
  return {
    document: sha256(docId), discussion: threadId !== null,
    receipt: sha256(JSON.stringify([docId, threadId, version, ...(kind ? [kind] : [])])),
  };
}

export function itemReceipt(item: LiveInboxItem): LiveReadReceipt {
  return readReceipt(item.docId, item.kind === 'workflow' ? null : item.threadId, item.version,
    item.kind !== 'workflow' ? undefined : item.escalation ? 'escalation' : item.reminder ? 'reminder' : undefined);
}

const digest = (value: unknown) => typeof value === 'string' && DIGEST.test(value);

export function validRead(signal: ReadSignal) {
  return Object.keys(signal).length === 4 && digest(signal.author) &&
    Array.isArray(signal.items) && signal.items.length > 0 && signal.items.length <= 50 &&
    signal.items.every(item => item && Object.keys(item).length === 3 && digest(item.document) &&
      digest(item.receipt) && typeof item.discussion === 'boolean') &&
    new Set(signal.items.map(item => item.receipt)).size === signal.items.length;
}
