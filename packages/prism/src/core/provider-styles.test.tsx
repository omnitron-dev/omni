// @vitest-environment node
import { renderToString } from 'react-dom/server';
import CssBaseline from '@mui/material/CssBaseline';
import { enUS, ruRU } from '@mui/material/locale';
import { ThemeProvider, useTheme, type Theme } from '@mui/material/styles';
import { describe, expect, it } from 'vitest';
import { createPrismTheme, createPrismThemeWithLocale } from '../theme/create-theme.js';
import { PrismProvider } from './provider.js';
import { PrismProvider as LtrProvider } from './ltr.js';
import { createPrismSsrThemeScope } from './ssr-theme-scope.js';

const styles = (html: string) => Array.from(html.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/g), match => match[1]!);
const modes = ['protanopia', 'deuteranopia', 'tritanopia', 'achromatopsia'];

it('preserves the full locale registry and keeps selected locales distinct in one SSR scope', () => {
  const label = (theme: Theme) => theme.components?.MuiBreadcrumbs?.defaultProps?.expandText;
  expect(label(createPrismTheme({ locale: 'deDE' }))).toBe('Pfad anzeigen');
  const russian = label(createPrismThemeWithLocale(ruRU));
  expect(russian).toBe('Показать полный путь');
  expect(label(createPrismTheme({ locale: 'ruRU' }))).toBe(russian);
  expect(label(createPrismThemeWithLocale(enUS))).toBe(label(createPrismTheme()));

  function BreadcrumbLabel() {
    return <span>{label(useTheme()) ?? 'Show path'}</span>;
  }
  const Scope = createPrismSsrThemeScope();
  for (const Provider of [PrismProvider, LtrProvider]) {
    for (const locale of [ruRU, enUS, ruRU]) {
      const page = renderToString(<Scope><Provider muiLocale={locale}><BreadcrumbLabel /></Provider></Scope>);
      expect(page).toContain(`<span>${locale === ruRU ? russian : 'Show path'}</span>`);
    }
  }
});

describe('Prism document-local filters', () => {
  it('isolates all four SVG references from shared CSS, including with cached SSR themes', () => {
    const Scope = createPrismSsrThemeScope();
    const page = <PrismProvider mode="dark"><main /></PrismProvider>;
    const cached = renderToString(<Scope>{page}</Scope>);
    expect(cached).toEqual(renderToString(<Scope>{page}</Scope>));
    for (const html of [renderToString(page), cached]) {
      const sheets = styles(html);
      const local = sheets.filter(css => css.includes('-filter"'));
      expect(local).toHaveLength(1);
      for (const mode of modes) {
        expect(local[0]).toContain('html[data-vision="' + mode + '"]:not([data-showcase])');
        expect(local[0]).toContain('filter:url("#' + mode + '-filter")');
      }
      expect(local[0]!.length).toBeLessThan(800);
      const baseline = sheets.find(css => css.includes('.shiki span[style]'));
      expect(baseline).toContain('.shiki span[data-lt]');
      expect(baseline).toContain('code.shiki[data-lt]');
      expect(baseline).not.toContain('url(');
    }
  });

  it('keeps filters on a manually mounted baseline, independently of the SSR cache order', () => {
    const manual = <PrismProvider disableCssBaseline><CssBaseline /></PrismProvider>;
    const managed = <PrismProvider><main /></PrismProvider>;
    const expected = renderToString(manual);
    for (const mode of modes) expect(expected).toContain('url("#' + mode + '-filter")');
    for (const pages of [[manual, managed], [managed, manual]]) {
      const Scope = createPrismSsrThemeScope();
      for (const page of pages) {
        expect(renderToString(<Scope>{page}</Scope>)).toEqual(renderToString(page));
      }
    }
  });

  it('preserves standalone themes and the provider baseline opt-out', () => {
    const standalone = renderToString(<ThemeProvider theme={createPrismTheme()}><CssBaseline /></ThemeProvider>);
    for (const mode of modes) expect(standalone).toContain('url("#' + mode + '-filter")');
    const disabled = renderToString(<PrismProvider disableCssBaseline><main /></PrismProvider>);
    expect(disabled).not.toContain('data-vision');
    expect(disabled).not.toContain('.shiki span');
  });
});

it.each(['light', 'dark', 'system'] as const)('matches the entire first LTR response for %s', (mode) => {
  const Scope = createPrismSsrThemeScope();
  const render = (Provider: typeof PrismProvider) =>
    renderToString(
      <Scope>
        <Provider mode={mode}>
          <main>Page</main>
        </Provider>
      </Scope>
    );
  const expected = render(PrismProvider);
  expect(expected).toContain('data-emotion="prism-ltr');
  expect(render(LtrProvider)).toBe(expected);
});
