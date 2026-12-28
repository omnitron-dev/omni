import { StrictMode, useState } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { MapPlaceSearch, type MapPlace, type MapPlaceSearchProps } from './MapPlaceSearch.js';

const old: MapPlace = { id: 'a:1', label: 'Old', point: { lng: 1, lat: 2 } };
const current = { ...old, id: 'b:2', label: 'Current' };
type Search = MapPlaceSearchProps['search'];
const input = () => screen.getByRole('combobox');
const enter = () => fireEvent.keyDown(input(), { key: 'Enter' });
const type = (value: string) => fireEvent.change(input(), { target: { value } });
function deferred() {
  let resolve!: (places: MapPlace[]) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<MapPlace[]>((ok, fail) => {
    resolve = ok;
    reject = fail;
  });
  return { promise, resolve, reject };
}
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

it('never exposes the late result of a previous provider in submit mode', async () => {
  const pending = deferred();
  const a = vi.fn<Search>(() => pending.promise);
  const b = vi.fn<Search>(async () => [current]);
  const select = vi.fn();
  const { rerender } = render(<MapPlaceSearch searchKey="A" search={a} onSelect={select} />);
  type('AA');
  enter();
  rerender(<MapPlaceSearch searchKey="B" search={b} onSelect={select} />);
  await act(async () => pending.resolve([old]));
  expect(screen.queryByRole('option')).toBeNull();
  expect(a.mock.calls[0]![1].signal.aborted).toBe(true);
  expect(b).not.toHaveBeenCalled();
  expect(input()).toHaveValue('AA');
});

it('rejects ignored aborts and late errors across A → B → A with unchanged controlled text', async () => {
  const first = deferred();
  const second = deferred();
  const last = deferred();
  const a = vi.fn<Search>().mockReturnValueOnce(first.promise).mockReturnValueOnce(last.promise);
  const b = vi.fn<Search>(() => second.promise);
  const select = vi.fn();
  const view = (key: string, search: Search) => (
    <StrictMode>
      <MapPlaceSearch
        inputValue="AA"
        searchKey={key}
        search={(query, context) => search(query, context)}
        onSelect={select}
      />
    </StrictMode>
  );
  const { rerender } = render(view('A', a));
  enter();
  rerender(view('A', a));
  enter();
  expect(a).toHaveBeenCalledTimes(1);
  expect(a.mock.calls[0]![1].signal.aborted).toBe(false);
  rerender(view('B', b));
  expect(a.mock.calls[0]![1].signal.aborted).toBe(true);
  expect(input()).toHaveValue('AA');
  expect(b).not.toHaveBeenCalled();
  enter();
  rerender(view('A', a));
  expect(b.mock.calls[0]![1].signal.aborted).toBe(true);
  enter();
  await act(async () => last.resolve([current]));
  await act(async () => {
    first.resolve([old]);
    second.reject(Error('expired'));
  });
  expect(screen.getByRole('option', { name: 'Current' })).toBeVisible();
  expect(screen.queryByText('Old')).toBeNull();
  expect(screen.queryByRole('alert')).toBeNull();
  expect(select).not.toHaveBeenCalled();
});

it('invalidates externally replaced draft text without echoing the controlled update', async () => {
  const pending = deferred();
  const search = vi.fn<Search>(() => pending.promise);
  const changed = vi.fn();
  const view = (text: string) => (
    <MapPlaceSearch inputValue={text} search={search} onInputChange={changed} onSelect={vi.fn()} />
  );
  const { rerender } = render(view('AA'));
  enter();
  rerender(view('BB'));
  expect(search.mock.calls[0]![1].signal.aborted).toBe(true);
  await act(async () => pending.resolve([old]));
  expect(input()).toHaveValue('BB');
  expect(changed).not.toHaveBeenCalled();
  expect(screen.queryByRole('option')).toBeNull();
  expect(screen.queryByText('No places found')).toBeNull();
});

it.each(['context', 'disabled'])(
  'removes a highlighted option on %s and allows the same query again',
  async (reason) => {
    const select = vi.fn();
    const search = vi.fn<Search>().mockResolvedValueOnce([old]).mockResolvedValueOnce([current]);
    const view = (searchKey: string, disabled = false) => (
      <MapPlaceSearch search={search} searchKey={searchKey} onSelect={select} disabled={disabled} />
    );
    const { rerender } = render(view('en'));
    type('AA');
    enter();
    await screen.findByRole('option', { name: 'Old' });
    fireEvent.keyDown(input(), { key: 'ArrowDown' });
    if (reason === 'disabled') {
      rerender(view('en', true));
      enter();
      expect(search).toHaveBeenCalledTimes(1);
      rerender(view('en'));
    } else rerender(view('ru'));
    expect(input()).toHaveValue('AA');
    expect(screen.queryByRole('option')).toBeNull();
    enter();
    expect(await screen.findByRole('option', { name: 'Current' })).toBeVisible();
    expect(select).not.toHaveBeenCalled();
  }
);

it('prevents IME confirmation from submitting or choosing the highlighted place', async () => {
  const search = vi.fn<Search>(async () => [current]);
  const select = vi.fn();
  render(<MapPlaceSearch search={search} onSelect={select} />);
  fireEvent.compositionStart(input());
  type('東京');
  expect(enter()).toBe(true);
  fireEvent.compositionEnd(input());
  fireEvent.keyDown(input(), { key: 'Enter', keyCode: 229 });
  fireEvent.keyDown(input(), { key: 'Enter', which: 229 });
  expect(search).not.toHaveBeenCalled();
  enter();
  await screen.findByRole('option');
  fireEvent.keyDown(input(), { key: 'ArrowDown' });
  fireEvent.keyDown(input(), { key: 'Enter', isComposing: true });
  expect(select).not.toHaveBeenCalled();
  enter();
  expect(select).toHaveBeenCalledExactlyOnceWith(current);
});

it('uses the latest adapter once per debounce and does not search partial composition or after Escape', async () => {
  vi.useFakeTimers();
  const a = vi.fn<Search>(async () => [old]);
  const b = vi.fn<Search>(async () => [current]);
  const view = (key: string, search: Search) => (
    <MapPlaceSearch mode="autocomplete" debounceMs={40} searchKey={key} search={search} onSelect={vi.fn()} />
  );
  const { rerender } = render(view('en', a));
  fireEvent.compositionStart(input());
  type('東京');
  await act(() => vi.advanceTimersByTimeAsync(80));
  expect(a).not.toHaveBeenCalled();
  fireEvent.compositionEnd(input());
  rerender(view('ru', a));
  await act(() => vi.advanceTimersByTimeAsync(30));
  rerender(view('ru', b));
  await act(() => vi.advanceTimersByTimeAsync(10));
  expect(b).toHaveBeenCalledTimes(1);
  expect(a).not.toHaveBeenCalled();
  type('大阪');
  fireEvent.keyDown(input(), { key: 'Escape' });
  await act(() => vi.advanceTimersByTimeAsync(80));
  expect(b).toHaveBeenCalledTimes(1);
  type('京都');
  enter();
  await act(() => vi.advanceTimersByTimeAsync(80));
  expect(b).toHaveBeenCalledTimes(2);
});

it('cancels delayed and active autocomplete on blur, even if a key change closed the list', async () => {
  vi.useFakeTimers();
  const first = deferred();
  const search = vi.fn<Search>().mockReturnValueOnce(first.promise).mockResolvedValueOnce([current]);
  const view = (scope: string) => (
    <MapPlaceSearch
      inputValue="AA"
      searchKey={scope}
      mode="autocomplete"
      debounceMs={30}
      search={search}
      onSelect={vi.fn()}
    />
  );
  const { rerender } = render(view('A'));
  await act(() => vi.advanceTimersByTimeAsync(40));
  expect(search).not.toHaveBeenCalled();
  fireEvent.focus(input());
  rerender(view('B'));
  fireEvent.blur(input());
  rerender(view('C'));
  await act(() => vi.advanceTimersByTimeAsync(40));
  expect(search).not.toHaveBeenCalled();
  fireEvent.focus(input());
  await act(() => vi.advanceTimersByTimeAsync(40));
  expect(search).toHaveBeenCalledTimes(1);
  fireEvent.blur(input());
  expect(search.mock.calls[0]![1].signal.aborted).toBe(true);
  await act(async () => first.resolve([old]));
  expect(screen.queryByRole('option')).toBeNull();
  fireEvent.focus(input());
  await act(() => vi.advanceTimersByTimeAsync(40));
  expect(screen.getByRole('option', { name: 'Current' })).toBeVisible();
  expect(search).toHaveBeenCalledTimes(2);
});

it('keeps suggestions closed if focus moves away before the typing debounce ends', async () => {
  vi.useFakeTimers();
  const search = vi.fn<Search>(async () => [old]);
  render(
    <>
      <MapPlaceSearch mode="autocomplete" search={search} debounceMs={30} onSelect={vi.fn()} />
      <button type="button">Next</button>
    </>
  );
  act(() => input().focus());
  type('Pa');
  act(() => screen.getByRole('button', { name: 'Next' }).focus());
  await act(() => vi.advanceTimersByTimeAsync(50));
  expect(screen.getByRole('button', { name: 'Next' })).toHaveFocus();
  expect(search).not.toHaveBeenCalled();
  expect(input()).toHaveAttribute('aria-expanded', 'false');
  expect(screen.queryByRole('option')).toBeNull();
});

it('distinguishes clearing the draft from explicitly clearing the selected place', async () => {
  const changed = vi.fn();
  const select = vi.fn();
  const clear = vi.fn();
  function Owner() {
    const [text, setText] = useState('AA');
    return (
      <MapPlaceSearch
        inputValue={text}
        onInputChange={(value, reason) => {
          changed(value, reason);
          setText(value);
        }}
        search={async () => [current]}
        onSelect={select}
        onClearSelection={clear}
      />
    );
  }
  render(<Owner />);
  fireEvent.focus(input());
  type('AB');
  expect(changed).toHaveBeenCalledWith('AB', 'input');
  enter();
  fireEvent.click(await screen.findByRole('option'));
  expect(input()).toHaveValue('Current');
  expect(changed).toHaveBeenLastCalledWith('Current', 'selectOption');
  type('draft');
  fireEvent.keyDown(input(), { key: 'Escape' });
  fireEvent.keyDown(input(), { key: 'Escape' });
  expect(changed).toHaveBeenLastCalledWith('', 'clear');
  expect(clear).not.toHaveBeenCalled();
  type('AB');
  enter();
  fireEvent.click(await screen.findByRole('option'));
  fireEvent.click(screen.getByRole('button', { name: 'Clear' }));
  expect(clear).toHaveBeenCalledExactlyOnceWith(current);
  expect(select).toHaveBeenCalledTimes(2);
  expect(input()).toHaveValue('');
  type('AB');
  enter();
  await screen.findByRole('option');
  fireEvent.keyDown(input(), { key: 'ArrowDown' });
  enter();
  expect(input()).toHaveValue('Current');
  fireEvent.keyDown(input(), { key: 'Escape' });
  expect(clear).toHaveBeenCalledTimes(2);
  expect(clear).toHaveBeenLastCalledWith(current);
  expect(select).toHaveBeenCalledTimes(3);
  expect(input()).toHaveValue('');
});
