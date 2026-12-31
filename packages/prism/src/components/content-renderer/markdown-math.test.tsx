import { cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { Markdown, type MarkdownProps } from './index.js';
import { MarkdownView } from '../markdown-view/index.js';

afterEach(cleanup);

const props = { compact: true, embeddedMedia: 'text', math: true } satisfies Omit<MarkdownProps, 'children'>;

it('opts into complete expressions without replacing the message root', async () => {
  const source = 'Площадь $πr^2$';
  const view = render(<Markdown compact embeddedMedia="text">{source}</Markdown>);
  const root = view.container.firstChild;
  expect(root?.textContent).toBe(source);
  view.rerender(<Markdown {...props}>{source}</Markdown>);
  await waitFor(() => expect(view.container.querySelector('math annotation')?.textContent).toBe('πr^2'));
  expect(view.container.firstChild).toBe(root);
});

it.each([
  ['$$x^2$$', 'x^2', true],
  ['$$\nx^2\n$$', 'x^2', true],
  ['$$\r\nx^2\r\n$$', 'x^2', true],
  ['$$x\n+y$$', 'x\n+y', true],
  ['> $$x\n> + y$$', 'x\n+ y', true],
  ['$$x\n+y\n$$', 'x\n+y', true],
  ['\\(x^2\\)', 'x^2', false],
  ['\\[x^2\\]', 'x^2', true],
  ['\\[x\n+y\\]', 'x\n+y', true],
  ['~~~tex\nx^2\n~~~', 'x^2', true],
  ['~~~math\nx^2\n~~~', 'x^2', true],
  ['~~~latex\nx^2\n~~~', 'x^2', true],
] as const)('renders %s with the shared math renderer', async (source, tex, block) => {
  const { container } = render(<MarkdownView {...props}>{source}</MarkdownView>);
  await waitFor(() => expect(container.querySelector('math annotation')?.textContent).toBe(tex));
  expect(!!container.querySelector('.katex-display')).toBe(block);
});

it.each(['$x', '$$', '$$\nx', '\\(x', '\\[x', '~~~math\nx'])('keeps incomplete %s inert', (start) => {
  const source = start + ' [go](https://example.org) <img src="/sample.png">';
  const { container } = render(<Markdown {...props}>{source}</Markdown>);
  expect(container.textContent).toBe(source);
  expect(container.querySelector('math, img, a')).toBeNull();
});

it('leaves code, prices and escaped dollars alone', () => {
  const text = '$20 и $35, \\$x\\$ and `$y$`\n\n~~~js\nconst value = "$x$";\n~~~';
  const { container } = render(<Markdown {...props}>{text}</Markdown>);
  expect(container.textContent).toContain('$20 и $35, $x$ and $y$');
  expect(container.querySelector('pre code')?.textContent).toContain('"$x$"');
  expect(container.querySelector('math')).toBeNull();
});

it('keeps prices separate from later expressions and ordinary Markdown', async () => {
  const source = '$20 and $x^2$ then $y$ and $2 + 3$. $2.50, `$35` [help](https://example.org). $10 **today**';
  const { container } = render(<Markdown {...props}>{source}</Markdown>);
  await waitFor(() => expect(Array.from(container.querySelectorAll('math annotation'), item => item.textContent))
    .toEqual(['x^2', 'y', '2 + 3']));
  expect(container.querySelector('strong')?.textContent).toBe('today');
  expect(container.querySelector('code')?.textContent).toBe('$35');
  expect(container.querySelector('a')?.textContent).toBe('help');
});

it.each(['$$x\n+y$$', '$$\nx\n+y$$', '$$x\n+y\n$$', '$$\nx\n+ y\n$$', '$$\nx\n\n+ y$$'])(
  'keeps a completed display when the next Markdown chunk follows %s', async expression => {
    const view = render(<MarkdownView {...props}>{expression}</MarkdownView>);
    const formula = () => view.container.querySelector('.katex-display annotation')?.textContent;
    await waitFor(() => expect(formula()).toBe(expression.slice(2, -2).trim()));
    view.rerender(<MarkdownView {...props}>{expression + '\n**Next** $z$'}</MarkdownView>);
    expect(formula()).toBe(expression.slice(2, -2).trim());
    expect(view.container.querySelector('strong')?.textContent).toBe('Next');
    expect(view.container.querySelectorAll('math annotation')).toHaveLength(2);
  }
);

it('preserves rejected source and denies TeX, HTML and Markdown media in private text', async () => {
  const expression = '$\\unknowncommand{x}$';
  const source = [expression, '$\\href{https://example.org}{link}$', '$\\includegraphics{/file.png}$',
    '<img src="/file.png">', '![alt](/file.png)', '$x^2$'].join(' ');
  const { container } = render(<Markdown {...props}>{source}</Markdown>);
  await waitFor(() => expect(container.querySelector('.prism-research__invalid-math')?.textContent).toBe(expression));
  expect(container.querySelector('[data-tex="x^2"] math')).not.toBeNull();
  expect(container.querySelector('a, img, script, iframe')).toBeNull();
});

it('preserves source over the shared formula limit', () => {
  const text = '$' + 'x'.repeat(20_001) + '$';
  const { container } = render(<Markdown {...props}>{text}</Markdown>);
  expect(container.textContent).toBe(text);
  expect(container.querySelector('math')).toBeNull();
});
