import { createRef, StrictMode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { ResearchDocument, type ResearchDocumentHandle, type ResearchTextProjector } from './index.js';

function select(text: Node, from: number, to: number) {
  const range = document.createRange();
  range.setStart(text, from);
  range.setEnd(text, to);
  return range;
}

// A fixture adapter with one known correspondence. All other intervals are unavailable.
function fixture(input: string, value: string, offset: number, from = 0, to = value.length) {
  const exact = {
    kind: 'exact' as const,
    text: { from, to },
    source: { from: offset + from, to: offset + to },
  };
  const projectTextRange = vi.fn<ResearchTextProjector>((source, leaf, rendered, space, range) => {
    if (
      source === input &&
      leaf.type === 'text' &&
      leaf.value === value &&
      rendered === value &&
      leaf.position.start.offset === offset &&
      leaf.position.end.offset === offset + value.length &&
      range.from === exact[space].from &&
      range.to === exact[space].to
    )
      return exact;
    return { kind: 'unavailable', reason: 'transformed' };
  });
  return {
    selection: { label: 'Manuscript', revision: 'paper:1', projectTextRange },
    ref: createRef<ResearchDocumentHandle>(),
    source: input,
  };
}

describe('ResearchDocument selection', () => {
  it('renders an inert Docusaurus title during SSR and selects its body in the original BOM-prefixed input', () => {
    const input = '\uFEFF:::tip <i>🌊</i>\r\n**Wave**\r\n:::\r\n\r\nWave';
    const offset = input.indexOf('Wave');
    const props = fixture(input, 'Wave', offset);
    const article = <ResearchDocument {...props} documentId="doc" sourceProfile="docusaurus" />;
    const html = renderToStaticMarkup(article);
    expect(html).toContain('data-kind="tip"');
    expect(html).toContain('&lt;i&gt;🌊&lt;/i&gt;');
    expect(html).not.toContain('<i>');
    const { container } = render(article);
    const node = container.querySelector('aside strong span')!.firstChild!;
    const origin = { revision: 'paper:1', from: offset, to: offset + 4 };
    expect(props.ref.current!.toSourceRange(select(node, 0, 4))).toEqual(origin);
    expect(props.ref.current!.toDomRange(origin)?.startContainer).toBe(node);
    expect(props.ref.current!.focusSourceRange(origin)).toBe(true);
    expect(props.ref.current!.toDomRange({ ...origin, from: 8, to: 9 })).toBeUndefined();
  });

  it('binds the right occurrence through marks and restores keyboard focus and selection', () => {
    const input = '\uFEFF---\r\ntitle: α😀\r\n---\r\n\r\nα😀 [**α😀**](./proof) α😀';
    const offset = input.indexOf('**') + 2;
    const props = fixture(input, 'α😀', offset, 1, 3);
    const { container } = render(
      <StrictMode>
        <button>Quote</button>
        <ResearchDocument {...props} />
      </StrictMode>
    );
    const reader = screen.getByRole('region', { name: 'Manuscript' });
    expect(reader).toHaveAttribute('tabindex', '-1');
    const text = container.querySelector('strong span')!.firstChild!;
    expect(text.parentElement?.closest('a')).toHaveAttribute('href', './proof');
    const handle = props.ref.current!;
    const source = { revision: 'paper:1', from: offset + 1, to: offset + 3 };
    expect(handle.toSourceRange(select(text, 1, 3))).toEqual(source);
    expect(handle.toDomRange(source)?.startContainer).toBe(text);
    expect(handle.toDomRange(source)?.toString()).toBe('😀');
    expect(handle.toSourceRange(select(text, 1, 2))).toBeUndefined();
    screen.getByText('Quote').focus();
    expect(handle.focusSourceRange(source)).toBe(true);
    expect(reader).toHaveFocus();
    expect(document.getSelection()?.toString()).toBe('😀');
    expect(document.getSelection()?.anchorNode).toBe(text);
  });

  it('excludes Docusaurus anchor syntax and the generated table of contents', () => {
    const input = '## Theorem {#result}';
    const props = fixture(input, 'Theorem', 3);
    const { container } = render(<ResearchDocument {...props} contents sourceProfile="docusaurus" documentId="book" />);
    const text = container.querySelector('#book-result span')!.firstChild!;
    const handle = props.ref.current!;
    const source = { revision: 'paper:1', from: 3, to: 10 };
    expect(handle.toSourceRange(select(text, 0, 7))).toEqual(source);
    expect(handle.toDomRange(source)?.toString()).toBe('Theorem');
    expect(handle.toDomRange({ ...source, to: input.length })).toBeUndefined();
    expect(handle.toSourceRange(select(container.querySelector('nav a')!.firstChild!, 0, 7))).toBeUndefined();
    expect(props.selection.projectTextRange).toHaveBeenCalledTimes(2);
  });

  it('declines stale releases, stale DOM, parse failures and retained handles after unmount', () => {
    const props = fixture('abc', 'abc', 0);
    const { container, rerender, unmount } = render(<ResearchDocument {...props} />);
    const first = props.ref.current!;
    const original = select(container.querySelector('p span')!.firstChild!, 0, 3);
    const saved = first.toSourceRange(original)!;
    expect(saved).toBeDefined();
    rerender(<ResearchDocument {...props} selection={{ ...props.selection, revision: 'paper:2' }} />);
    const second = props.ref.current!;
    expect(first.toDomRange(saved)).toBeUndefined();
    expect(second.toSourceRange(original)).toBeUndefined();
    expect(second.focusSourceRange(saved)).toBe(false);
    const current = { ...saved, revision: 'paper:2' };
    const text = second.toDomRange(current)!.startContainer as Text;
    text.data = 'xyz';
    expect(second.toDomRange(current)).toBeUndefined();
    expect(second.toSourceRange(select(text, 0, 3))).toBeUndefined();
    rerender(<ResearchDocument {...props} documentId="bad id" />);
    expect(screen.getByRole('alert')).toBeInTheDocument();
    expect(props.ref.current?.toDomRange(saved)).toBeUndefined();
    rerender(<ResearchDocument {...props} />);
    const last = props.ref.current!;
    expect(last.toDomRange(saved)).toBeDefined();
    unmount();
    expect(last.focusSourceRange(saved)).toBe(false);
  });

  it('excludes other readers, mixed leaves, code and TeX, even with identical visible text', () => {
    const input = 'x *x* `x` $x$';
    const props = fixture(input, 'x ', 0);
    const { container } = render(
      <>
        <ResearchDocument {...props} />
        <ResearchDocument {...fixture('x', 'x', 0)} />
      </>
    );
    const [first, other] = container.querySelectorAll('p');
    const handle = props.ref.current!;
    const mixed = select(first!.querySelector('span')!.firstChild!, 0, 1);
    mixed.setEnd(first!.querySelector('em span')!.firstChild!, 1);
    expect(handle.toSourceRange(mixed)).toBeUndefined();
    for (const text of [
      other!.querySelector('span')!.firstChild!,
      first!.querySelector('code')!.firstChild!,
      first!.querySelector('annotation')!.firstChild!,
    ]) {
      expect(handle.toSourceRange(select(text, 0, 1))).toBeUndefined();
    }
    expect(
      handle.toDomRange({ revision: 'paper:1', from: input.lastIndexOf('x'), to: input.length - 1 })
    ).toBeUndefined();
    expect(props.selection.projectTextRange).not.toHaveBeenCalled();
  });

  it('never rebinds a retained Range to identical text on another tab', () => {
    const source = '::::tabs\n:::tab{label=A}\nEcho\n:::\n:::tab{label=B}\nEcho\n:::\n::::';
    const offset = source.lastIndexOf('Echo');
    const props = fixture(source, 'Echo', offset);
    render(<ResearchDocument {...props} />);
    const handle = props.ref.current!;
    const second = { revision: 'paper:1', from: offset, to: offset + 4 };
    const before = select(screen.getByText('Echo').firstChild!, 0, 4);
    expect(handle.toDomRange(second)).toBeUndefined();
    fireEvent.click(screen.getByRole('tab', { name: 'B' }));
    expect(handle.toSourceRange(before)).toBeUndefined();
    expect(handle.toSourceRange(select(screen.getByText('Echo').firstChild!, 0, 4))).toEqual(second);
    fireEvent.click(screen.getByRole('tab', { name: 'A' }));
    expect(handle.toDomRange(second)).toBeUndefined();
  });

  it('declines hidden text and invalid options without stealing focus', () => {
    const props = fixture('A', 'A', 0, 1, 1);
    const { container, rerender } = render(<ResearchDocument {...props} />);
    const reader = screen.getByRole('region');
    const handle = props.ref.current!;
    const source = { revision: 'paper:1', from: 1, to: 1 };
    const caret = handle.toDomRange(source)!;
    expect(caret.collapsed).toBe(true);
    expect(handle.toSourceRange(caret)).toEqual(source);
    reader.hidden = true;
    expect(handle.focusSourceRange(source)).toBe(false);
    expect(reader).not.toHaveFocus();
    rerender(<ResearchDocument {...props} selection={{ ...props.selection, label: ' ' }} />);
    expect(container.querySelector('p span')).toBeNull();
    expect(props.ref.current?.toDomRange(source)).toBeUndefined();
  });

  it('fails closed on projector exceptions and invalid output', () => {
    const props = fixture('a', 'a', 0);
    const { container } = render(<ResearchDocument {...props} />);
    const handle = props.ref.current!;
    const dom = select(container.querySelector('p span')!.firstChild!, 0, 1);
    const source = { revision: 'paper:1', from: 0, to: 1 };
    props.selection.projectTextRange.mockImplementation(() => {
      throw new Error('unavailable');
    });
    expect(handle.toSourceRange(dom)).toBeUndefined();
    expect(handle.focusSourceRange(source)).toBe(false);
    props.selection.projectTextRange.mockReturnValue({ kind: 'exact', source, text: { from: 0, to: 100 } });
    expect(handle.toSourceRange(dom)).toBeUndefined();
    expect(handle.toDomRange(source)).toBeUndefined();
  });

  it('keeps the default markup unchanged and never serializes selection metadata or raw input', () => {
    const source = '## Alpha {#result}\n\n**Beta** [unsafe](javascript:alert) &amp;';
    const props = fixture(source, 'Alpha', 3);
    const plain = <ResearchDocument source={source} documentId="doc" sourceProfile="docusaurus" />;
    const markup = renderToStaticMarkup(plain);
    expect(markup).toContain('<strong>Beta</strong>');
    expect(markup).not.toContain('tabindex="-1"');
    const enabled = renderToStaticMarkup(<ResearchDocument {...props} documentId="doc" sourceProfile="docusaurus" />);
    expect(enabled).toContain('<strong><span>Beta</span></strong>');
    expect(enabled).not.toMatch(/paper:1|\{#result\}|javascript:alert|data-source|data-offset|\*\*Beta\*\*/);
    expect(props.selection.projectTextRange).not.toHaveBeenCalled();
    expect(props.ref.current).toBeNull();
  });
});
