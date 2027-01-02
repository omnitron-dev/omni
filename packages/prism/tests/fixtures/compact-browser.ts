import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

// Optional local variable-font subsets for reproducing narrow caption metrics.
// No font download or machine-specific path is required in CI.
async function localFonts() {
  const dir = process.env.PRISM_MANROPE_DIR;
  if (!dir) return '';
  const faces = await Promise.all(
    ['latin', 'cyrillic'].map(async (subset) => {
      const bytes = await readFile(resolve(dir, `manrope-normal-${subset}.woff2`));
      const range = subset === 'latin' ? 'U+0000-00FF' : 'U+0400-04FF';
      return `@font-face { font-family: Manrope; font-weight: 400 700; unicode-range: ${range};
      src: url(data:font/woff2;base64,${bytes.toString('base64')}) format("woff2"); }`;
    })
  );
  return faces.join('\n');
}

export async function launchCompactBrowser() {
  const { build } = await import('vite');
  const { chromium } = await import('@playwright/test');
  const result = await build({
    configFile: false,
    publicDir: false,
    logLevel: 'error',
    resolve: {
      alias: {
        '@omnitron-dev/prism/ui': resolve(import.meta.dirname, '../../src/ui/index.ts'),
        '@omnitron-dev/prism/theme': resolve(import.meta.dirname, '../../src/theme/index.ts'),
      },
    },
    build: {
      write: false,
      emptyOutDir: false,
      minify: false,
      rolldownOptions: { input: resolve(import.meta.dirname, './compact-controls.tsx') },
    },
  });
  if (Array.isArray(result) || !('output' in result)) throw Error('Expected an in-memory browser build');
  const entry = result.output.find((file) => file.type === 'chunk' && file.isEntry);
  if (entry?.type !== 'chunk') throw Error('Missing compact controls fixture');
  const { code } = entry;
  const fonts = await localFonts();
  const browser = await chromium.launch({ executablePath: process.env.PRISM_CHROMIUM_PATH });
  try {
    const page = await browser.newPage({
      offline: true,
      hasTouch: true,
      reducedMotion: 'reduce',
      serviceWorkers: 'block',
    });
    page.setDefaultTimeout(3000);
    await page.route('**/*', (route) => {
      if (route.request().resourceType() !== 'document') return route.abort();
      return route.fulfill({
        contentType: 'text/html',
        body: `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width">
          <style>${fonts}</style><main></main>`,
      });
    });
    async function open(width: number, locale: string, mode: string, form = false) {
      await page.setViewportSize({ width, height: 780 });
      await page.goto(`https://compact.invalid/?mode=${mode}&locale=${locale}${form ? '&form' : ''}`);
      await page.addScriptTag({ type: 'module', content: code });
      await page.locator(`html[data-prism-color-scheme="${mode}"] [data-testid="compact-actions"]`).waitFor();
      await page.evaluate(async () => {
        await document.fonts.ready;
      });
    }
    return { browser, page, open };
  } catch (error) {
    await browser.close();
    throw error;
  }
}
