import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JSDOM } from 'jsdom';
import { expect, it } from 'vitest';
import { defineLumenConfig } from '../config/define.js';
import { buildClientAssets } from './client-build.js';
import { hydrateStyles } from './hydrate-styles.js';

const html = '<head><style data-lumen-ssr data-emotion="ui-global a">@import url("/theme.css");</style>' +
  '<style data-emotion="ui b">.b{color:blue}</style></head>';

it('bundles the style handoff before even the first dependency of a custom client', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lumen-style-entry-'));
  const { window } = new JSDOM(html, { runScripts: 'outside-only', url: 'https://example.test/' });
  try {
    const style = window.document.querySelector('style')!;
    Object.defineProperty(style, 'sheet', { value: { cssRules: [{
      type: window.CSSRule.IMPORT_RULE,
      styleSheet: { cssRules: [{ cssText: ':root { --spacing: 8px; }' }, { cssText: '.a { width: 15px; }' }] },
    }] } });
    await writeFile(join(root, 'first.js'), 'window.atImport = document.head.querySelector("style").textContent;');
    await writeFile(join(root, 'client.js'), 'import "./first.js";');
    for (const externalSsrStyles of [false, true]) {
      const { scripts, assets } = await buildClientAssets(root, defineLumenConfig({
        title: 'Styles', clientEntry: 'client.js', externalSsrStyles,
      }));
      expect(scripts).toHaveLength(1);
      window.eval(String(assets.get(scripts[0]!)));
      expect(window.atImport).toBe(externalSsrStyles
        ? ':root { --spacing: 8px; }\n.a { width: 15px; }'
        : '@import url("/theme.css");');
    }
    expect(Array.from(window.document.querySelectorAll('style'), s => s.dataset.emotion)).toEqual(['ui-global a', 'ui b']);
    expect(window.document.querySelector('style:last-child')?.textContent).toBe('.b{color:blue}');
  } finally {
    window.close();
    await rm(root, { recursive: true, force: true });
  }
});

it('retains the source import when its stylesheet is unavailable or cannot be transferred', () => {
  const { window } = new JSDOM(html, { runScripts: 'outside-only', url: 'https://example.test/' });
  try {
    const style = window.document.querySelector('style')!;
    for (const styleSheet of [null, { cssRules: [] },
      { get cssRules() { throw new window.DOMException('cross-origin', 'SecurityError'); } },
      { cssRules: [{ cssText: '/* empty */' }] },
    ]) {
      const cssRules = [{ type: window.CSSRule.IMPORT_RULE, styleSheet }];
      Object.defineProperty(style, 'sheet', { configurable: true, value: { cssRules } });
      window.eval(hydrateStyles);
      expect(window.document.querySelector('style')).toBe(style);
      expect(style.textContent).toBe('@import url("/theme.css");');
      expect(window.document.querySelectorAll('style')).toHaveLength(2);
    }
  } finally {
    window.close();
  }
});
