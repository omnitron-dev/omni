import { useRef } from 'react';
import { FormProvider, useForm } from 'react-hook-form';
import Dialog from '@mui/material/Dialog';
import { createTheme, ThemeProvider } from '@mui/material/styles';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FieldAutocomplete } from './field-autocomplete.js';

const countries = [
  { value: 'ca', label: 'Canada' },
  { value: 'fi', label: 'Finland' },
  { value: 'jp', label: 'Japan' },
];

function CountryDialog({ mode }: { mode: 'inline' | 'container' | 'theme' }) {
  const methods = useForm({ defaultValues: { country: '' } });
  const target = useRef<HTMLDivElement>(null);
  const field = (
    <FieldAutocomplete
      name="country"
      label="Country"
      options={countries}
      disablePortal={mode === 'inline' || undefined}
      slotProps={mode === 'container' ? { popper: { container: () => target.current } } : undefined}
    />
  );
  return (
    <FormProvider {...methods}>
      <Dialog open aria-labelledby="address-title" transitionDuration={0}>
        <h2 id="address-title">Address</h2>
        {mode === 'theme' ? (
          <ThemeProvider
            theme={createTheme({ components: { MuiAutocomplete: { defaultProps: { disablePortal: true } } } })}
          >
            {field}
          </ThemeProvider>
        ) : (
          field
        )}
        <div ref={target} data-testid="popup-target" />
        <output>{methods.watch('country')}</output>
      </Dialog>
    </FormProvider>
  );
}

describe('Field.Autocomplete in a modal dialog', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each(['inline', 'container', 'theme'] as const)(
    'keeps the list and keyboard selection inside (%s)',
    async (mode) => {
      const user = userEvent.setup();
      vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 200, 32));
      render(<CountryDialog mode={mode} />);
      const dialog = await screen.findByRole('dialog', { name: 'Address' });
      expect(dialog).toHaveAttribute('aria-modal', 'true');
      const input = within(dialog).getByRole('combobox', { name: 'Country' });
      await user.click(input);
      const list = await within(dialog).findByRole('listbox');
      expect(input).toHaveAttribute('aria-controls', list.id);
      if (mode === 'container') expect(screen.getByTestId('popup-target')).toContainElement(list);

      // Give the layout-free DOM a one-row viewport so MUI must scroll to the last option.
      const last = within(list).getByRole('option', { name: 'Japan' });
      Object.defineProperties(list, {
        clientHeight: { value: 32 },
        offsetHeight: { value: 32 },
        scrollHeight: { value: 96 },
      });
      Object.defineProperties(last, {
        offsetHeight: { value: 32 },
        getBoundingClientRect: { value: () => new DOMRect(0, 64, 200, 32) },
      });
      await user.keyboard('{End}');
      expect(input).toHaveAttribute('aria-activedescendant', last.id);
      expect(list.scrollTop).toBeGreaterThan(0);
      await user.keyboard('{Enter}');
      expect(input).toHaveFocus();
      expect(input).toHaveValue('Japan');
      expect(within(dialog).getByRole('status')).toHaveTextContent('jp');
      expect(input).toHaveAttribute('aria-expanded', 'false');
    }
  );
});
