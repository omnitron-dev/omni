import { test, expect, stubInventory } from './fixtures.mjs';

test('external panels keep focus and long labels wrap when only the container shrinks', async ({ page, url }) => {
  await page.goto(url + '/identity.html?sections');
  const resize = width => page.getByTestId('sections').evaluate((el, w) => { el.style.width = w + 'px'; }, width);
  const tab = page.getByRole('tab', { selected: true });
  await tab.focus();
  await resize(479);
  const select = page.getByRole('combobox', { name: 'Sections' });
  await expect(select).toBeFocused();
  await expect(select).toHaveAttribute('aria-controls', 'edit');
  await resize(230);
  const text = page.locator('span[aria-hidden="true"]').filter({ hasText: 'Review pending updates' });
  await expect.poll(() => text.evaluate(el => el.clientHeight > parseFloat(getComputedStyle(el).lineHeight) * 2 &&
    el.scrollWidth <= el.clientWidth)).toBe(true);
  await select.selectOption('list');
  await expect(page.getByRole('region')).toHaveCount(1);
  await expect(select).toHaveAttribute('aria-controls', 'list');
  await select.selectOption('edit');
  const input = page.getByRole('textbox', { name: 'Draft' });
  await input.fill('unfinished');
  await input.evaluate(el => el.setSelectionRange(1, 5));
  await resize(481);
  await expect(tab).toHaveAttribute('aria-controls', 'edit');
  await expect(input).toBeFocused();
  await expect(input).toHaveValue('unfinished');
  expect(await input.evaluate(el => [el.selectionStart, el.selectionEnd])).toEqual([1, 5]);
  await page.keyboard.press('Shift+Tab');
  await expect(tab).toBeFocused();
});

for (const mode of ['light', 'dark']) {
  test('multiline chip fits 320px at 200% text and remains deletable in ' + mode, async ({ page, url }) => {
    await page.setViewportSize({ width: 320, height: 740 });
    await page.goto(url + '/identity.html?chips&mode=' + mode);
    const chip = page.getByRole('button', { name: /^ProductionEuropeNorth/ });
    const label = chip.locator('.MuiChip-label');
    const normal = await label.evaluate(el => parseFloat(getComputedStyle(el).fontSize));
    await page.keyboard.press('Tab');
    await expect(chip).toBeFocused();
    await page.evaluate(async () => {
      document.documentElement.style.fontSize = '200%';
      await document.fonts.ready;
    });
    await expect(chip).toBeFocused();
    await expect(chip).toHaveCSS('outline-style', 'solid');
    await expect(chip).toBeInViewport({ ratio: 1 });
    expect(await label.evaluate(el => parseFloat(getComputedStyle(el).fontSize))).toBeCloseTo(2 * normal);
    const fits = await chip.evaluate(el => {
      const box = el.getBoundingClientRect();
      const icon = el.querySelector('.MuiChip-icon').getBoundingClientRect();
      const remove = el.querySelector('.MuiChip-deleteIcon').getBoundingClientRect();
      const text = document.createRange();
      text.selectNodeContents(el.querySelector('.MuiChip-label'));
      const lines = Array.from(text.getClientRects());
      const inside = rect => rect.left >= box.left - 1 && rect.right <= box.right + 1 &&
        rect.top >= box.top - 1 && rect.bottom <= box.bottom + 1;
      return {
        viewport: document.documentElement.scrollWidth === 320 && el.scrollWidth <= el.clientWidth + 1,
        controls: [icon, remove].every(rect => inside(rect) && rect.width >= 16 && rect.height >= 16),
        label: lines.length > 1 && lines.every(line => inside(line) && line.left >= icon.right - 1 && line.right <= remove.left + 1),
      };
    });
    expect(fits).toEqual({ viewport: true, controls: true, label: true });
    const single = page.getByTestId('single-line').locator('.MuiChip-label');
    await expect(single).toHaveCSS('white-space', 'nowrap');
    await expect(single).toHaveCSS('text-overflow', 'ellipsis');
    expect(await single.evaluate(el => el.scrollWidth > el.clientWidth)).toBe(true);
    await page.keyboard.press('Delete');
    await expect(chip).toHaveCount(0);
    await page.getByRole('button', { name: 'Restore' }).click();
    await chip.locator('.MuiChip-deleteIcon').click();
    await expect(chip).toHaveCount(0);
  });
}

test('a mobile sheet keeps eight fields reachable and both decisions visible at 320 × 450', async ({ page, url }) => {
  await page.setViewportSize({ width: 320, height: 450 });
  await page.goto(url + '/identity.html?sheet');
  const trigger = page.getByRole('button', { name: 'Edit form' });
  await trigger.press('Enter');
  const dialog = page.getByRole('dialog', { name: 'Form fields' });
  const fields = dialog.getByRole('textbox');
  await expect(fields).toHaveCount(8);
  await expect(fields.first()).toBeFocused();
  const body = dialog.locator('.MuiDialogContent-root');
  await expect.poll(() => body.evaluate(node => node.scrollHeight > node.clientHeight)).toBe(true);
  await expect.poll(() => dialog.evaluate(node => {
    const box = node.getBoundingClientRect();
    return Math.abs(box.bottom - innerHeight) < 1 && box.height <= innerHeight * 0.9 + 1 && node.scrollWidth <= node.clientWidth;
  })).toBe(true);
  for (let i = 0; i < 8; i++) {
    if (i) await page.keyboard.press('Tab');
    await expect(fields.nth(i)).toBeFocused();
    await page.keyboard.type(String(i));
    await expect(fields.nth(i)).toBeInViewport();
  }
  expect(await body.evaluate(node => node.scrollTop)).toBeGreaterThan(0);
  await expect(dialog.getByRole('heading')).toBeInViewport({ ratio: 1 });
  await expect(dialog.getByRole('button', { name: 'Apply' })).toBeInViewport({ ratio: 1 });
  await page.keyboard.press('Tab');
  await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(trigger).toBeFocused();
});

test('Console keeps each theme choice after full reload and follows system changes', async ({ page, url }) => {
  await stubInventory(page);
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.goto(url + '/workspace.html');
  const trigger = page.getByRole('button', { name: 'Account menu' });
  const palette = value => expect(page.locator('html')).toHaveAttribute('data-prism-color-scheme', value);
  const theme = name => page.getByRole('menuitemradio', { name, exact: true });
  const selection = async (name, value) => {
    await trigger.click();
    await expect(theme(name)).toHaveAttribute('aria-checked', 'true');
    await page.keyboard.press('Escape');
    await expect(trigger).toBeFocused();
    await palette(value);
  };
  await selection('Dark', 'dark');
  for (const [name, value] of [['Use system theme', 'dark'], ['Light', 'light'], ['Dark', 'dark']]) {
    await trigger.click();
    await theme(name).click();
    await selection(name, value);
    await page.reload();
    await selection(name, value);
    if (name === 'Use system theme') {
      await page.emulateMedia({ colorScheme: 'light' });
      await palette('light');
      await page.emulateMedia({ colorScheme: 'dark' });
      await palette('dark');
    }
  }
});

test('Account and commands stay accessible by keyboard on a narrow screen', async ({ page, url }) => {
  await stubInventory(page);
  await page.setViewportSize({ width: 320, height: 700 });
  await page.goto(url + '/workspace.html?path=/projects/example');
  const trigger = page.getByRole('button', { name: 'Account menu' });
  await expect(page.getByText('Sign out', { exact: true })).toBeHidden();
  await trigger.press('Enter');
  const menu = page.getByRole('menu', { name: 'Account menu' });
  await expect(menu.getByText('viewer')).toBeVisible();
  await expect(menu.getByRole('menuitemradio', { name: 'Light' })).toBeFocused();
  await page.keyboard.press('End');
  await expect(menu.getByRole('menuitem', { name: 'Sign out' })).toBeFocused();
  await page.keyboard.press('ArrowUp');
  await page.keyboard.press('Enter');
  await expect(page.getByRole('dialog', { name: 'Keyboard' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(trigger).toBeFocused();
  await page.getByRole('button', { name: 'Open Console commands' }).click();
  await expect(page.getByPlaceholder('Search Console commands…')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(page.getByPlaceholder('Search Console commands…')).toBeHidden();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320);
});

for (const mode of ['light', 'dark']) {
  test('shared identity remains readable and operable in ' + mode, async ({ page, url }) => {
    await page.setViewportSize({ width: 320, height: 740 });
    await page.goto(url + '/identity.html?mode=' + mode);
    await expect(page.getByRole('heading', { name: 'Omnitron Console' })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320);
    const password = page.getByRole('textbox', { name: 'Username' });
    await password.focus();
    await page.keyboard.press('Tab');
    await page.keyboard.press('Tab');
    const reveal = page.getByRole('button', { name: 'Show password' });
    await expect(reveal).toBeFocused();
    const focus = await reveal.evaluate(element => {
      const style = getComputedStyle(element);
      return { style: style.outlineStyle, width: style.outlineWidth, offset: style.outlineOffset };
    });
    expect(focus).toEqual({ style: 'solid', width: '2px', offset: '3px' });
    await expect(page.getByRole('progressbar', { name: 'Uploading archive' })).toHaveAttribute('aria-valuenow', '37');
    await expect(page.getByRole('alert')).toHaveText('Connection lost');
    await page.screenshot({ path: test.info().outputPath('identity-' + mode + '-320.png'), fullPage: true });
    await page.setViewportSize({ width: 1440, height: 1100 });
    await page.screenshot({ path: test.info().outputPath('identity-' + mode + '-1440.png'), fullPage: true });
  });
}

test('Console navigation uses the same brand in both modes and on a narrow screen', async ({ page, url }) => {
  await stubInventory(page);
  for (const mode of ['light', 'dark']) {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(url + '/workspace.html?mode=' + mode);
    await expect(page.getByRole('navigation', { name: 'Main navigation' })).toBeVisible();
    await expect(page.getByText('OMNITRON', { exact: true })).toBeVisible();
    await page.screenshot({ path: test.info().outputPath('console-' + mode + '-1440.png'), fullPage: true });
    await page.setViewportSize({ width: 320, height: 740 });
    const content = page.getByTestId('content');
    const contentBox = await content.boundingBox();
    expect(contentBox.x).toBe(8);
    expect(contentBox.width).toBe(304);
    const openMenu = page.getByRole('button', { name: 'Open menu' });
    await expect(openMenu).toBeVisible();
    await expect(content).toHaveText('Project content');
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320);
    await page.screenshot({ path: test.info().outputPath('console-' + mode + '-320.png'), fullPage: true });
    await openMenu.click();
    const drawer = page.getByRole('dialog', { name: 'Main navigation' });
    await expect(drawer).toBeVisible();
    await expect.poll(async () => {
      const box = await drawer.boundingBox();
      return box.x >= 0 && box.x + box.width <= 320;
    }).toBe(true);
    const overview = drawer.getByRole('link', { name: 'Overview', exact: true });
    await expect(overview).toBeVisible();
    await expect(overview).toHaveAttribute('href', '/');
    await drawer.getByRole('button', { name: 'Close menu' }).click();
    await expect(drawer).not.toBeVisible();
  }
});

for (const motion of ['reduce', 'no-preference']) {
  test('the first mobile frame releases the desktop sidebar inset with ' + motion + ' motion', async ({ page, url }) => {
    await page.emulateMedia({ reducedMotion: motion });
    await stubInventory(page);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(url + '/workspace.html');
    await expect(page.getByRole('navigation', { name: 'Main navigation' })).toBeVisible();
    const content = page.getByTestId('content');
    await expect(content).toBeVisible();
    expect(await page.locator('#main-content').evaluate(element => element.getBoundingClientRect().x)).toBeGreaterThan(0);
    // Observe the first frame whose viewport is mobile. Browser resize
    // events can be coalesced and the navigation shell mounts before its page.
    await content.evaluate(element => {
      const main = document.getElementById('main-content');
      function measure() {
        if (window.innerWidth !== 320) {
          requestAnimationFrame(measure);
          return;
        }
        const layout = main.getBoundingClientRect();
        const bounds = element.getBoundingClientRect();
        window.mobileFrame = { mainX: layout.x, mainWidth: layout.width, contentX: bounds.x, contentWidth: bounds.width };
      }
      requestAnimationFrame(measure);
    });
    await page.setViewportSize({ width: 320, height: 740 });
    await expect.poll(() => page.evaluate(() => window.mobileFrame)).toEqual({ mainX: 0, mainWidth: 320, contentX: 8, contentWidth: 304 });
  });
}

test('brand activity respects reduced motion and pauses outside the viewport', async ({ page, url }) => {
  await page.setViewportSize({ width: 1440, height: 560 });
  await page.goto(url + '/identity.html');
  const facet = page.locator('[data-omnitron-mark="loading"] [data-facet]').first();
  await expect(facet).toHaveCSS('animation-name', 'none');
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await expect.poll(() => facet.evaluate(element => getComputedStyle(element).animationName)).not.toBe('none');
  await expect(facet).toHaveCSS('animation-play-state', 'running');
  await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
  await expect(facet).toHaveCSS('animation-play-state', 'paused');
  await page.evaluate(() => window.scrollTo(0, 0));
  await expect(facet).toHaveCSS('animation-play-state', 'running');
  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { configurable: true, value: true });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await expect(facet).toHaveCSS('animation-play-state', 'paused');
  for (const state of ['idle', 'success', 'error']) {
    await expect(page.locator('[data-omnitron-mark="' + state + '"] [data-facet]').first()).toHaveCSS('animation-name', 'none');
  }
});
