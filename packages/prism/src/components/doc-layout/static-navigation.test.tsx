import { render, renderHook, screen } from '@testing-library/react';
import { renderToString } from 'react-dom/server';
import { expect, it } from 'vitest';
import { DocSectionNav, useDocSidebarScroll } from './index.js';

it('keeps long static outlines compact, with the same native targets after hydration', () => {
  const headings = Array.from({ length: 100 }, (_, i) => ({
    id: `section-${i}`, text: `Section ${i}`, level: 2 + i % 5,
  }));
  const outline = (activeId: string | null) => (
    <DocSectionNav headings={headings} title={null} ariaLabel="Contents" className="sections"
      focusKeyAttribute="data-focus-key" activeId={activeId} />
  );
  const html = renderToString(outline('section-20'));
  // Include the heading text, fragment and stable focus key for every row.
  expect(new TextEncoder().encode(html).length).toBeLessThan(12_000);
  const container = document.body.appendChild(document.createElement('div'));
  container.innerHTML = html;
  const links = container.querySelectorAll<HTMLAnchorElement>('nav.sections[aria-label="Contents"] > ul > li > a');
  expect(links).toHaveLength(headings.length);
  expect(links[20]).toHaveAttribute('aria-current', 'location');
  const link = links[50]!;
  link.focus();
  const { rerender } = render(outline('section-20'), { container, hydrate: true });
  rerender(outline('section-50'));
  expect(link).toHaveFocus();
  expect(link).toHaveAttribute('href', '#section-50');
  expect(link).toHaveAttribute('data-focus-key', 'section-50');
  expect(link).toHaveAttribute('aria-current', 'location');
  expect(container.querySelectorAll('[aria-current]')).toHaveLength(1);
  rerender(outline(null));
  expect(container.querySelector('[aria-current]')).toBeNull();
  expect(link).toHaveFocus();
});

it('keeps heading indentation and reveals the current link within the outline alone', () => {
  const headings = [1, 2, 3, 4, 5, 6, 7].map(level => ({ id: `h${level}`, text: `Level ${level}`, level }));
  const outline = (activeId: string | null) => (
    <aside style={{ overflowY: 'auto' }}>
      <DocSectionNav headings={headings} activeId={activeId} />
    </aside>
  );
  const { rerender } = render(outline(null));
  const rail = screen.getByRole('complementary');
  Object.defineProperties(rail, { clientHeight: { value: 240 }, scrollHeight: { value: 800 } });
  const links = screen.getAllByRole('link');
  expect(links.map(link => getComputedStyle(link).paddingInlineStart))
    .toEqual(['16px', '16px', '24px', '32px', '40px', '48px', '48px']);
  const start = links[0]!;
  const end = links[6]!;
  start.getBoundingClientRect = () => new DOMRect(0, -32, 100, 32);
  end.getBoundingClientRect = () => new DOMRect(0, 400, 100, 32);
  const documentTop = window.scrollY;
  rerender(outline('h7'));
  expect(rail.scrollTop).toBe(224);
  expect(end).toHaveAttribute('aria-current', 'location');
  expect(getComputedStyle(end).fontWeight).toBe('600');
  rerender(outline('h1'));
  expect(rail.scrollTop).toBe(160);
  expect(start).toHaveAttribute('aria-current', 'location');
  expect(getComputedStyle(end).fontWeight).toBe('400');
  expect(window.scrollY).toBe(documentTop);
});

it('exposes a stable, unescaped heading key only when requested', () => {
  const headings = [{ id: '短い 節', text: 'Chapter', level: 2 }];
  const { rerender } = render(<DocSectionNav headings={headings} />);
  expect(screen.getByRole('link')).not.toHaveAttribute('data-focus-key');
  rerender(<DocSectionNav headings={headings} focusKeyAttribute="data-focus-key" />);
  const link = screen.getByRole('link');
  expect(link).toHaveAttribute('data-focus-key', headings[0].id);
  expect(link).toHaveAttribute('href', '#' + encodeURIComponent(headings[0].id));
});

it.each(['initial', 'manual', 'focused', 'dialog'])('respects %s navigation on an existing static tree', async mode => {
  const owner = document.createElement('aside');
  owner.style.overflowY = 'auto';
  Object.defineProperties(owner, { clientHeight: { value: 240 }, scrollHeight: { value: 800 } });
  const nav = document.createElement('nav');
  nav.innerHTML = '<details open><summary>Chapter</summary><a href="/doc" aria-current="page">Document</a></details>';
  const row = nav.querySelector('a')!;
  row.getBoundingClientRect = () => new DOMRect(10, 400, 90, 20);
  if (mode === 'dialog') owner.setAttribute('role', 'dialog');
  owner.append(nav);
  document.body.append(owner);
  try {
    const priorHeight = Object.getOwnPropertyDescriptor(document.documentElement, 'clientHeight');
    Object.defineProperty(document.documentElement, 'clientHeight', { value: 600, configurable: true });
    try {
      if (mode === 'manual') owner.scrollTop = 37;
      if (mode === 'focused') row.focus();
      const rootRef = { current: nav };
      const { unmount } = renderHook(() => useDocSidebarScroll(rootRef, { title: 'Reference', firstItem: 'a', activeId: 'doc' }));
      await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
      expect(owner.scrollTop).toBe(mode === 'initial' ? 180 : mode === 'manual' ? 37 : 0);
      expect(nav.querySelector('a')).toBe(row);
      if (mode === 'focused') expect(row).toHaveFocus();
      unmount();
    } finally {
      if (priorHeight) Object.defineProperty(document.documentElement, 'clientHeight', priorHeight);
      else Reflect.deleteProperty(document.documentElement, 'clientHeight');
    }
  } finally {
    owner.remove();
  }
});
