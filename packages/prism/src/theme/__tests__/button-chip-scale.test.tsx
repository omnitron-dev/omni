import { render } from '@testing-library/react';
import Button from '@mui/material/Button';
import Chip from '@mui/material/Chip';
import { ThemeProvider } from '@mui/material/styles';
import { describe, expect, it } from 'vitest';
import { createPrismTheme } from '../create-theme.js';
import { multilineChipSx } from '../components/Chip.js';

const buttonSizes = [['small', 13], ['medium', 14], ['large', 16], ['xLarge', 15]] as const;

describe('Button and Chip text scaling', () => {
  it.each([
    ['light', 'standard', true, 1],
    ['dark', 'compact', false, 0.75],
    ['dark', 'comfortable', true, 1.25],
  ] as const)('keeps the %s theme dimensions at %s density relative to the root', (mode, density, enabled, multiplier) => {
    const theme = createPrismTheme({ mode, density, cssVariables: { enabled } });
    const { getByTestId } = render(
      <ThemeProvider theme={theme}>
        {buttonSizes.map(([size]) => (
          <Button key={size} data-testid={size} size={size} variant="outlined">Save</Button>
        ))}
        <Button shape="circle" size="small" data-testid="circle" aria-label="Add">+</Button>
        <Chip size="xSmall" data-testid="tiny" label="New" />
        <Chip size="small" data-testid="small-chip" label="Pending" variant="outlined" />
        <Chip size="medium" data-testid="medium-chip" label="Ready" />
        <Chip size="small" data-testid="wrapped" label="Needs review" sx={multilineChipSx} />
      </ThemeProvider>
    );

    // Check the emitted unit as well as the baseline. At 16px, fixed pixels
    // would produce exactly the same computed values as scalable lengths.
    const rules = Array.from(document.styleSheets).flatMap(sheet => Array.from(sheet.cssRules))
      .filter((rule): rule is CSSStyleRule => 'selectorText' in rule && typeof rule.selectorText === 'string');
    const relative = (name: string, property: string, pixels: number) => {
      const element = getByTestId(name);
      expect(getComputedStyle(element).getPropertyValue(property)).toBe(pixels + 'px');
      const declarations = rules.filter(rule => element.matches(rule.selectorText))
        .map(rule => rule.style.getPropertyValue(property)).filter(Boolean);
      expect(declarations.at(-1)).toBe(pixels / 16 + 'rem');
    };
    for (const [size, font] of buttonSizes) relative(size, 'font-size', font);
    relative('circle', 'height', 30);
    relative('circle', 'min-width', 30);
    relative('xLarge', 'min-height', 56);
    relative('tiny', 'height', 20);
    relative('tiny', 'font-size', 11);
    relative('small-chip', 'font-size', 13);
    relative('small-chip', 'height', 24 * multiplier);
    relative('medium-chip', 'height', 32 * multiplier);
    expect(getComputedStyle(getByTestId('small-chip')).minHeight).toBe('calc(1lh + 2px)');
    expect(getComputedStyle(getByTestId('wrapped')).height).toBe('auto');
    relative('wrapped', 'min-height', 24 * multiplier);
  });
});
