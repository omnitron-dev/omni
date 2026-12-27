import { expect, stubInventory, test } from './fixtures.mjs';

const project = 'example-' + 'region'.repeat(8);
const stack = 'dev-' + 'worker'.repeat(8);
const targets = Array.from({ length: 48 }, (_, index) => ({
  node: 'node-' + (index + 1) + '-' + 'east'.repeat(18),
  applications: ['api-' + (index + 1), 'worker-' + 'segment'.repeat(20)],
  containers: ['db-' + (index + 1), 'cache-' + 'replica'.repeat(16)],
}));

for (const viewport of [{ width: 320, height: 568 }, { width: 1280, height: 800 }]) {
  test('stop review keeps the whole decision visible with 48 targets at ' + viewport.width + 'px', async ({
    page, context, url,
  }, info) => {
    const reviews = [], writes = [];
    const live = { name: stack, type: 'local', status: 'running', apps: [], nodes: [], config: { type: 'local' } };
    await stubInventory(context, {
      'OmnitronProject.listProjects': [{ name: project, displayName: 'Example', path: '/example', totalStacks: 1, runningStacks: 1 }],
      'OmnitronProject.listStacks': [live],
      'OmnitronProject.reviewStackStop': input => {
        reviews.push(input);
        return {
          project, stack, targets, checkedAt: '2026-07-01T12:00:00.000Z',
          digest: (input.keepInfrastructure ? 'a' : 'b').repeat(64),
          ...(input.keepInfrastructure && { keepInfrastructure: true }),
        };
      },
      'OmnitronProject.stopStack': input => { writes.push(input); return new Error('Unexpected stop request'); },
    }, 'online', { role: 'admin' });
    await page.setViewportSize(viewport);
    await page.goto(url + '/projects/' + project + '/stacks/' + stack);
    await page.getByRole('tab', { name: 'Configuration & actions' }).click();
    const trigger = page.getByRole('button', { name: 'Review stop…' });
    await trigger.press('Enter');
    const dialog = page.getByRole('dialog', { name: 'Review stop' });
    const region = dialog.getByRole('region', { name: 'Review stop' });
    const title = dialog.getByRole('heading', { name: 'Review stop' });
    const close = dialog.getByRole('button', { name: 'Close' });
    const check = dialog.getByRole('button', { name: 'Check again' });
    const keep = dialog.getByRole('checkbox', { name: 'Keep infrastructure' });
    await expect(close).toBeFocused();
    await expect(dialog.getByRole('button', { name: 'Stop stack' })).toBeEnabled();
    await expect(region.getByText(project + ' / ' + stack, { exact: true })).toBeInViewport({ ratio: 1 });
    await expect(region.getByRole('list', { name: 'Stop targets' }).getByRole('listitem')).toHaveCount(targets.length);
    await keep.press('Space');
    const stop = dialog.getByRole('button', { name: 'Stop applications' });
    await expect(stop).toBeEnabled();
    await expect(region).toHaveAttribute('aria-busy', 'false');
    await expect(region.getByText(/Containers kept · db-48,/)).toHaveCount(1);
    await page.keyboard.press('Shift+Tab');
    await expect(region).toBeFocused();

    const fixed = [title, check, close, stop];
    const before = await Promise.all(fixed.map(element => element.boundingBox()));
    const layout = await region.evaluate(element => ({
      visible: element.clientHeight,
      total: element.scrollHeight,
      width: element.clientWidth,
      scrollWidth: element.scrollWidth,
    }));
    expect(layout.total).toBeGreaterThan(layout.visible);
    expect(layout.visible).toBeGreaterThan(viewport.height / 2);
    expect(layout.scrollWidth).toBe(layout.width);
    expect(await dialog.evaluate(element => element.scrollWidth <= element.clientWidth && element.scrollHeight <= element.clientHeight)).toBe(true);
    for (const element of fixed) await expect(element).toBeInViewport({ ratio: 1 });
    await region.press('End');
    await expect.poll(() => region.evaluate(element =>
      Math.abs(element.scrollHeight - element.clientHeight - element.scrollTop)
    )).toBeLessThanOrEqual(1);
    await expect(region.getByText(/Containers kept · db-48,/)).toBeInViewport();
    await expect(region.getByText(project + ' / ' + stack, { exact: true })).not.toBeInViewport();
    for (const [index, element] of fixed.entries()) {
      await expect(element).toBeInViewport({ ratio: 1 });
      expect(await element.boundingBox()).toEqual(before[index]);
    }
    info.annotations.push({ type: 'review-layout', description: JSON.stringify({ viewport, layout, fixed: before }) });
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect(trigger).toBeFocused();
    expect(reviews).toEqual([{ project, stack }, { project, stack, keepInfrastructure: true }]);
    expect(writes).toEqual([]);
  });
}
