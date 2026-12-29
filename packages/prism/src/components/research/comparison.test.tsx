import { render, screen, fireEvent } from '@testing-library/react';
import { renderToString } from 'react-dom/server';
import { act } from 'react';
import { hydrateRoot } from 'react-dom/client';
import { createTheme, ThemeProvider } from '@mui/material/styles';
import { describe, expect, it, vi } from 'vitest';
import { ResearchComparison } from './comparison.js';
import type { ResearchChange } from './changes.js';

describe('ResearchComparison', () => {
  const first = { fromA: 2, toA: 3, fromB: 2, toB: 4 };
  const second = { fromA: 6, toA: 7, fromB: 7, toB: 7 };
  const revisions = { before: 'a x b y.', after: 'a 🐦 b .', changes: [first, second] };

  it('keeps a controlled review on its page until the parent accepts a change', () => {
    const a = 'a'.repeat(2049);
    const b = 'b'.repeat(2049);
    const ranges = [
      { fromA: 0, toA: a.length, fromB: 0, toB: 0 },
      { fromA: a.length + 1, toA: a.length + 1, fromB: 1, toB: b.length + 1 },
    ];
    const request = vi.fn();
    const view = (index: number) => (
      <ResearchComparison
        before={a + '|'}
        after={'|' + b}
        changes={ranges}
        changeIndex={index}
        onChangeIndexChange={request}
        renderChangeActions={(change, i) => (
          <button onClick={() => discuss(change, i)}>Discuss change</button>
        )}
      />
    );
    const discuss = vi.fn();
    const { rerender } = render(view(0));
    const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
    click('Previous change');
    click('Next part');
    click('Next part');
    click('Side by side');
    click('Discuss change');
    expect(discuss).toHaveBeenLastCalledWith(ranges[0], 0);
    expect(request).not.toHaveBeenCalled();
    const next = screen.getByRole('button', { name: 'Next change' });
    next.focus();
    fireEvent.click(next);
    expect(request).toHaveBeenCalledExactlyOnceWith(1, ranges[1]);
    expect(screen.getByRole('status')).toHaveTextContent('Change 1 of 2 · Part 2 of 2');
    rerender(view(1));
    expect(document.activeElement).toBe(next);
    expect(screen.getByRole('status')).toHaveTextContent('Change 2 of 2 · Part 1 of 2');
    click('Next change');
    click('Discuss change');
    expect(discuss).toHaveBeenLastCalledWith(ranges[1], 1);
    rerender(view(0));
    expect(screen.getByRole('status')).toHaveTextContent('Change 1 of 2 · Part 1 of 2');
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('binds actions on page three to the full second edit even when the first has identical text', () => {
    const left = 'a'.repeat(2047) + '🎓' + 'b'.repeat(2046) + '\r\nbefore';
    const right = 'x'.repeat(2047) + '🎓' + 'y'.repeat(2046) + '\r\nafter';
    const before = left + '|' + left;
    const after = right + '|' + right;
    const ranges = [
      { fromA: 0, toA: left.length, fromB: 0, toB: right.length },
      { fromA: left.length + 1, toA: before.length, fromB: right.length + 1, toB: after.length },
    ];
    const discuss = vi.fn();
    const request = vi.fn();
    const { container } = render(
      <ResearchComparison
        before={before}
        after={after}
        changes={ranges}
        changeIndex={1}
        onChangeIndexChange={request}
        renderChangeActions={(change, i) => <button onClick={() => discuss(change, i)}>Discuss</button>}
      />
    );
    const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
    click('Next part');
    click('Next part');
    expect(container.querySelector('ins')?.textContent).toBe('\r\nafter');
    click('Discuss');
    click('Side by side');
    expect(screen.getByRole('status')).toHaveTextContent('Change 2 of 2 · Part 3 of 3');
    click('Discuss');
    expect(discuss.mock.calls).toEqual([[ranges[1], 1], [ranges[1], 1]]);
    expect(request).not.toHaveBeenCalled();
  });

  it('starts at a referenced edit and isolates action state across edits but not layouts', () => {
    const request = vi.fn();
    const view = (initial: number) => (
      <ResearchComparison
        {...revisions}
        initialChangeIndex={initial}
        onChangeIndexChange={request}
        renderChangeActions={(change, i) => <input aria-label={`Note ${i} at ${change.fromB}-${change.toB}`} />}
      />
    );
    const { rerender } = render(view(1));
    const note = screen.getByRole('textbox', { name: 'Note 1 at 7-7' });
    fireEvent.change(note, { target: { value: 'Private draft' } });
    rerender(view(0));
    fireEvent.click(screen.getByRole('button', { name: 'Side by side' }));
    expect(screen.getByRole('textbox')).toHaveValue('Private draft');
    fireEvent.click(screen.getByRole('button', { name: 'Previous change' }));
    expect(request).toHaveBeenCalledExactlyOnceWith(0, first);
    expect(screen.getByRole('textbox', { name: 'Note 0 at 2-4' })).toHaveValue('');
  });

  it('never offers actions for invalid revisions or an empty comparison', () => {
    const renderChangeActions = vi.fn(() => <button>Discuss</button>);
    const { rerender } = render(
      <ResearchComparison {...revisions} after="invalid" renderChangeActions={renderChangeActions} />
    );
    expect(screen.getByRole('alert')).toBeVisible();
    rerender(<ResearchComparison before="" after="" changes={[]} renderChangeActions={renderChangeActions} />);
    expect(screen.getByRole('status')).toHaveTextContent('No changes');
    expect(renderChangeActions).not.toHaveBeenCalled();
  });

  it.each([
    [1, 'y'],
    [99, 'y'],
    [-1, 'x'],
    [Number.NaN, 'x'],
    [0.5, 'x'],
  ] as const)('safely renders the controlled change %s on the server', (changeIndex, expected) => {
    const html = renderToString(<ResearchComparison {...revisions} changeIndex={changeIndex} />);
    expect(html).toContain(`>${expected}</del>`);
  });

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
