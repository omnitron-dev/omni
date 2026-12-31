import { expect, stubInventory, test } from './fixtures.mjs';

const example = 'example-202609221430-6c62b7ae-09d95ed2-abc123';
const other = 'other-202609211430-5c62b7ae-09d95ed2';
const projectReview = 'a'.repeat(64);
const globalReview = 'b'.repeat(64);
const projectLabel = 'Project example · all stacks on this controller';
const globalLabel = 'All projects on this controller';
const prune = page => page.getByRole('button', { name: 'Prune…', exact: true });
const dialog = page => page.getByRole('dialog', { name: 'Prune releases' });

async function inventory(page, { reader = false, pending } = {}) {
  const calls = [];
  const retained = Array.from({ length: 5 }, (_, i) => example.replace('1430', '143' + (5 - i)));
  let releases = [...retained, example, other].map(id => ({
    id, project: id === other ? 'other' : 'example', complete: true, bytes: 100,
  }));
  const grants = ['OmnitronRelease.list', 'OmnitronProject.listProjects', 'OmnitronAudit.available', 'OmnitronRelease.deployments'];
  if (!reader) grants.push('OmnitronRelease.prune');
  await stubInventory(page, {
    'OmnitronAudit.available': { available: true },
    'OmnitronRelease.deployments': [],
    'OmnitronRelease.list': () => ({ root: '/releases', releases }),
    'OmnitronRelease.prune': async input => {
      calls.push(input);
      const { project = null, keep } = input;
      if (project && pending && !input.review) await pending;
      const id = project ? example : other;
      const applied = Boolean(input.review);
      if (applied) releases = releases.filter(item => item.id !== id);
      return {
        project, keep, review: project ? projectReview : globalReview, applied,
        doomed: [{ id, bytes: 100, keptSource: false }], removed: applied ? [id] : [],
        kept: keep, freedBytes: 100, spared: [], protectedByDeployment: [], unknown: null,
      };
    },
  }, 'online', { grants, role: reader ? 'viewer' : 'admin' });
  return calls;
}

async function openProject(page, url) {
  // Releases is the only readable project destination for this account.
  await page.getByRole('button', { name: 'Switch workspace: Omnitron' }).press('Enter');
  await page.getByRole('menuitem', { name: /Example/ }).press('Enter');
  await expect(page).toHaveURL(url + '/projects/example/releases');
  await expect(page.getByText(example, { exact: true })).toBeVisible();
  await expect(page.getByText(other, { exact: true })).toHaveCount(0);
}

test('release pruning keeps the project visible and sends one explicit review by keyboard at 320px', async ({ page, url }) => {
  const calls = await inventory(page);
  await page.setViewportSize({ width: 320, height: 450 });
  await page.goto(url + '/projects/example/releases?stack=dev');
  await prune(page).press('Enter');
  const sheet = dialog(page);
  await expect(sheet).toHaveAccessibleDescription(projectLabel);
  await expect(sheet.getByText(projectLabel)).toBeInViewport();
  const keep = sheet.getByRole('spinbutton', { name: 'Keep the newest' });
  await keep.press('ArrowUp');
  await expect(keep).toHaveValue('6');
  await keep.press('ArrowDown');
  await keep.press('Tab');
  const preview = sheet.getByRole('button', { name: 'Preview' });
  await expect(preview).toBeFocused();
  await expect(sheet.getByRole('button', { name: 'Remove' })).toBeDisabled();
  expect(calls).toEqual([]);
  await page.keyboard.press('Enter');

  const selected = sheet.getByRole('region', { name: 'Selected releases' });
  await expect(selected).toContainText(example);
  await expect(sheet).not.toContainText(other);
  const cancel = sheet.getByRole('button', { name: 'Cancel' });
  const remove = sheet.getByRole('button', { name: 'Remove 1' });
  await preview.press('Tab');
  await expect(selected).toBeFocused();
  await expect(selected.getByText(example)).toBeInViewport();
  await page.keyboard.press('Tab');
  await expect(cancel).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(remove).toBeFocused();
  await expect(sheet.getByText(projectLabel)).toBeInViewport({ ratio: 1 });
  for (const action of [cancel, remove]) {
    await expect(action).toBeInViewport({ ratio: 1 });
    await action.click({ trial: true });
  }
  expect(await sheet.evaluate(el => [el, ...el.querySelectorAll('.MuiDialogContent-root, [role="region"]')]
    .every(box => box.scrollWidth <= box.clientWidth + 1))).toBe(true);
  expect(calls).toEqual([{ project: 'example', keep: 5 }]);
  await page.keyboard.press('Enter');
  await expect(sheet).toContainText('Removed 1 release');
  await sheet.getByRole('button', { name: 'Close' }).press('Enter');
  await expect(prune(page)).toBeFocused();
  await expect(page.getByText(example, { exact: true })).toHaveCount(0);
  expect(calls).toEqual([{ project: 'example', keep: 5 }, { project: 'example', keep: 5, review: projectReview }]);
});

test('release pruning drops a late project preview after Back to all projects', async ({ page, url }) => {
  let finish;
  const pending = new Promise(resolve => { finish = resolve; });
  const calls = await inventory(page, { pending });
  await page.goto(url + '/releases');
  await openProject(page, url);
  const sheet = dialog(page);
  const preview = sheet.getByRole('button', { name: 'Preview' });
  await prune(page).press('Enter');
  await preview.press('Enter');
  await expect.poll(() => calls).toEqual([{ project: 'example', keep: 5 }]);
  await page.goBack();
  await expect(page).toHaveURL(url + '/releases');
  await expect(sheet).toHaveCount(0);
  await prune(page).press('Enter');
  await expect(sheet).toHaveAccessibleDescription(globalLabel);
  await sheet.getByRole('spinbutton', { name: 'Keep the newest' }).fill('6');
  await preview.press('Enter');
  await expect(sheet).toContainText(other);
  const delivered = page.waitForResponse(response => {
    if (!response.url().endsWith('/netron/invoke')) return false;
    const { method, input } = response.request().postDataJSON();
    return method === 'prune' && input[0].project === 'example';
  });
  finish();
  await (await delivered).finished();
  await expect(sheet).not.toContainText(example);
  await expect(sheet.getByText(globalLabel)).toBeVisible();
  await sheet.getByRole('button', { name: 'Remove 1' }).press('Enter');
  await expect(sheet).toContainText('Removed 1 release');
  await sheet.getByRole('button', { name: 'Close' }).press('Enter');
  await expect(page.getByText(example, { exact: true })).toBeVisible();
  await expect(page.getByText(other, { exact: true })).toHaveCount(0);
  expect(calls).toEqual([{ project: 'example', keep: 5 }, { keep: 6 }, { keep: 6, review: globalReview }]);
});

test('release pruning stays unavailable to a reader in both workspaces', async ({ page, url }) => {
  const calls = await inventory(page, { reader: true });
  await page.goto(url + '/releases');
  await expect(page.getByText(other, { exact: true })).toBeVisible();
  await expect(prune(page)).toHaveCount(0);
  await openProject(page, url);
  await expect(prune(page)).toHaveCount(0);
  expect(calls).toEqual([]);
});
