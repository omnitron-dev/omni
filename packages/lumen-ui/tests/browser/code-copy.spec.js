import { expect } from '@playwright/test';
import { createBrowserTest, withBrowserModules } from './browser-fixture.js';

const hero = 'echo "' + 'длинная строка '.repeat(30) + '"';
const declaration = 'const snippet = "<текст> & &lt;";  ';
const usage = '\tvoid snippet;  ';
const expected = declaration + '\n' + usage + '\n';
const copyLabel = 'Скопировать код';
const copied = 'Код скопирован';
const failed = 'Не удалось скопировать код. Выделите его и скопируйте вручную.';
const control = 'span.lumen-code-copy[data-pagefind-ignore] > button[type="button"]';

const test = createBrowserTest('code-copy.html', { source: true, plugins: [{
  name: 'code-copy-ssr',
  transformIndexHtml(html) {
    return withBrowserModules(async load => {
      const { renderCodeBlockHtml, toHtmlSsr } = await load('@omnitron-dev/lumen-ast');
      const { createElement } = await load('react');
      const { renderToStaticMarkup } = await load('react-dom/server');
      const { CodeBlock } = await load('@omnitron-dev/lumen-ui/blocks');
      const { LumenShell } = await load('@omnitron-dev/lumen-ui/runtime');
      const header = renderToStaticMarkup(createElement(LumenShell, { disablePrismProvider: true },
        createElement('header', { dangerouslySetInnerHTML: { __html: renderCodeBlockHtml(hero, 'bash') } })));
      const frame = renderToStaticMarkup(createElement(CodeBlock, { code: expected, locale: 'fr-FR' }));
      const article = toHtmlSsr({ frontmatter: {}, toc: [], diagnostics: [], children: [
        { type: 'codeBlock', lang: 'ts', meta: 'twoslash',
          value: [declaration, '//    ^?', usage, ''].join('\r\n') },
        { type: 'tabs', children: ['Один', 'Два'].map(label => ({
          type: 'tabItem', label, children: [{ type: 'codeBlock', lang: 'bash', value: 'echo ' + label }],
        })) },
      ] });
      return html.replace('SSR_FRAME', () => frame).replace('<header>SSR_HERO</header>', () => header)
        .replace('SSR_ARTICLE', article).replace('SSR_LATE', renderCodeBlockHtml('echo later', 'bash'));
    });
  },
}] });

test('Enter submits exact SSR source to the clipboard, excluding Twoslash content', async ({ page, url }) => {
  // Intercept at the browser API boundary so a test cannot change the system clipboard.
  await page.addInitScript(() => {
    window.writes = [];
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
      async writeText(text) { window.writes.push(text); },
    } });
  });
  await page.goto(url);
  const pre = page.locator('article > pre.lumen-code-block');
  await expect(pre.locator('code [role="tooltip"]')).toHaveCount(1);
  expect(await pre.getAttribute('data-code')).toBe(expected);
  expect(await pre.locator('code').textContent()).not.toBe(expected);
  const button = pre.locator(control);
  await expect(button).toHaveAccessibleName(copyLabel);
  await pre.focus();
  await page.keyboard.press('Tab');
  await expect(button).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(pre.getByRole('status')).toHaveText(copied);
  await expect(pre.locator('.lumen-code-copy')).toHaveAttribute('data-state', 'success');
  expect(await page.evaluate(() => window.writes)).toEqual([expected]);
  await expect(button).toBeFocused();
});

test('denied copy is announced locally and Space retries without moving focus', async ({ page, url }) => {
  await page.addInitScript(() => {
    window.attempts = [];
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
      async writeText(value) {
        window.attempts.push(value);
        if (window.attempts.length === 1) throw new DOMException('Denied', 'NotAllowedError');
      },
    } });
  });
  await page.goto(url);
  const pre = page.locator('header > pre');
  const button = pre.locator(control);
  await button.click();
  await expect(pre.getByRole('status')).toHaveText(failed);
  await expect(pre.locator('.lumen-code-copy')).toHaveAttribute('data-state', 'error');
  await expect(button).toHaveAccessibleName(copyLabel);
  await expect(button).toBeFocused();
  await page.keyboard.press('Space');
  await expect(pre.getByRole('status')).toHaveText(copied);
  await expect(button).toBeFocused();
  expect(await page.evaluate(() => window.attempts)).toEqual([hero, hero]);
  await expect(page.locator('article > pre [role="status"]')).toBeEmpty();
});

for (const width of [320, 1440]) {
  test('the copy icon stays reachable when a long line scrolls at ' + width + 'px', async ({ page, url }) => {
    await page.setViewportSize({ width, height: 900 });
    await page.goto(url);
    const pre = page.locator('header > pre.lumen-code-block');
    const button = pre.locator(control);
    await expect(button).toHaveAccessibleName(copyLabel);
    await pre.hover();
    const position = async () => {
      await expect(button.locator('svg')).toBeVisible();
      // Do not let an action scroll a misplaced control back into view.
      expect(await button.evaluate(node => {
        const box = node.getBoundingClientRect();
        return node.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
      })).toBe(true);
      const box = await button.boundingBox();
      const bounds = await pre.boundingBox();
      expect(box.x).toBeGreaterThanOrEqual(bounds.x);
      expect(box.x + box.width).toBeLessThanOrEqual(bounds.x + bounds.width);
      expect(box.y).toBeGreaterThanOrEqual(bounds.y);
      expect(box.y + box.height).toBeLessThanOrEqual(bounds.y + bounds.height);
      return box.x;
    };
    const left = await position();
    if (process.env.LUMEN_COPY_SCREENSHOTS)
      await page.screenshot({ path: process.env.LUMEN_COPY_SCREENSHOTS + '/copy-' + width + '.png' });
    async function noOverlap() {
      const overlaps = await pre.evaluate(node => {
        const range = document.createRange();
        range.selectNodeContents(node.querySelector('code'));
        const button = node.querySelector('button').getBoundingClientRect();
        return [...range.getClientRects()].some(rect => rect.width && rect.height &&
          rect.left < button.right && rect.right > button.left && rect.bottom > button.top && rect.top < button.bottom);
      });
      expect(overlaps).toBe(false);
    }
    await noOverlap();
    await pre.focus();
    await page.keyboard.press('ArrowRight');
    await expect.poll(() => pre.evaluate(node => node.scrollLeft)).toBeGreaterThan(0);
    await pre.evaluate(node => { node.scrollLeft = node.scrollWidth; });
    expect(await position()).toBeCloseTo(left, 0);
    await noOverlap();
    expect(await pre.evaluate(node => node.scrollLeft)).toBeGreaterThan(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
  });
}

test('tabs, moved SSR nodes and React blocks get one control per eligible example', async ({ page, url }) => {
  await page.goto(url);
  const second = page.locator('.lumen-tab-item[data-value="Два"]');
  await expect(second).toBeHidden();
  await page.getByRole('tab', { name: 'Два' }).click();
  await expect(second.locator(control)).toBeVisible();
  await page.getByRole('tab', { name: 'Один' }).click();
  await page.getByRole('tab', { name: 'Два' }).click();
  await expect(second.locator(control)).toHaveCount(1);
  await page.evaluate(() => {
    document.querySelector('#inserted').append(document.querySelector('#late').content.cloneNode(true));
  });
  const late = page.locator('#inserted pre');
  await expect(late.locator(control)).toHaveCount(1);
  await late.evaluate(pre => {
    const parent = pre.parentElement;
    pre.remove();
    parent.append(pre);
  });
  await expect(late.locator(control)).toHaveCount(1);
  await late.evaluate(pre => pre.setAttribute('data-lumen-copy', 'false'));
  await expect(late.locator(control)).toHaveCount(0);
  await late.evaluate(pre => pre.removeAttribute('data-lumen-copy'));
  await expect(late.locator(control)).toHaveCount(1);
  await expect(page.locator('#interactive').locator(control)).toHaveAccessibleName(copyLabel);
  await expect(page.locator('#disabled pre')).toBeVisible();
  await expect(page.locator('#disabled button, #excluded button')).toHaveCount(0);
});

test('a statically rendered React example uses its header and preserves the exact source', async ({ page, url }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', { value: {
      async writeText(text) { window.lastCopy = text; },
    } });
  });
  await page.goto(url);
  const frame = page.locator('#layout-block');
  const button = frame.locator(control);
  await expect(button).toHaveAccessibleName('Copier le code');
  await expect(frame.locator('pre button')).toHaveCount(0);
  await button.click();
  await expect(frame.getByRole('status')).toHaveText('Code copié');
  expect(await page.evaluate(() => window.lastCopy)).toBe(expected);
});

test('the static language label and idle copy icon follow the surrounding theme together', async ({ page, url }) => {
  await page.goto(url);
  const frame = page.locator('#layout-block');
  const label = frame.getByTitle('ts', { exact: true });
  const button = frame.locator(control);
  await expect(button).toBeVisible();
  for (const color of ['rgb(148, 163, 184)', 'rgb(71, 85, 105)']) {
    await frame.evaluate((node, value) => node.style.setProperty('--lumen-muted', value), color);
    await expect(label).toHaveCSS('color', color);
    await expect(button).toHaveCSS('color', color);
  }
});

for (const width of [320, 390, 1440]) {
  test('delayed scripts preserve reading position and code geometry at ' + width + 'px', async ({ page, url }) => {
    await page.setViewportSize({ width, height: 610 });
    const client = Promise.withResolvers();
    await page.route('**/*.js', async route => {
      await client.promise;
      await route.continue();
    });
    const pre = page.locator('article > pre.lumen-code-block');
    try {
      await page.goto(url, { waitUntil: 'commit' });
      await expect(pre).toBeVisible();
      await page.addStyleTag({ content: 'header { padding-top: 80vh } main { padding-bottom: 120vh }' });
      await page.evaluate(() => document.fonts.ready);
      await pre.focus();
      await pre.evaluate(element => {
        element.scrollIntoView({ block: 'center' });
        element.scrollLeft = element.scrollWidth;
        const blocks = [document.querySelector('header pre'), element];
        const snapshot = () => [window.scrollY, element === document.activeElement, ...blocks.flatMap(block => {
          const box = block.getBoundingClientRect();
          return [box.top, box.height, block.scrollLeft, block.querySelector('code').getBoundingClientRect().top];
        })];
        window.initial = snapshot();
        window.shifts = [];
        function measure() {
          const position = snapshot();
          if (position.some((value, index) => value !== window.initial[index])) window.shifts.push(position);
          window.measure = requestAnimationFrame(measure);
        }
        measure();
      });
      await expect(page.locator(control)).toHaveCount(0);
      expect(await page.evaluate(() => window.scrollY)).toBeGreaterThan(0);
    } finally {
      client.resolve();
    }
    await expect(pre.locator(control)).toBeVisible();
    await expect(pre).toBeFocused();
    const shifts = await page.evaluate(async () => {
      await new Promise(requestAnimationFrame);
      await new Promise(requestAnimationFrame);
      cancelAnimationFrame(window.measure);
      return window.shifts;
    });
    expect(shifts).toEqual([]);
  });
}

test.describe('without JavaScript', () => {
  test.use({ javaScriptEnabled: false });
  test('SSR keeps selectable code and readable panels without inert buttons', async ({ page, url }) => {
    await page.goto(url);
    const pre = page.locator('header > pre');
    await expect(pre).toHaveAttribute('tabindex', '0');
    expect(await pre.evaluate(node => getComputedStyle(node, '::before').content)).toBe('none');
    expect(await pre.locator('code').textContent()).toBe(hero);
    expect(await page.locator('article > pre').getAttribute('data-code')).toBe(expected);
    await expect(page.locator('.lumen-tab-item:visible')).toHaveCount(2);
    await expect(page.locator('.lumen-code-copy, button')).toHaveCount(0);
  });
});
