import { expect, stubInventory, test } from './fixtures.mjs';

const key = 'omnitron_dashboards_v2';
const path = '/dashboard-builder';
function layout(count = 4) {
  const panels = Array.from({ length: count }, (_, i) => ({
    id: 'panel-' + i, type: 'stat', size: 'small', title: 'Worker ' + (i + 1),
    config: { metric: i % 2 ? 'total_memory' : 'total_cpu', app: 'worker-' + i },
  }));
  return [{ id: 'dashboard', name: 'Daily checks', refreshInterval: 60000, window: '5m', panels }];
}
async function setup(context, boards) {
  const reads = [];
  await context.addInitScript(({ key, boards }) => {
    if (!localStorage.getItem(key)) localStorage.setItem(key, JSON.stringify(boards));
  }, { key, boards });
  await stubInventory(context, {
    'OmnitronDaemon.status': () => {
      reads.push('status');
      return {
        version: '1.2', pid: 101, uptime: 6000,
        apps: boards[0].panels.map(({ config }, i) => ({
          name: 'catalog/test/' + config.app, status: 'online', pid: 200 + i, cpu: i, memory: 1048576, restarts: 0,
        })),
      };
    },
  }, 'online', { grants: ['OmnitronDaemon.status'] });
  return reads;
}
const read = page => page.evaluate(item => JSON.parse(localStorage.getItem(item)), key);

test('a phone dashboard can move a panel through the whole draft, undo removal and save once', async ({ context, page, url }) => {
  const boards = layout(16);
  const long = 'Continuous delivery ' + 'queue-'.repeat(12);
  boards[0].panels.at(-1).title = long;
  await setup(context, boards);
  await page.setViewportSize({ width: 320, height: 580 });
  await page.goto(url + path);
  const open = page.getByRole('button', { name: 'Edit layout' });
  await open.press('Enter');
  const editor = page.getByRole('dialog', { name: 'Edit layout' });
  const list = editor.getByRole('list', { name: 'Panel order' });
  const save = editor.getByRole('button', { name: 'Save layout' });
  await expect(save).toBeDisabled();
  await expect(list.getByRole('listitem')).toHaveCount(16);
  const worker = list.getByRole('button', { name: /^Edit Worker 2,/ });
  await worker.press('Alt+ArrowUp');
  await expect(worker).toBeFocused();
  await expect(worker).toHaveAccessibleName('Edit Worker 2, position 1');
  const later = list.getByRole('button', { name: /^Move later · Worker 2,/ });
  await later.press('Enter');
  await expect(later).toBeFocused();
  await expect(save).toBeDisabled();
  await list.getByRole('button', { name: /^Remove Worker 1,/ }).click();
  await expect(worker).toBeFocused();
  await expect(list.getByRole('listitem')).toHaveCount(15);
  await editor.getByRole('button', { name: 'Undo' }).press('Enter');
  await expect(list.getByRole('listitem')).toHaveCount(16);
  const last = list.getByRole('button', { name: /^Edit Continuous/ });
  await last.scrollIntoViewIfNeeded();
  await expect(save).toBeInViewport();
  await expect(editor.getByRole('heading', { name: 'Edit layout' })).toBeInViewport();
  const content = editor.getByRole('region', { name: 'Edit layout' });
  for (const area of [editor, content, list]) {
    expect(await area.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  }
  await last.press('Enter');
  const field = page.getByRole('dialog', { name: 'Edit panel' });
  const title = field.getByRole('textbox', { name: 'Panel title' });
  await expect(title).toHaveValue(long);
  await title.fill('API memory');
  await field.getByRole('spinbutton', { name: /Position/ }).fill('1');
  const apply = field.getByRole('button', { name: 'Apply to draft' });
  await expect(apply).toBeInViewport();
  await apply.press('Enter');
  const first = list.getByRole('button', { name: 'Edit API memory, position 1' });
  await expect(first).toBeFocused();
  await expect(first).toBeInViewport();
  expect(await read(page)).toEqual(boards);
  await save.press('Enter');
  await expect(editor).toHaveCount(0);
  await expect(open).toBeFocused();
  const current = await read(page);
  expect(current[0].panels[0]).toMatchObject({ title: 'API memory', id: 'panel-15' });
  await page.reload();
  await expect(page.getByText('API memory', { exact: true })).toBeVisible();
  await page.keyboard.press('/');
  const search = page.getByRole('textbox', { name: 'Find panels' });
  await expect(search).toBeFocused();
  await search.fill('memory worker-15');
  await expect(page.getByText('API memory', { exact: true })).toBeVisible();
  await expect(page.getByText('1/16 panels', { exact: false })).toBeVisible();
  await search.press('Escape');
  await expect(search).toHaveValue('');
  await expect(search).toBeFocused();
});

test('a short discard decision fits the phone and restores the draft when cancelled', async ({ page, context, url }) => {
  const boards = layout();
  await setup(context, boards);
  await page.setViewportSize({ width: 320, height: 580 });
  await page.goto(url + path);
  await page.getByRole('button', { name: 'Edit layout' }).click();
  await page.getByRole('button', { name: 'Edit Worker 1, position 1' }).click();
  const title = page.getByRole('textbox', { name: 'Panel title' });
  await title.fill('Keep this draft');
  await title.press('Escape');
  const sheet = page.getByRole('dialog', { name: 'Discard panel edits?' });
  await expect(sheet).toBeVisible();
  await expect.poll(() => sheet.evaluate(node => {
    const { top, bottom, width } = node.getBoundingClientRect();
    return top > innerHeight / 2 && Math.abs(bottom - innerHeight) < 1 && width <= innerWidth;
  })).toBe(true);
  await page.setViewportSize({ width: 320, height: 210 });
  const body = sheet.locator('.MuiDialogContent-root');
  await expect.poll(() => body.evaluate(node => node.scrollHeight > node.clientHeight)).toBe(true);
  await expect(sheet.getByRole('button', { name: 'Discard' })).toBeInViewport({ ratio: 1 });
  await expect(sheet.getByRole('button', { name: 'Cancel' })).toBeInViewport({ ratio: 1 });
  await page.keyboard.press('Escape');
  await expect(sheet).toHaveCount(0);
  await expect(title).toBeFocused();
  await expect(title).toHaveValue('Keep this draft');
  expect(await read(page)).toEqual(boards);
});

test('dashboard changes in another tab preserve the open draft and block a stale save', async ({ page, context, url }) => {
  const boards = layout();
  await setup(context, boards);
  await page.goto(url + path);
  const other = await context.newPage();
  await other.goto(url + path);
  for (const tab of [page, other]) await tab.getByRole('button', { name: 'Edit layout' }).click();
  await page.getByRole('button', { name: /^Move later · Worker 1,/ }).click();
  await other.getByRole('button', { name: /^Remove Worker 1,/ }).click();
  await other.getByRole('button', { name: 'Save layout' }).click();
  await expect(other.getByRole('dialog', { name: 'Edit layout' })).toHaveCount(0);
  await other.close();
  const editor = page.getByRole('dialog', { name: 'Edit layout' });
  await expect(editor.getByText(/Layouts changed in another tab/)).toBeVisible();
  await expect(editor.getByRole('button', { name: 'Save layout' })).toBeDisabled();
  const raw = await editor.getByRole('textbox', { name: 'Draft layout JSON' }).inputValue();
  expect(JSON.parse(raw).board.panels.map(panel => panel.id)).toEqual(['panel-1', 'panel-0', 'panel-2', 'panel-3']);
  await page.keyboard.press('Escape');
  const discard = page.getByRole('button', { name: 'Discard', exact: true });
  await discard.click();
  await expect(page.getByText(/3\/3 panels/)).toBeVisible();
  await expect(page.getByText(/Layouts changed in another tab/)).toHaveCount(0);
  expect((await read(page))[0].panels.map(panel => panel.id)).toEqual(['panel-1', 'panel-2', 'panel-3']);
});

test('no unseen source starts polling while editing or filtering a dashboard', async ({ page, context, url }) => {
  const boards = layout();
  const reads = await setup(context, boards);
  await page.goto(url + path);
  await expect(page.getByText('0.0%', { exact: true })).toBeVisible();
  await page.getByRole('switch', { name: 'Live' }).click();
  const total = reads.length;
  const search = page.getByRole('textbox', { name: 'Find panels' });
  await search.fill('unknown');
  await page.getByRole('button', { name: 'Show all panels' }).press('Enter');
  await expect(search).toBeFocused();
  await page.getByRole('button', { name: 'Edit layout' }).click();
  await page.getByRole('button', { name: 'Add panel' }).click();
  const editor = page.getByRole('dialog', { name: 'Add panel' });
  await editor.getByRole('combobox', { name: 'Source' }).click();
  await page.getByRole('option', { name: 'Controller alerts' }).click();
  await expect(editor.getByText(/cannot read this source/)).toBeVisible();
  await editor.getByRole('button', { name: 'Apply to draft' }).click();
  await expect(page.getByRole('button', { name: 'Edit Controller alerts, position 5' })).toBeVisible();
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await page.getByRole('button', { name: 'Discard', exact: true }).click();
  expect(await read(page)).toEqual(boards);
  expect(reads.length).toBe(total);
});

test('a competing save never queues a second write and keeps the edited panel available to copy', async ({ page, context, url }) => {
  const boards = layout();
  await setup(context, boards);
  await page.goto(url + path);
  await page.getByRole('button', { name: 'Edit layout' }).click();
  await page.getByRole('button', { name: 'Edit Worker 1, position 1' }).click();
  const title = page.getByRole('textbox', { name: 'Panel title' });
  await title.fill('My draft');
  await title.press('Escape');
  const decision = page.getByRole('dialog', { name: 'Discard panel edits?' });
  await decision.getByRole('button', { name: 'Cancel' }).click();
  await expect(title).toHaveValue('My draft');
  await page.getByRole('button', { name: 'Apply to draft' }).click();
  const other = await context.newPage();
  await other.goto(url + path);
  await other.evaluate(name => new Promise(resolve => {
    void navigator.locks.request(name, () => { resolve(); return new Promise(() => {}); });
  }), key);
  const editor = page.getByRole('dialog', { name: 'Edit layout' });
  await editor.getByRole('button', { name: 'Save layout' }).click();
  await expect(editor.getByText(/Another tab is saving/)).toBeVisible();
  await other.close();
  const raw = await editor.getByRole('textbox', { name: 'Draft layout JSON' }).inputValue();
  expect(JSON.parse(raw).board.panels[0].title).toBe('My draft');
  expect(await read(page)).toEqual(boards);
});
