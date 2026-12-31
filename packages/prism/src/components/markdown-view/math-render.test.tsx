import { cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { MarkdownView } from './index.js';

afterEach(cleanup);

it('keeps completed KaTeX DOM in place as the message grows', async () => {
  const view = render(<MarkdownView math>First $x$</MarkdownView>);
  const annotation = await waitFor(() => {
    const element = view.container.querySelector('math annotation');
    expect(element?.textContent).toBe('x');
    return element;
  });
  view.rerender(<MarkdownView math>First $x$ and $y$</MarkdownView>);
  expect(view.container.querySelector('math annotation')).toBe(annotation);
  expect(view.container.querySelector('[data-tex="y"]')).not.toBeNull();
  view.rerender(<MarkdownView math>First $z$ and $y$</MarkdownView>);
  expect(view.container.querySelector('math annotation')?.textContent).toBe('z');
});

it('copies hard breaks and paragraphs with one TeX source per expression', async () => {
  const { container } = render(<MarkdownView math>{'First $x$  \nnext<br>line\n\nLast $y$'}</MarkdownView>);
  await waitFor(() => expect(container.querySelectorAll('[data-tex]')).toHaveLength(2));
  const root = container.firstElementChild!;
  const selection = document.getSelection()!;
  selection.selectAllChildren(root);
  const clipboardData = { setData: vi.fn() };
  try {
    fireEvent.copy(root, { clipboardData });
    expect(clipboardData.setData).toHaveBeenCalledWith('text/plain', 'First x\nnext\nline\n\nLast y');
  } finally {
    selection.removeAllRanges();
  }
});

it('preserves readable source and surrounding text if the renderer cannot load', async () => {
  vi.resetModules();
  vi.doMock('../research/formula.js', () => { throw new Error('chunk unavailable'); });
  try {
    const { MarkdownView: IsolatedView } = await import('./index.js');
    const { container } = render(<IsolatedView math>Before $x$ after</IsolatedView>);
    await waitFor(() => expect(container.querySelector('code')?.textContent).toBe('$x$'));
    expect(container.textContent).toBe('Before $x$ after');
  } finally {
    vi.doUnmock('../research/formula.js');
    vi.resetModules();
  }
});
