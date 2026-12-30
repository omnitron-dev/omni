import { test, expect, stubInventory } from './fixtures.mjs';

const revision = 'a'.repeat(64);
const project = {
  name: 'billing-west', displayName: 'Billing', path: '/repo/' + 'path'.repeat(30),
  registeredAt: '2026-01-01T00:00:00Z', totalStacks: 1, runningStacks: 0,
  catalogRevision: revision, reviewedProjectChanges: true, enabledStacks: ['sandbox'],
};
const imported = {
  ...project, name: 'billing-east', runningStacks: 1, totalStacks: 2,
  configurations: [
    { runtimeProject: 'billing-east', name: 'default', path: '/repo/primary', stacks: {} },
    { runtimeProject: 'history', name: 'archives', path: '/repo/cold', stacks: { local: 'read-only' } },
  ],
};

test('a phone can find an imported project, review it, and return to the previous search by keyboard', async ({ page, url }) => {
  const reads = [];
  await stubInventory(page, {
    'OmnitronProject.listProjects': [project, imported],
    'OmnitronProject.listStacks': input => { reads.push(input); return []; },
  });
  await page.setViewportSize({ width: 320, height: 612 });
  await page.goto(url + '/');
  await page.getByRole('button', { name: 'Switch workspace: Omnitron' }).press('Enter');
  await expect(page.getByRole('menuitem', { name: /billing-east/ })).toBeVisible();
  await expect(page.getByRole('menuitem', { name: /billing-west/ })).toBeVisible();
  await page.getByRole('menuitem', { name: 'Find a project' }).press('Enter');
  const search = page.getByRole('textbox', { name: 'Search projects' });
  await expect(search).toBeFocused();
  const directory = page.getByRole('region', { name: 'Project directory' });
  await search.fill('Billing READ-only');
  await directory.getByRole('button', { name: 'Imported (1)' }).press('Space');
  await expect(directory.getByText('archives · local → read-only')).toBeVisible();
  await expect(directory.getByRole('status')).toHaveText('1 of 2 projects');
  await expect(directory.getByText('billing-west')).toHaveCount(0);
  const details = directory.getByRole('button', { name: 'Details for billing-east' });
  await details.press('Enter');
  await expect(details).toHaveAttribute('aria-expanded', 'true');
  await expect(directory.getByText(project.path, { exact: true })).toBeVisible();
  expect(await directory.evaluate(el => el.scrollWidth <= el.clientWidth && el.getBoundingClientRect().right <= innerWidth)).toBe(true);
  expect(reads).toHaveLength(0);
  await page.keyboard.press('/');
  await expect(search).toBeFocused();
  await search.press('ArrowDown');
  const link = directory.getByRole('link', { name: 'Billing', exact: true });
  await expect(link).toBeFocused();
  await link.press('Enter');
  await expect(page).toHaveURL(url + '/projects/billing-east');
  await page.goBack();
  await expect(page).toHaveURL(url + '/projects');
  await expect(search).toHaveValue('Billing READ-only');
  await expect(directory.getByRole('button', { name: 'Imported (1)' })).toHaveAttribute('aria-pressed', 'true');
  await expect(link).toBeFocused();
  await search.fill('not-registered');
  await expect(directory.getByText('No matching projects')).toBeVisible();
  await directory.getByRole('button', { name: 'Clear project filters' }).press('Enter');
  await expect(search).toBeFocused();
  await expect(directory.getByRole('article')).toHaveCount(2);
  await search.fill('west sandbox');
  await search.press('Enter');
  await expect(page).toHaveURL(url + '/projects/billing-west');
  expect(await page.evaluate(() => JSON.stringify(localStorage))).not.toContain('west sandbox');
});

test('project directory bounds long lists and keeps manual actions out of stale results', async ({ page, url }) => {
  const projects = Array.from({ length: 26 }, (_, n) => ({
    ...project, name: 'app-' + n, displayName: 'App ' + n, runningStacks: n % 2,
  }));
  let failed = false;
  await stubInventory(page, {
    'OmnitronProject.listProjects': () => failed ? new Error('Registry offline') : projects,
    'OmnitronProject.removeProject': { success: true },
    'OmnitronProject.updateProject': {},
  });
  await page.goto(url + '/projects');
  const directory = page.getByRole('region', { name: 'Project directory' });
  await expect(directory.getByRole('article')).toHaveCount(12);
  await directory.getByRole('button', { name: 'Next projects' }).press('Enter');
  await expect(directory.getByRole('link', { name: 'App 12' })).toBeFocused();
  await directory.getByRole('button', { name: 'Active (13)', exact: true }).press('Space');
  await expect(directory.getByRole('status')).toHaveText('1–12 of 13 projects');
  await directory.getByRole('button', { name: 'Next projects' }).click();
  const last = directory.getByRole('link', { name: 'App 25' });
  await expect(last).toBeFocused();
  await last.press('Enter');
  await expect(page).toHaveURL(url + '/projects/app-25');
  await page.goBack();
  await expect(last).toBeFocused();
  const refresh = page.getByRole('button', { name: 'Refresh', exact: true });
  failed = true;
  await refresh.click();
  await expect(page.getByRole('alert')).toContainText('Registry offline');
  await expect(directory.getByRole('article', { name: 'App 25' })).toBeVisible();
  await expect(directory.getByRole('link')).toHaveCount(0);
  await expect(directory.getByRole('button', { name: /Actions for|Settings for/ })).toHaveCount(0);
  failed = false;
  await refresh.click();
  await expect(last).toBeVisible();
  await expect(directory.getByRole('button', { name: 'Settings for app-25' })).toBeVisible();
});

test('a changed registration retires the previous removal review and submits only the new revision', async ({ page, url }) => {
  let current = project;
  const removals = [];
  await stubInventory(page, {
    'OmnitronProject.listProjects': () => [current],
    'OmnitronProject.removeProject': request => { removals.push(request); return { success: true }; },
  });
  await page.clock.install();
  await page.setViewportSize({ width: 320, height: 510 });
  await page.goto(url + '/projects');
  const review = async () => {
    await page.getByRole('button', { name: 'Actions for billing-west' }).click();
    await page.getByRole('menuitem', { name: 'Remove registration' }).click();
  };
  await review();
  const dialog = page.getByRole('dialog', { name: 'Remove registration' });
  await expect(dialog).toContainText('Enabled stacks · sandbox');
  await expect(dialog).toContainText('releases, volumes and backups stay in place');
  const remove = dialog.getByRole('button', { name: 'Remove registration', exact: true });
  await expect(remove).toBeEnabled();
  current = { ...project, path: '/repo/other', catalogRevision: 'b'.repeat(64) };
  await page.clock.runFor(15_100);
  await expect(remove).toBeDisabled();
  await expect(dialog.getByRole('alert')).toContainText('catalogue changed');
  await expect(dialog.getByText(project.path)).toBeVisible();
  await dialog.getByRole('button', { name: 'Cancel' }).press('Enter');
  await expect(dialog).toBeHidden();
  expect(removals).toHaveLength(0);
  await review();
  await expect(dialog.getByText(current.path)).toBeVisible();
  await remove.press('Enter');
  await expect(dialog).toBeHidden();
  expect(removals).toEqual([{ name: project.name, expectedRevision: current.catalogRevision }]);
});

test('a blocked registration explains the next action without calling remove or reading every stack', async ({ page, url }) => {
  const attempts = [];
  await stubInventory(page, {
    'OmnitronProject.listProjects': [{ ...project, runningStacks: 1 }],
    'OmnitronProject.listStacks': request => { attempts.push(request); return []; },
    'OmnitronProject.removeProject': request => { attempts.push(request); return { success: true }; },
  });
  await page.goto(url + '/projects');
  await page.getByRole('button', { name: 'Actions for billing-west' }).click();
  await page.getByRole('menuitem', { name: 'Remove registration' }).press('Enter');
  const review = page.getByRole('dialog', { name: 'Remove registration' });
  await expect(review.getByRole('alert')).toContainText('Stop the active stacks');
  await expect(review.getByRole('button', { name: 'Remove registration' })).toBeDisabled();
  await review.getByRole('button', { name: 'Cancel' }).press('Enter');
  await expect(review).toBeHidden();
  expect(attempts).toEqual([]);
});
