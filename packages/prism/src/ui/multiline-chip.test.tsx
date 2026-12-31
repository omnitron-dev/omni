import { cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { createPrismTheme } from '../theme/create-theme.js';
import { Chip, multilineChipSx, PrismThemeProvider } from './index.js';

afterEach(cleanup);

it.each([
  ['xSmall', 'standard', 20],
  ['small', 'standard', 24],
  ['small', 'compact', 18],
  ['medium', 'comfortable', 40],
] as const)('wraps only the selected %s chip at %s density', (size, density, minimum) => {
  const theme = createPrismTheme({ density, cssVariables: { enabled: false } });
  const long = 'НеобычноДлиннаяМетка'.repeat(5);
  const view = render(
    <PrismThemeProvider theme={theme}>
      <div style={{ width: 160, fontSize: '200%' }}>
        <Chip size={size} label={long} sx={multilineChipSx} data-testid="wrapped" />
        <Chip size={size} label="Default" data-testid="single" />
      </div>
    </PrismThemeProvider>
  );
  const root = getComputedStyle(view.getByTestId('wrapped'));
  expect(root.height).toBe('auto');
  expect(root.minHeight).toBe(minimum + 'px');
  expect(root.maxWidth).toBe('100%');
  const label = getComputedStyle(view.getByText(long));
  expect(label.whiteSpace).toBe('normal');
  expect(label.overflowWrap).toBe('anywhere');
  expect(label.overflow).toBe('visible');
  expect(getComputedStyle(view.getByTestId('single')).height).toBe(minimum + 'px');
  expect(getComputedStyle(view.getByText('Default')).textOverflow).toBe('ellipsis');
});

it('keeps native focus, keyboard deletion and both icons with a plain MUI theme', () => {
  const remove = vi.fn();
  const label = 'An editable label';
  const view = render(
    <Chip label={label} variant="outlined" sx={multilineChipSx} onDelete={remove}
      icon={<svg data-testid="icon" />} deleteIcon={<svg data-testid="delete" />} />
  );
  const chip = view.getByRole('button', { name: label });
  expect(getComputedStyle(chip).minHeight).toBe('32px');
  for (const icon of ['icon', 'delete']) expect(getComputedStyle(view.getByTestId(icon)).flexShrink).toBe('0');
  chip.focus();
  fireEvent.keyDown(chip, { key: 'Delete' });
  fireEvent.keyUp(chip, { key: 'Delete' });
  expect(document.activeElement).toBe(chip);
  expect(remove).toHaveBeenCalledTimes(1);
  fireEvent.click(view.getByTestId('delete'));
  expect(remove).toHaveBeenCalledTimes(2);
});
