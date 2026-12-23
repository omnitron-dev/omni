import { expect } from '@playwright/test';
import { createBrowserTest, withBrowserModules } from './browser-fixture.js';

const topic = '/manual/en/topic/';
const translated = '/manual/de/topic/';
const reading = url => new URL(topic + '?q=example#intro', url).href;
const test = createBrowserTest('current-page.html', { source: true, plugins: [{
  name: 'current-page-navigation',
  async transformIndexHtml(html) {
    const navigation = await withBrowserModules(async load => {
      const { createElement: h } = await load('react');
      const { renderToStaticMarkup } = await load('react-dom/server');
      const { Button } = await load('@omnitron-dev/prism/ui');
      const { staticPageLinkProps } = await load('@omnitron-dev/lumen-ui/layout');
      const current = (href, fallback) => staticPageLinkProps(href, 'page', { trailingSlash: 'ignore', fallback });
      return renderToStaticMarkup(h('nav', { 'aria-label': 'Static links' },
        h('a', { id: 'current', ...current('/manual/en/topic') }, h('span', null, 'Topic')),
        h(Button, { component: 'a', id: 'label', ...current(topic, 'label') }, 'Current label'),
        h('a', { id: 'ordinary', 'aria-current': 'page', href: topic }, 'Ordinary'),
        h('a', current('#details'), 'Details'),
        h('a', current('?q=next'), 'Next query'),
        // A stale active marker must never block a real change of locale.
        h('a', current(translated), 'Deutsch')));
    });
    return html.replace('SSR_CURRENT_PAGE_LINKS', navigation);
  },
  configurePreviewServer(server) {
    server.middlewares.use((request, _response, next) => {
      const { pathname, search } = new URL(request.url, 'http://fixture');
      if ([topic, translated, '/manual/en/topic'].includes(pathname)) request.url = '/current-page.html' + search;
      next();
    });
  },
}] });

const snapshot = page => page.evaluate(() => ({
  href: location.href, length: history.length, state: history.state, scroll: scrollY,
}));

async function startReading(page, url) {
  await page.goto(reading(url));
  await expect(page.locator('#label')).toHaveAttribute('href', topic);
  await page.getByRole('button', { name: 'Count 0' }).click();
  await page.evaluate(() => {
    history.replaceState({ chapter: 7 }, '', location.href);
    scrollTo(0, 440);
  });
  const before = await snapshot(page);
  expect(before.scroll).toBe(440);
  return before;
}

async function expectReading(page, before) {
  await expect(page.getByRole('button', { name: 'Count 1' })).toBeVisible();
  expect(await snapshot(page)).toEqual(before);
}

test('click and Enter preserve the document, scroll, history, query, fragment and local state', async ({ page, url }) => {
  const before = await startReading(page, url);
  const label = page.locator('#label');
  for (const attribute of ['role', 'aria-disabled', 'tabindex']) await expect(label).not.toHaveAttribute(attribute);
  const requests = [];
  page.on('request', request => { if (request.isNavigationRequest()) requests.push(request.url()); });
  await page.locator('#current span').click();
  await expectReading(page, before);
  await page.locator('#hydrated span').click();
  await expectReading(page, before);
  await label.press('Enter');
  await expect(label).toBeFocused();
  await expectReading(page, before);
  expect(requests).toEqual([]);
});

for (const method of ['modifier', 'middle']) test(method + ' click opens the restored native destination in a new tab', async ({ page, url }) => {
  const before = await startReading(page, url);
  const [tab] = await Promise.all([
    page.context().waitForEvent('page'),
    page.locator('#label').click(method === 'modifier' ? { modifiers: ['ControlOrMeta'] } : { button: 'middle' }),
  ]);
  await expect(tab).toHaveURL(new URL(topic, url).href);
  await tab.close();
  await expectReading(page, before);
});

test('modified clicks and downloads reach the browser without cancellation', async ({ page, url }) => {
  const before = await startReading(page, url);
  const link = page.locator('#label');
  for (const modifier of ['Control', 'Meta', 'Shift']) {
    await page.evaluate(() => {
      delete window.alreadyCancelled;
      // Observe after the shell, then suppress the browser's native popup in this check.
      window.addEventListener('click', event => {
        window.alreadyCancelled = event.defaultPrevented;
        event.preventDefault();
      }, { once: true });
    });
    // macOS maps physical Control-click to the context menu. Exercise the
    // DOM modifier on that platform alongside the native Cmd-click test.
    if (modifier === 'Control' && process.platform === 'darwin')
      await link.dispatchEvent('click', { ctrlKey: true, bubbles: true, cancelable: true });
    else await link.click({ modifiers: [modifier] });
    expect(await page.evaluate(() => window.alreadyCancelled)).toBe(false);
  }
  await link.evaluate(el => el.setAttribute('download', 'example.html'));
  const [file] = await Promise.all([page.waitForEvent('download'), link.click()]);
  expect(file.suggestedFilename()).toBe('example.html');
  await expectReading(page, before);
});

test('explicit fragments, queries, unmarked current links and changed paths navigate normally', async ({ page, url }) => {
  const before = await startReading(page, url);
  await page.getByRole('link', { name: 'Details' }).click();
  await expect(page).toHaveURL(new URL('#details', before.href).href);
  await expect(page.locator('#details')).toBeInViewport();
  await page.getByRole('link', { name: 'Next query' }).click();
  await expect(page).toHaveURL(new URL('?q=next', before.href).href);
  await expect(page.locator('#label')).toHaveAttribute('href', topic);
  await page.locator('#ordinary').click();
  await expect(page).toHaveURL(new URL(topic, url).href);
  await expect(page.locator('#label')).toHaveAttribute('href', topic);
  await page.getByRole('link', { name: 'Deutsch' }).click();
  await expect(page).toHaveURL(new URL(translated, url).href);
});

test('the navbar closes its group even when the current page cancels navigation', async ({ page, url }) => {
  const before = await startReading(page, url);
  const group = page.getByRole('button', { name: 'Group' });
  await group.click();
  await page.getByRole('menuitem', { name: 'Repeat' }).click();
  await expect(page.getByRole('menu')).toBeHidden();
  await expect(group).toHaveAttribute('aria-expanded', 'false');
  await expect(group).toBeFocused();
  await expectReading(page, before);
});

test('mobile drawer returns focus to its opener without moving the reader', async ({ page, url }) => {
  await page.setViewportSize({ width: 390, height: 760 });
  const before = await startReading(page, url);
  const opener = page.getByRole('button', { name: 'Open drawer' });
  await opener.click();
  const link = page.getByRole('link', { name: 'Mobile topic' });
  await link.press('Enter');
  await expect(link).toBeHidden();
  await expect(opener).toBeFocused();
  await expectReading(page, before);
});

test.describe('without JavaScript', () => {
  test.use({ javaScriptEnabled: false });
  test('the static label stays inert and other links remain usable', async ({ page, url }) => {
    await page.goto(reading(url));
    const label = page.locator('#label');
    await expect(label).toHaveAttribute('role', 'link');
    await expect(label).toHaveAttribute('aria-disabled', 'true');
    await expect(label).toHaveAttribute('tabindex', '-1');
    await expect(label).not.toHaveAttribute('href');
    await expect(label).toHaveAttribute('data-lumen-href', topic);
    await label.click({ force: true });
    await expect(page).toHaveURL(reading(url));
    await expect(page.locator('#current')).toHaveAttribute('href', '/manual/en/topic');
    await page.getByRole('link', { name: 'Deutsch' }).click();
    await expect(page).toHaveURL(new URL(translated, url).href);
  });
});
