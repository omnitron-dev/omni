import { expect, it } from 'vitest';
import { DocumentAnchors } from '../src/ast/document-anchors.js';
import { generateMathAnchor, parseDocumentSync } from '../src/index.js';

it('preserves free suffixes, reserved IDs and collisions across nested JSX fragments', () => {
  const source = [
    '## Доказательство',
    '## Дополнение {#доказательство-2}',
    '<Outer>\r\n  ## Доказательство\r\n\r\n  <Inner>\r\n    ## Доказательство\r\n  </Inner>\r\n</Outer>',
    '## Доказательство',
    '## Повтор {#доказательство-3}',
    '## Доказательство 3',
  ].join('\r\n\r\n');
  const doc = parseDocumentSync(source);
  expect(doc.toc.map((entry) => entry.id)).toEqual([
    'доказательство',
    'доказательство-2',
    'доказательство-1',
    'доказательство-3',
    'доказательство-4',
    'доказательство-3',
    'доказательство-3-1',
  ]);
  expect(doc.diagnostics).toEqual([
    { code: 'LUMEN_DUPLICATE_ANCHOR', severity: 'error', message: 'Duplicate heading anchor: доказательство-3' },
  ]);
  expect(parseDocumentSync('## Доказательство').toc[0]?.id).toBe('доказательство');
});

it('keeps the first heading suffix free even if math already allocated the second', () => {
  const lemma = ':::lemma{title="Оценка"}\nx\n:::';
  const heading = '## Lemma Оценка';
  const doc = parseDocumentSync([lemma, lemma, heading, heading, lemma, heading].join('\n\n'));
  expect(doc.children.map((node) => node.id)).toEqual([
    'lemma-оценка',
    'lemma-оценка-2',
    'lemma-оценка-1',
    'lemma-оценка-3',
    'lemma-оценка-4',
    'lemma-оценка-5',
  ]);
  expect(doc.diagnostics).toEqual([]);
});

it('uses the actual contents of a caller-owned set after deletions', () => {
  const used = new Set(['lemma-x', 'lemma-x-2']);
  const next = () => generateMathAnchor('lemma', { title: 'X' }, 1, used);
  expect(next()).toBe('lemma-x-3');
  used.delete('lemma-x-2');
  expect(next()).toBe('lemma-x-2');
  expect(generateMathAnchor('lemma', { id: 'reserved' }, 2, used)).toBe('reserved');
  expect(used.has('reserved')).toBe(true);
});

it('bounds occupied-ID lookups linearly when headings and math use the same base', () => {
  class CountedSet extends Set<string> {
    probes = 0;
    override has(id: string) {
      this.probes++;
      return super.has(id);
    }
  }
  const used = new CountedSet();
  const ids = new DocumentAnchors(used);
  for (let i = 0; i < 1000; i++) {
    ids.math('lemma', { title: 'X' }, i + 1);
    ids.heading('lemma-x', false);
  }
  expect(used.size).toBe(2000);
  expect(used.probes).toBeLessThanOrEqual(3 * used.size);
});
