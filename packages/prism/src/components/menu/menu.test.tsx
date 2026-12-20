import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { ContextMenu, Menu } from './menu.js';

it('labels the list itself for both anchored and context menus', () => {
  const { container } = render(<button id="label">Options</button>);
  const anchor = container.querySelector('button')!;
  anchor.getBoundingClientRect = () => new DOMRect(10, 10, 30, 20);
  const items = [{ label: 'Edit' }];
  const { unmount } = render(<Menu open anchorEl={anchor} onClose={vi.fn()} items={items} aria-label="Actions" />);
  expect(screen.getByRole('menu', { name: 'Actions' })).toBeInTheDocument();
  unmount();
  render(<ContextMenu aria-labelledby="label" items={items}><span>Target</span></ContextMenu>);
  fireEvent.contextMenu(screen.getByText('Target'));
  expect(screen.getByRole('menu')).toHaveAttribute('aria-labelledby', 'label');
});
