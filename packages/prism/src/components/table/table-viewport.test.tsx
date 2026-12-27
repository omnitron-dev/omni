import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { isRowActionTarget, TableViewport } from './table-viewport.js';
it('browses rows without stealing editable controls and distinguishes open from selection', () => {
  const open = vi.fn(),
    select = vi.fn();
  render(
    <TableViewport label="Jobs">
      <table>
        <tbody>
          <tr onClick={open}>
            <td>First</td>
            <td>
              <input aria-label="Selected" type="checkbox" onClick={(e) => e.stopPropagation()} onChange={select} />
            </td>
          </tr>
          <tr>
            <td>
              <input aria-label="Name" />
            </td>
          </tr>
        </tbody>
      </table>
    </TableViewport>
  );
  const viewport = screen.getByRole('region');
  viewport.focus();
  fireEvent.keyDown(viewport, { key: 'ArrowDown' });
  const first = document.activeElement;
  expect(first?.textContent).toContain('First');
  fireEvent.keyDown(first!, { key: ' ' });
  expect(select).toHaveBeenCalledOnce();
  expect(open).not.toHaveBeenCalled();
  fireEvent.keyDown(first!, { key: 'Enter' });
  expect(open).toHaveBeenCalledOnce();
  fireEvent.keyDown(first!, { key: 'Escape' });
  expect(document.activeElement).toBe(viewport);
  screen.getByLabelText('Name').focus();
  fireEvent.keyDown(document.activeElement!, { key: 'Home' });
  expect(document.activeElement).toBe(screen.getByLabelText('Name'));
});
describe('native ownership', () => {
  it('leaves disclosure keys and clicks on nested summary text to the browser', () => {
    const open = vi.fn(), select = vi.fn();
    render(
      <TableViewport label="Resources">
        <table>
          <tbody>
            <tr data-row-action onClick={event => { if (isRowActionTarget(event.target)) open(); }}>
              <td>
                <input type="checkbox" aria-label="Select" onChange={select} />
                <details>
                  <summary><span>Runtime details</span></summary>
                  Instance ID
                </details>
              </td>
            </tr>
          </tbody>
        </table>
      </TableViewport>
    );
    const text = screen.getByText('Runtime details');
    const disclosure = text.closest('summary')!;
    for (const key of ['Enter', ' ', 'Home', 'End']) {
      expect(fireEvent.keyDown(disclosure, { key })).toBe(true);
    }
    fireEvent.click(text);
    expect(open).not.toHaveBeenCalled();
    expect(select).not.toHaveBeenCalled();
  });

  it('can leave row navigation to a specialized workspace', () => {
    render(
      <TableViewport keyboardNavigation={false}>
        <table>
          <tbody>
            <tr>
              <td>Files</td>
            </tr>
          </tbody>
        </table>
      </TableViewport>
    );
    const viewport = screen.getByRole('region');
    viewport.focus();
    expect(fireEvent.keyDown(viewport, { key: 'ArrowDown' })).toBe(true);
    expect(document.activeElement).toBe(viewport);
  });
});
