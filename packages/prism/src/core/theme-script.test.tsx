// @vitest-environment node
import { renderToStaticMarkup } from 'react-dom/server';
import { type ReactElement } from 'react';
import { describe, expect, it } from 'vitest';
import { PrismProvider } from './provider.js';
import { PrismThemeScript, PrismThemeScriptContext } from './theme-script.js';

function headFor(attribute?: string) {
  const collected: ReactElement[] = [];
  const body = renderToStaticMarkup(
    <PrismThemeScriptContext.Provider value={element => collected.push(element)}>
      <PrismProvider modeStorageKey="guide" themeOverrides={({ mode }) => ({
        palette: { background: { default: mode === 'dark' ? '#102345' : '#f0f1f2' } },
      })}>
        <PrismThemeScript modeStorageKey="guide" nonce="n123" attribute={attribute} />
      </PrismProvider>
    </PrismThemeScriptContext.Provider>,
  );
  expect(body).not.toContain('data-prism-canvas');
  expect(collected).toHaveLength(1);
  return renderToStaticMarkup(collected[0]!);
}

describe('first paint of a Prism document', () => {
  it('puts both resolved canvas colors after the native selector and before any external CSS', () => {
    const head = headFor();
    expect(head).toContain('data-prism-canvas="">@layer{');
    expect(head).toContain(':where(html[data-prism-color-scheme="dark"]){color-scheme:dark;background-color:#102345}');
    expect(head).toContain(':where(html[data-prism-color-scheme="light"]){color-scheme:light;background-color:#f0f1f2}');
    expect(head.indexOf('</script>')).toBeLessThan(head.indexOf('data-prism-canvas'));
    expect(head.match(/nonce="n123"/g)).toHaveLength(2);
    expect(head.match(/localStorage.getItem\("guide"\)/g)).toHaveLength(1);
    expect(head).not.toContain('!important');
  });

  it('follows a custom data attribute or class without interpolating arbitrary selector syntax', () => {
    expect(headFor('data-guide-mode')).toContain('html[data-guide-mode="light"]');
    expect(headFor('class')).toContain('html.dark');
    expect(headFor('[data-custom-%s]')).not.toContain('data-prism-canvas');
  });
});
