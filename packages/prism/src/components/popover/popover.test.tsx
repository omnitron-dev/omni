import { render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { CustomPopover } from './popover.js';

it('preserves callback paper props and separates the scroll area from the arrow', () => {
  const { container } = render(<button>Trigger</button>);
  const anchor = container.querySelector('button')!;
  anchor.getBoundingClientRect = () => new DOMRect(10, 10, 30, 20);
  render(
    <CustomPopover open anchorEl={anchor} onClose={vi.fn()} slotProps={{
      paper: ({ open }) => ({ 'aria-label': open ? 'Options' : 'Closed', sx: { maxHeight: '150px' } }),
    }}>
      <p>Contents</p>
    </CustomPopover>
  );
  const content = screen.getByText('Contents').parentElement!;
  expect(content.parentElement).toHaveAttribute('aria-label', 'Options');
  expect(getComputedStyle(content.parentElement!).maxHeight).toBe('150px');
  expect(getComputedStyle(content).overflowY).toBe('auto');
  expect(content.previousElementSibling).toBeInTheDocument();
});
