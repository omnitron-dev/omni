import { useState } from 'react';
import { afterEach, describe, it, expect, vi } from 'vitest';
import { act, render, screen, fireEvent } from '@testing-library/react';
import { renderToString } from 'react-dom/server';
import userEvent from '@testing-library/user-event';
import { TabPanel, Tabs } from './tabs.js';

describe('Tabs', () => {
  describe('compact navigation', () => {
    afterEach(() => vi.unstubAllGlobals());

    // Resize the available navigation slot without changing the viewport.
    function observeWidth() {
      const callbacks = new Set<ResizeObserverCallback>();
      vi.stubGlobal('ResizeObserver', class {
        constructor(private callback: ResizeObserverCallback) {}
        observe() { callbacks.add(this.callback); }
        unobserve() { callbacks.delete(this.callback); }
        disconnect() { callbacks.delete(this.callback); }
      });
      return (width: number) => act(() => {
        for (const callback of [...callbacks]) {
          callback([{ contentRect: { width } } as ResizeObserverEntry], {} as ResizeObserver);
        }
      });
    }

    it('keeps panel identity, text and focus through narrow, wide and narrow layouts', () => {
      const resize = observeWidth();
      const onChange = vi.fn();
      const label = 'A very long title '.repeat(10).trim();
      render(
        <Tabs compactBelow="sm" aria-label="Sections" keepMounted onChange={onChange} action={<button>Create</button>}>
          <TabPanel value="guide" label="Guide">Read this first</TabPanel>
          <TabPanel value="later" label="Later" disabled>Coming soon</TabPanel>
          <TabPanel value="edit" label={label}><input aria-label="Draft" /></TabPanel>
        </Tabs>
      );
      const action = screen.getByRole('button', { name: 'Create' });
      const input = screen.getByLabelText('Draft');
      resize(320);
      const select = screen.getByRole('combobox', { name: 'Sections' });
      expect(screen.queryByRole('tablist')).toBeNull();
      expect(screen.getByRole('option', { name: 'Later' })).toBeDisabled();
      fireEvent.change(select, { target: { value: 'later' } });
      expect(onChange).not.toHaveBeenCalled();
      fireEvent.change(select, { target: { value: 'edit' } });
      const region = screen.getByRole('region', { name: label });
      expect(select).toHaveAttribute('aria-controls', region.id);
      expect(select).toHaveAttribute('title', label);
      expect(region).not.toHaveAttribute('aria-labelledby');
      fireEvent.change(input, { target: { value: 'Unfinished' } });
      input.focus();
      resize(1280);
      expect(screen.getByRole('tabpanel', { name: label })).toBe(region);
      expect(screen.getByRole('tab', { selected: true })).toHaveAttribute('aria-controls', region.id);
      expect(input).toHaveFocus();
      resize(320);
      expect(screen.getByRole('combobox', { name: 'Sections' })).toHaveValue('edit');
      expect(screen.getByRole('region', { name: label })).toBe(region);
      expect(screen.getByLabelText('Draft')).toBe(input);
      expect(input).toHaveFocus();
      expect(input).toHaveValue('Unfinished');
      expect(screen.getByRole('button', { name: 'Create' })).toBe(action);
      expect(onChange).toHaveBeenCalledExactlyOnceWith('edit');
    });

    it('links external panels through the 808px breakpoint without changing selection or focus', () => {
      const resize = observeWidth();
      const onChange = vi.fn();
      const draw = (value: string) => <>
        <Tabs value={value} compactBelow={808} aria-label="Sections" onChange={onChange} tabs={[
          { value: 'external', label: 'External', panelId: 'external-panel' },
          { value: 'inline', label: 'Inline', panelId: 'external-panel', content: 'Inline content' },
          { value: 'plain', label: 'Plain' },
        ]} />
        <section id="external-panel" aria-label="External content" hidden={value !== 'external'} />
      </>;
      const { rerender } = render(draw('external'));
      resize(808);
      const external = screen.getByRole('region', { name: 'External content' });
      const tab = screen.getByRole('tab', { name: 'External', selected: true });
      expect(tab).toHaveAttribute('aria-controls', external.id);
      expect(screen.getByRole('tab', { name: 'Plain' })).not.toHaveAttribute('aria-controls');
      const inlineId = screen.getByRole('tab', { name: 'Inline' }).getAttribute('aria-controls');
      expect(inlineId).not.toBe(external.id);
      tab.focus();
      resize(807);
      const picker = screen.getByRole('combobox', { name: 'Sections' });
      expect(picker).toHaveFocus();
      expect(picker).toHaveAttribute('aria-controls', external.id);
      rerender(draw('inline'));
      expect(screen.getByRole('region', { name: 'Inline' }).id).toBe(inlineId);
      expect(picker).toHaveAttribute('aria-controls', inlineId);
      rerender(draw('plain'));
      expect(picker).not.toHaveAttribute('aria-controls');
      rerender(draw('external'));
      resize(808);
      const restored = screen.getByRole('tab', { name: 'External', selected: true });
      expect(restored).toHaveFocus();
      expect(restored).toHaveAttribute('aria-controls', external.id);
      expect(onChange).not.toHaveBeenCalled();
    });

    it('uses one controlled selection and transfers navigation focus only when the control changes', () => {
      const resize = observeWidth();
      const onChange = vi.fn();
      const draw = (value: string) => (
        <Tabs value={value} compactBelow={480} aria-label="Sections" onChange={onChange}
          tabs={[{ value: '', label: 'Home' }, { value: 'edit', label: 'Edit' }]} />
      );
      const { rerender } = render(draw(''));
      resize(480);
      screen.getByRole('tab', { name: 'Home' }).focus();
      resize(479);
      const picker = screen.getByRole('combobox', { name: 'Sections' });
      expect(picker).toHaveFocus();
      expect(picker).not.toHaveAttribute('aria-controls');
      expect(picker).toHaveValue('');
      fireEvent.change(picker, { target: { value: 'edit' } });
      expect(picker).toHaveValue('');
      rerender(draw('edit'));
      expect(picker).toHaveValue('edit');
      resize(480);
      expect(screen.getByRole('tab', { name: 'Edit', selected: true })).toHaveFocus();
      expect(onChange).toHaveBeenCalledExactlyOnceWith('edit');
    });

    it.each(['removed', 'disabled'])('does not impersonate the first tab after a controlled selection is %s', reason => {
      const resize = observeWidth();
      const onChange = vi.fn();
      const home = { value: '', label: 'Home', content: 'Home panel' };
      const editor = { value: 'edit', label: 'Edit', content: 'Editor' };
      const draw = (available: boolean, value = 'edit') => (
        <Tabs value={value} compactBelow="sm" aria-label="Sections" onChange={onChange}
          tabs={available ? [home, editor] : reason === 'disabled' ? [home, { ...editor, disabled: true }] : [home]} />
      );
      const { rerender } = render(draw(true));
      resize(320);
      const picker = screen.getByRole('combobox', { name: 'Sections' });
      expect(picker).toHaveValue('edit');
      rerender(draw(false));
      expect(picker).not.toHaveValue('');
      expect(picker).not.toHaveValue('edit');
      expect(picker).not.toHaveAttribute('aria-controls');
      expect(screen.queryByRole('region')).toBeNull();
      expect(onChange).not.toHaveBeenCalled();
      picker.focus();
      resize(1024);
      expect(screen.queryByRole('tab', { selected: true })).toBeNull();
      expect(screen.queryByRole('tabpanel')).toBeNull();
      expect(screen.getByRole('tab', { name: 'Home' })).toHaveFocus();
      resize(320);
      const mobile = screen.getByRole('combobox', { name: 'Sections' });
      fireEvent.change(mobile, { target: { value: '' } });
      expect(onChange).toHaveBeenCalledExactlyOnceWith('');
      rerender(draw(false, ''));
      expect(mobile).toHaveValue('');
      expect(screen.getByRole('region', { name: 'Home' })).toHaveTextContent('Home panel');
    });

    it('hydrates the server strip before measuring and never drops a close action', () => {
      const resize = observeWidth();
      const tabs = [{ value: 'edit', label: 'Edit', content: 'Draft', closable: true }];
      const sections = <Tabs compactBelow="sm" aria-label="Sections" tabs={tabs} />;
      const container = document.body.appendChild(document.createElement('div'));
      container.innerHTML = renderToString(sections);
      const panel = screen.getByRole('tabpanel', { name: 'Edit' });
      const { rerender } = render(sections, { container, hydrate: true });
      resize(320);
      expect(screen.getByRole('region', { name: 'Edit' })).toBe(panel);
      rerender(<Tabs compactBelow="sm" aria-label="Sections" tabs={tabs} onClose={() => {}} />);
      expect(screen.getByRole('button', { name: 'Close Edit' })).toBeVisible();
      expect(screen.getByRole('tabpanel', { name: 'Edit' })).toBe(panel);
    });
  });

  describe('individual closure', () => {
    it('requests closure of an inactive tab without selecting it or nesting buttons', () => {
      const onClose = vi.fn(),
        onChange = vi.fn();
      const { container } = render(
        <Tabs
          value="a"
          onChange={onChange}
          onClose={onClose}
          tabs={[
            { value: 'a', label: 'A', closable: true },
            { value: 'b', label: 'B', closable: true },
          ]}
        />
      );
      fireEvent.click(screen.getByRole('button', { name: 'Close B' }));
      expect(onClose).toHaveBeenCalledWith('b');
      expect(onChange).not.toHaveBeenCalled();
      expect(screen.getByRole('tab', { name: 'B' })).toBeInTheDocument();
      expect(container.querySelector('button button')).toBeNull();
    });

    it('supports Delete and moves focus only when the caller removes the tab', () => {
      const onClose = vi.fn();
      const tabs = [
        { value: 'a', label: 'A', closable: true },
        { value: 'b', label: 'B', closable: true },
      ];
      const { rerender } = render(<Tabs value="a" tabs={tabs} onClose={onClose} />);
      const first = screen.getByRole('tab', { name: 'A' });
      first.focus();
      fireEvent.keyDown(first, { key: 'Delete' });
      expect(onClose).toHaveBeenCalledWith('a');
      expect(first).toHaveFocus();
      rerender(<Tabs value="b" tabs={tabs.slice(1)} onClose={onClose} />);
      expect(screen.getByRole('tab', { name: 'B' })).toHaveFocus();
    });

    it('hands keyboard focus to the next enabled tab on immediate removal', async () => {
      const user = userEvent.setup();
      function Editor() {
        const [items, setItems] = useState(['A', 'B', 'C']);
        return <Tabs tabs={items.map(value => ({ value, label: value, closable: true, disabled: value === 'B' }))}
          onClose={key => setItems(items.filter(item => item !== key))} />;
      }
      render(<Editor />);
      await user.tab();
      expect(screen.getByRole('tab', { name: 'A' })).toHaveFocus();
      await user.keyboard('{Delete}');
      expect(screen.getByRole('tab', { name: 'C', selected: true })).toHaveFocus();
    });

    it.each(['field', 'another tab', 'blur'] as const)('does not reclaim focus after Delete and a move to %s', async destination => {
      const user = userEvent.setup();
      const onClose = vi.fn();
      const items = ['A', 'B', 'C'].map(value => ({ value, label: value, closable: true }));
      const view = (removed: boolean) => (
        <>
          <Tabs value={removed ? 'B' : 'A'} tabs={removed ? items.slice(1) : items} onClose={onClose} />
          <input aria-label="Search" />
        </>
      );
      const { rerender } = render(view(false));
      const first = screen.getByRole('tab', { name: 'A' });
      act(() => first.focus());
      await user.keyboard('{Delete}');
      expect(onClose).toHaveBeenCalledExactlyOnceWith('A');
      const target = destination === 'another tab' ? screen.getByRole('tab', { name: 'C' }) : screen.getByRole('textbox');
      act(() => target.focus());
      if (destination === 'blur') act(() => target.blur());
      const expected = destination === 'blur' ? document.body : target;
      expect(document.activeElement).toBe(expected);
      rerender(view(true));
      expect(document.activeElement).toBe(expected);
    });

    it('does not restore a cancelled close when the tab disappears later', async () => {
      const user = userEvent.setup();
      const onClose = vi.fn();
      const tabs = ['A', 'B'].map(value => ({ value, label: value, closable: true }));
      const { rerender } = render(<Tabs value="A" tabs={tabs} onClose={onClose} />);
      const first = screen.getByRole('tab', { name: 'A' });
      act(() => first.focus());
      await user.keyboard('{Delete}{Escape}');
      expect(onClose).toHaveBeenCalledExactlyOnceWith('A');
      expect(first).toHaveFocus();
      act(() => first.blur());
      rerender(<Tabs value="B" tabs={tabs.slice(1)} onClose={onClose} />);
      expect(document.activeElement).toBe(document.body);
    });

    it('can suspend closure while keeping selection enabled', () => {
      const onClose = vi.fn(),
        onChange = vi.fn();
      render(
        <Tabs
          value="a"
          onChange={onChange}
          onClose={onClose}
          tabs={[
            { value: 'a', label: 'A' },
            { value: 'b', label: 'B', closable: true, closeDisabled: true },
          ]}
        />
      );
      expect(screen.getByRole('button', { name: 'Close B' })).toBeDisabled();
      fireEvent.keyDown(screen.getByRole('tab', { name: 'B' }), { key: 'Delete' });
      expect(onClose).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole('tab', { name: 'B' }));
      expect(onChange).toHaveBeenCalledWith('b');
    });

    it('selects and focuses the next enabled tab after the caller removes the active uncontrolled tab', () => {
      const onChange = vi.fn();
      const tabs = ['a', 'b', 'c', 'd'].map(value => ({
        value, label: value, content: value, disabled: value === 'c', closable: true,
      }));
      const draw = (items: typeof tabs) => <Tabs tabs={items} defaultValue="b" onClose={() => {}} onChange={onChange} />;
      const { rerender } = render(draw(tabs));
      fireEvent.keyDown(screen.getByRole('tab', { name: 'b' }), { key: 'Delete' });
      rerender(draw(tabs.filter(tab => tab.value !== 'b')));
      expect(screen.getByRole('tab', { name: 'd', selected: true })).toHaveFocus();
      expect(onChange).toHaveBeenCalledExactlyOnceWith('d');
    });
  });
  describe('panel rendering', () => {
    it('keeps inactive targets mounted but releases their content and tab stop', async () => {
      const user = userEvent.setup();
      render(
        <Tabs aria-label="Sections">
          <TabPanel value="guide" label="Guide">Read this first</TabPanel>
          <TabPanel value="editor" label="Editor" tabIndex={-1}>
            <input aria-label="Title" />
          </TabPanel>
        </Tabs>
      );
      const guide = screen.getByRole('tab', { name: 'Guide' });
      const editor = screen.getByRole('tab', { name: 'Editor' });
      const readingPanel = screen.getByRole('tabpanel', { name: 'Guide' });
      const editingPanel = document.getElementById(editor.getAttribute('aria-controls')!);
      expect(editingPanel).toHaveAttribute('hidden');
      expect(editingPanel).toBeEmptyDOMElement();
      await user.click(guide);
      await user.tab();
      expect(readingPanel).toHaveFocus();

      await user.click(editor);
      expect(screen.getByRole('tabpanel', { name: 'Editor' })).toBe(editingPanel);
      expect(readingPanel).toHaveAttribute('hidden');
      expect(readingPanel).toHaveAttribute('tabindex', '-1');
      expect(readingPanel).toBeEmptyDOMElement();
      await user.tab();
      expect(screen.getByRole('textbox', { name: 'Title' })).toHaveFocus();
    });

    it('preserves hidden state with keepMounted and honors an item override of the group tab stop', () => {
      render(
        <Tabs
          keepMounted
          panelTabIndex={-1}
          tabs={[
            { value: 'edit', label: 'Edit', content: <input aria-label="Draft" /> },
            { value: 'read', label: 'Read', content: 'Preview', panelTabIndex: 0 },
          ]}
        />
      );
      expect(screen.getByRole('tabpanel')).toHaveAttribute('tabindex', '-1');
      const draft = screen.getByRole('textbox');
      fireEvent.change(draft, { target: { value: 'Unfinished' } });
      fireEvent.click(screen.getByRole('tab', { name: 'Read' }));
      expect(screen.getByRole('tabpanel')).toHaveAttribute('tabindex', '0');
      expect(draft).not.toBeVisible();
      fireEvent.click(screen.getByRole('tab', { name: 'Edit' }));
      expect(screen.getByRole('textbox')).toHaveValue('Unfinished');
    });

    it('keeps unique reciprocal IDs across strips and reordering with whitespace in values', () => {
      const items = [
        { value: 'a b', label: 'First', content: 'One' },
        { value: 'a%20b', label: 'Second', content: 'Two' },
      ];
      const draw = (tabs: typeof items) => (
        <>
          <Tabs tabs={tabs} aria-label="Left" />
          <Tabs tabs={items} aria-label="Right" />
        </>
      );
      const { rerender } = render(draw(items));
      const tabs = screen.getAllByRole('tab');
      const ids = tabs.map((tab) => tab.getAttribute('aria-controls')!);
      expect(new Set(ids).size).toBe(4);
      rerender(draw([...items].reverse()));
      tabs.forEach((tab, index) => {
        expect(tab).toBeInTheDocument();
        expect(tab).toHaveAttribute('aria-controls', ids[index]);
        expect(ids[index]).toMatch(/^\S+$/);
        expect(tab.id).toMatch(/^\S+$/);
        const panel = document.getElementById(ids[index]);
        expect(panel).toHaveAttribute('role', 'tabpanel');
        expect(panel).toHaveAttribute('aria-labelledby', tab.id);
      });
    });

    it('selects the first enabled TabPanel when the caller omits a default', () => {
      render(<Tabs aria-label="Manual">
        <TabPanel value="future" disabled>Coming soon</TabPanel>
        <TabPanel value="" label="Guide">Start here</TabPanel>
        <TabPanel value="api">Reference</TabPanel>
      </Tabs>);
      expect(screen.getByRole('tab', { name: 'Guide', selected: true })).toHaveAttribute('tabindex', '0');
      expect(screen.getByRole('tabpanel', { name: 'Guide' })).toHaveTextContent('Start here');
    });

    it('retains selection through reorder, then selects an available tab if the chosen one disappears', () => {
      const onChange = vi.fn();
      const a = { value: 'a', label: 'A', content: 'First' };
      const b = { value: 'b', label: 'B', content: 'Second' };
      const c = { value: 'c', label: 'C', content: 'Third' };
      const { rerender } = render(<Tabs tabs={[]} defaultValue="b" onChange={onChange} />);
      rerender(<Tabs tabs={[a, b, c]} onChange={onChange} />);
      expect(screen.getByRole('tab', { selected: true })).toHaveTextContent('B');
      rerender(<Tabs tabs={[c, a, b]} onChange={onChange} />);
      expect(screen.getByRole('tab', { selected: true })).toHaveTextContent('B');
      rerender(<Tabs tabs={[{ ...a, disabled: true }, c]} onChange={onChange} />);
      expect(screen.getByRole('tabpanel')).toHaveTextContent('Third');
      rerender(<Tabs tabs={[a, b, c]} onChange={onChange} />);
      expect(screen.getByRole('tab', { selected: true })).toHaveTextContent('C');
      expect(onChange).not.toHaveBeenCalled();
    });

    it('renders the panel of the active tab when content is provided', () => {
      render(
        <Tabs
          tabs={[
            { value: 'a', label: 'Tab A', content: <div>panel-a</div> },
            { value: 'b', label: 'Tab B', content: <div>panel-b</div> },
          ]}
          defaultValue="a"
        />
      );
      expect(screen.getByText('panel-a')).toBeInTheDocument();
      expect(screen.queryByText('panel-b')).not.toBeInTheDocument();
    });

    it('skips the panel box entirely when tabs have no content (strip-only mode)', () => {
      // Strip-only callers (e.g. pages that own their content
      // rendering below the tabs) must not get an empty 16px panel
      // gap underneath the tab strip.
      const { container } = render(
        <Tabs
          tabs={[
            { value: 'a', label: 'Tab A' },
            { value: 'b', label: 'Tab B' },
          ]}
          defaultValue="a"
        />
      );
      expect(container.querySelectorAll('[role="tabpanel"]')).toHaveLength(0);
      for (const tab of screen.getAllByRole('tab')) expect(tab).not.toHaveAttribute('aria-controls');
    });
  });

  describe('action slot', () => {
    it('renders an action node to the right of the tab strip', () => {
      render(
        <Tabs tabs={[{ value: 'a', label: 'Tab A' }]} defaultValue="a" action={<button type="button">Create</button>} />
      );
      expect(screen.getByRole('button', { name: 'Create' })).toBeInTheDocument();
    });

    it('does not render an action when no action prop is provided', () => {
      render(<Tabs tabs={[{ value: 'a', label: 'Tab A' }]} defaultValue="a" />);
      // No "Create" button should exist; the only buttons in the
      // tree are the MUI tab buttons (role="tab").
      expect(screen.queryByRole('button', { name: 'Create' })).toBeNull();
      expect(screen.queryAllByRole('button').every((b) => b.getAttribute('role') === 'tab')).toBe(true);
    });

    it('treats null and false as no-action (truthiness gate)', () => {
      // Conditional rendering at call-sites ("show button only when
      // X") commonly evaluates to `null` or `false` — the slot
      // must not produce a stray empty Box in that case.
      const { rerender } = render(<Tabs tabs={[{ value: 'a', label: 'Tab A' }]} defaultValue="a" action={null} />);
      expect(screen.queryByRole('button', { name: 'Create' })).toBeNull();

      rerender(<Tabs tabs={[{ value: 'a', label: 'Tab A' }]} defaultValue="a" action={false} />);
      expect(screen.queryByRole('button', { name: 'Create' })).toBeNull();
    });
  });

  describe('controlled mode', () => {
    it('calls onChange with the new tab value (string-typed signature)', () => {
      const onChange = vi.fn();
      render(
        <Tabs
          tabs={[
            { value: 'a', label: 'Tab A' },
            { value: 'b', label: 'Tab B' },
          ]}
          value="a"
          onChange={onChange}
        />
      );
      fireEvent.click(screen.getByRole('tab', { name: 'Tab B' }));
      expect(onChange).toHaveBeenCalledWith('b');
    });
  });
});
