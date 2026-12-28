import { StrictMode } from 'react';
import { renderToString } from 'react-dom/server';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createTheme, ThemeProvider } from '@mui/material/styles';
import { LocalizationProvider } from '@mui/x-date-pickers/LocalizationProvider';
import { AdapterDayjs } from '@mui/x-date-pickers/AdapterDayjs';
import { afterEach, expect, it, vi } from 'vitest';

const theme = createTheme();

function Wrapper({ children }: { children: React.ReactNode }) {
  return (
    <StrictMode>
      <ThemeProvider theme={theme}>
        <LocalizationProvider dateAdapter={AdapterDayjs}>{children}</LocalizationProvider>
      </ThemeProvider>
    </StrictMode>
  );
}

afterEach(() => {
  cleanup();
  vi.doUnmock('./date-range-fields.js');
  vi.unstubAllGlobals();
});

// Hold only the dynamic import. Successful renders use the real MUI fields.
function delayFields() {
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  const started = vi.fn();
  vi.doMock('./date-range-fields.js', async importOriginal => {
    started();
    await pending;
    return importOriginal<typeof import('./date-range-fields.js')>();
  });
  return { started, release };
}

it('renders a closed range on the server and clears it on the client without importing either picker', async () => {
  const load = vi.fn();
  vi.doMock('./date-range-fields.js', async importOriginal => {
    load();
    return importOriginal<typeof import('./date-range-fields.js')>();
  });
  const { DateRangeInput, DateRangePicker, useDateRangePicker } = await import('./index.js');
  const change = vi.fn();
  function Closed() {
    return (
      <ThemeProvider theme={theme}>
        <DateRangeInput startDate="2026-03-01" endDate="2026-03-07" onChange={change} />
        <DateRangePicker {...useDateRangePicker()} keepMounted />
      </ThemeProvider>
    );
  }
  const html = renderToString(<Closed />);
  expect(html).toContain('01 – 07 Mar 2026');
  expect(html).not.toContain('role="dialog"');
  const user = userEvent.setup();
  render(<Closed />);
  await user.click(screen.getByRole('button', { name: 'Clear date range' }));
  expect(change).toHaveBeenCalledExactlyOnceWith('', '');
  expect(screen.queryByRole('dialog')).toBeNull();
  await vi.dynamicImportSettled();
  expect(load).not.toHaveBeenCalled();
});

it('can escape a pending import and apply only the current range after reopening', async () => {
  const { started, release } = delayFields();
  const { DateRangeInput } = await import('./index.js');
  const user = userEvent.setup();
  const change = vi.fn();
  const range = (start: string) => (
    <DateRangeInput startDate={start} endDate="2026-03-07" onChange={change}
      pickerTranslations={{ loading: 'Loading calendar', apply: 'Use range' }} />
  );
  const view = render(range('2026-03-01'), { wrapper: Wrapper });
  const field = screen.getByRole('textbox');
  expect(field).toHaveAttribute('aria-haspopup', 'dialog');
  expect(field).toHaveAttribute('aria-expanded', 'false');
  act(() => { field.focus(); });
  await user.keyboard('{Enter}');
  await waitFor(() => expect(started).toHaveBeenCalledTimes(1));
  expect(field).toHaveAttribute('aria-expanded', 'true');
  expect(screen.getByRole('status')).toHaveTextContent('Loading calendar');
  expect(screen.getByRole('button', { name: 'Use range' })).toBeDisabled();
  await user.keyboard('{Escape}');
  expect(await screen.findByRole('textbox')).toHaveAttribute('aria-expanded', 'false');
  await act(async () => { release(); await vi.dynamicImportSettled(); });
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(change).not.toHaveBeenCalled();
  view.rerender(range('2026-03-02'));
  act(() => { field.focus(); });
  await user.keyboard(' ');
  await screen.findByRole('group', { name: 'Start date' });
  view.rerender(range('2026-03-03'));
  await user.click(screen.getByRole('button', { name: 'Use range' }));
  expect(change).toHaveBeenCalledExactlyOnceWith('2026-03-03', '2026-03-07');
});

it('ignores a late import failure after Cancel and loads normally on a later opening', async () => {
  let reject!: (error: Error) => void;
  const pending = new Promise<never>((_, fail) => { reject = fail; });
  const load = vi.fn(() => pending);
  vi.doMock('./date-range-fields.js', load);
  const { DateRangeInput } = await import('./index.js');
  const user = userEvent.setup();
  const change = vi.fn();
  render(<DateRangeInput startDate="" endDate="" onChange={change} />, { wrapper: Wrapper });
  await user.click(screen.getByRole('textbox'));
  await waitFor(() => expect(load).toHaveBeenCalledTimes(1));
  await user.click(screen.getByRole('button', { name: 'Cancel' }));
  const field = await screen.findByRole('textbox');
  await act(async () => {
    reject(new Error('offline'));
    await vi.dynamicImportSettled();
  });
  expect(screen.queryByRole('alert')).toBeNull();
  expect(screen.queryByRole('dialog')).toBeNull();
  vi.doUnmock('./date-range-fields.js');
  await user.click(field);
  await screen.findByRole('group', { name: 'Start date' });
  expect(screen.queryByRole('alert')).toBeNull();
  expect(change).not.toHaveBeenCalled();
});

it('keeps Apply disabled after an import failure and retries without submitting', async () => {
  vi.doMock('./date-range-fields.js', () => { throw new Error('chunk unavailable'); });
  const { DateRangeInput } = await import('./index.js');
  const user = userEvent.setup();
  const change = vi.fn();
  render(
    <DateRangeInput startDate="2026-03-01" endDate="2026-03-07" onChange={change}
      pickerTranslations={{ loadError: 'Calendar offline', retry: 'Try again' }} />,
    { wrapper: Wrapper }
  );
  await user.click(screen.getByRole('textbox'));
  expect(await screen.findByRole('alert')).toHaveTextContent('Calendar offline');
  expect(screen.getByRole('button', { name: 'Apply' })).toBeDisabled();
  vi.doUnmock('./date-range-fields.js');
  await user.click(screen.getByRole('button', { name: 'Try again' }));
  await screen.findByRole('group', { name: 'End date' });
  expect(screen.queryByRole('alert')).toBeNull();
  expect(screen.getByRole('button', { name: 'Apply' })).toBeEnabled();
  await user.click(screen.getByRole('button', { name: 'Cancel' }));
  expect(change).not.toHaveBeenCalled();
});

it('opens both desktop calendars with the latest controlled values', async () => {
  vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  const { started, release } = delayFields();
  const { DateRangeInput } = await import('./index.js');
  const user = userEvent.setup();
  const change = vi.fn();
  const range = (end: string) => (
    <DateRangeInput variant="calendar" startDate="2026-03-01" endDate={end} onChange={change} />
  );
  const view = render(range('2026-03-07'), { wrapper: Wrapper });
  await user.click(screen.getByRole('textbox'));
  await waitFor(() => expect(started).toHaveBeenCalledTimes(1));
  view.rerender(range('2026-03-08'));
  release();
  expect(await screen.findAllByRole('grid')).toHaveLength(2);
  await user.click(screen.getByRole('button', { name: 'Apply' }));
  expect(change).toHaveBeenCalledExactlyOnceWith('2026-03-01', '2026-03-08');
});
