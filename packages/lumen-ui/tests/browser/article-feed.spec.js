import { expect } from '@playwright/test';
import { createBrowserTest, withBrowserModules } from './browser-fixture.js';

const items = [
  { href: '/notes', title: 'Notes', publishedAt: '2023-08-16' },
  { href: '/new', title: 'Title ' + 'X'.repeat(65), id: 'new', publishedAt: '2025-04-01',
    tags: ['Layout', '日本語'], authors: ['Example'], description: 'Details about the article.',
    cover: { src: '/illustration.svg', alt: '', width: 1600, height: 900 } },
  { href: '/older', title: 'Earlier article', publishedAt: '2024-01-01' },
];
const test = createBrowserTest('article-feed.html', {
  source: true, clientEntry: false,
  plugins: [{ name: 'article-feed-ssr', async transformIndexHtml(html) {
    return withBrowserModules(async load => {
      const { default: React } = await load('react');
      const { renderToStaticMarkup } = await load('react-dom/server');
      const { ArticleFeed } = await load('@omnitron-dev/lumen-ui/blocks');
      const { PrismProvider } = await load('@omnitron-dev/prism/core');
      return html.replace('<!--article-feed-->', renderToStaticMarkup(React.createElement(PrismProvider, {
        disableCssBaseline: true, mode: 'light',
      }, React.createElement(ArticleFeed, { items, featured: 'latest' }))));
    });
  } }],
});

for (const width of [280, 390, 1440]) {
  test('stable, keyboard-accessible static cards at ' + width, async ({ page, url }) => {
    await page.setViewportSize({ width, height: 860 });
    let release;
    const delayed = new Promise(resolve => { release = resolve; });
    await page.route('**/illustration.svg', async route => {
      await delayed;
      await route.fulfill({ contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" width="1600" height="900"/>' });
    });
    await page.goto(url, { waitUntil: 'domcontentloaded' });
    const cover = page.locator('.lumen-article-cover');
    const heading = page.locator('#new');
    const before = await heading.boundingBox();
    const image = await cover.boundingBox();
    release();
    await cover.evaluate(img => img.decode());
    expect(image.width / image.height).toBeCloseTo(16 / 9, 2);
    expect(await heading.boundingBox()).toEqual(before);
    expect(await cover.boundingBox()).toEqual(image);
    if (width > 1000) expect(before.x).toBeGreaterThan(image.x + image.width);
    else expect(before.y).toBeGreaterThan(image.y + image.height);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
    expect(await heading.evaluate(h => h.scrollWidth <= h.clientWidth && h.scrollHeight <= h.clientHeight)).toBe(true);
    expect(await heading.locator('a').evaluate(a => a.getClientRects().length)).toBe(1);
    const cards = await page.locator('article').evaluateAll(els => els.map(el => el.getBoundingClientRect().toJSON()));
    expect(cards[2].right).toBeCloseTo(cards[0].right, 0);
    if (width > 1000) {
      expect(cards[1].top).toBe(cards[2].top);
      expect(cards[1].width).toBeCloseTo(cards[2].width, 0);
    } else {
      expect(cards[2].top).toBeGreaterThan(cards[1].bottom);
    }
    const target = await cover.evaluate(img => {
      const bounds = img.getBoundingClientRect();
      const el = document.elementFromPoint(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
      return el?.closest('a')?.getAttribute('href');
    });
    expect(target).toBe('/new');
    const description = page.locator('.lumen-article-description');
    await description.scrollIntoViewIfNeeded();
    expect(await description.evaluate(p => {
      const rect = p.getBoundingClientRect();
      return document.elementFromPoint(rect.left + 2, rect.top + 2) === p;
    })).toBe(true);
    await expect(page.locator('main a')).toHaveCount(3);
    for (const href of ['/new', '/older', '/notes']) {
      await page.keyboard.press('Tab');
      const focused = page.locator('main a:focus-visible');
      await expect(focused).toHaveAttribute('href', href);
      await expect(focused).toHaveCSS('outline-style', 'solid');
    }
  });
}
