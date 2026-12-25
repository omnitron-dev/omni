import { createRequire } from 'node:module';
import { expect, it } from 'vitest';
import { parseDocument } from '@omnitron-dev/lumen-ast';
import { defineLumenConfig } from '../config/define.js';
import { CorpusGraph } from '../corpus/graph.js';
import { buildStaticSite } from './ssg-engine.js';

const { JSDOM }: { JSDOM: new (html: string) => { window: Window } } = createRequire(import.meta.url)('jsdom');

async function renderPair(markdown: string, externalSsrStyles: boolean) {
  const graph = new CorpusGraph();
  graph.addDocument({
    id: 'sample', title: 'Sample', path: 'sample.md', hash: 'sample', anchors: [], mathObjects: [], backlinks: [],
    ast: await parseDocument('# Sample\n\n' + markdown),
  });
  const render = async (compactCodeLines?: boolean) => {
    const config = defineLumenConfig({ title: 'Sample', externalSsrStyles, compactCodeLines });
    const site = await buildStaticSite(graph, config, { clientAssets: new Map() });
    return new JSDOM(site.pages.get('/sample')!).window.document;
  };
  return { standard: await render(), compact: await render(true) };
}

it.each([false, true])('removes only line wrappers and preserves copy text, external styles = %s', async external => {
  const source = '\n\tconst value = "λ";  \n\n  console.log(value);\n';
  const unsafe = '</code></pre><script>bad()</script><img src=x onerror="bad()"> & \'';
  const { standard, compact } = await renderPair(
    '```ts\n' + source + '\n```\n\n```text\n' + unsafe + '\n```', external,
  );
  const blocks = compact.querySelectorAll('pre');
  expect(blocks).toHaveLength(2);
  expect(compact.querySelector('script, img, [onerror], [data-line], .line')).toBeNull();
  expect(compact.querySelector(external ? 'pre code span[data-lt]' : 'pre code span[style]')).not.toBeNull();
  for (const [index, value] of [source, unsafe].entries()) {
    const original = standard.querySelectorAll('pre')[index]!;
    const lines = original.querySelectorAll('code > span.line[data-line]');
    expect(lines).toHaveLength(value.split('\n').length);
    expect(blocks[index]!.dataset['code']).toBe(value);
    expect(blocks[index]!.textContent).toBe(value);
    for (const line of lines) line.replaceWith(...line.childNodes);
    expect(blocks[index]!.outerHTML).toBe(original.outerHTML);
  }
  standard.defaultView?.close();
  compact.defaultView?.close();
});

it('retains every line in annotated blocks, including undecorated neighbours', async () => {
  const markdown = [
    '```ts', 'a();', '// [!code focus]', 'b();', 'c(); // [!code ++]',
    'd(); // [!code --]', 'e(); // [!code highlight]', 'f();', '```',
    '', '```ts twoslash', 'const sample = 1;', '//    ^?', '```',
  ].join('\n');
  const { standard, compact } = await renderPair(markdown, true);
  const [directives, twoslash] = compact.querySelectorAll('pre');
  expect(directives!.querySelectorAll('code.has-focused-lines > .line')).toHaveLength(6);
  for (const [index, style] of ['focused', 'diff-add', 'diff-remove', 'highlighted'].entries()) {
    expect(directives!.querySelector(`.${style}[data-line="${index + 2}"]`)).not.toBeNull();
  }
  expect(directives!.dataset['code']).toBe('a();\nb();\nc();\nd();\ne();\nf();');
  expect(twoslash!.querySelector('.line[data-line="1"] [role="tooltip"]')).not.toBeNull();
  expect(twoslash!.dataset['code']).toBe('const sample = 1;');
  expect(compact.querySelector('article')!.innerHTML).toBe(standard.querySelector('article')!.innerHTML);
  standard.defaultView?.close();
  compact.defaultView?.close();
});
