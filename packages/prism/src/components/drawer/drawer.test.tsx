import { StrictMode, useRef, useState } from 'react';
import Dialog from '@mui/material/Dialog';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { useOverlayFocusReturn } from '../../core/hooks/use-overlay-focus-return.js';
import { Drawer } from './drawer.js';

it('names a temporary panel from its visible title and honors a caller-supplied name', () => {
  const props = { open: true, title: 'Заявка', closeLabel: 'Закрыть', onClose: vi.fn() };
  const { rerender } = render(<Drawer {...props} />);
  expect(screen.getByRole('dialog', { name: 'Заявка' })).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Закрыть' }));
  expect(props.onClose).toHaveBeenCalledTimes(1);
  rerender(<Drawer {...props} PaperProps={{ 'aria-label': 'Детали заявки' }} />);
  expect(screen.getByRole('dialog', { name: 'Детали заявки' })).toBeInTheDocument();
});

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

it('restores the original keyboard opener across fresh fallback arrays and a zero-duration exit', async () => {
  const media = window.matchMedia.bind(window);
  const match = vi.spyOn(window, 'matchMedia').mockImplementation(query =>
    media(query.includes('prefers-reduced-motion') ? '(min-width: 0px)' : query));
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    render(<><button>Details</button><button>List</button></>);
    const opener = screen.getByText('Details');
    const list = screen.getByText('List');
    opener.getBoundingClientRect = list.getBoundingClientRect = () => new DOMRect(20, 50, 80, 40);
    opener.focus();
    const view = (open: boolean) => (
      <StrictMode>
        <Drawer open={open} fallbackFocusRef={[{ current: list }]}><input aria-label="Filter" /></Drawer>
      </StrictMode>
    );
    const { rerender } = render(view(true));
    screen.getByLabelText('Filter').focus();
    rerender(view(true));
    rerender(view(false));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(opener).toHaveFocus();
    expect(opener.closest('[aria-hidden="true"]')).toBeNull();
  } finally {
    match.mockRestore();
    vi.useRealTimers();
  }
});

it('skips unavailable, clipped and covered candidates and uses the first visible control at exit', async () => {
  render(<>
    <button>Open</button>
    <button>Earlier</button>
    <button hidden>Hidden</button>
    <button disabled>Disabled</button>
    <button aria-disabled="true">Unavailable</button>
    <button style={{ opacity: 0 }}>Transparent</button>
    <button>Covered</button>
    <div style={{ overflowY: 'auto' }} data-testid="list">
      <button>Clipped</button>
      <button>Visible</button>
    </div>
    <button>Later</button>
  </>);
  const list = screen.getByTestId('list');
  list.getBoundingClientRect = () => new DOMRect(0, 100, 300, 100);
  Object.defineProperty(list, 'clientHeight', { value: 100 });
  list.scrollTop = 120;
  const opener = screen.getByText('Open');
  const earlier = screen.getByText('Earlier');
  opener.getBoundingClientRect = earlier.getBoundingClientRect = () => new DOMRect(10, 20, 50, 44);
  const refs = ['Hidden', 'Disabled', 'Unavailable', 'Transparent', 'Covered', 'Clipped', 'Visible', 'Later']
    .map((name, i) => {
      const current = screen.getByText(name);
      current.getBoundingClientRect = () => new DOMRect(i * 30, name === 'Clipped' ? 20 : 125, 30, 50);
      return { current };
    });
  const visible = screen.getByText('Visible');
  const focus = vi.spyOn(visible, 'focus');
  const removed = document.createElement('button');
  removed.getBoundingClientRect = () => new DOMRect(10, 20, 50, 44);
  const view = (open: boolean, updated: boolean) => (
    <Drawer open={open} returnFocusRef={{ current: opener }}
      fallbackFocusRef={updated ? [{ current: removed }, { current: null }, ...refs] : [{ current: earlier }]} />
  );
  const { rerender } = render(view(true, false));
  opener.getBoundingClientRect = () => new DOMRect(-100, 20, 50, 44);
  const covered = screen.getByText('Covered');
  const hits = Object.getOwnPropertyDescriptor(document, 'elementsFromPoint');
  Object.defineProperty(document, 'elementsFromPoint', {
    configurable: true,
    value: (x: number, y: number) => {
      const target = refs.find(({ current }) => {
        const rect = current.getBoundingClientRect();
        return rect.left < x && x < rect.right && rect.top < y && y < rect.bottom;
      })?.current;
      if (target === covered) return [list, covered];
      return target ? [target] : [];
    },
  });
  try {
    rerender(view(true, true));
    rerender(view(false, true));
    await waitFor(() => expect(visible).toHaveFocus());
    expect(focus).toHaveBeenCalledExactlyOnceWith({ preventScroll: true });
    expect(list.scrollTop).toBe(120);
  } finally {
    if (hits) Object.defineProperty(document, 'elementsFromPoint', hits);
    else Reflect.deleteProperty(document, 'elementsFromPoint');
  }
});

it('leaves a field selected outside the drawer alone during unmount', async () => {
  render(<><button>Recent</button><input aria-label="Search here" /></>);
  const recent = screen.getByText('Recent');
  recent.getBoundingClientRect = () => new DOMRect(10, 10, 60, 30);
  const focus = vi.spyOn(recent, 'focus');
  const { unmount } = render(<Drawer open fallbackFocusRef={[{ current: recent }]} />);
  unmount();
  const field = screen.getByLabelText('Search here');
  field.focus();
  await Promise.resolve();
  expect(field).toHaveFocus();
  expect(focus).not.toHaveBeenCalled();
});

it('continues past an unfocusable target but respects focus redirected by a control', async () => {
  render(<><button>First</button><button>Second</button><button>Third</button><input aria-label="Other field" /></>);
  const choices = ['First', 'Second', 'Third'].map(name => {
    const current = screen.getByText(name);
    current.getBoundingClientRect = () => new DOMRect(10, 10, 50, 40);
    return { current };
  });
  vi.spyOn(screen.getByText('First'), 'focus').mockImplementation(() => {});
  const field = screen.getByLabelText('Other field');
  screen.getByText('Second').addEventListener('focus', () => field.focus());
  const { unmount } = render(<Drawer open fallbackFocusRef={choices} />);
  unmount();
  await waitFor(() => expect(field).toHaveFocus());
});
