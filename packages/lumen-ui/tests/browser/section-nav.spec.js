import { expect } from '@playwright/test';
import { createBrowserTest, withBrowserModules } from './browser-fixture.js';

const headings = [
  { id: 'first', title: 'First long section', level: 2 },
  { id: 'short', title: 'Short section', level: 3 },
  { id: 'Раздел #2', title: 'Second long section', level: 2 },
  { id: 'penultimate', title: 'Near the end', level: 2 },
  { id: 'last', title: 'Last short section', level: 2 },
];
const test = createBrowserTest('section-nav.html', {
  source: true,
  plugins: [{ name: 'section-nav-ssr', async transformIndexHtml(html) {
    return withBrowserModules(async load => {
      const { default: React } = await load('react');
      const { renderToStaticMarkup } = await load('react-dom/server');
      const { PortalIslandHost } = await load('@omnitron-dev/lumen-ui/runtime');
      const { DocSectionNav } = await load('@omnitron-dev/lumen-ui/layout');
      const { PrismProvider } = await load('@omnitron-dev/prism/core');
      return html.replace('<!--ssr-toc-->', renderToStaticMarkup(React.createElement(PrismProvider, {
        disableCssBaseline: true, mode: 'light',
      }, React.createElement(PortalIslandHost, {
        islandId: 'document-sections', component: 'DocSectionNav', hydrate: 'load', props: { headings },
      }, React.createElement(DocSectionNav, { headings })))));
    });
  } }],
});

test.use({ viewport: { width: 1440, height: 900 } });
const current = page => page.locator('#toc a[aria-current="location"]');
const expectCurrent = async (page, title) => {
  await expect(current(page)).toHaveCount(1);
  await expect(current(page)).toHaveText(title);
};
const scrollHeading = async (page, id, offset = 96) => {
  await page.evaluate(({ id, offset }) => {
    const heading = document.getElementById(id);
    window.scrollTo(0, window.scrollY + heading.getBoundingClientRect().top - offset);
  }, { id, offset });
};

test('tracks long and short sections in both directions and the final short section', async ({ page, url }) => {
  const errors = []; page.on('pageerror', error => errors.push(error.message));
  await page.goto(url);
  await expectCurrent(page, 'First long section');
  await page.evaluate(() => scrollTo(0, 700));
  await expectCurrent(page, 'First long section');
  expect(await page.locator('h3#short').evaluate(element => element.getBoundingClientRect().top)).toBeGreaterThan(96);
  await scrollHeading(page, 'short');
  await expectCurrent(page, 'Short section');
  await scrollHeading(page, 'Раздел #2');
  await expectCurrent(page, 'Second long section');
  await page.evaluate(() => scrollBy(0, 500));
  await expectCurrent(page, 'Second long section');
  await scrollHeading(page, 'short');
  await expectCurrent(page, 'Short section');
  await page.evaluate(() => scrollTo(0, document.documentElement.scrollHeight));
  await expectCurrent(page, 'Last short section');
  expect(await page.locator('#last').evaluate(element => element.getBoundingClientRect().top)).toBeGreaterThan(96);
  expect(errors).toEqual([]);
});

const railGeometry = page => current(page).evaluate(link => {
  const rail = link.closest('#toc');
  const top = rail.getBoundingClientRect().top + rail.clientTop;
  const row = link.getBoundingClientRect();
  return { visible: row.top >= top && row.bottom <= top + rail.clientHeight, offset: rail.scrollTop };
});

test('a clipped outline follows the section in both directions without moving the reader or stealing focus', async ({ page, url }) => {
  await page.goto(url);
  await expectCurrent(page, 'First long section');
  const rail = page.locator('#toc');
  await rail.evaluate(node => {
    node.style.cssText = 'overflow:auto;height:114px;border:3px solid;padding:9px;width:156px;top:110.5px';
  });
  const article = page.locator('#article');
  await article.evaluate(node => { node.tabIndex = -1; node.focus({ preventScroll: true }); });
  const historyLength = await page.evaluate(() => history.length);
  const end = await page.evaluate(() => { scrollTo(0, document.documentElement.scrollHeight); return scrollY; });
  await expectCurrent(page, 'Last short section');
  await expect.poll(async () => (await railGeometry(page)).visible).toBe(true);
  expect((await railGeometry(page)).offset).toBeGreaterThan(0);
  expect(await page.evaluate(() => scrollY)).toBe(end);
  await expect(article).toBeFocused();
  await scrollHeading(page, 'first');
  await expectCurrent(page, 'First long section');
  await expect.poll(async () => (await railGeometry(page)).visible).toBe(true);
  await expect(article).toBeFocused();
  expect(await page.evaluate(() => history.length)).toBe(historyLength);
  await expect(page).toHaveURL(url);

  // Scanning the outline manually must work until the next section change.
  const manual = await rail.evaluate(node => { node.scrollTop = node.scrollHeight; return node.scrollTop; });
  await page.evaluate(() => scrollBy(0, 200));
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  expect(await railGeometry(page)).toEqual({ visible: false, offset: manual });
  await scrollHeading(page, 'short');
  await expectCurrent(page, 'Short section');
  await expect.poll(async () => (await railGeometry(page)).visible).toBe(true);
});

test('a delayed initial outline measurement preserves manual scrolling until the section or layout changes', async ({ page, url }) => {
  await page.goto(url);
  await expectCurrent(page, 'First long section');
  const rail = page.locator('#toc');
  await rail.evaluate(node => {
    node.style.cssText = 'overflow:auto;height:114px;border:3px solid;padding:9px;width:156px;top:110.5px';
    scrollTo(0, document.documentElement.scrollHeight);
  });
  await expectCurrent(page, 'Last short section');
  await expect.poll(async () => (await railGeometry(page)).visible).toBe(true);

  // Hold only the new outline observer's initial delivery. Keep native
  // measurements, ScrollSpy and subsequent resize notifications intact.
  await rail.evaluate(node => {
    const NativeObserver = window.ResizeObserver;
    window.ResizeObserver = class extends NativeObserver {
      constructor(callback) {
        super((entries, observer) => {
          if (window.ResizeObserver !== NativeObserver && entries.some(entry => entry.target === node)) {
            window.ResizeObserver = NativeObserver;
            window.deliverOutlineMeasurement = () => callback(entries, observer);
          } else callback(entries, observer);
        });
      }
    };
  });
  await scrollHeading(page, 'first');
  await expectCurrent(page, 'First long section');
  await page.waitForFunction(() => typeof window.deliverOutlineMeasurement === 'function');
  expect((await railGeometry(page)).visible).toBe(true);
  const manual = await rail.evaluate(node => { node.scrollTop = node.scrollHeight; return node.scrollTop; });
  expect(manual).toBeGreaterThan(0);
  await page.evaluate(() => {
    scrollBy(0, 200);
    window.deliverOutlineMeasurement();
    return new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  });
  await expectCurrent(page, 'First long section');
  expect(await railGeometry(page)).toEqual({ visible: false, offset: manual });

  await scrollHeading(page, 'short');
  await expectCurrent(page, 'Short section');
  await expect.poll(async () => (await railGeometry(page)).visible).toBe(true);
  const clipped = await current(page).evaluate(link => {
    const node = link.closest('#toc');
    // Keep the entire row able to fit, but remove its leading context.
    node.style.height = Math.ceil(link.getBoundingClientRect().height) + 2 * node.clientTop + 8 + 'px';
    return link.getBoundingClientRect().bottom > node.getBoundingClientRect().top + node.clientTop + node.clientHeight;
  });
  expect(clipped).toBe(true);
  await expect.poll(async () => (await railGeometry(page)).visible).toBe(true);
});

test('the initial fragment stays in view as the outline shrinks, without overriding keyboard navigation', async ({ page, url }) => {
  const fragment = '#' + encodeURIComponent('Раздел #2');
  await page.goto(url + fragment);
  await expectCurrent(page, 'Second long section');
  const y = await page.evaluate(() => scrollY);
  await page.locator('#toc').evaluate(node => { node.style.height = '74px'; });
  await expect.poll(async () => (await railGeometry(page)).visible).toBe(true);
  expect((await railGeometry(page)).offset).toBeGreaterThan(0);
  expect(await page.evaluate(() => scrollY)).toBe(y);
  await expect(page).toHaveURL(url + fragment);
  const first = page.locator('#toc a').first();
  await first.focus();
  await page.evaluate(() => scrollTo(0, document.documentElement.scrollHeight));
  await expectCurrent(page, 'Last short section');
  await expect(first).toBeFocused();
  await expect(first).toBeInViewport({ ratio: 1 });
});

test('native keyboard anchors preserve offsets, encoded fragments and history with reduced motion', async ({ page, url }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto(url);
  await expectCurrent(page, 'First long section');
  const link = page.locator('#toc a').filter({ hasText: 'Second long section' });
  const previousHistory = await page.evaluate(() => history.length);
  await link.focus(); await page.keyboard.press('Enter');
  await expect(page).toHaveURL(url + '#' + encodeURIComponent('Раздел #2'));
  await expectCurrent(page, 'Second long section');
  expect(await page.evaluate(() => history.length)).toBe(previousHistory + 1);
  expect(await page.locator('[id="Раздел #2"]').evaluate(element => element.getBoundingClientRect().top)).toBe(96);
  await page.goBack(); await expectCurrent(page, 'First long section');
  await page.goForward(); await expectCurrent(page, 'Second long section');
  await page.locator('#toc a').filter({ hasText: 'First long section' }).click({ modifiers: ['ControlOrMeta'] });
  await expectCurrent(page, 'Second long section');
});

test('initial fragments and clamped anchor clicks select their destination until manual scrolling', async ({ page, url }) => {
  await page.goto(url + '#' + encodeURIComponent('Раздел #2'));
  await expectCurrent(page, 'Second long section');
  await page.locator('#toc a').filter({ hasText: 'Near the end' }).click();
  await expectCurrent(page, 'Near the end');
  await page.locator('#toc a').filter({ hasText: 'Last short section' }).click();
  await expectCurrent(page, 'Last short section');
  await page.locator('#toc a').filter({ hasText: 'Near the end' }).click();
  await expectCurrent(page, 'Near the end');
  await page.mouse.move(500, 500); await page.mouse.wheel(0, 200);
  await expectCurrent(page, 'Last short section');
  await page.reload(); await expectCurrent(page, 'Near the end');
});

test('recalculates after layout changes and DOM replacement without retaining removed headings', async ({ page, url }) => {
  await page.goto(url);
  await scrollHeading(page, 'Раздел #2');
  await expectCurrent(page, 'Second long section');
  await page.evaluate(() => { document.querySelector('section').style.height = '1800px'; });
  // Keep the same viewport position despite browser scroll anchoring.
  await page.evaluate(() => scrollTo(0, 1334));
  await expectCurrent(page, 'First long section');
  await page.evaluate(() => {
    const old = document.getElementById('Раздел #2');
    const replacement = document.createElement('h2'); replacement.id = old.id; replacement.textContent = old.textContent;
    old.replaceWith(replacement);
  });
  await scrollHeading(page, 'Раздел #2');
  await expectCurrent(page, 'Second long section');
  await page.locator('[id="Раздел #2"]').evaluate(element => element.remove());
  await expectCurrent(page, 'Short section');
  await page.evaluate(() => { for (const heading of document.querySelectorAll('main h2, main h3')) heading.remove(); });
  await expect(current(page)).toHaveCount(0);
});

test('Prism uses the same current-section contract in a nested scroll container', async ({ page, url }) => {
  await page.goto(url + '?nested');
  const active = page.locator('#nested-nav a[aria-current="location"]');
  await expect(active).toHaveText('Nested first');
  await page.locator('#nested-root').evaluate(element => { element.scrollTop = 500; });
  await expect(active).toHaveText('Nested first');
  const documentTop = await page.evaluate(() => scrollY);
  await page.locator('#nested-nav a').filter({ hasText: 'Nested last' }).focus();
  await page.keyboard.press('Enter');
  await expect(active).toHaveText('Nested last');
  expect(await page.evaluate(() => scrollY)).toBe(documentTop);
  await page.locator('#nested-root').evaluate(element => { element.scrollTop = 0; });
  await expect(active).toHaveText('Nested first');
});

test('a narrow embedded reader keeps keyboard navigation local to its article', async ({ page, url }) => {
  await page.setViewportSize({ width: 320, height: 640 });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(url + '?embedded');
  const article = page.getByRole('main');
  const outline = page.getByRole('navigation', { name: 'Article outline' });
  const current = outline.locator('[aria-current="location"]');
  await expect(current).toHaveText('Start');
  await article.evaluate(node => { node.scrollTop = node.scrollHeight; });
  await expect(current).toHaveText('End');
  const near = outline.getByRole('link', { name: 'Near the end' });
  await near.focus();
  await page.keyboard.press('Enter');
  await expect(current).toHaveText('Near the end');
  const top = await article.evaluate(node => node.scrollTop);
  await page.getByRole('button', { name: 'Toolbar' }).focus();
  await page.keyboard.press('PageDown');
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await expect(current).toHaveText('Near the end');
  expect(await article.evaluate(node => node.scrollTop)).toBe(top);
  await article.evaluate(node => { node.tabIndex = 0; node.focus(); });
  await page.keyboard.press('End');
  await expect(current).toHaveText('End');
  await expect(article).toBeFocused();
  await article.evaluate(node => { node.scrollTop = 0; });
  await expect(current).toHaveText('Start');
  expect(await page.evaluate(() => [scrollY, document.documentElement.scrollWidth])).toEqual([0, 320]);
  expect(errors).toEqual([]);
});

test('section markers align with the hierarchy rail in both writing directions', async ({ page, url }, testInfo) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto(url);
  await expectCurrent(page, 'First long section');
  const nav = page.locator('#toc').getByRole('navigation', { name: 'Table of contents' });
  const link = nav.getByRole('link', { name: 'First long section' });
  await link.focus();
  await expect(link).toHaveCSS('outline-style', 'solid');
  await expect(link).toHaveCSS('outline-width', '2px');
  await expect(link).toHaveCSS('transition-duration', '0s');
  await expect(link).toHaveCSS('font-size', '13px');
  const contrast = await link.evaluate(element => {
    const channels = getComputedStyle(element).color.match(/[\d.]+/g).slice(0, 3).map(Number);
    const luminance = channels.map(channel => channel / 255)
      .map(channel => channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4)
      .reduce((sum, channel, index) => sum + channel * [0.2126, 0.7152, 0.0722][index], 0);
    return 1.05 / (luminance + 0.05); // The fixture's document surface is white.
  });
  expect(contrast).toBeGreaterThanOrEqual(4.5);
  for (const direction of ['ltr', 'rtl']) {
    await nav.evaluate((element, dir) => { element.dir = dir; }, direction);
    const rail = await nav.locator('ul').boundingBox();
    const marker = await link.boundingBox();
    expect(direction === 'ltr' ? marker.x : marker.x + marker.width)
      .toBeCloseTo(direction === 'ltr' ? rail.x : rail.x + rail.width, 1);
    await expect(link).toHaveCSS('border-inline-start-width', '2px');
  }
  await nav.evaluate(element => { element.dir = 'ltr'; });
  await page.screenshot({ path: testInfo.outputPath('section-navigation.png') });
});

test('server-rendered native anchors remain usable when JavaScript is disabled', async ({ browser, url }) => {
  const context = await browser.newContext({ javaScriptEnabled: false, viewport: { width: 1440, height: 900 } });
  try {
    const page = await context.newPage(); await page.goto(url);
    await expect(page.locator('#toc a')).toHaveCount(headings.length);
    await expect(current(page)).toHaveCount(0);
    await page.locator('#toc a').filter({ hasText: 'Second long section' }).click();
    await expect(page).toHaveURL(url + '#' + encodeURIComponent('Раздел #2'));
    expect(await page.locator('[id="Раздел #2"]').evaluate(element => element.getBoundingClientRect().top)).toBe(96);
  } finally { await context.close(); }
});
