import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import type { MenuProps } from '@mui/material/Menu';
import { createRef, useState } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { MenuItem, Select, TextField } from './index.js';

afterEach(cleanup);

const options = ['A', 'B', 'C'].map(value => <MenuItem key={value} value={value}>{value}</MenuItem>);
const press = (key: string) => fireEvent.keyDown(document.activeElement!, { key });

it.each(['Select', 'TextField'])('%s restarts at the committed value before the previous exit completes', kind => {
  const changed = vi.fn();
  const menu = { transitionDuration: { exit: 5000 } };
  render(kind === 'Select'
    ? <Select defaultValue="A" MenuProps={menu} onChange={changed}>{options}</Select>
    : <TextField select label="Topic" defaultValue="A" slotProps={{ select: { MenuProps: menu } }} onChange={changed}>{options}</TextField>);
  const field = screen.getByRole('combobox');
  act(() => field.focus());
  press('Enter');
  const list = screen.getByRole('listbox');
  expect(within(list).getByText('A')).toHaveFocus();
  press('ArrowDown');
  expect(within(list).getByText('B')).toHaveFocus();
  press('Escape');
  expect(field).toHaveFocus();
  expect(list.isConnected).toBe(true);
  press('Enter');
  expect(screen.getByRole('option', { selected: true })).toHaveFocus();
  expect(field).toHaveAttribute('aria-controls', screen.getByRole('listbox').id);
  expect(field).toHaveTextContent('A');
  expect(list.isConnected).toBe(false);
  expect(changed).not.toHaveBeenCalled();
  press('ArrowDown');
  expect(screen.getByRole('option', { name: 'B' })).toHaveFocus();
  press('Enter');
  expect(changed).toHaveBeenCalledTimes(1);
  expect(changed.mock.calls[0]![0].target.value).toBe('B');
});

it.each(['Select', 'TextField'])('%s honors controlled visibility, list refs and slot callbacks', kind => {
  const list = createRef<HTMLUListElement>();
  const root = createRef<HTMLDivElement>();
  const opened = vi.fn();
  const closed = vi.fn();
  const keyed = vi.fn();
  const menu: Partial<MenuProps> = {
    keepMounted: true,
    slotProps: {
      list: state => ({ ref: list, onKeyDown: keyed, 'aria-label': state.open ? 'Topics' : 'Closed' }),
      paper: { 'aria-label': 'Topic panel' },
    },
  };
  function Controlled({ value }: { value: string }) {
    const [open, setOpen] = useState(false);
    const select = {
      MenuProps: menu,
      open,
      onOpen() { opened(); setOpen(true); },
      onClose() { closed(); setOpen(false); },
    };
    return kind === 'Select'
      ? <Select<string> ref={root} value={value} {...select}>{options}</Select>
      : <TextField ref={root} label="Topic" select value={value} slotProps={{ select: () => select }}>{options}</TextField>;
  }
  const view = render(<Controlled value="A" />);
  const field = screen.getByRole('combobox');
  const initial = root.current;
  expect(initial).toContainElement(field);
  act(() => field.focus());
  press('Enter');
  // TextField labels the list by its label ID, which takes precedence over aria-label.
  const name = kind === 'Select' ? 'Topics' : 'Topic';
  const first = screen.getByRole('listbox', { name });
  expect(first).toHaveAttribute('aria-label', 'Topics');
  expect(list.current).toBe(first);
  expect(screen.getByLabelText('Topic panel')).toContainElement(first);
  press('ArrowDown');
  expect(keyed).toHaveBeenCalledOnce();
  view.rerender(<Controlled value="A" />);
  expect(list.current).toBe(first);
  expect(within(first).getByText('B')).toHaveFocus();
  press('Escape');
  expect(field).toHaveFocus();
  expect(list.current).toBe(first);
  view.rerender(<Controlled value="C" />);
  press('Enter');
  expect(list.current).not.toBe(first);
  expect(list.current).toBe(screen.getByRole('listbox', { name }));
  expect(screen.getByRole('option', { name: 'C', selected: true })).toHaveFocus();
  expect(root.current).toBe(initial);
  expect(opened).toHaveBeenCalledTimes(2);
  expect(closed).toHaveBeenCalledOnce();
});

it('leaves native fields and explicitly supplied select and menu list components in charge', () => {
  const Custom = () => <span>Custom select</span>;
  const List = () => <ul aria-label="Custom list" />;
  render(
    <>
      <TextField select slotProps={{ select: { native: true } }} label="Native" defaultValue="a">
        <option value="a">First</option>
      </TextField>
      <TextField select slots={{ select: Custom }}>{options}</TextField>
      <Select defaultValue="A" MenuProps={{ slots: { list: List } }}>{options}</Select>
    </>
  );
  expect(screen.getByLabelText('Native').tagName).toBe('SELECT');
  expect(screen.getByText('Custom select')).toBeInTheDocument();
  const field = screen.getByRole('combobox', { name: '' });
  act(() => field.focus());
  press('Enter');
  expect(screen.getByLabelText('Custom list')).toBeInTheDocument();
});
