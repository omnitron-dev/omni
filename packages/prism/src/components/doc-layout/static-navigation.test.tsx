import { render, renderHook, screen } from '@testing-library/react';
import { expect, it } from 'vitest';
import { DocSectionNav, useDocSidebarScroll } from './index.js';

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
