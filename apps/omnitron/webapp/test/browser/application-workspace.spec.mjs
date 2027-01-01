import { expect, stubInventory, test } from './fixtures.mjs';

const projects = ['alpha', 'beta'].map(name => ({
  name, displayName: name, path: '/' + name, totalStacks: name === 'alpha' ? 3 : 1, runningStacks: 1,
  configurations: name === 'alpha' ? [{ runtimeProject: 'archive', stacks: { local: 'research' } }] : [],
}));
const app = (handle, owner, pid) => ({
  name: handle, workspace: owner, status: 'online', instances: 1, cpu: 1, memory: 1000, restarts: 0,
  pid, uptime: 3000, port: 8080, mode: 'classic', critical: false,
});
const processes = [
  app('alpha/dev/api', { project: 'alpha', stack: 'dev' }, 101),
  app('beta/dev/api', { project: 'beta', stack: 'dev' }, 202),
  app('archive/local/api', { project: 'alpha', stack: 'research' }, 303),
  app('loose', null, 404),
];
function stacks(project) {
  return processes.filter(process => process.workspace?.project === project).map(process => ({
    name: process.workspace.stack, runtimeScope: { project: process.name.split('/')[0], stack: process.name.split('/')[1] }, type: 'local', status: 'running', config: { type: 'local' },
    nodes: [], infrastructure: { ready: true, services: {} },
    apps: [{ ...process, name: 'api', handleKey: process.name }],
  })).concat(project === 'alpha' ? [{
    name: 'edge', type: 'remote', status: 'running', config: { type: 'remote' }, nodes: [], infrastructure: { ready: true, services: {} },
    apps: [{ ...processes[0], handleKey: 'alpha/deployed/api', name: 'api' }],
  }] : []);
}
async function setup(context, grants, readings = {}) {
  const calls = [];
  context.on('request', request => {
    if (request.url().endsWith('/netron/invoke')) {
      const { service, method, input } = request.postDataJSON();
      calls.push({ method: service + '.' + method, arg: input[0] });
    }
  });
  await context.addInitScript(() => {
    localStorage.setItem('omnitron_active_project', 'beta');
    localStorage.setItem('omnitron_active_stack', 'dev');
    localStorage.setItem('omnitron_workspace_routes', JSON.stringify({ beta: '/projects/beta/apps?stack=dev' }));
  });
  await stubInventory(context, {
    'OmnitronProject.listProjects': projects,
    'OmnitronDaemon.list': processes,
    'OmnitronDaemon.status': { apps: processes, uptime: 3000 },
    'OmnitronProject.listStacks': ({ project }) => stacks(project),
    'OmnitronProject.getProjectApps': ({ project }) => stacks(project).flatMap(stack =>
      stack.apps.map(entry => ({ ...entry, stack: stack.name, stackType: stack.type }))),
    'OmnitronDaemon.getApp': target => {
      const found = processes.find(process => target.name ? target.name === process.name : target.project === process.workspace?.project &&
          target.stack === process.workspace?.stack && target.app === 'api');
      return found ?? new Error('No local application at this address');
    },
    'OmnitronDaemon.restartApp': () => processes[2],
    'OmnitronTraces.queryTraces': [], 'OmnitronNodes.listNodes': [],
    ...readings,
  }, 'online', { grants, role: grants ? 'viewer' : 'operator' });
  return calls;
}
const resource = '/projects/alpha/apps/research/api';

test('an online application with a failed update is reachable from its project issue', async ({ page, context, url }, testInfo) => {
  const observedAt = Date.now();
  const update = { ...processes[2], generation: 'visible-generation',
    watch: { state: 'failed', observedAt, definitionRevision: 1, attempt: 5, accepted: 4 } };
  const inventory = [processes[0], processes[1], update, ...Array.from({ length: 11 }, (_, i) =>
    app('beta/dev/worker-' + i, { project: 'beta', stack: 'dev' }, 500 + i))];
  const calls = await setup(context, undefined, {
    'OmnitronDaemon.list': inventory, 'OmnitronDaemon.status': { apps: inventory, uptime: 3000 },
    'OmnitronDaemon.getApp': update,
    'OmnitronDaemon.getHealth': { timestamp: observedAt, apps: {
      [update.name]: { generation: update.generation, status: 'healthy', checks: [{ name: 'database', status: 'pass' }] },
    } },
  });
  await page.goto(url);
  const table = page.getByRole('table', { name: 'Applications' });
  await expect(table.getByRole('button', { name: /beta/ })).toHaveAttribute('aria-expanded', 'false');
  const failed = table.getByRole('row').filter({ hasText: 'Update failed' });
  await expect(failed).toContainText('online');
  await expect(failed).toContainText('accepted 4');
  await page.screenshot({ path: testInfo.outputPath('overview.png'), animations: 'disabled' });
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(failed).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.screenshot({ path: testInfo.outputPath('phone.png'), animations: 'disabled', fullPage: true });
  await page.getByRole('button', { name: 'Needs attention (1)' }).click();
  await failed.getByRole('link', { name: 'api', exact: true }).click();
  await expect(page.getByRole('region', { name: 'Source updates' })).toContainText('still online');
  await expect(page.getByRole('region', { name: 'Application readiness' })).toContainText('1/1 checks passed');
  await page.getByRole('link', { name: 'Back to Overview' }).click();
  await expect(page.getByRole('button', { name: 'Needs attention (1)' })).toHaveAttribute('aria-pressed', 'true');
  expect(calls.some(item => item.method.endsWith('.inspectSourceWatch'))).toBe(false);
});

test('project groups stay local, keyboard accessible and readable on narrow screens', async ({ page, context, url }) => {
  const calls = await setup(context);
  await page.goto(url);
  const table = page.getByRole('table', { name: 'Applications' });
  const alpha = table.getByRole('rowgroup', { name: 'Project alpha' });
  const beta = table.getByRole('rowgroup', { name: 'Project beta' });
  await expect(alpha.getByRole('rowheader')).toHaveCount(2);
  await expect(beta.getByRole('rowheader')).toHaveCount(1);
  await expect(table.getByRole('rowgroup', { name: 'Unassigned processes' })).toContainText('loose');
  await alpha.getByRole('button').press('Space');
  await expect(alpha.getByRole('rowheader')).toHaveCount(0);
  await expect(beta.getByRole('rowheader')).toHaveCount(1);
  await table.getByRole('button', { name: /alpha/ }).press('Enter');
  await expect(alpha.getByRole('rowheader')).toHaveCount(2);
  await page.setViewportSize({ width: 360, height: 780 });
  await page.getByRole('button', { name: 'Collapse all' }).click();
  await expect(table.getByRole('rowheader')).toHaveCount(0);
  await page.getByRole('textbox', { name: 'Filter applications' }).fill('alpha research');
  await expect(alpha.getByRole('rowheader')).toHaveCount(1);
  await expect(alpha.getByRole('link', { name: 'api', exact: true })).toHaveAttribute('href', resource);
  await page.getByRole('textbox', { name: 'Filter applications' }).press('Escape');
  await expect(table.getByRole('rowheader')).toHaveCount(0);
  await expect(alpha.getByRole('button')).toContainText('dev · research');
  const direct = alpha.getByRole('link', { name: 'Open project alpha' });
  await expect(direct).toHaveAttribute('href', '/projects/alpha');
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  expect(calls.some(call => ['OmnitronProject.listStacks', 'OmnitronDaemon.getApp'].includes(call.method))).toBe(false);
  await direct.press('Enter');
  await expect(page).toHaveURL(url + '/projects/alpha');
});

test('folding a multi-page project keeps focus and reveals its neighbours on a phone', async ({ page, context, url }) => {
  const bulk = Array.from({ length: 61 }, (_, i) => app('alpha/dev/app-' + i, { project: 'alpha', stack: 'dev' }, i + 1));
  const calls = await setup(context, ['OmnitronDaemon.status', 'OmnitronDaemon.list'], {
    'OmnitronDaemon.list': [...bulk, processes[1]],
  });
  await page.setViewportSize({ width: 320, height: 740 });
  await page.goto(url);
  const table = page.getByRole('table', { name: 'Applications' });
  const toggle = table.getByRole('rowgroup', { name: 'Project alpha' }).getByRole('button');
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await expect(table.getByRole('link')).toHaveCount(0);
  await expect(table.getByRole('rowheader')).toHaveCount(0);
  await toggle.press('Enter');
  // beta/api sorts before alpha/app-0. Its collapsed heading occupies one
  // of the thirty page slots, independent of its number of processes.
  await expect(table.getByRole('rowgroup', { name: 'Project beta' }).getByRole('button')).toHaveAttribute('aria-expanded', 'false');
  await expect(table.getByRole('rowheader')).toHaveCount(29);
  await page.getByRole('button', { name: 'Next page' }).press('Enter');
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  await toggle.press('Space');
  await expect(toggle).toBeFocused();
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await expect(table.getByRole('rowgroup', { name: 'Project beta' })).toBeVisible();
  await expect(page.getByRole('navigation', { name: 'Application pages' })).toHaveCount(0);
  expect(await page.getByRole('main').evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0);
  expect(calls.some(call => ['OmnitronProject.listStacks', 'OmnitronDaemon.getApp'].includes(call.method))).toBe(false);
});

test('Overview, a new tab and history open the same project application', async ({ page, context, url }) => {
  const calls = await setup(context);
  await page.goto(url);
  await expect(page.getByRole('button', { name: 'Switch workspace: Omnitron' })).toBeVisible();
  await page.getByRole('button', { name: 'Observability', exact: true }).press('Enter');
  await expect(page.getByRole('link', { name: 'Traces', exact: true })).toBeVisible();
  const table = page.getByRole('table', { name: 'Applications' });
  const target = table.getByRole('row', { name: /alpha\/research/ }).getByRole('link', { name: 'api' });
  await expect(target).toHaveAttribute('href', resource);
  await expect(table.getByRole('row', { name: /beta\/dev/ }).getByRole('link', { name: 'api' })).toHaveAttribute('href', '/projects/beta/apps/dev/api');
  expect(calls.filter(c => c.method === 'OmnitronProject.listStacks' || c.method === 'OmnitronDaemon.getApp')).toEqual([]);
  const freshTab = context.waitForEvent('page');
  await target.click({ modifiers: ['ControlOrMeta'] });
  const tab = await freshTab;
  await expect(tab).toHaveURL(url + resource);
  for (const client of [tab, page]) {
    if (client === page) await target.click();
    await expect(client.getByRole('button', { name: 'Switch workspace: alpha' })).toBeVisible();
    await expect(client.getByRole('combobox', { name: 'Stack filter' })).toHaveText('Stack: research');
    await expect(client.getByRole('heading', { level: 1 })).toHaveText('api');
    await expect(client).toHaveTitle('api · research · alpha · Omnitron');
    await expect(client.locator('a[aria-current]').filter({ hasText: /^Applications$/ })).toHaveAttribute('href', '/projects/alpha/apps?stack=research');
    await expect(client.locator('nav a[href="/traces"], nav a[href="/nodes"]')).toHaveCount(0);
  }
  await page.getByRole('button', { name: 'Restart', exact: true }).click();
  await expect.poll(() => calls.filter(c => c.method === 'OmnitronDaemon.restartApp').map(c => c.arg)).toEqual([{ name: 'archive/local/api' }]);
  await page.goBack();
  await expect(page).toHaveURL(url + '/');
  await expect(page.getByRole('button', { name: 'Switch workspace: Omnitron' })).toBeVisible();
  await page.goForward();
  await page.reload();
  await expect(page).toHaveTitle('api · research · alpha · Omnitron');
  await page.goto(url + '/projects/alpha/apps/edge/api');
  await expect(page.getByText(/absent from the local stack inventory|No local application at this address/)).toBeVisible();
  await expect(page.getByRole('button', { name: 'Restart' })).toHaveCount(0);
});

test('getApp-only direct entry reads the imported owner without inventory or privileged calls', async ({ page, context, url }) => {
  const calls = await setup(context, ['OmnitronDaemon.getApp']);
  await page.goto(url + resource);
  await expect(page.getByRole('button', { name: 'Switch workspace: alpha' })).toBeVisible();
  await expect(page.getByRole('heading', { level: 1, name: 'api' })).toBeVisible();
  await expect(page.getByText('archive/local/api', { exact: true }).first()).toBeVisible();
  await expect(page.locator('a[aria-current]').filter({ hasText: /^Applications$/ })).toHaveAttribute('href', resource);
  const trail = page.getByRole('navigation', { name: 'Breadcrumb' });
  await expect(trail).toContainText('Console');
  await expect(trail).toContainText('research');
  await expect(trail.getByRole('link')).toHaveCount(0);
  await expect(page.getByRole('button', { name: /^(Restart|Stop|Start)$/ })).toHaveCount(0);
  expect(calls.filter(c => c.method === 'OmnitronDaemon.getApp').every(c =>
    c.arg.project === 'alpha' && c.arg.stack === 'research' && c.arg.app === 'api')).toBe(true);
  expect(calls.map(c => c.method).filter(method => /listProjects|listStacks|getProjectApps|inspect|getHealth|getMetrics|restartApp/.test(method))).toEqual([]);
  await page.goto(url + '/processes/api');
  await expect(page.getByText(/No local application at this address/)).toBeVisible();
  await page.goto(url + '/processes/loose');
  await expect(page.getByRole('button', { name: 'Switch workspace: Omnitron' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'loose' })).toBeVisible();
  await expect(page.getByRole('button', { name: /^(Restart|Stop|Start)$/ })).toHaveCount(0);
});

test('remote application links name their stack destination at both viewport widths', async ({ page, context, url }) => {
  await setup(context);
  for (const width of [1280, 320]) {
    await page.setViewportSize({ width, height: 800 });
    for (const path of ['/projects/alpha?stack=edge', '/projects/alpha/apps?stack=edge']) {
      await page.goto(url + path);
      const link = page.getByRole('rowheader').getByRole('link', { name: 'Open stack edge for api' });
      await expect(link).toHaveText('Open stack');
      await expect(link).toBeInViewport();
      await expect(link).toHaveAttribute('href', '/projects/alpha/stacks/edge');
      await link.focus();
      await page.keyboard.press('Enter');
      await expect(page).toHaveURL(url + '/projects/alpha/stacks/edge');
      await page.goBack();
      await expect(page).toHaveURL(url + path);
      await expect(link).toBeVisible();
    }
  }
});

test('application rows expose only available actions in a mixed local and remote inventory', async ({ page, context, url }) => {
  await setup(context, ['OmnitronProject.getProjectApps', 'OmnitronDaemon.getApp', 'OmnitronDaemon.restartApp']);
  const list = '/projects/alpha/apps';
  await page.goto(url + list);
  const remote = page.getByRole('row').filter({ has: page.getByRole('cell', { name: 'edge · remote' }) });
  await expect(remote.getByRole('rowheader')).toHaveText('api');
  await expect(remote.getByRole('link')).toHaveCount(0);
  await expect(remote).toHaveCSS('cursor', 'default');
  const table = page.getByRole('region', { name: 'Applications' });
  await table.focus();
  await page.keyboard.press('End');
  await expect(remote).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(url + list);

  const local = page.getByRole('row').filter({ has: page.getByRole('cell', { name: 'research', exact: true }) });
  await expect(local.getByRole('link', { name: 'api' })).toHaveAttribute('href', resource);
  await expect(local.getByRole('button', { name: 'Restart archive/local/api' })).toBeVisible();
  await local.focus();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(url + resource);
});

test('a lost restart reply keeps Applications and its detail locked until a new generation is observed', async ({ page, context, url }) => {
  const handle = processes[2].name;
  let generation = 'launch-one';
  const calls = await setup(context, ['OmnitronProject.getProjectApps', 'OmnitronDaemon.getApp', 'OmnitronDaemon.restartApp'], {
    'OmnitronProject.getProjectApps': () => [
      { ...processes[2], name: 'api', stack: 'research', stackType: 'local', handleKey: handle, generation },
    ],
    'OmnitronDaemon.getApp': () => ({ ...processes[2], generation }),
  });
  await page.route('**/netron/invoke', route => {
    const { service, method } = route.request().postDataJSON();
    return service === 'OmnitronDaemon' && method === 'restartApp' ? route.abort('connectionreset') : route.fallback();
  });
  await page.goto(url + '/projects/alpha/apps');
  const command = page.getByRole('button', { name: 'Restart ' + handle });
  const warning = page.getByText('Could not confirm restart for ' + handle);
  await command.click();
  await expect(warning).toBeVisible();
  await expect(command).toBeDisabled();

  await page.getByRole('link', { name: 'api', exact: true }).click();
  await expect(page).toHaveURL(url + resource);
  await expect(page.getByText('launch-one', { exact: true })).toBeVisible();
  const restart = page.getByRole('button', { name: 'Restart', exact: true });
  await expect(restart).toBeDisabled();
  await expect(warning).toBeVisible();

  // The PID may be reused. Only the generation changes in this reading.
  generation = 'launch-two';
  await page.getByRole('button', { name: 'Refresh application', exact: true }).click();
  await expect(page.getByText('launch-two', { exact: true })).toBeVisible();
  await expect(restart).toBeEnabled();
  await expect(warning).toHaveCount(0);
  expect(calls.filter(c => c.method === 'OmnitronDaemon.restartApp').map(c => c.arg)).toEqual([{ name: handle }]);
});

test('a phone can investigate a failing deployment and return from another tab to its original filters', async ({ page, context, url }) => {
  const research = { ...processes[2], name: 'api', stack: 'research', stackType: 'local', handleKey: processes[2].name,
    health: 'unhealthy' };
  const remote = { ...research, stack: 'edge', stackType: 'remote' };
  const calls = await setup(context, undefined, {
    'OmnitronProject.getProjectApps': [research, remote],
    'OmnitronLogs.streamLogs': [{ id: 'notice', app: research.handleKey, message: 'Worker not ready',
      timestamp: '2026-01-11T12:00:00.000Z', level: 'warn' }],
  });
  await page.setViewportSize({ width: 320, height: 720 });
  const list = url + '/projects/alpha/apps';
  await page.goto(list);
  const search = page.getByLabel('Search applications');
  const attention = page.getByRole('button', { name: /Needs attention/ });
  const status = page.getByLabel('Process status');
  const logs = page.getByRole('link', { name: 'Open logs' });
  await expect(logs).toHaveCount(1);
  await expect(page.getByRole('combobox', { name: 'Sort applications' })).toHaveCount(0);
  await expect(logs).toHaveAttribute('href', resource + '?tab=logs');
  await search.fill('Research 303');
  await status.selectOption('online');
  await attention.press('Enter');
  await expect(attention).toHaveAttribute('aria-pressed', 'true');
  await logs.press('Enter');
  await expect(page).toHaveURL(url + resource + '?tab=logs');
  await expect(page.getByText('Worker not ready')).toBeVisible();
  expect(calls.filter(call => call.method === 'OmnitronLogs.streamLogs').map(call => call.arg.app))
    .toEqual(expect.arrayContaining([research.handleKey]));
  expect(calls.some(call => call.method === 'OmnitronLogs.streamLogs' && call.arg.app !== research.handleKey)).toBe(false);
  expect(await page.evaluate(() => JSON.stringify([history.state, sessionStorage, localStorage]))).not.toContain('Research 303');
  await page.getByRole('tab', { name: 'Overview' }).click();
  const back = page.getByRole('link', { name: 'Back to Applications' });
  await expect(back).toHaveAttribute('href', '/projects/alpha/apps');
  await back.press('Enter');
  await expect(page).toHaveURL(list);
  await expect(search).toHaveValue('Research 303');
  await expect(status).toHaveValue('online');
  await expect(attention).toHaveAttribute('aria-pressed', 'true');
  const row = page.getByRole('row').filter({ has: logs });
  await expect(row).toBeFocused();
  await expect(row).toBeInViewport();
  expect(await page.getByRole('main').evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0);
  await page.reload();
  await expect(search).toHaveValue('');
  await expect(status).toHaveValue('');
});

test('phone Overview restores the sort, filter and exact application after measurements change', async ({ page, context, url }) => {
  await page.setViewportSize({ width: 320, height: 740 });
  let memory = 4096;
  const calls = await setup(context, [
    'OmnitronDaemon.status', 'OmnitronDaemon.list', 'OmnitronDaemon.getApp',
    'OmnitronProject.listProjects', 'OmnitronProject.listStacks',
  ], {
    'OmnitronDaemon.list': () => [
      { ...processes[0], cpu: 50, memory: 2048 },
      { ...processes[2], cpu: 10, memory },
      processes[1],
    ],
  });
  await page.goto(url);
  const table = page.getByRole('table', { name: 'Applications' });
  const names = table.getByRole('rowheader');
  const row = table.getByRole('row').filter({ hasText: 'alpha/research' });
  const sort = page.getByRole('combobox', { name: 'Sort applications' });
  const search = page.getByRole('textbox', { name: 'Filter applications' });
  await search.fill('alpha');
  await sort.selectOption('memory');
  await expect(names).toHaveText([/alpha\/research/, /alpha\/dev/]);
  const link = row.getByRole('link', { name: 'api', exact: true });
  const back = page.getByRole('link', { name: 'Back to Overview' });
  await link.press('Enter');
  await expect(page).toHaveURL(url + resource);
  await expect(back).toHaveAttribute('href', '/');
  await expect(page.getByRole('button', { name: 'Restart', exact: true })).toHaveCount(0);
  memory = 0;
  await page.goBack();
  await expect(page).toHaveURL(url + '/');
  await expect(search).toHaveValue('alpha');
  await expect(sort).toHaveValue('memory');
  await expect(names).toHaveText([/alpha\/dev/, /alpha\/research/]);
  await expect(row).toBeFocused();
  await expect(row).toBeInViewport();

  await sort.selectOption('cpu');
  await link.press('Enter');
  await expect(back).toBeVisible();
  await back.press('Enter');
  await expect(sort).toHaveValue('cpu');
  await expect(search).toHaveValue('alpha');
  await expect(row).toBeFocused();
  expect(calls.some(call => call.method === 'OmnitronDaemon.restartApp')).toBe(false);
  await page.reload();
  await expect(sort).toHaveValue('attention');
  await expect(search).toHaveValue('');
});

test('keyboard search returns to the exact deployment as pages and positions change', async ({ page, context, url }) => {
  const target = { ...processes[2], name: 'api', stack: 'research', stackType: 'local', handleKey: processes[2].name };
  const others = Array.from({ length: 31 }, (_, i) => ({
    ...target, stack: 'mirror-' + i, handleKey: 'alpha/mirror-' + i + '/api',
  }));
  let apps = [...others, target];
  await setup(context, undefined, { 'OmnitronProject.getProjectApps': () => apps });
  const list = url + '/projects/alpha/apps';
  await page.goto(list);
  const search = page.getByLabel('Search applications');
  await search.fill('api');
  await search.press('Enter');
  await expect(page).toHaveURL(list);
  await page.getByRole('button', { name: 'Next page' }).click();
  const row = page.getByRole('row').filter({ hasText: target.handleKey });
  await row.getByRole('link', { name: 'api', exact: true }).press('Enter');
  await expect(page.getByRole('link', { name: 'Back to Applications' })).toBeVisible();
  apps = [target, ...others];
  await page.goBack();
  await expect(row).toBeFocused();
  await expect(search).toHaveValue('api');
  await search.fill('archive');
  await search.press('Enter');
  await expect(page).toHaveURL(url + resource);
  // BrowserRouter updates history before React commits the route. Going back
  // on the URL alone can cancel the navigation and leave the old list mounted.
  await expect(page.getByRole('link', { name: 'Back to Applications' })).toBeVisible();
  await expect(page.getByRole('tab', { name: 'Overview' })).toBeVisible();
  let release;
  apps = new Promise(resolve => { release = resolve; });
  try {
    await page.goBack();
    await expect(page.getByText('Loading application inventory…')).toBeVisible();
    await expect(row).toHaveCount(0);
  } finally {
    release(others);
  }
  await expect(page.getByRole('status').filter({ hasText: 'no longer in these results' })).toBeVisible();
  await expect(search).toBeFocused();
  await expect(search).toHaveValue('archive');
  await search.press('Escape');
  await expect(search).toHaveValue('');
  await expect(page.getByText('Showing 31 of 31 applications')).toBeVisible();
});

test('Back while the application screen is loading refreshes the filtered inventory immediately', async ({ page, context, url }) => {
  const selected = { ...processes[2], name: 'api', stack: 'research', stackType: 'local', handleKey: processes[2].name };
  const other = { ...selected, stack: 'mirror', handleKey: 'alpha/mirror/api' };
  let apps = [selected, other];
  await page.clock.install({ time: new Date('2026-01-11T12:00:00Z') });
  const calls = await setup(context, undefined, { 'OmnitronProject.getProjectApps': () => apps });
  const list = url + '/projects/alpha/apps';
  await page.goto(list);
  const search = page.getByLabel('Search applications');
  await search.fill('archive');
  const row = page.getByRole('row').filter({ hasText: selected.handleKey });
  await expect(row).toBeVisible();
  // Keep periodic refreshes from satisfying a check for navigation-triggered reads.
  await page.clock.pauseAt(new Date('2026-01-11T12:01:00Z'));
  // Hold the lazy page itself rather than delaying getApp after the route mounts.
  let unblock;
  let started = false;
  const loading = new Promise(resolve => { unblock = resolve; });
  await page.route('**/*.js', async route => {
    started = true;
    await loading;
    await route.continue();
  });
  try {
    await search.press('Enter');
    await expect(page).toHaveURL(url + resource);
    await expect.poll(() => started).toBe(true);
    apps = [other];
    await page.goBack();
    await expect(page).toHaveURL(list);
    await expect(search).toHaveValue('archive');
    await expect(page.getByRole('status').filter({ hasText: 'Showing 0 of 1 applications' })).toBeVisible();
    await expect(row).toHaveCount(0);
    await page.clock.runFor(50);
    await expect(search).toBeFocused();
    expect(calls.some(call => call.method === 'OmnitronDaemon.getApp')).toBe(false);
  } finally {
    unblock();
  }
});

test('controller overview never follows a remapped application handle to its logs or commands', async ({ page, context, url }) => {
  const calls = await setup(context, undefined, {
    'OmnitronDaemon.list': [{ ...processes[2], status: 'errored' }],
    'OmnitronDaemon.getApp': () => ({ ...processes[2], name: 'new/local/api' }),
    'OmnitronLogs.streamLogs': [],
  });
  await page.goto(url);
  const search = page.getByLabel('Filter applications');
  await search.fill('research');
  await page.getByRole('link', { name: 'Open logs' }).press('Enter');
  await expect(page.getByText(/The deployment changed/)).toBeVisible();
  await expect(page.getByRole('button', { name: 'Restart' })).toHaveCount(0);
  expect(calls.some(call => call.method === 'OmnitronLogs.streamLogs')).toBe(false);
  const back = page.getByRole('link', { name: 'Back to Overview' });
  await expect(back).toHaveAttribute('href', '/');
  await back.press('Enter');
  await expect(search).toHaveValue('research');
  await expect(page.getByRole('row').filter({ hasText: 'alpha/research' })).toBeFocused();
});

test('mobile log reader follows a trace from a paused tail and restores the exact filters by keyboard', async ({ page, context, url }) => {
  const app = 'archive/local/api';
  const event = { id: 'last', app, timestamp: '2026-01-11T09:12:34.000Z', level: 'error', traceId: 'trace-'.repeat(16),
    message: 'Timeout in receiver', nodeId: 'west' };
  const previous = { ...event, id: 'first', timestamp: '2026-01-11T09:11:34.000Z', level: 'info', message: 'Waiting for receiver' };
  const calls = await setup(context, undefined, {
    'OmnitronNodes.listNodes': [{ id: 'west', name: 'West', host: 'west', daemonPort: 9700, isLocal: false }],
    'OmnitronLogs.streamLogs': [event],
    'OmnitronLogs.queryLogs': { entries: [event, previous], total: 2, hasMore: false,
      byLevel: [{ level: 'error', count: 1 }, { level: 'info', count: 1 }] },
  });
  await page.setViewportSize({ width: 320, height: 740 });
  const path = '/projects/alpha/logs?stack=research&app=archive%2Flocal%2Fapi&level=error&node=west';
  await page.goto(url + path);
  const tools = page.getByRole('button', { name: /^Filters/ });
  const entries = page.getByRole('region', { name: 'Log entries' });
  const withinScreen = async () => {
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    for (const item of [entries, page.getByRole('button', { name: 'Refresh logs' })]) {
      expect(await item.evaluate(el => el.getBoundingClientRect().right <= innerWidth)).toBe(true);
    }
  };
  const row = entries.getByRole('button', { name: /Timeout in receiver/ });
  await expect(row).toBeVisible();
  await withinScreen();
  await page.getByRole('button', { name: 'Pause streaming' }).click();
  await tools.click();
  const labels = page.getByRole('textbox', { name: 'Labels' });
  await labels.fill('route=x=y');
  await expect(row).toBeVisible();
  await withinScreen();
  await labels.press('Escape');
  await expect(tools).toBeFocused();
  await expect(labels).toHaveCount(0);
  const search = page.getByRole('textbox', { name: 'Search messages' });
  await search.fill('Timeout');
  await expect(row).toBeVisible();
  await row.press('Enter');
  await entries.getByRole('button', { name: 'View trace logs' }).press('Enter');
  const back = page.getByRole('button', { name: 'Back to logs' });
  await expect(back).toBeFocused();
  const earlier = entries.getByRole('button', { name: /Waiting for receiver/ });
  await expect(earlier).toBeVisible();
  await withinScreen();
  await row.press('ArrowDown');
  await expect(earlier).toBeFocused();
  await page.keyboard.press('Home');
  await expect(row).toBeFocused();
  const query = calls.filter(c => c.method === 'OmnitronLogs.queryLogs').at(-1).arg;
  expect(query).toMatchObject({ traceId: event.traceId, nodeId: 'west', app,
    from: '2026-01-11T08:57:34.000Z', to: '2026-01-11T09:27:34.000Z' });
  expect(query.appPrefixes).toContain('archive/local/');
  for (const key of ['labels', 'search', 'level']) expect(query).not.toHaveProperty(key);
  await expect(page).toHaveURL(url + path);
  await back.press('Enter');
  await expect(search).toBeFocused();
  await expect(search).toHaveValue('Timeout');
  await expect(page.getByRole('button', { name: 'Resume streaming' })).toBeVisible();
  await expect(row).toBeVisible();
  const latest = () => calls.filter(c => c.method === 'OmnitronLogs.streamLogs').at(-1).arg;
  expect(latest()).toMatchObject({ app, nodeId: 'west', labels: { route: 'x=y' }, level: ['error'], search: 'Timeout' });
  await search.press('Escape');
  await expect(search).toBeFocused();
  await expect.poll(() => latest().search).toBeUndefined();
  expect(latest()).toMatchObject({ app, nodeId: 'west', labels: { route: 'x=y' }, level: ['error'] });
});

test('application logs and scoped Logs share keyboard disclosure and retain the full event', async ({ page, context, url }) => {
  const event = {
    id: 'event-a', app: 'archive/local/api', timestamp: '2026-01-11T09:12:34.000Z', level: 'info',
    message: 'A test job completed', labels: { queue: 'example' },
  };
  await setup(context, undefined, {
    'OmnitronLogs.streamLogs': [event],
    'OmnitronLogs.queryLogs': { entries: [event], total: 1, byLevel: [] },
  });
  const logs = '/projects/alpha/logs?stack=research';
  await page.setViewportSize({ width: 320, height: 800 });
  for (const path of [resource, logs + '&app=archive%2Flocal%2Fapi', logs]) {
    await page.goto(url + path);
    if (path === resource) {
      const tabs = page.getByRole('tablist', { name: 'Application details' });
      await tabs.getByRole('tab', { name: 'Overview' }).focus();
      await page.keyboard.press('ArrowRight');
      await page.keyboard.press('Enter');
      await expect(page.getByRole('tabpanel', { name: 'Logs' })).toBeVisible();
    }
    const entry = page.getByRole('button', { name: /archive\/local\/api info: A test job completed/ });
    await expect(entry).toBeVisible();
    if (path === logs) await expect(entry).toContainText(event.app);
    else await expect(entry).not.toContainText(event.app);
    await entry.focus();
    await page.keyboard.press('Enter');
    await expect(entry).toHaveAttribute('aria-expanded', 'true');
    const raw = page.getByRole('button', { name: 'Raw event' });
    await raw.focus();
    await page.keyboard.press('Space');
    const json = page.getByLabel('Raw log event');
    await expect(json).toContainText(event.app);
    expect(JSON.parse(await json.textContent())).toMatchObject(event);
    const main = page.getByRole('main');
    expect(await main.evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0);
    await json.focus();
    await page.keyboard.press('Escape');
    await expect(entry).toBeFocused();
    await expect(entry).toHaveAttribute('aria-expanded', 'false');
  }
});


test('release, stack and deployment links carry their public owner across tabs and both workspaces', async ({ page, context, url }) => {
  const releases = ['alpha', 'beta'].map(project => ({ id: project + '-build', project, complete: true }));
  const history = [{ project: 'archive', stack: 'local', release: 'alpha-build' }, { project: 'beta', stack: 'dev', release: 'beta-build' }]
    .map(row => ({ ...row, at: '2026-01-01T00:00:00Z', source: 'operator', actorId: null, releaseUnnamed: false }));
  await setup(context, undefined, {
    'OmnitronRelease.list': { releases, root: '/releases' },
    'OmnitronRelease.get': ({ id }) => releases.find(release => release.id === id),
    'OmnitronAudit.available': { available: true },
    'OmnitronRelease.deployments': history,
    'OmnitronMetrics.getSnapshot': { apps: {} },
  });
  await page.goto(url + '/deployments');
  await expect(page.getByRole('button', { name: 'Switch workspace: Omnitron' })).toBeVisible();
  const stack = page.getByRole('link', { name: 'alpha/research', exact: true });
  await expect(stack).toHaveAttribute('href', '/projects/alpha/stacks/research');
  await expect(page.getByRole('link', { name: 'beta/dev', exact: true })).toHaveAttribute('href', '/projects/beta/stacks/dev');

  await page.goto(url + '/releases');
  const link = page.getByRole('link', { name: 'alpha-build', exact: true });
  await expect(link).toHaveAttribute('href', '/projects/alpha/releases/alpha-build');
  await link.click();
  const row = page.getByRole('region', { name: 'Deployment state' });
  const research = row.getByRole('link', { name: 'research', exact: true });
  await expect(research).toHaveAttribute('href', '/projects/alpha/stacks/research');
  const popup = context.waitForEvent('page');
  await research.click({ modifiers: ['ControlOrMeta'] });
  const tab = await popup;
  await expect(tab).toHaveURL(url + '/projects/alpha/stacks/research');
  await expect(tab.getByRole('button', { name: 'Switch workspace: alpha' })).toBeVisible();
  await expect(tab.getByRole('heading', { level: 1, name: 'research' })).toBeVisible();
  await page.goto(url + '/projects/alpha/deployments?stack=research');
  await page.locator('summary').filter({ hasText: 'Transfers and deployment history' }).click();
  await expect(page.getByRole('link', { name: 'alpha-build' })).toHaveAttribute('href', '/projects/alpha/releases/alpha-build?stack=research');
  await expect(page.getByRole('link', { name: 'beta-build' })).toHaveCount(0);
  await page.goto(url + '/releases/alpha-build');
  await expect(page).toHaveURL(url + '/projects/alpha/releases/alpha-build');

  await page.goto(url + '/metrics');
  await expect(page.getByRole('heading', { level: 1, name: 'Metrics' })).toBeVisible();
  await expect(page.getByRole('heading', { name: '4/4', exact: true })).toBeVisible();
  await page.goto(url + '/projects/alpha/metrics?stack=research');
  await expect(page.getByRole('heading', { name: '1/1', exact: true })).toBeVisible();
  await expect(page.locator('a[aria-current]').filter({ hasText: /^Metrics$/ })).toHaveAttribute('href', '/projects/alpha/metrics?stack=research');
});


test('a remote topology placement opens only its own registry log stream', async ({ page, context, url }) => {
  const host = { host: 'worker', port: 9700, daemonRole: 'slave', connected: true };
  let ambiguous = false;
  const inventory = (project) => {
    const current = stacks(project);
    const remote = current.find(stack => stack.name === 'edge');
    if (remote) {
      remote.nodes = [host];
      if (ambiguous) current.push({ ...remote, name: 'other-edge' });
    }
    return current;
  };
  const calls = await setup(context, undefined, {
    'OmnitronProject.listStacks': ({ project }) => inventory(project),
    'OmnitronNodes.listNodes': [{ id: 'worker-a', name: 'Worker A', host: 'worker', daemonPort: 9700 },
      { id: 'worker-b', name: 'Worker B', host: 'worker', daemonPort: 9800 }],
    'OmnitronLogs.streamLogs': [],
    'OmnitronLogs.queryLogs': { entries: [], total: 0, byLevel: [] },
    'OmnitronLogs.getLogStats': { byApp: [], byLevel: [] },
    'OmnitronProject.getTopology': { dependencies: [], coverage: [], warnings: [], scopes: [] },
  });
  const path = '/projects/alpha/topology?stack=edge';
  await page.goto(url + path);
  const appNode = page.locator('.react-flow__node[data-id="app-edge-alpha/deployed/api"]');
  await appNode.click({ button: 'right' });
  const menu = page.getByRole('menu', { name: 'Node actions' });
  const logs = menu.getByRole('menuitem', { name: 'View logs' });
  await expect(logs).toHaveAttribute('href', '/projects/alpha/logs?app=alpha%2Fdeployed%2Fapi&node=worker-a&stack=edge');
  await expect(menu.getByRole('menuitem', { name: /^(Start|Stop|Restart)$/ })).toHaveCount(0);
  await logs.click();
  await expect.poll(() => calls.some(c => c.method === 'OmnitronLogs.streamLogs' && c.arg.app === 'alpha/deployed/api' &&
    c.arg.nodeId === 'worker-a' && c.arg.appPrefixes?.includes('alpha/deployed/'))).toBe(true);

  const inspectLogs = async () => {
    // React Flow mounts a hidden node before its first measurement. focus()
    // can return then without moving the keyboard target to the node.
    await expect(appNode).toBeVisible();
    await appNode.focus();
    await expect(appNode).toBeFocused();
    await page.keyboard.press('Enter');
    const details = page.getByRole('tablist', { name: 'Node details' });
    await expect(details).toBeVisible();
    await details.getByRole('tab', { name: 'Logs', exact: true }).click();
  };
  await page.goBack();
  await expect(page).toHaveURL(url + path);
  await inspectLogs();
  await expect.poll(() => calls.some(c => c.method === 'OmnitronLogs.streamLogs' && c.arg.tail === 30 &&
    c.arg.app === 'alpha/deployed/api' && c.arg.nodeId === 'worker-a')).toBe(true);

  ambiguous = true;
  await page.reload();
  await appNode.click({ button: 'right' });
  await expect(menu).toBeVisible();
  await expect(logs).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(menu).toBeHidden();
  await inspectLogs();
  await expect(page.getByText('The log stream for this placement is unconfirmed.')).toBeVisible();
  expect(calls.filter(c => c.method === 'OmnitronLogs.streamLogs' && c.arg.app === 'alpha/deployed/api' && !c.arg.nodeId)).toEqual([]);
});

test('process topology keeps replica drift and individual worker readings accessible on a phone', async ({ page, context, url }) => {
  const name = 'long-transform-worker-pool-for-recording-uploads';
  const http = { name: 'http', type: 'server', status: 'online', pid: 303, uptime: 3000,
    cpu: 0, memory: 0, instances: 1, declaredInstances: 1, restarts: 0 };
  const local = { ...processes[2], processes: [http,
    { ...http, type: 'worker', name, pid: 411, declaredInstances: 3, restarts: null }] };
  const processId = 'transform-worker-9da60b44-aaa7-44c1-bebe-cdd844dc859a';
  await setup(context, ['OmnitronDaemon.getApp', 'OmnitronDaemon.inspect'], {
    'OmnitronDaemon.getApp': () => local,
    'OmnitronDaemon.inspect': () => ({ name: local.name, pid: local.pid, status: local.status, children: [],
      pools: [{ name, declaredInstances: 3, workers: [{ pid: 411, processId, uptimeSeconds: 17 }] }] }),
  });
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(url + resource);
  const table = page.getByRole('table', { name: 'Processes', exact: true });
  await expect(table.getByRole('columnheader')).toHaveCount(4);
  await page.setViewportSize({ width: 320, height: 800 });
  await expect(table.getByRole('columnheader')).toHaveCount(2);
  const filter = page.getByRole('button', { name: 'Needs attention (1)' });
  await filter.press('Enter');
  await expect(filter).toHaveAttribute('aria-pressed', 'true');
  await expect(table.getByRole('rowheader')).toHaveCount(1);
  const viewport = page.getByRole('region', { name: 'Process topology' });
  await viewport.press('Home');
  const row = table.getByRole('row', { name: /Below target/ });
  await expect(row).toBeFocused();
  await expect(row).toContainText('PID 411');
  await page.keyboard.press('Escape');
  await expect(viewport).toBeFocused();
  const disclosure = page.getByRole('button', { name: name + ' · 1 reported / 3 declared' });
  await disclosure.press('Enter');
  await expect(disclosure).toHaveAttribute('aria-expanded', 'true');
  const workers = page.getByRole('table', { name: 'Workers in ' + name });
  await expect(workers.getByRole('rowheader', { name: processId + ' PID 411', exact: true })).toBeVisible();
  await expect(workers.getByRole('cell', { name: '17s', exact: true })).toBeVisible();
  for (const item of [page.getByRole('main'), viewport, workers]) {
    expect(await item.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  }
});

test('readiness follows the current launch and sends keyboard focus to the scoped log tab', async ({ page, context, url }) => {
  const local = { ...processes[2], generation: 'launch-b' };
  let generation = 'launch-a';
  let healthCalls = 0;
  const calls = await setup(context, ['OmnitronDaemon.getApp', 'OmnitronDaemon.getHealth', 'OmnitronLogs.streamLogs'], {
    'OmnitronDaemon.getApp': () => local,
    'OmnitronDaemon.getHealth': () => {
      healthCalls++;
      return { timestamp: Date.now(), apps: { [local.name]: {
        generation, status: generation === 'launch-b' ? 'unhealthy' : 'healthy',
        checks: generation === 'launch-b'
          ? [{ name: 'cache', status: 'pass' }, { name: 'queue', status: 'fail', message: 'No free workers' }]
          : [{ name: 'previous launch', status: 'pass' }],
      } } };
    },
    'OmnitronLogs.streamLogs': [],
  });
  await page.setViewportSize({ width: 320, height: 850 });
  await page.goto(url + resource);
  const readiness = page.getByRole('region', { name: 'Application readiness' });
  await expect(readiness).toContainText('Unverified');
  await expect(readiness).not.toContainText('previous launch');
  generation = 'launch-b';
  await readiness.getByRole('button', { name: 'Retry' }).click();
  await expect(readiness).toContainText('No free workers');
  await expect(readiness).toContainText('1/2 checks passed');
  await expect(readiness.getByText('cache', { exact: true })).not.toBeVisible();
  await readiness.getByText('Passed checks (1)').press('Enter');
  await expect(readiness.getByText('cache', { exact: true })).toBeVisible();
  await readiness.getByRole('button', { name: 'View logs' }).press('Enter');
  await expect(page.getByRole('tab', { name: 'Logs' })).toBeFocused();
  await expect(page).toHaveURL(url + resource + '?tab=logs');
  await expect(page.locator('#nprogress')).toHaveCount(0);
  await expect(page.getByText(/No log entries from this application/)).toBeVisible();
  const before = healthCalls;
  await page.getByRole('button', { name: 'Refresh logs' }).click();
  await expect.poll(() => calls.filter(c => c.method === 'OmnitronLogs.streamLogs').length).toBeGreaterThanOrEqual(2);
  expect(healthCalls).toBe(before);
  await page.goBack();
  await expect(readiness).toContainText('unhealthy');
  expect(await page.getByRole('main').evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0);
});

test('a changed log filter discards the old response, cursor and disclosure', async ({ page, context, url }) => {
  const event = (id, message) => ({ id, app: processes[2].name, timestamp: '2026-01-11T12:00:00.000Z', level: 'info', message });
  let done;
  const pending = new Promise(resolve => { done = resolve; });
  let blocked = false;
  const queries = [];
  await setup(context, ['OmnitronDaemon.getApp', 'OmnitronLogs.streamLogs'], {
    'OmnitronLogs.streamLogs': query => {
      queries.push(query);
      if (!query.search) return [event('one', 'Initial event')];
      if (query.search === 'old') return pending;
      if (blocked) return new Error('Log storage busy');
      return [event('two', 'New event'), { ...event('three', 'Remote event'), nodeId: 'remote', timestamp: '2026-01-11T14:00:00.000Z' }];
    },
  });
  await page.goto(url + resource + '?tab=logs');
  const logs = page.getByRole('region', { name: 'Application log entries' });
  await logs.getByText('Initial event').click();
  await page.getByRole('button', { name: 'Pause', exact: true }).click();
  const search = page.getByRole('searchbox', { name: 'Search application logs' });
  await search.fill('old');
  await expect.poll(() => queries.at(-1)?.search).toBe('old');
  await search.fill('new');
  await expect(logs).toContainText('New event');
  done([event('four', 'Late event')]);
  expect(queries.at(-1)).toEqual({ app: 'archive/local/api', tail: 200, search: 'new' });
  blocked = true;
  await page.getByRole('button', { name: 'Refresh logs' }).click();
  await expect(page.getByText(/Log refresh failed/)).toBeVisible();
  await expect(logs).toContainText('New event');
  await expect(logs).not.toContainText(/Initial event|Late event|Remote event/);
  expect(queries.at(-1)).toMatchObject({ since: '2026-01-11T12:00:00.000Z', tail: 50, search: 'new' });

  await page.route('**/netron/invoke', route => {
    const { id, method } = route.request().postDataJSON();
    return method !== 'streamLogs' ? route.fallback() : route.fulfill({
      json: { id, success: false, error: { code: '403', message: 'Access revoked' } },
    });
  });
  await page.getByRole('button', { name: 'Refresh logs' }).click();
  await expect(page.getByText(/Application logs unavailable/)).toBeVisible();
  await expect(page.getByText('New event')).toHaveCount(0);
});

test('metrics use one exact local history, preserve measured zero and clear a successful empty refresh', async ({ page, context, url }) => {
  const history = [];
  let empty = false;
  const local = processes[2].name;
  const calls = await setup(context, ['OmnitronDaemon.getApp', 'OmnitronDaemon.getMetrics', 'OmnitronMetrics.querySeries'], {
    'OmnitronDaemon.getMetrics': () => ({ apps: empty ? {} : { [local]: { cpu: 0, memory: 0, traffic: 'not-reported' } } }),
    'OmnitronMetrics.querySeries': query => {
      history.push(query);
      const row = { app: local, name: 'cpu_percent', points: [{ timestamp: query.to - 1000, value: 7.1 }] };
      return empty ? [] : [row, { ...row, labels: { node: 'another' } }, { ...row, app: 'beta/dev/api' }];
    },
  });
  await page.setViewportSize({ width: 320, height: 850 });
  await page.goto(url + resource + '?tab=metrics');
  const panel = page.getByRole('tabpanel', { name: 'Metrics' });
  await expect(panel.getByRole('heading', { name: '0.0%', exact: true })).toBeVisible();
  await expect(panel.getByRole('heading', { name: '0 B', exact: true })).toBeVisible();
  await expect(panel.getByRole('button', { name: /api, 7.1%/ })).toHaveCount(1);
  expect(history).toHaveLength(1);
  expect(history[0]).toMatchObject({ apps: [local], names: ['cpu_percent', 'memory_bytes'], interval: '10s' });
  expect(calls.filter(call => call.method === 'OmnitronDaemon.getMetrics')).toHaveLength(1);
  await panel.getByRole('button', { name: 'Data', exact: true }).first().press('Enter');
  await expect(panel.getByRole('region', { name: 'CPU usage data' })).toContainText('7.1%');
  expect(await page.getByRole('main').evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0);
  empty = true;
  await panel.getByRole('button', { name: 'Refresh metrics' }).click();
  await expect(panel.getByText(/no current readings/)).toBeVisible();
  await expect(panel.getByRole('heading', { name: '0.0%', exact: true })).toHaveCount(0);
  await expect(panel.getByText('No samples in this window')).toHaveCount(2);
  await expect(panel.getByText('7.1%')).toHaveCount(0);
  await expect(page.getByRole('tab', { name: 'Logs' })).toHaveCount(0);
});

test('a new launch retires outstanding diagnostics and health checks for the same handle', async ({ page, context, url }) => {
  let generation = 'prior';
  let release;
  const prior = new Promise(resolve => { release = resolve; });
  const handle = processes[2].name;
  const calls = await setup(context, ['OmnitronDaemon.getApp', 'OmnitronDaemon.getHealth', 'OmnitronDaemon.inspect'], {
    'OmnitronDaemon.getApp': () => ({ ...processes[2], generation }),
    'OmnitronDaemon.getHealth': async () => {
      const atStart = generation;
      if (atStart === 'prior') await prior;
      return { timestamp: Date.now(), apps: { [handle]: {
        generation: atStart, status: 'healthy', checks: [{ name: 'probe-' + atStart, status: 'pass' }],
      } } };
    },
    'OmnitronDaemon.inspect': async () => {
      const atStart = generation;
      if (atStart === 'prior') await prior;
      return { name: handle, status: 'online', pid: processes[2].pid, memory: { rss: 0, heapTotal: 0 }, pools: [],
        children: [{ name: 'worker', serviceName: 'service-' + atStart }] };
    },
  });
  await page.goto(url + resource);
  await expect.poll(() => calls.filter(call => ['OmnitronDaemon.inspect', 'OmnitronDaemon.getHealth'].includes(call.method)).length).toBe(2);
  generation = 'current';
  await page.getByRole('button', { name: 'Refresh application' }).click();
  await expect(page.getByText('service-current')).toBeVisible();
  await expect(page.getByText('probe-current')).toBeVisible();
  release();
  await page.getByRole('button', { name: 'Refresh application' }).click();
  await expect.poll(() => calls.filter(call => call.method === 'OmnitronDaemon.inspect').length).toBeGreaterThanOrEqual(3);
  await expect(page.getByText(/service-prior|probe-prior/)).toHaveCount(0);
  await expect(page.getByText('service-current')).toBeVisible();
});

test('a late log reply cannot cross workspaces with the same application name', async ({ page, context, url }) => {
  const [first, second] = [processes[2].name, processes[1].name];
  const entry = app => ({ id: '1', app, timestamp: '2026-01-11T09:12:34.000Z', level: 'info', message: 'Message from ' + app });
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  const calls = await setup(context, undefined, {
    'OmnitronLogs.streamLogs': ({ app }) => app === first ? pending : [entry(app)],
  });

  await page.goto(url);
  const table = page.getByRole('table', { name: 'Applications' });
  const visit = async workspace => {
    await table.getByRole('row', { name: workspace }).getByRole('link', { name: 'api' }).click();
    await page.getByRole('tab', { name: 'Logs' }).click();
  };
  await visit(/alpha\/research/);
  const read = handle => calls.filter(call => call.method === 'OmnitronLogs.streamLogs' && call.arg.app === handle);
  await expect.poll(() => read(first).length).toBe(1);
  await page.goBack();
  await expect(page).toHaveURL(url + resource);
  await page.goBack();
  await visit(/beta\/dev/);
  await expect(page.getByText('Message from ' + second)).toBeVisible();
  const completed = page.waitForResponse(response => {
    if (!response.url().endsWith('/netron/invoke')) return false;
    const { method, input } = response.request().postDataJSON();
    return method === 'streamLogs' && input[0].app === first;
  });
  release([entry(first)]);
  await completed;
  await page.getByRole('button', { name: 'Refresh logs' }).click();
  await expect.poll(() => read(second).length).toBeGreaterThanOrEqual(2);
  await expect(page.getByText('Message from ' + first)).toHaveCount(0);
  await expect(page.getByText('Message from ' + second)).toBeVisible();
  expect(read(second)[0].arg).toEqual({ app: second, tail: 200 });
});
