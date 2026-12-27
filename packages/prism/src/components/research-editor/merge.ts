import { matches, type ResearchChange } from '../research/changes.js';
import type { ResearchEdit } from './collaboration.js';

/** Common ancestor and the composed, exact ranges from it to the server head. */
export interface ReviewOrigin {
  readonly content: string;
  readonly hash: string;
  readonly revision: number;
  readonly changes: readonly ResearchChange[];
}

export interface ResearchConflict {
  readonly original: string;
  readonly local: string;
  readonly saved: string;
  readonly from: number;
  readonly to: number;
}

export type ResearchChoice = 'local' | 'saved' | 'both';
export interface ResearchMergeDecisions {
  readonly revision: number;
  readonly choices: readonly (ResearchChoice | null)[];
}

export interface ResearchMergePlan {
  readonly revision: number;
  readonly conflicts: readonly ResearchConflict[];
  /** Local text is the preview for undecided overlaps. Never sends an edit. */
  compose(choices: readonly (ResearchChoice | null)[]): string | undefined;
}

const shift = (c?: ResearchChange) => (c ? c.toB - c.toA : 0);

// Compose A→B and one subsequent splice B→C. Preserve exact operation
// boundaries even for identical words. An edit inside a prior replacement
// owns its entire original range. Never infer authorship from a text diff.
export function extendChanges(changes: readonly ResearchChange[], edit: ResearchEdit): ResearchChange[] {
  const { from, to, patch } = edit;
  let left = 0;
  while (left < changes.length && changes[left]!.toB <= from) left++;
  let right = left;
  while (right < changes.length && changes[right]!.fromB < to) right++;
  const delta = patch.length - (to - from);
  const first = changes[left],
    last = changes[right - 1];
  const fromB = right > left ? Math.min(from, first!.fromB) : from;
  const end = right > left ? Math.max(to, last!.toB) : to;
  const fromA = fromB - shift(changes[left - 1]);
  const toA = end - shift(last);
  const next = changes.slice(0, left);
  if (fromA !== toA || fromB !== end + delta) next.push({ fromA, toA, fromB, toB: end + delta });
  for (let i = right; i < changes.length; i++) {
    const item = changes[i]!;
    next.push({ ...item, fromB: item.fromB + delta, toB: item.toB + delta });
  }
  return next;
}

const crossesBreak = (a: string, b: string) => a.endsWith('\r') && b.startsWith('\n');

export function planMerge(
  origin: ReviewOrigin,
  draft: string,
  queue: readonly ResearchEdit[],
  saved: string
): ResearchMergePlan | undefined {
  const base = origin.content;
  const local = queue.reduce<ResearchChange[]>(extendChanges, []);
  if (!matches(base, draft, local) || !matches(base, saved, origin.changes)) return undefined;
  const ranges = [
    ...origin.changes.map((change) => ({ change, side: 'saved' as const })),
    ...local.map((change) => ({ change, side: 'local' as const })),
  ].sort((a, b) => a.change.fromA - b.change.fromA || a.change.toA - b.change.toA);
  const conflicts: ResearchConflict[] = [];
  const chunks: (string | ResearchConflict)[] = [];
  const offsets = { local: 0, saved: 0 };
  let at = 0;
  for (let i = 0; i < ranges.length;) {
    const { fromA: from } = ranges[i]!.change;
    chunks.push(base.slice(at, from));
    // Coalesce only intersecting ranges, including a long replacement
    // intersecting several smaller edits. Boundary inserts stay outside.
    const start = { ...offsets };
    let to = from;
    do {
      const { change, side } = ranges[i++]!;
      to = Math.max(to, change.toA);
      offsets[side] = shift(change);
    } while (i < ranges.length && ranges[i]!.change.fromA < to);
    const a = draft.slice(from + start.local, to + offsets.local);
    const b = saved.slice(from + start.saved, to + offsets.saved);
    const original = base.slice(from, to);
    if (a === b || b === original) chunks.push(a);
    else if (a === original) chunks.push(b);
    else {
      const conflict = Object.freeze({ original, local: a, saved: b, from, to });
      chunks.push(conflict);
      conflicts.push(conflict);
    }
    at = to;
  }
  chunks.push(base.slice(at));
  return {
    revision: origin.revision,
    conflicts: Object.freeze(conflicts),
    compose(choices) {
      let index = 0;
      const parts: string[] = [];
      for (const chunk of chunks) {
        const choice = typeof chunk === 'string' ? undefined : choices[index++];
        if (typeof chunk !== 'string' && choice === 'both' && crossesBreak(chunk.saved, chunk.local)) return undefined;
        const part =
          typeof chunk === 'string'
            ? chunk
            : choice === 'saved'
              ? chunk.saved
              : choice === 'both'
                ? chunk.saved + chunk.local
                : chunk.local;
        if (!part) continue;
        if (parts.length && crossesBreak(parts[parts.length - 1]!, part)) return undefined;
        parts.push(part);
      }
      return parts.join('');
    },
  };
}
