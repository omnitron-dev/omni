import { getSchema } from '@tiptap/core';
import { describe, expect, it } from 'vitest';
import { researchExtensions } from './extensions.js';
import { editorSource, hydrateSource } from './source.js';
import { toMarkdownOffset, toEditorPosition } from './visual-positions.js';

const schema = getSchema(researchExtensions());
const read = (source: string) => schema.nodeFromJSON(hydrateSource(source, schema));

describe('visual cursor coordinates', () => {
  it.each([
    ['## Alpha\r\nBeta\r\n\r\nBeta', 'Beta'],
    ['**Alpha** and *Alpha* then **Alpha**.', 'Alpha'],
    ['# Heading\n\n`x + 1` and `x + 1`', 'x + 1'],
    ['| A | B |\r\n|---|---|\r\n| same | same |', 'same'],
    ['- Point\n- Point\n- Point', 'Point'],
    ['> Theorem **proof**\n\n> proof', 'proof'],
    ['\uFEFFЗа $x$ следует теория 🔬.', 'теория'],
    ['a\\*b and **end**', 'b and'],
    ['```ts\nlet x = 1;\n```', 'let x'],
    ['---\ntitle: Theory\n---\n\n# Theory\n\nTheory', 'Theory'],
  ])('round-trips the correct occurrence of %s', (source, text) => {
    const doc = read(source);
    expect(editorSource(doc)).toBe(source);
    const index = source.lastIndexOf(text);
    const start = toEditorPosition(doc, index, true)!;
    const end = toEditorPosition(doc, index + text.length)!;
    expect(start).toBeTypeOf('number');
    expect(end).toBeTypeOf('number');
    expect(doc.textBetween(start, end)).toBe(text);
    expect(toMarkdownOffset(doc, start, true)).toBe(index);
    expect(toMarkdownOffset(doc, end)).toBe(index + text.length);
  });
  it('rejects split characters, markup and interiors of atoms, mapping the entire equation instead', () => {
    const source = '😀 $z+1$ foo\r\n\r\n**x**';
    const doc = read(source);
    expect(toEditorPosition(doc, 1)).toBeUndefined();
    expect(toMarkdownOffset(doc, 3)).toBeUndefined();
    expect(toEditorPosition(doc, source.indexOf('\n'))).toBeUndefined();
    expect(toEditorPosition(doc, source.indexOf('z'))).toBeUndefined();
    expect(toEditorPosition(doc, source.indexOf('**') + 1)).toBeUndefined();
    const left = toEditorPosition(doc, source.indexOf('$'), true)!;
    const right = toEditorPosition(doc, source.lastIndexOf('$') + 1)!;
    expect(doc.nodeAt(left)?.type.name).toBe('mathInline');
    expect(right).toBe(left + 1);
  });
});
