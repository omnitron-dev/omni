// @vitest-environment happy-dom
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { useRef } from 'react';
import { ConsoleKeyboard, useConsoleActions } from '../../webapp/src/components/console-keyboard.js';
import { focusRegion } from '../../webapp/src/components/keyboard-model.js';
beforeAll(() => {
  Element.prototype.scrollIntoView = vi.fn();
});
afterEach(cleanup);
const refresh = vi.fn(),
  destructive = vi.fn();
function Workspace({ disabled = false }: { disabled?: boolean }) {
  const region = useRef<HTMLDivElement>(null);
  useConsoleActions(
    [{ id: 'copy', title: 'Copy selected files', key: 'F5', disabled, onSelect: destructive }],
    true,
    region
  );
  return (
    <main id="main-content">
      <section data-keyboard-region="Tools">
        <button data-console-command="refresh" onClick={refresh}>
          Refresh
        </button>
        <input data-console-command="search" aria-label="Filter" />
      </section>
      <div ref={region} data-keyboard-region="Files" tabIndex={0}>
        Files
      </div>
      <section data-keyboard-region="Hidden" hidden>
        <button>Hidden control</button>
      </section>
      <section data-keyboard-region="SSH">
        <textarea className="xterm" aria-label="SSH" />
      </section>
    </main>
  );
}
function mount(disabled = false) {
  return render(
    <MemoryRouter>
      <ConsoleKeyboard navigation={[{ id: 'allowed', subheader: 'Allowed', items: [{ id: 'nodes', title: 'Nodes', path: '/nodes' }] }]}>
        <Workspace disabled={disabled} />
      </ConsoleKeyboard>
    </MemoryRouter>
  );
}
function Location() {
  const { pathname, search } = useLocation();
  return <output data-testid="destination">{pathname + search}</output>;
}
const destination = '/projects/example/apps?stack=review';
function Menu({ enabled = true, path = destination }: { enabled?: boolean; path?: string }) {
  return (
    <MemoryRouter>
      <ConsoleKeyboard navigation={[{ id: 'workspace', subheader: 'Workspace', items: [
        { id: 'overview', title: 'Overview', path: '/' },
        { id: 'apps', title: 'Applications', path, disabled: !enabled },
      ] }]}>
        <Location />
      </ConsoleKeyboard>
    </MemoryRouter>
  );
}
describe('Console keyboard ownership', () => {
  it('respects editors, handled keys, IME and disabled local commands', () => {
    refresh.mockClear();
    destructive.mockClear();
    mount(true);
    const files = screen.getByText('Files');
    files.focus();
    expect(fireEvent.keyDown(files, { key: 'F5' })).toBe(false);
    expect(destructive).not.toHaveBeenCalled();
    fireEvent.keyDown(files, { key: 'r' });
    expect(refresh).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(screen.getByLabelText('Filter'), { key: 'r' });
    fireEvent.keyDown(files, { key: 'r', isComposing: true });
    const handled = new KeyboardEvent('keydown', { key: 'r', bubbles: true, cancelable: true });
    handled.preventDefault();
    files.dispatchEvent(handled);
    fireEvent.keyDown(screen.getByLabelText('SSH'), { key: 'r' });
    fireEvent.keyDown(screen.getByLabelText('SSH'), { key: 'k', ctrlKey: true });
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('dialog')).toBeNull();
  });
  it('cycles visible regions in both directions and lets SSH yield only via F6', () => {
    mount();
    focusRegion(-1);
    expect(document.activeElement).toBe(screen.getByLabelText('SSH'));
    fireEvent.keyDown(document.activeElement!, { key: 'F6' });
    expect(document.activeElement).toBe(screen.getByText('Refresh'));
    fireEvent.keyDown(document.activeElement!, { key: 'F6', shiftKey: true });
    expect(document.activeElement).toBe(screen.getByLabelText('SSH'));
  });
  it('offers authorized navigation and focuses search after releasing the modal', async () => {
    mount();
    screen.getByText('Files').focus();
    fireEvent.keyDown(document.activeElement!, { key: 'k', ctrlKey: true });
    expect(screen.getByRole('combobox')).toBeTruthy();
    expect(screen.getByText('Nodes')).toBeTruthy();
    expect(screen.queryByText('Access control')).toBeNull();
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'Focus search' } });
    fireEvent.keyDown(screen.getByRole('combobox'), { key: 'Enter' });
    await waitFor(() => expect(document.activeElement).toBe(screen.getByLabelText('Filter')));
  });
  it('searches sections and short page names, retaining the exact authorized workspace on Enter', async () => {
    render(<Menu />);
    fireEvent.keyDown(window, { key: 'л', code: 'KeyK', ctrlKey: true });
    const input = screen.getByRole('combobox');
    const search = (value: string) => fireEvent.change(input, { target: { value } });
    expect(screen.getByText('Applications').closest('[role="option"]')?.id).not.toContain('example');
    search('example');
    expect(screen.queryAllByRole('option')).toHaveLength(0);
    search('stack=review');
    expect(screen.queryAllByRole('option')).toHaveLength(0);
    search('workspace');
    expect(screen.getAllByRole('option').map(item => item.textContent)).toEqual(['Overview', 'Applications']);
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(input.getAttribute('aria-activedescendant')).toBe(screen.getByRole('option', { selected: true }).id);
    expect(screen.getByRole('option', { selected: true }).textContent).toBe('Applications');
    search('Workspace app');
    expect(screen.getByRole('option').textContent).toBe('Applications');
    search('APPS');
    expect(screen.getByRole('option', { selected: true }).textContent).toBe('Applications');
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(screen.getByTestId('destination').textContent).toBe(destination));
  });
  it.each([{ enabled: false }, { path: '/projects/another/apps' }])(
    'cancels a pending navigation when its grant or workspace changes before the modal exits (%j)',
    async change => {
      const view = render(<Menu />);
      fireEvent.keyDown(window, { key: 'k', metaKey: true });
      const input = screen.getByRole('combobox');
      fireEvent.change(input, { target: { value: 'Applications' } });
      fireEvent.keyDown(input, { key: 'Enter' });
      view.rerender(<Menu {...change} />);
      await waitFor(() => expect(input.isConnected).toBe(false));
      await new Promise(requestAnimationFrame);
      expect(screen.getByTestId('destination').textContent).toBe('/');
      if (change.enabled === false) {
        fireEvent.keyDown(window, { key: 'k', ctrlKey: true });
        expect(screen.queryByText('Applications')).toBeNull();
      }
    }
  );
  it('finds a local command by shortcut and keeps disabled actions inert', async () => {
    destructive.mockClear();
    mount(true);
    fireEvent.keyDown(window, { key: 'k', ctrlKey: true });
    const input = screen.getByRole('combobox');
    fireEvent.change(input, { target: { value: 'f5' } });
    expect(screen.getByRole('option').textContent).toContain('F5');
    expect(screen.getByRole('option').getAttribute('aria-disabled')).toBe('true');
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(screen.getByRole('combobox')).toBe(input);
    expect(destructive).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('combobox')).toBeNull());
  });
  it('runs a command once by its shortcut after the palette releases focus', async () => {
    destructive.mockClear();
    mount();
    screen.getByText('Files').focus();
    fireEvent.keyDown(document.activeElement!, { key: 'k', metaKey: true });
    const input = screen.getByRole('combobox');
    fireEvent.change(input, { target: { value: 'f5' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(destructive).not.toHaveBeenCalled();
    await waitFor(() => expect(destructive).toHaveBeenCalledTimes(1));
    expect(input.isConnected).toBe(false);
  });
  it('keeps physical shortcuts out of IME, AltGr, SSH and remapped Latin chords', () => {
    mount();
    const chord = { key: 'л', code: 'KeyK', ctrlKey: true };
    fireEvent.keyDown(window, { ...chord, isComposing: true });
    fireEvent.keyDown(window, { ...chord, altKey: true });
    fireEvent.keyDown(window, { ...chord, key: 't' });
    fireEvent.keyDown(screen.getByLabelText('SSH'), chord);
    expect(screen.queryByRole('dialog')).toBeNull();
    fireEvent.keyDown(window, { key: '.', code: 'Slash', metaKey: true });
    expect(screen.getByRole('dialog', { name: 'Keyboard' })).toBeTruthy();
  });
  it('suspends page commands behind a dialog', () => {
    destructive.mockClear();
    mount();
    screen.getByText('Files').focus();
    fireEvent.keyDown(document.activeElement!, { key: 'F5' });
    expect(destructive).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(document.activeElement!, { key: '/', ctrlKey: true });
    fireEvent.keyDown(document.activeElement!, { key: 'F5' });
    expect(destructive).toHaveBeenCalledTimes(1);
  });
  it('cycles editor regions inside the topmost dialog without focusing the background', () => {
    render(<MemoryRouter><ConsoleKeyboard navigation={[]}>
      <nav aria-label="Sidebar"><button>Background</button></nav>
      <div role="dialog" aria-label="File editor">
        <section data-keyboard-region="Editor tools"><button>Save file</button><nav aria-label="File path"><button>Root</button></nav></section>
        <section data-keyboard-region="Editor"><textarea data-keyboard-native data-keyboard-focus aria-label="Document" /></section>
      </div>
    </ConsoleKeyboard></MemoryRouter>);
    screen.getByLabelText('Document').focus();
    fireEvent.keyDown(document.activeElement!, { key: 'F6' });
    expect(document.activeElement).toBe(screen.getByText('Save file'));
    fireEvent.keyDown(document.activeElement!, { key: 'F6', shiftKey: true });
    expect(document.activeElement).toBe(screen.getByLabelText('Document'));
  });
});
