import type { ResearchEdit, ResearchEditLimits } from './collaboration.js';
import { matches } from '../research/changes.js';
import { formulaCheckpoint, loadFormula, type FormulaCheckpoint } from './formula-source.js';
import type { ReviewOrigin, ResearchMergeDecisions } from './merge.js';

/** An exact local editing checkpoint. A lost response must retain its original operation ID. */
export interface ResearchDraft {
  readonly base: { readonly content: string; readonly revision: number; readonly hash: string };
  readonly draft: string;
  readonly queue: readonly (ResearchEdit & { readonly operationId: string })[];
  readonly sent?: string;
  readonly review?: 'conflict' | 'rejected';
  readonly origin?: ReviewOrigin;
  readonly decisions?: ResearchMergeDecisions;
  readonly merged?: string;
  readonly limits?: ResearchEditLimits;
  /** Unapplied input, never a document operation. A null range is copy-only. */
  readonly formula?: FormulaCheckpoint;
}

const maxBytes = 8 * 1024 * 1024;
const maxEdits = 4096;
export const draftCapacity = Object.freeze({ maxBytes, maxEdits });
const encoder = new TextEncoder();

function check(condition: unknown): asserts condition {
  if (!condition) throw new TypeError('Invalid research draft');
}

function textBytes(value: string, limit = maxBytes) {
  check(typeof value === 'string' && value.length <= limit && !/[\0\uD800-\uDFFF]/u.test(value));
  const bytes = encoder.encode(value).byteLength;
  check(bytes <= limit);
  return bytes;
}

// Copy only the wire fields. Neither a host's transport nor its credentials
// belong in structured storage. Check on both sides of the IndexedDB boundary.
export function snapshot(value: ResearchDraft): ResearchDraft {
  const { base, draft, queue, review, sent, merged, limits } = value;
  const { revision, hash, content } = base;
  check(Number.isSafeInteger(revision) && revision >= 0);
  check(typeof hash === 'string' && /^[0-9a-f]{64}$/.test(hash));
  textBytes(content);
  textBytes(draft);
  const formula = value.formula === undefined ? undefined : formulaCheckpoint(loadFormula(value.formula, draft));
  check(Array.isArray(queue) && queue.length <= maxEdits);
  if (!queue.length) check(formula && content === draft && review === undefined && sent === undefined);
  const pending: ResearchDraft['queue'][number][] = [];
  const ids = new Set<string>();
  let remaining = maxBytes;
  for (const { operationId, from, to, patch } of queue) {
    check(typeof operationId === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(operationId));
    check(!ids.has(operationId));
    ids.add(operationId);
    check(Number.isSafeInteger(from) && Number.isSafeInteger(to) && from >= 0 && from <= to && to <= maxBytes);
    remaining -= textBytes(patch, remaining);
    pending.push({ operationId, from, to, patch });
  }
  check(sent === undefined || sent === pending[0]?.operationId);
  check(review === undefined || review === 'conflict' || review === 'rejected');
  let origin: ReviewOrigin | undefined;
  if (value.origin !== undefined) {
    const { content: original, hash: digest, revision: initial, changes } = value.origin;
    check(review === 'conflict' && Number.isSafeInteger(initial) && initial >= 0 && initial < revision);
    check(typeof digest === 'string' && /^[0-9a-f]{64}$/.test(digest));
    textBytes(original);
    check(Array.isArray(changes) && changes.length <= maxEdits && matches(original, content, changes));
    origin = {
      content: original,
      hash: digest,
      revision: initial,
      changes: changes.map(({ fromA, toA, fromB, toB }) => ({ fromA, toA, fromB, toB })),
    };
  }
  let decisions: ResearchMergeDecisions | undefined;
  if (value.decisions !== undefined) {
    const { revision: head, choices } = value.decisions;
    check(review === 'conflict' && merged !== undefined && Number.isSafeInteger(head) && head >= 0 && head <= revision);
    check(Array.isArray(choices) && choices.length > 0 && choices.length <= maxEdits);
    const items = Array.from(choices);
    check(items.every((item) => item === null || item === 'local' || item === 'saved' || item === 'both'));
    decisions = { revision: head, choices: items };
  }
  if (merged !== undefined) {
    check(review !== undefined);
    textBytes(merged);
  }
  const budgets =
    limits === undefined
      ? undefined
      : {
          maxDocumentBytes: limits.maxDocumentBytes,
          maxPatchBytes: limits.maxPatchBytes,
        };
  if (budgets) {
    for (const limit of Object.values(budgets)) check(Number.isSafeInteger(limit) && limit > 0 && limit <= maxBytes);
  }
  return {
    base: { revision, hash, content },
    draft,
    queue: pending,
    ...(review !== undefined && { review }),
    ...(origin && { origin }),
    ...(decisions && { decisions }),
    ...(merged !== undefined && { merged }),
    ...(sent !== undefined && { sent }),
    ...(budgets && { limits: budgets }),
    ...(formula && { formula }),
  };
}

async function verifySource(base: ResearchDraft['base']) {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(base.content)));
  check(base.hash === Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join(''));
}

export async function verifyBase({ base, origin }: ResearchDraft) {
  await verifySource(base);
  if (origin) await verifySource(origin);
}
