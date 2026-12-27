import { render, screen, fireEvent } from '@testing-library/react';
import { renderToString } from 'react-dom/server';
import { act } from 'react';
import { hydrateRoot } from 'react-dom/client';
import { createTheme, ThemeProvider } from '@mui/material/styles';
import { describe, expect, it } from 'vitest';
import { ResearchComparison } from './comparison.js';
import type { ResearchChange } from './changes.js';

describe('ResearchComparison', () => {
  const first = { fromA: 2, toA: 3, fromB: 2, toB: 4 };
  const second = { fromA: 6, toA: 7, fromB: 7, toB: 7 };
  const revisions = { before: 'a x b y.', after: 'a 🐦 b .', changes: [first, second] };
  it('reviews only the selected edit, preserving focus and exact unchanged context', () => {
    const { container } = render(<ResearchComparison {...revisions} />);
    expect(container.querySelector('ins')?.textContent).toBe('🐦');
    expect(container.querySelector('del')?.textContent).toBe('x');
    expect(container.querySelectorAll('pre')).toHaveLength(2);
    expect(container.textContent).not.toContain(' b y');
    const next = screen.getByRole('button', { name: 'Next change' });
    next.focus();
    fireEvent.click(next);
    expect(screen.getByRole('status').textContent).toContain('2 of 2');
    expect(next.getAttribute('aria-disabled')).toBe('true');
    expect(document.activeElement).toBe(next);
    fireEvent.click(next);
    expect(container.querySelector('del')?.textContent).toBe('y');
    expect(container.querySelector('ins')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Side by side' }));
    expect(container.querySelectorAll('pre')).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: 'Previous change' }));
    expect(container.querySelector('pre')?.textContent).toBe('a x🐦 b …');
  });

  it.each([
    { side: 'Before', short: '', active: 'ins' },
    { side: 'After', short: '', active: 'del' },
    { side: 'Before', short: 'X', active: 'ins' },
    { side: 'After', short: 'X', active: 'del' },
  ])('keeps the $side anchor for "$short" and marks later parts as exhausted', ({ side, short, active }) => {
    const long = 'Y'.repeat(4097);
    const left = side === 'Before' ? short : long;
    const right = side === 'After' ? short : long;
    const endOfChange = 'На этой стороне больше нет изменений';
    const { container } = render(
      <ResearchComparison
        before={`p${left}z`}
        after={`p${right}z`}
        changes={[{ fromA: 1, toA: left.length + 1, fromB: 1, toB: right.length + 1 }]}
        labels={{ endOfChange }}
      />
    );
    const column = () => screen.getByText(side).parentElement!;
    expect(column().querySelector('code')?.textContent).toBe(`p${short}…`);
    const next = screen.getByRole('button', { name: 'Next part' });
    fireEvent.click(next);
    expect(column().querySelector('pre')).toBeNull();
    expect(column()).toContainElement(screen.getByText(endOfChange));
    expect(container.querySelector(active)?.textContent).toBe('Y'.repeat(2048));
    fireEvent.click(next);
    expect(column()).toContainElement(screen.getByText(endOfChange));
    expect(container.querySelector('code')?.textContent).toBe('…Yz');
    fireEvent.click(screen.getByRole('button', { name: 'Side by side' }));
    expect(screen.queryByText(endOfChange)).toBeNull();
    expect(container.querySelector('code')?.textContent).toBe('…Yz');
  });

  it('hydrates in dark mode and keeps repeated text distinct without evaluating Markdown', async () => {
    const tree = (
      <ThemeProvider theme={createTheme({ palette: { mode: 'dark' } })}>
        <ResearchComparison
          before={'\nα α'}
          after={'\nα $x$'}
          changes={[{ fromA: 3, toA: 4, fromB: 3, toB: 6 }]}
          defaultLayout="inline"
          labels={{ title: 'Изменения' }}
        />
      </ThemeProvider>
    );
    const host = document.createElement('div');
    host.innerHTML = renderToString(tree);
    const original = host.querySelector('section');
    const errors: unknown[] = [];
    const root = await act(async () => hydrateRoot(host, tree, { onRecoverableError: (error) => errors.push(error) }));
    expect(errors).toEqual([]);
    expect(host.querySelector('section')).toBe(original);
    expect(original?.getAttribute('aria-label')).toBe('Изменения');
    expect(host.querySelector('pre')?.textContent).toBe('\nα α$x$');
    await act(async () => root.unmount());
  });

  it('declines stale, missing, overlapping or out-of-bounds ranges and partial UTF-16 units', () => {
    for (const changes of [
      [],
      [second, first],
      [first, first],
      [first],
      [{ ...first, toB: 3 }, second],
      [{ ...first, fromA: -1 }, second],
      [first, { ...second, toA: 9 }],
      [{ ...first, toA: NaN }, second],
      [{ ...first, toA: 2.2 }, second],
    ]) {
      expect(renderToString(<ResearchComparison {...revisions} changes={changes} />)).toContain('role="alert"');
    }
    const crlf: ResearchChange[] = [{ fromA: 1, toA: 2, fromB: 1, toB: 1 }];
    expect(renderToString(<ResearchComparison before={'\r\n'} after={'\r'} changes={crlf} />)).toContain(
      'role="alert"'
    );
    expect(renderToString(<ResearchComparison before="same" after="same" changes={[]} />)).toContain('No changes');
  });

  it('renders bounded windows of large edits, preserving every character and escaping markup on SSR', () => {
    const text = 'X'.repeat(2047) + '🐦' + 'Y'.repeat(2046) + '\r\n<script>alert(1)</script>';
    const prefix = 'p'.repeat(1000000);
    const props = {
      before: prefix,
      after: prefix + text,
      changes: [{ fromA: prefix.length, toA: prefix.length, fromB: prefix.length, toB: prefix.length + text.length }],
    };
    const html = renderToString(<ResearchComparison {...props} />);
    expect(html).not.toContain('p'.repeat(129));
    const { container } = render(<ResearchComparison {...props} />);
    const values = [];
    for (let i = 1; i <= 3; i++) {
      const current = container.querySelector('ins')?.textContent ?? '';
      expect(current).not.toMatch(/\r$|[\ud800-\udbff]$/);
      expect(screen.getByRole('status').textContent).toContain(`Part ${i} of 3`);
      values.push(current);
      fireEvent.click(screen.getByRole('button', { name: 'Next part' }));
    }
    expect(values.join('')).toBe(text);
    expect(container.querySelector('script')).toBeNull();
  });
});
