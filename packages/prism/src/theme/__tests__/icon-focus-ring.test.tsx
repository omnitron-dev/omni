import { ThemeProvider } from '@mui/material/styles';
import Accordion from '@mui/material/Accordion';
import AccordionDetails from '@mui/material/AccordionDetails';
import AccordionSummary from '@mui/material/AccordionSummary';
import ButtonBase from '@mui/material/ButtonBase';
import { act, fireEvent, render } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { createPrismTheme, iconFocusRingProps, type IconFocusRingOptions } from '../index.js';

describe('iconFocusRingProps', () => {
  it.each(['light', 'dark'] as const)('moves only the opted-in %s focus ring to the icon', (mode) => {
    const { getByRole, getByTestId } = render(
      <ThemeProvider theme={createPrismTheme({ mode })}>
        <Accordion>
          <AccordionSummary className="Mui-focusVisible" {...iconFocusRingProps()}>
            <span data-prism-focus-icon="" data-testid="icon" aria-hidden="true" />Topics
          </AccordionSummary>
          <AccordionDetails>Articles</AccordionDetails>
        </Accordion>
        <ButtonBase className="Mui-focusVisible" {...iconFocusRingProps()}>No icon</ButtonBase>
        <ButtonBase className="Mui-focusVisible"><span data-prism-focus-icon="" />Unchanged</ButtonBase>
      </ThemeProvider>,
    );
    const owner = getComputedStyle(getByRole('button', { name: 'Topics' }));
    expect(owner.outlineStyle).toBe('none');
    expect(owner.boxShadow).toBe('none');
    const icon = getComputedStyle(getByTestId('icon'));
    expect(icon.outlineStyle).toBe('solid');
    expect(icon.outlineWidth).toBe('2px');
    expect(icon.outlineOffset).toBe('2px');
    expect(icon.borderRadius).toBe('50%');
    for (const name of ['No icon', 'Unchanged']) {
      expect(getComputedStyle(getByRole('button', { name })).outlineStyle).toBe('solid');
    }
  });

  it('limits a custom ring to the requested descendant of the focused control', () => {
    const options: IconFocusRingOptions = { iconSelector: '[data-topic-icon]', color: 'red', offset: 3 };
    const { getByTestId } = render(
      <ThemeProvider theme={createPrismTheme()}>
        <ButtonBase className="Mui-focusVisible" {...iconFocusRingProps(options)}>
          <span data-topic-icon="" data-testid="target" />
          <span data-prism-focus-icon="" data-testid="sibling" />Next
        </ButtonBase>
        <ButtonBase {...iconFocusRingProps(options)}>
          <span data-topic-icon="" data-testid="other" />Previous
        </ButtonBase>
      </ThemeProvider>,
    );
    const icon = getComputedStyle(getByTestId('target'));
    expect(icon.outlineColor).toBe('red');
    expect(icon.outlineOffset).toBe('3px');
    expect(getComputedStyle(getByTestId('sibling')).outlineStyle).not.toBe('solid');
    expect(getComputedStyle(getByTestId('other')).outlineStyle).not.toBe('solid');
  });

  it.each(['mouse', 'touch', 'pen'])('clears the keyboard ring on %s without moving focus', (pointerType) => {
    const activate = vi.fn();
    const { getByRole, getByTestId } = render(
      <ThemeProvider theme={createPrismTheme()}>
        <ButtonBase disableRipple className="Mui-focusVisible" {...iconFocusRingProps()} onClick={activate}>
          <span data-prism-focus-icon="" data-testid="icon" />Next
        </ButtonBase>
      </ThemeProvider>,
    );
    const button = getByRole('button');
    const icon = getByTestId('icon');
    act(() => button.focus());
    expect(getComputedStyle(icon).outlineStyle).toBe('solid');
    fireEvent.pointerDown(icon, { pointerType });
    fireEvent.click(icon);
    expect(activate).toHaveBeenCalledTimes(1);
    expect(button).toHaveFocus();
    expect(getComputedStyle(icon).outlineStyle).toBe('none');
    fireEvent.keyDown(button, { key: 'Enter' });
    expect(getComputedStyle(icon).outlineStyle).toBe('solid');
    fireEvent.pointerDown(icon, { pointerType });
    act(() => button.blur());
    act(() => button.focus());
    expect(getComputedStyle(icon).outlineStyle).toBe('solid');
  });
});
