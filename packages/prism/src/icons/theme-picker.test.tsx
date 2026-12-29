import { forwardRef } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import SvgIcon, { type SvgIconProps } from '@mui/material/SvgIcon';
import { SettingsDrawer, SettingsProvider, useSettingsDrawer } from '../components/settings/index.js';
import { useSettingsStore } from '../state/stores/settings.js';
import {
  PrismIconProvider,
  ThemeModeIcon,
  ThemePickerIcon,
  prismIconNames,
  selectPrismIcons,
  type PrismIconName,
  type PrismIconSet,
} from './index.js';

const Palette = forwardRef<SVGSVGElement, SvgIconProps>(function Palette(props, ref) {
  return (
    <SvgIcon {...props} ref={ref} data-artwork="palette">
      <circle cx="12" cy="12" r="9" />
    </SvgIcon>
  );
});

function Launcher() {
  const { onOpen } = useSettingsDrawer();
  return (
    <button type="button" aria-label="Choose theme" onClick={onOpen}>
      <ThemePickerIcon />
    </button>
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('theme chooser artwork', () => {
  it('renders a fixed palette independently from the three mode slots in SSR', () => {
    const slots = ['themePicker', 'themeLight', 'themeDark', 'themeSystem'];
    expect(prismIconNames).toEqual(expect.arrayContaining(slots));
    const html = renderToStaticMarkup(
      <PrismIconProvider icons={{ themePicker: Palette }}>
        <ThemePickerIcon titleAccess="Choose theme" />
        <ThemeModeIcon mode="light" />
        <ThemeModeIcon mode="dark" />
        <ThemeModeIcon mode="system" />
      </PrismIconProvider>
    );
    expect(html.match(/data-artwork="palette"/g)).toHaveLength(1);
    expect(html.match(/data-theme-icon=/g)).toHaveLength(3);
    for (const slot of slots) expect(html).toContain(`data-prism-icon="${slot}"`);
  });

  it('reads only requested artwork once per provider or explicit selection, preserving partial profiles', () => {
    const read = vi.fn(() => Palette);
    const profile = {
      get themePicker() {
        return read();
      },
      get themeDark(): never {
        throw new Error('Unused mode');
      },
      get navigation(): never {
        throw new Error('Application slot');
      },
    };
    const selected = selectPrismIcons(profile, ['themePicker', 'themePicker', 'themeLight']);
    expect(selected).toEqual({ themePicker: Palette });
    expect(read).toHaveBeenCalledTimes(1);
    const html = renderToStaticMarkup(
      <PrismIconProvider icons={profile}>
        <PrismIconProvider icons={{ themeSystem: Palette }}>
          <ThemePickerIcon />
          <ThemePickerIcon />
        </PrismIconProvider>
      </PrismIconProvider>
    );
    expect(html.match(/data-artwork="palette"/g)).toHaveLength(2);
    expect(read).toHaveBeenCalledTimes(2);
    const fallback = renderToStaticMarkup(
      <PrismIconProvider icons={{ themeSystem: Palette }}>
        <ThemePickerIcon />
      </PrismIconProvider>
    );
    expect(fallback).toContain('data-prism-icon="themePicker"');
    expect(fallback).not.toContain('data-artwork="palette"');
  });

  it('rejects unknown requests and invalid artwork and ignores inherited overrides', () => {
    const getter = vi.fn(() => Palette);
    for (const invalid of ['constructor', '__proto__', 'themeUnknown']) {
      expect(() =>
        selectPrismIcons(
          {
            get themePicker() {
              return getter();
            },
          },
          ['themePicker', invalid as PrismIconName]
        )
      ).toThrow(/unknown Prism icon slot/i);
    }
    expect(getter).not.toHaveBeenCalled();
    for (const invalid of ['svg', null, {}, <svg key="invalid" />]) {
      const profile = { themePicker: invalid } as unknown as PrismIconSet;
      expect(() => selectPrismIcons(profile, ['themePicker'])).toThrow(/invalid Prism icon component/i);
    }
    expect(selectPrismIcons(Object.create({ themePicker: Palette }), ['themePicker'])).toEqual({});
  });

  it('keeps keyboard selection and focus when storage is blocked and the theme changes', async () => {
    const user = userEvent.setup();
    const blocked = vi.fn(() => {
      throw new Error('Storage blocked');
    });
    vi.stubGlobal('localStorage', { getItem: blocked, setItem: blocked });
    const previous = useSettingsStore.getState().mode;
    try {
      await useSettingsStore.persist.rehydrate();
      expect(blocked).toHaveBeenCalled();
      render(
        <SettingsProvider>
          <Launcher />
          <SettingsDrawer sections={['mode']} />
        </SettingsProvider>
      );
      const launcher = screen.getByRole('button', { name: 'Choose theme' });
      const palette = launcher.querySelector('[data-prism-icon="themePicker"]');
      expect(palette).toBeTruthy();
      await user.tab();
      expect(document.activeElement).toBe(launcher);
      await user.keyboard('{Enter}');
      blocked.mockClear();
      await user.tab();
      await user.tab();
      for (const mode of ['light', 'dark', 'system'] as const) {
        const button = screen.getByRole('button', { name: new RegExp(`^${mode}$`, 'i') });
        if (mode !== 'light') await user.keyboard('{ArrowRight}');
        expect(document.activeElement).toBe(button);
        await user.keyboard(' ');
        expect(button.getAttribute('aria-pressed')).toBe('true');
        expect(useSettingsStore.getState().mode).toBe(mode);
        expect(launcher.querySelector('svg')).toBe(palette);
      }
      expect(blocked).toHaveBeenCalled();
      await user.keyboard('{Escape}');
      expect(document.activeElement).toBe(launcher);
    } finally {
      cleanup();
      useSettingsStore.getState().setMode(previous);
    }
  });
});
