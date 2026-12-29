import { fromMarkdown } from 'mdast-util-from-markdown';
import { gfmFromMarkdown } from 'mdast-util-gfm';
import { gfm } from 'micromark-extension-gfm';
import { describe, expect, it } from 'vitest';
import { documentGfm } from '../src/compiler/document-gfm.js';

const paragraph = 'A deliberately ordinary paragraph with 123, π and 🦊.\r\n'.repeat(24);
const parse = (source: string, extension: ReturnType<typeof gfm>) =>
  fromMarkdown(source, { extensions: [extension], mdastExtensions: [gfmFromMarkdown()] });

describe('GFM literal dispatch', () => {
  it('skips futile attempts on prose without changing later fragments', () => {
    const reference = gfm();
    const ordinary = documentGfm(paragraph);
    const email = documentGfm(paragraph + 'a+b@example.org');
    for (const [key, name] of Object.entries({ 97: 'emailAutolink', 104: 'protocolAutolink', 119: 'wwwAutolink' })) {
      const rule = expect.objectContaining({ name });
      expect(reference.text?.[key]).toContainEqual(rule);
      expect(email.text?.[key]).toContainEqual(rule);
      expect(ordinary.text?.[key] ?? []).not.toContainEqual(rule);
    }
  });

  it.each([
    'plain text ending in... 0123_foo-bar+baz',
    'www.example.org/path_(ok) and WWW.Example.org!',
    'https://example.org/a and HTTP://example.org/b',
    '~~https://example.org~~ [example](https://example.org) www.example.org',
    'a+b@example.org and <editor@example.org>',
    'editor&#64;example.org and h&#116;tps&#58;//example.org and www&#46;example.org',
    'a\\@example.org `www.example.org`',
    '- [x] list\n- [ ] pending\n\nText[^1]\n\n[^1]: note',
    '| Column | Next |\n| --- | --- |\n| ~~gone~~ | 42 |',
    'a\n---\n\nAn ordinary heading\n===\n\n**bold** _emphasis_',
  ])('matches the full syntax and all source positions for %s', suffix => {
    const source = paragraph + '\r\n' + suffix;
    expect(parse(source, documentGfm(source))).toEqual(parse(source, gfm()));
  });
});
