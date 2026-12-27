import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { snapshot, verifyBase } from './draft-snapshot.js';
import { listResearchDrafts, openResearchDraft, type ResearchDraft } from './drafts.js';

const scope = { userId: 'author', corpusId: 'papers', docId: 'memo.md', slotId: 'tab' };
const content = 'Question 😀\r\n';
const hash = createHash('sha256').update(content).digest('hex');
const base = { revision: 5, content, hash };
const op = { from: 0, to: 8, patch: 'Answer', operationId: 'editor-1:42' };
const draft = {
  base,
  draft: 'Answer 😀\r\n',
  queue: [op],
  sent: op.operationId,
  limits: { maxDocumentBytes: 1024, maxPatchBytes: 512 },
} satisfies ResearchDraft;

describe('research draft checkpoints', () => {
  it('restores a display draft only at a matching CRLF-delimited source interval', () => {
    const text = 'Proof.\r\n\r\n$$$$\r\n x^{2} \r\n$$$$';
    const draft = {
      base: { content: text, revision: 0, hash: createHash('sha256').update(text).digest('hex') },
      draft: text,
      queue: [],
      formula: {
        display: true,
        editing: true,
        value: 'x^{',
        range: { from: text.indexOf('$'), to: text.length, initial: ' x^{2} ' },
      },
    };
    expect(snapshot(draft)).toStrictEqual(draft);
    draft.formula.range.initial = 'x^{2}';
    expect(() => snapshot(draft)).toThrow(TypeError);
  });

  it('stores an empty queue only for an exact, bounded private equation checkpoint', () => {
    const formula = {
      value: '\\frac{',
      display: false,
      editing: false,
      range: { from: 0, to: 8, initial: 'Question' },
    };
    const paper = { base, draft: content, queue: [], formula };
    const secret = { token: 'do not retain' };
    expect(
      snapshot({ ...paper, formula: { ...formula, ...secret, range: { ...formula.range, ...secret } } })
    ).toStrictEqual(paper);
    expect(snapshot({ ...paper, formula: { ...formula, value: '', range: null } }).formula?.range).toBeNull();
    for (const invalid of [
      { draft: content + '!' },
      { sent: 'missing' },
      { review: 'rejected' as const },
      { formula: { ...formula, value: '\ud800' } },
      { formula: { ...formula, value: 'a'.repeat(65537) } },
      { formula: { ...formula, range: { ...formula.range, initial: 'Mismatch' } } },
      { formula: { ...formula, range: { from: 10, to: 10, initial: '' } } },
      { formula: { ...formula, range: { from: 12, to: 12, initial: '' } } },
      { formula: { ...formula, range: { from: 16, to: 16, initial: '' } } },
      { formula: { ...formula, editing: true } },
    ])
      expect(() => snapshot({ ...paper, ...invalid })).toThrow(TypeError);
  });

  it('takes an exact copy with no extra transport or credential fields', async () => {
    const secret = { token: 'discard' };
    const input = {
      ...draft,
      ...secret,
      base: { ...base, ...secret },
      limits: { ...draft.limits, ...secret },
      queue: [{ ...op, ...secret }],
    };
    const saved = snapshot(input);
    input.queue[0]!.patch = 'changed';
    input.base.content = 'changed';
    input.limits.maxDocumentBytes = 1;
    expect(saved).toStrictEqual(draft);
    await verifyBase(saved);
    await expect(verifyBase({ ...saved, base: { ...base, content: 'wrong' } })).rejects.toThrow();
  });

  it('keeps an empty human merge distinct from no merge', () => {
    const conflict = { ...draft, review: 'conflict', merged: '' } as const;
    expect(snapshot(conflict)).toStrictEqual(conflict);
    expect(snapshot(draft)).not.toHaveProperty('merged');
  });

  it.each([
    { base: { ...base, revision: -1 } },
    { base: { ...base, hash: 'not-a-hash' } },
    { limits: { ...draft.limits, maxPatchBytes: Infinity } },
    { sent: 'unknown' },
    { queue: [] },
    { queue: [op, op] },
    { queue: [{ ...op, patch: '\0' }] },
    { queue: [{ ...op, from: 99 }] },
    { queue: [{ ...op, to: 1.5 }] },
    { queue: [{ ...op, operationId: 'invalid id' }] },
    { merged: 'outside a review' },
    { draft: '\ud800' },
  ])('rejects malformed checkpoint %#', (change) => {
    expect(() => snapshot({ ...draft, ...change })).toThrow(TypeError);
  });

  it('bounds UTF-8 bytes and total queued edits, not just UTF-16 length', () => {
    const tooMuch = 'я'.repeat(4 * 1024 * 1024 + 1);
    expect(() => snapshot({ ...draft, draft: tooMuch })).toThrow();
    expect(() => snapshot({ ...draft, queue: Array(4097).fill(op) })).toThrow();
    expect(() => snapshot({ ...draft, queue: [op, { ...op, operationId: 'two', patch: tooMuch.slice(1) }] })).toThrow();
  });

  it('rejects missing scope components and never reports a fallback as durable storage', async () => {
    vi.stubGlobal('indexedDB', undefined);
    try {
      for (const name of Object.keys(scope))
        await expect(openResearchDraft({ ...scope, [name]: '' })).rejects.toThrow(TypeError);
      await expect(listResearchDrafts(scope)).rejects.toThrow('IndexedDB');
      await expect(openResearchDraft(scope)).rejects.toThrow('IndexedDB');
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
