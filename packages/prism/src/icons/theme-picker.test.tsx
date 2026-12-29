import { act, createContext, forwardRef, lazy, memo, Suspense } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { cleanup, render, screen, within } from '@testing-library/react';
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

function Launcher({ label }: { label: string }) {
  const { onOpen } = useSettingsDrawer();
  return (
    <button type="button" aria-label={label} onClick={onOpen}>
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

  it('rejects non-artwork element types, broken and circular wrappers before rendering', () => {
    const context = createContext(null);
    const circular = { $$typeof: Symbol.for('react.memo'), compare: null, type: {} };
    circular.type = circular;
    const init = vi.fn();
    for (const invalid of [
      context,
      context.Consumer,
      { getModuleId: 0 },
      { $$typeof: Symbol.for('react.client.reference') },
      { $$typeof: Symbol.for('react.forward_ref'), render: null },
      { ...memo(Palette), type: context.Consumer },
      { ...memo(Palette), compare: true },
      circular,
      { $$typeof: Symbol.for('react.lazy') },
      { $$typeof: Symbol.for('react.lazy'), _init: init, _payload: { _status: -1, _result: null } },
      { $$typeof: Symbol.for('react.lazy'), _init: init, _payload: { _status: 1, _result: {} } },
    ]) {
      const icons = { themePicker: invalid } as unknown as PrismIconSet;
      expect(() => selectPrismIcons(icons, ['themePicker'])).toThrow('Invalid Prism icon component for themePicker');
      expect(() =>
        renderToStaticMarkup(
          <PrismIconProvider icons={icons}>
            <ThemePickerIcon />
          </PrismIconProvider>
        )
      ).toThrow('Invalid Prism icon component for themePicker');
    }
    expect(init).not.toHaveBeenCalled();
  });

  it('preserves memo and lazy component identity without fetching at selection time', async () => {
    const artwork = memo(Palette);
    let finish!: () => void;
    const pending = new Promise<{ default: typeof artwork }>((resolve) => {
      finish = () => resolve({ default: artwork });
    });
    const load = vi.fn(() => pending);
    const icon = memo(lazy(load));
    const icons = { themePicker: icon };
    const select = () => selectPrismIcons(icons, ['themePicker']).themePicker;
    expect(select()).toBe(icon);
    expect(load).not.toHaveBeenCalled();
    const view = (
      <PrismIconProvider icons={icons}>
        <ThemePickerIcon titleAccess="Picker" />
      </PrismIconProvider>
    );
    render(<Suspense fallback="loading">{view}</Suspense>);
    expect(screen.getByText('loading')).toBeVisible();
    expect(select()).toBe(icon);
    await act(async () => finish());
    expect(screen.getByRole('img', { name: 'Picker' })).toHaveAttribute('data-artwork', 'palette');
    expect(select()).toBe(icon);
    expect(renderToStaticMarkup(view)).toContain('data-artwork="palette"');
    expect(load).toHaveBeenCalledTimes(1);
  });

  it.each([
    {
      locale: 'en',
      launch: 'Choose theme',
      labels: {
        title: 'Settings', mode: 'Mode', colorMode: 'Color mode',
        light: 'Light', dark: 'Dark', system: 'System',
        closeSettings: 'Close settings', close: 'Close', resetSettings: 'Reset settings to defaults',
      },
    },
    {
      locale: 'ru',
      launch: 'Выбрать тему',
      labels: {
        title: 'Настройки', mode: 'Тема', colorMode: 'Цветовая схема',
        light: 'Светлая', dark: 'Тёмная', system: 'Системная',
        closeSettings: 'Закрыть настройки', close: 'Закрыть', resetSettings: 'Сбросить настройки',
        reset: 'Восстановить значения по умолчанию',
      },
    },
  ])('keeps keyboard selection and focus in $locale with blocked storage', async ({ locale, launch, labels }) => {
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
          <Launcher label={launch} />
          <SettingsDrawer sections={['mode']} labels={locale === 'en' ? undefined : labels} />
        </SettingsProvider>
      );
      const launcher = screen.getByRole('button', { name: launch });
      const palette = launcher.querySelector('[data-prism-icon="themePicker"]');
      expect(palette).toBeTruthy();
      await user.tab();
      expect(document.activeElement).toBe(launcher);
      await user.keyboard('{Enter}');
      const drawer = within(screen.getByRole('dialog', { name: labels.title }));
      expect(drawer.getByText(labels.mode)).toBeVisible();
      expect(drawer.getByRole('button', { name: labels.closeSettings })).toBeVisible();
      expect(drawer.getByRole('button', { name: labels.close })).toBeVisible();
      const modes = within(drawer.getByRole('group', { name: labels.colorMode }));
      blocked.mockClear();
      await user.tab();
      await user.tab();
      for (const mode of ['light', 'dark', 'system'] as const) {
        const button = modes.getByRole('button', { name: labels[mode] });
        if (mode !== 'light') await user.keyboard('{ArrowRight}');
        expect(document.activeElement).toBe(button);
        await user.keyboard(' ');
        expect(button.getAttribute('aria-pressed')).toBe('true');
        expect(useSettingsStore.getState().mode).toBe(mode);
        expect(launcher.querySelector('svg')).toBe(palette);
      }
      expect(drawer.getByRole('button', { name: labels.resetSettings })).toBeVisible();
      expect(blocked).toHaveBeenCalled();
      await user.keyboard('{Escape}');
      expect(document.activeElement).toBe(launcher);
    } finally {
      cleanup();
      useSettingsStore.getState().setMode(previous);
    }
  });
});
