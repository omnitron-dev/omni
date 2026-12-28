import { expect } from '@playwright/test';
import { createBrowserTest, withBrowserModules } from './browser-fixture.js';

const test = createBrowserTest('portal-handoff.html', {
  source: true,
  plugins: [{ name: 'portal-handoff-ssr', async transformIndexHtml(html) {
    return withBrowserModules(async load => {
      const { createElement: h } = await load('react');
      const { renderToStaticMarkup } = await load('react-dom/server');
      const { PortalIslandHost } = await load('@omnitron-dev/lumen-ui/runtime');
      const { toHtmlSsr } = await load('@omnitron-dev/lumen-ast');
      const tabs = toHtmlSsr({ frontmatter: {}, toc: [], diagnostics: [], children: [
        { type: 'tabs', children: [
          { type: 'tabItem', label: 'Setup', children: [{ type: 'text', value: 'Setup steps' }] },
          { type: 'tabItem', label: 'Usage', children: [
            { type: 'link', url: '#example', children: [{ type: 'text', value: 'Open example' }] },
          ] },
        ] },
      ] });
      const island = (component, children) => renderToStaticMarkup(h(PortalIslandHost, {
        component, islandId: component, hydrate: 'load',
      }, children));
      const menu = island('Menu', h('div', { 'data-preview': 'menu' },
        h('a', { 'data-lumen-focus': 'topic', href: '#chapter' }, 'Chapter'),
        h('details', { 'data-lumen-disclosure': 'notes' }, h('summary', null, 'Notes'), 'Details'),
        h('nav', { 'data-lumen-scroll': 'rail' }, h('div', null,
          h('a', { 'data-lumen-focus': 'index', href: '#index' }, 'Index')))));
      const drawer = island('Drawer', h('a', { 'data-preview': 'drawer', href: '#drawer' }, 'Contents'));
      return html.replace('<!--ssr-islands-->', tabs + menu + drawer + island('Neighbor', 'Loading'));
    });
  } }],
});

async function beforeRuntime(page, url) {
  // Delay the bundle itself, so even the manager's capture listeners are absent.
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  await page.route('**/*.js', async route => { await gate; await route.continue(); });
  await page.goto(url, { waitUntil: 'commit' });
  await expect(page.locator('[data-preview="menu"]')).toBeVisible();
  await page.evaluate(() => {
    window.presses = [];
    document.addEventListener('click', event => {
      window.presses.push([event.target.tagName, !!event.target.closest('[data-preview]'), event.isTrusted]);
    });
  });
  return async () => {
    release();
    await expect(page.locator('[data-component="Neighbor"]')).toHaveText('Ready');
  };
}

test('a focused static link stays usable when document tabs activate on mobile', async ({ page, url }) => {
  await page.setViewportSize({ width: 320, height: 610 });
  const boot = await beforeRuntime(page, url);
  const link = page.getByRole('link', { name: 'Open example' });
  await link.focus();
  await boot();
  await expect(page.getByRole('tab', { name: 'Usage' })).toHaveAttribute('aria-selected', 'true');
  await expect(link).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/#example$/);
});

test('a pointer held across boot clicks once before tabs above the link collapse', async ({ page, url }) => {
  const boot = await beforeRuntime(page, url);
  const link = page.locator('[data-preview] > a');
  await link.hover();
  await page.mouse.down();
  await boot();
  await expect(page.getByRole('tablist')).toHaveCount(0);
  await expect(link).toBeFocused();
  await page.mouse.up();
  await expect(page).toHaveURL(/#chapter$/);
  await expect(page.getByRole('tablist')).toBeVisible();
  await expect(page.locator('[data-live] > a')).toBeFocused();
  expect(await page.evaluate(() => window.presses)).toEqual([['A', true, true]]);
});

for (const key of ['Space', 'Enter']) {
  test(`native ${key} on a summary held across client boot triggers one disclosure`, async ({ page, url }) => {
    const boot = await beforeRuntime(page, url);
    await page.locator('summary').focus();
    await page.keyboard.down(key);
    await boot();
    await page.keyboard.up(key);
    await expect(page.locator('[data-live] details')).toHaveAttribute('open');
    await expect(page.locator('[data-live] summary')).toBeFocused();
    expect(await page.evaluate(() => window.presses)).toEqual([['SUMMARY', true, true]]);
  });
}

test('mobile sidebar keeps both scroll offsets and its focused link across boot', async ({ page, url }) => {
  await page.setViewportSize({ width: 320, height: 610 });
  const boot = await beforeRuntime(page, url);
  await page.locator('nav a').focus();
  await page.locator('nav').evaluate(node => node.scrollTo(140, 60));
  await boot();
  await expect(page.locator('[data-live] nav a')).toBeFocused();
  expect(await page.locator('nav').evaluate(node => [node.scrollLeft, node.scrollTop])).toEqual([140, 60]);
});

test('a collapsed client sidebar cannot take focus from its visible server link', async ({ page, url }) => {
  const boot = await beforeRuntime(page, `${url}?collapsed`);
  const link = page.locator('[data-preview="menu"] nav a');
  await link.focus();
  await boot();
  await expect(link).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/#index$/);
  await page.locator('#outside').focus();
  await expect(link).toHaveCount(0);
  await expect(page.locator('[data-live] nav')).toHaveAttribute('aria-hidden', 'true');
  await expect(page.locator('#outside')).toBeFocused();
});

test('mobile drawer does not discard a focused link with no visible counterpart', async ({ page, url }) => {
  await page.setViewportSize({ width: 320, height: 610 });
  const boot = await beforeRuntime(page, url);
  const drawer = page.locator('[data-component="Drawer"]');
  await drawer.locator('a').focus();
  await boot();
  await expect(drawer.locator('a')).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(page.locator('#outside')).toBeFocused();
  await expect(drawer.locator('button')).toBeVisible();
});

test('a pending drawer still respects a new press when focus moves outside', async ({ page, url }) => {
  const boot = await beforeRuntime(page, url);
  const drawer = page.locator('[data-component="Drawer"]');
  const link = drawer.locator('a');
  await link.focus();
  await boot();
  await link.hover();
  await page.mouse.down();
  await page.locator('#outside').focus();
  await expect(link).toBeVisible();
  await page.mouse.up();
  await expect(page).toHaveURL(/#drawer$/);
  await expect(drawer.locator('button')).toBeVisible();
  expect(await page.evaluate(() => window.presses)).toEqual([['A', true, true]]);
});
