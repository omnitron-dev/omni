import { StrictMode, useRef, useState } from 'react';
import Dialog from '@mui/material/Dialog';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { useOverlayFocusReturn } from '../../core/hooks/use-overlay-focus-return.js';
import { Drawer } from './drawer.js';

function Panels() {
  const [drawer, setDrawer] = useState(false);
  const [dialog, setDialog] = useState(false);
  const opener = useRef<HTMLButtonElement>(null);
  return <>
    <button ref={opener} onClick={() => setDrawer(true)}>Open</button>
    <Drawer open={drawer} onClose={() => setDrawer(false)} returnFocusRef={opener}>
      <button onClick={() => { setDrawer(false); setDialog(true); }}>Continue</button>
    </Drawer>
    {dialog && <Dialog open><input aria-label="Next" autoFocus /></Dialog>}
  </>;
}

it('keeps Tab off hidden siblings during exit and restores the pointer opener without scrolling', async () => {
  render(<Panels />);
  const opener = screen.getByText('Open');
  const focus = vi.spyOn(opener, 'focus');
  fireEvent.click(opener);
  const inside = screen.getByText('Continue');
  inside.focus();
  expect(opener.closest('[aria-hidden="true"]')).not.toBeNull();
  fireEvent.keyDown(inside, { key: 'Escape' });
  expect(focus).not.toHaveBeenCalled();
  expect(fireEvent.keyDown(inside, { key: 'Tab' })).toBe(false);
  expect(fireEvent.keyDown(inside, { key: 'Tab', shiftKey: true })).toBe(false);
  await waitFor(() => expect(opener).toHaveFocus());
  expect(focus).toHaveBeenCalledExactlyOnceWith({ preventScroll: true });
  expect(opener.closest('[aria-hidden="true"]')).toBeNull();
  expect(document.body.style.overflow).not.toBe('hidden');
});

it('does not take focus from a new dialog when the drawer finishes sliding out', async () => {
  render(<Panels />);
  const opener = screen.getByText('Open');
  fireEvent.click(opener);
  const inside = screen.getByText('Continue');
  fireEvent.click(inside);
  await waitFor(() => expect(inside).not.toBeInTheDocument());
  expect(screen.getByLabelText('Next')).toHaveFocus();
  expect(opener.closest('[aria-hidden="true"]')).not.toBeNull();
  expect(document.body.style.overflow).toBe('hidden');
});

function Immediate({ open, fallback }: { open: boolean; fallback: HTMLElement }) {
  useOverlayFocusReturn(open, { fallbackFocusRef: { current: fallback } });
  return open ? <Dialog open disableRestoreFocus><input aria-label="Immediate" autoFocus /></Dialog> : null;
}

it.each(['visible', 'offscreen', 'hidden', 'none', 'offscreen-only'])('restores the appropriate keyboard target for %s prior focus', async kind => {
  const { container } = render(<><button>Link</button><button>Search</button></>);
  const link = screen.getByText('Link');
  const search = screen.getByText('Search');
  if (kind !== 'none') link.focus();
  search.getBoundingClientRect = () => new DOMRect(10, 10, 30, 20);
  link.getBoundingClientRect = () => new DOMRect(10, kind.startsWith('offscreen') ? -50 : 10, 30, 20);
  const view = (open: boolean) => <StrictMode><Immediate open={open} fallback={search} /></StrictMode>;
  const { rerender } = render(view(true));
  expect(screen.getByLabelText('Immediate')).toHaveFocus();
  if (kind === 'hidden') link.hidden = true;
  if (kind === 'offscreen-only') search.hidden = true;
  const target = kind === 'visible' || kind === 'offscreen-only' ? link : search;
  const focus = vi.spyOn(target, 'focus');
  rerender(view(false));
  await waitFor(() => expect(target).toHaveFocus());
  expect(focus).toHaveBeenCalledExactlyOnceWith({ preventScroll: true });
  expect(container).not.toHaveAttribute('aria-hidden');
});

it('uses a visible replacement when resizing removes the drawer and hides its opener', async () => {
  render(<><button>Compact</button><button>Wide</button></>);
  const compact = screen.getByText('Compact');
  const wide = screen.getByText('Wide');
  wide.getBoundingClientRect = () => new DOMRect(0, 0, 40, 40);
  compact.focus();
  const { unmount } = render(
    <Drawer open returnFocusRef={{ current: compact }} fallbackFocusRef={{ current: wide }} />
  );
  compact.hidden = true;
  unmount();
  await waitFor(() => expect(wide).toHaveFocus());
});

it('does not steal focus when a closing drawer is re-opened before its exit finishes', async () => {
  render(<Panels />);
  const opener = screen.getByText('Open');
  const focus = vi.spyOn(opener, 'focus');
  fireEvent.click(opener);
  const inside = screen.getByText('Continue');
  inside.focus();
  fireEvent.keyDown(inside, { key: 'Escape' });
  fireEvent.click(opener);
  expect(inside).toHaveFocus();
  expect(focus).not.toHaveBeenCalled();
  fireEvent.keyDown(inside, { key: 'Escape' });
  await waitFor(() => expect(opener).toHaveFocus());
  expect(focus).toHaveBeenCalledTimes(1);
});
