import { test, expect, stubInventory } from './fixtures.mjs';

test('on a phone an unanswered daemon check stays distinct from a confirmed outage and recovery', async ({ page, url }) => {
  await stubInventory(page, {
    'OmnitronDaemon.status': new Error('No inventory response'),
    'OmnitronDaemon.ping': new Error('Ping timed out'),
  });
  let health = 'unreachable';
  await page.route('**/api/health', route => health === 'unreachable'
    ? route.abort('timedout') : route.fulfill({ json: { status: health } }));
  await page.setViewportSize({ width: 320, height: 740 });
  await page.goto(url + '/workspace.html');
  const bar = page.getByRole('group', { name: /^Infrastructure status:/ });
  const warning = page.getByRole('alert').filter({ hasText: /daemon/i });
  await expect(warning).toContainText('did not answer');
  await expect(bar).toHaveAccessibleName(/^Infrastructure status: unknown, applications unknown/);
  await expect(bar.getByText('Unknown', { exact: true })).toBeInViewport();
  const retry = warning.getByRole('button', { name: 'Retry' });
  await expect(retry).toBeInViewport();
  health = 'offline';
  await retry.click();
  await expect(warning).toContainText('Daemon offline');
  await expect(bar).toHaveAccessibleName(/^Infrastructure status: offline, applications unknown/);
  await expect(bar.getByText('Offline', { exact: true })).toBeInViewport();
  health = 'online';
  await retry.click();
  await expect(warning).toHaveCount(0);
  await expect(bar).toHaveAccessibleName(/^Infrastructure status: online, applications unknown/);
  await expect(bar.getByText('Online', { exact: true })).toBeInViewport();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320);
});

test('the project directory identifies a workspace once and explains its registered stacks', async ({ page, url }) => {
  const project = {
    name: 'catalog', displayName: 'Catalog', path: '/workspace/catalog', registeredAt: '2026-01-01T00:00:00Z',
    totalStacks: 9, runningStacks: 1, enabledStacks: ['dev'],
    configurations: [
      { name: 'default', runtimeProject: 'catalog', stacks: {}, path: '/workspace/catalog' },
      { name: 'archive', runtimeProject: 'catalog-archive', stacks: Object.fromEntries(
        Array.from({ length: 8 }, (_, number) => ['source-' + number, 'archive-' + number])), path: '/workspace/archive' },
    ],
  };
  await stubInventory(page, { 'OmnitronProject.listProjects': [
    project,
    { ...project, name: 'billing-api', displayName: 'Billing', totalStacks: 1, configurations: undefined },
  ], 'OmnitronProject.updateProject': {}, 'OmnitronNodes.listNodes': [], 'OmnitronNodes.getNodeDaemonStatus': {} });
  await page.goto(url + '/projects');
  const card = page.getByRole('article', { name: 'Catalog', exact: true });
  const link = card.getByRole('link', { name: 'Catalog', exact: true });
  await expect(card.getByText(/^catalog$/i)).toHaveCount(1);
  await expect(card.getByText('1 of 9 registered stacks active')).toBeVisible();
  await expect(card.getByText('1 in primary configuration · 8 imported')).toBeVisible();
  await expect(card.getByText('dev', { exact: true })).toHaveCount(1);
  await expect(link).toHaveAttribute('href', '/projects/catalog');
  await expect(page.getByRole('link', { name: 'View applications by node' })).toHaveAttribute('href', '/nodes');
  await expect(link.getByRole('button')).toHaveCount(0);
  const billing = page.getByRole('article', { name: 'Billing', exact: true });
  await expect(billing.getByText('billing-api', { exact: true })).toBeVisible();
  await expect(billing.getByText('1 of 1 registered stack active')).toBeVisible();
  await expect(billing.getByText(/imported/)).toHaveCount(0);
  await card.getByRole('button', { name: 'Settings for catalog' }).click();
  await expect(page.getByRole('dialog')).toBeVisible();
  await expect(page).toHaveURL(url + '/projects');
  await page.getByRole('button', { name: 'Cancel' }).click();
  await page.setViewportSize({ width: 320, height: 720 });
  await expect(card).toBeInViewport();
  expect(await card.evaluate(el => el.getBoundingClientRect().right <= innerWidth)).toBe(true);
  await link.focus();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(url + '/projects/catalog');
});

test('project catalogue failure offers a refresh without claiming that the registry is empty', async ({ page, url }) => {
  let received;
  let respond;
  const firstRead = new Promise(resolve => { received = resolve; });
  const pending = new Promise(resolve => { respond = resolve; });
  let available = false;
  await stubInventory(page, { 'OmnitronProject.listProjects': () => {
    received();
    return available ? [] : pending;
  } });
  await page.goto(url + '/projects');
  await firstRead;
  await expect(page.getByText('No projects', { exact: true })).toHaveCount(0);
  respond(new Error('Catalogue unavailable'));
  await expect(page.getByText('Catalogue unavailable')).toBeVisible();
  await expect(page.getByText('No projects', { exact: true })).toHaveCount(0);
  await expect(page.getByRole('alert').getByRole('button')).toHaveCount(0);
  available = true;
  await page.getByRole('button', { name: 'Refresh', exact: true }).click();
  await expect(page.getByText('No projects', { exact: true })).toBeVisible();
  await expect(page.getByText('Catalogue unavailable')).toHaveCount(0);
});

test('stopped imports are grouped and direct stack filters always reveal the selected deployment', async ({ page, url }) => {
  const names = ['dev', 'analysis'];
  await stubInventory(page, {
    'OmnitronProject.listProjects': [{ name: 'sample', displayName: 'Sample', path: '/sample', totalStacks: 2, runningStacks: 0 }],
    'OmnitronProject.listStacks': names.map(name => ({
      name, type: 'local', config: { type: 'local' }, status: 'stopped', nodes: [], apps: [],
      runtimeScope: { project: name === 'dev' ? 'sample' : 'old-research', stack: 'local' },
    })),
  });
  await page.goto(url + '/projects/sample/stacks');
  await expect(page.getByRole('link', { name: 'dev', exact: true })).toBeVisible();
  const group = page.getByRole('button', { name: 'Imported stacks (1)' });
  await expect(group).toHaveAttribute('aria-expanded', 'false');
  await expect(page.getByRole('link', { name: 'analysis', exact: true })).not.toBeVisible();
  await group.focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('link', { name: 'analysis', exact: true })).toHaveAttribute('href', '/projects/sample/stacks/analysis');
  await page.goto(url + '/projects/sample/stacks?stack=analysis');
  await expect(page.getByRole('article', { name: 'analysis' }).getByRole('link', { name: 'analysis', exact: true })).toBeVisible();
  await expect(group).toHaveCount(0);
  await expect(page.getByRole('link', { name: 'dev', exact: true })).toHaveCount(0);
});

test('a project stack selection filters inventory, follows details and survives history and reload', async ({ page, url }) => {
  const stacks = ['dev', 'test'].map(name => ({
    name, type: name === 'dev' ? 'local' : 'remote', status: 'running', uptime: 60_000,
    config: { type: name === 'dev' ? 'local' : 'remote' },
    nodes: [{ host: name === 'dev' ? 'localhost' : 'test.example', port: 9700, label: name === 'dev' ? 'Local' : 'Test node', connected: true }],
    apps: [{ name: name + '-api', handleKey: 'sample/' + name + '/api', status: 'online' }],
  }));
  await stubInventory(page, {
    'OmnitronProject.listProjects': [
      { name: 'sample', displayName: 'Sample', path: '/sample', totalStacks: 2, runningStacks: 2 },
      { name: 'example', displayName: 'Example', path: '/example', totalStacks: 0, runningStacks: 0 },
    ],
    'OmnitronProject.listStacks': ({ project }) => project === 'sample' ? stacks : [],
    'OmnitronAudit.available': { available: true },
    'OmnitronAudit.list': [],
    'OmnitronDaemon.list': [],
    'OmnitronMetrics.getSnapshot': { apps: {} },
    'OmnitronNodes.listNodes': [{ id: 'other-unrelated-node', status: { omnitronConnected: true } }],
  });
  await page.addInitScript(() => {
    if (!localStorage.getItem('omnitron_active_project')) localStorage.setItem('omnitron_active_project', 'sample');
  });
  await page.route(/\/stacks(?:\/[^/?]+)?(?:\?.*)?$/, async route => {
    if (route.request().resourceType() !== 'document') return route.continue();
    await route.fulfill({ response: await route.fetch({ url: url + '/workspace.html' }) });
  });
  await page.route(/\/audit$/, async route => {
    if (route.request().resourceType() !== 'document') return route.continue();
    await route.fulfill({ response: await route.fetch({ url: url + '/workspace.html' }) });
  });
  await page.goto(url + '/projects/sample/stacks?stack=dev&stack=test');
  await expect(page.getByText(/This link needs one valid stack filter/)).toBeVisible();
  await expect(page.getByRole('combobox', { name: 'Stack filter' })).toHaveCount(0);
  await expect(page.getByRole('article')).toHaveCount(0);
  await page.getByRole('link', { name: 'Choose a stack' }).click();
  await expect(page).toHaveURL(url + '/projects/sample/stacks');
  const filter = page.getByRole('combobox', { name: 'Stack filter' });
  const card = name => page.getByRole('heading', { name, exact: true });
  const choose = async name => {
    await filter.click();
    await page.getByRole('option', { name: name === 'All stacks' ? name : new RegExp('^' + name + '\\s+running') }).click();
  };
  await expect(card('dev')).toBeVisible();
  await expect(card('test')).toBeVisible();
  const projectHeader = page.getByRole('button', { name: 'Switch workspace: Sample' });
  await expect(projectHeader).toHaveText(/2\/2 stacks/i);
  await expect(page.getByLabel(/applications 2\/2, nodes 2\/2/)).toBeVisible();
  await choose('dev');
  await expect(card('test')).toHaveCount(0);
  await expect(projectHeader).not.toHaveText(/2\/2 stacks/i);
  await expect(page.getByLabel(/applications 1\/1, nodes 1\/1/)).toBeVisible();
  await expect(page.getByTitle('Local (connected)')).toBeVisible();
  await choose('test');
  await expect(card('dev')).toHaveCount(0);
  await expect(card('test')).toBeVisible();
  await expect(page.getByTitle('Test node (connected)')).toBeVisible();
  await page.goBack();
  await expect(filter).toHaveText('Stack: dev');
  await expect(card('test')).toHaveCount(0);
  await page.goForward();
  await page.reload();
  await expect(filter).toHaveText('Stack: test');
  await expect(card('dev')).toHaveCount(0);
  const detailLink = page.getByRole('article', { name: 'test', exact: true }).getByRole('link', { name: 'test', exact: true });
  await detailLink.focus();
  await detailLink.press('Enter');
  await expect(page).toHaveURL(url + '/projects/sample/stacks/test');
  await choose('dev');
  await expect(page).toHaveURL(url + '/projects/sample/stacks/dev');
  await expect(page.getByRole('button', { name: 'Refresh stack' })).toBeVisible();
  await choose('All stacks');
  await expect(page).toHaveURL(url + '/projects/sample/stacks');
  await expect(card('test')).toBeVisible();
  await expect(card('dev')).toBeVisible();
  await page.getByRole('button', { name: 'Switch workspace: Sample' }).click();
  await page.getByRole('menuitem', { name: /Omnitron/ }).click();
  const administration = page.getByRole('button', { name: 'Administration', exact: true });
  await expect(administration).toHaveAttribute('aria-expanded', 'false');
  await administration.press('Space');
  await expect(administration).toHaveAttribute('aria-expanded', 'true');
  await expect(page.getByRole('link', { name: 'Audit', exact: true })).toBeVisible();
  await expect(filter).toHaveCount(0);
  await page.goBack();
  await choose('dev');
  await page.getByRole('button', { name: 'Switch workspace: Sample' }).click();
  await page.getByRole('menuitem', { name: /Example/ }).click();
  await expect(page.getByRole('button', { name: 'Switch workspace: Example' })).toBeVisible();
  await page.goBack();
  await expect(page.getByRole('button', { name: 'Switch workspace: Sample' })).toBeVisible();
  await expect(filter).toHaveText('Stack: dev');
  await page.route(url + '/projects/sample?view=dashboard', async route => {
    await route.fulfill({ response: await route.fetch({ url: url + '/workspace.html' }) });
  });
  await page.goto(url + '/projects/sample?view=dashboard');
  await expect(page.getByRole('heading', { name: 'Overview' })).toBeVisible();
  await choose('All stacks');
  await expect(page.getByLabel(/applications 2\/2, nodes 2\/2/)).toBeVisible();
  await choose('test');
  await expect(page.getByLabel(/applications 1\/1, nodes 1\/1/)).toBeVisible();
  await expect(page.getByRole('heading', { name: '1/1', exact: true })).toHaveCount(2);
  await expect(page.getByText('test-api', { exact: true }).first()).toBeVisible();
  await expect(page.getByText('dev-api', { exact: true })).toHaveCount(0);
});

test('log filters use the selected stack inventory, including remote apps that have never logged', async ({ page, url }) => {
  const filters = [];
  let daemonLists = 0;
  await stubInventory(page, {
    'OmnitronProject.listProjects': [{ name: 'sample', displayName: 'Sample', path: '/sample', totalStacks: 3, runningStacks: 3 }],
    'OmnitronProject.listStacks': ['dev', 'test', 'prod'].map(name => ({
      name, type: name === 'dev' ? 'local' : 'remote', status: 'running', nodes: [{ host: name, port: 9700 }],
      apps: [{ name: name + '-api', handleKey: 'sample/' + name + '/' + name + '-api', status: 'online' },
        ...(name === 'dev' ? [] : [{ name: 'mail', handleKey: 'sample/deployed/mail', status: 'online' }])],
    })),
    'OmnitronNodes.listNodes': ['test', 'prod'].map(name => ({ id: name + '-id', name, host: name, daemonPort: 9700, isLocal: false })),
    'OmnitronDaemon.list': () => { daemonLists++; return []; },
    'OmnitronLogs.getLogStats': { byApp: [{ app: 'omnitron' }, { app: 'other/dev/foreign' }] },
    'OmnitronLogs.queryLogs': filter => { filters.push(filter); return { entries: [], total: 0, hasMore: false, byLevel: [] }; },
    'OmnitronLogs.streamLogs': filter => { filters.push(filter); return []; },
  });
  await page.addInitScript(() => {
    localStorage.setItem('omnitron_active_project', 'sample');
    localStorage.setItem('omnitron_active_stack', 'test');
  });
  await page.route(/\/logs(?:\?.*)?$/, async route => {
    if (route.request().resourceType() !== 'document') return route.continue();
    await route.fulfill({ response: await route.fetch({ url: url + '/workspace.html' }) });
  });
  await page.goto(url + '/projects/sample/logs?stack=test');
  const picker = page.getByRole('combobox', { name: 'Application' });
  await picker.click();
  await expect(page.getByRole('option', { name: 'test-api' })).toBeVisible();
  await expect(page.getByRole('option', { name: /dev-api|omnitron|foreign/ })).toHaveCount(0);
  await page.getByRole('option', { name: 'test-api' }).click();
  await expect.poll(() => filters.at(-1)?.app).toBe('sample/test/test-api');
  await page.getByRole('combobox', { name: 'Node', exact: true }).click();
  await page.getByRole('option', { name: 'test', exact: true }).click();
  await picker.click();
  await page.getByRole('option', { name: 'mail', exact: true }).click();
  await expect.poll(() => filters.at(-1)).toMatchObject({ app: 'sample/deployed/mail', nodeId: 'test-id', appPrefixes: ['sample/deployed/'] });
  await page.getByRole('combobox', { name: 'Node', exact: true }).click();
  await page.getByRole('option', { name: 'prod', exact: true }).click();
  await expect.poll(() => filters.at(-1)).toMatchObject({ nodeId: 'prod-id', appPrefixes: ['sample/test/'] });
  await picker.click();
  await expect(page.getByRole('option', { name: 'mail' })).toHaveCount(0);
  await page.keyboard.press('Escape');
  await page.getByRole('combobox', { name: 'Stack filter' }).click();
  await page.getByRole('option', { name: /^dev\s+running/ }).click();
  await expect.poll(() => filters.at(-1)?.appPrefixes).toEqual(['sample/dev/']);
  await picker.click();
  await expect(page.getByRole('option', { name: 'dev-api' })).toBeVisible();
  await expect(page.getByRole('option', { name: /test-api|omnitron|foreign/ })).toHaveCount(0);
  expect(daemonLists).toBe(0);
});

test('an administrator can prepare a catalog build on a narrow screen before explicitly applying it', async ({ page, url }) => {
  const commit = '4'.repeat(40);
  let receipt = null;
  let applyCount = 0;
  let prepared;
  await stubInventory(page, {
    'OmnitronNodes.listKernelBuilds': [{ commit, platform: 'linux', arch: 'x64', nodeVersion: '24.13.0' }],
    'OmnitronNodes.getKernelRollout': () => receipt,
    'OmnitronNodes.planKernelRollout': request => {
      prepared = request;
      receipt = { id: request.requestId, commit, state: 'planned', reason: null, updatedAt: '2026-01-01T00:00:05Z',
        targets: [{ nodeId: 'east', name: 'East region', state: 'ready', previous: '2'.repeat(64), candidate: '3'.repeat(64),
          ownerId: 'owner-east', ownerPid: 123, reason: null }] };
      return receipt;
    },
    'OmnitronNodes.startKernelRollout': ({ id }) => {
      expect(id).toBe(receipt.id);
      applyCount++;
      return receipt = { ...receipt, state: 'running' };
    },
  });
  await page.setViewportSize({ width: 320, height: 740 });
  await page.goto(url + '/workspace.html?view=rollout');
  await page.getByRole('button', { name: 'Plan update for backend only…' }).click();
  const dialog = page.getByRole('dialog', { name: 'Plan backend update' });
  const commitField = dialog.getByRole('combobox', { name: 'Target commit' });
  await commitField.press('ArrowDown');
  await page.getByRole('option', { name: /linux\/x64/ }).click();
  await expect(commitField).toHaveValue(commit);
  const stage = dialog.getByRole('checkbox', { name: 'Stage from controller catalog' });
  await expect(stage).not.toBeChecked();
  await stage.check();
  await dialog.getByRole('checkbox', { name: 'All registered remote nodes' }).check();
  expect(await dialog.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  await dialog.getByRole('button', { name: 'Prepare plan' }).click();
  const apply = page.getByRole('button', { name: 'Apply reviewed plan' });
  await expect(apply).toBeVisible();
  expect(prepared).toEqual({ commit, requestId: expect.stringMatching(/^[0-9a-f-]{36}$/), stage: true });
  expect(applyCount).toBe(0);
  await apply.click();
  await expect(page.getByRole('progressbar', { name: 'Nodes confirmed on the target build' })).toBeVisible();
  expect(applyCount).toBe(1);
});

test('managed rollout evidence fits a narrow window for a read-only operator', async ({ page, url }) => {
  const commit = '1'.repeat(40);
  await stubInventory(page, { 'OmnitronNodes.getKernelRollout': {
    id: 'run-' + commit, commit, state: 'failed', createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:07Z',
    reason: 'The previous backend resumed.', targets: [{ nodeId: 'east', name: 'East region', state: 'rolled-back',
      previous: '2'.repeat(64), candidate: '3'.repeat(64), ownerId: 'owner-' + commit, ownerPid: 123, reason: 'Readiness deadline expired.' }],
  } });
  await page.setViewportSize({ width: 320, height: 740 });
  await page.goto(url + '/workspace.html?view=rollout');
  const panel = page.getByRole('region', { name: 'Managed backend updates' });
  await expect(panel.getByText('Readiness deadline expired.')).toBeVisible();
  await expect(panel.getByText('rolled-back')).toBeVisible();
  await expect(panel.getByRole('button')).toHaveCount(0);
  expect(await panel.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320);
});

for (const direction of ['ltr', 'rtl']) {
  for (const healthStatus of ['online', 'offline']) {
    test('a delayed header tooltip placement cannot widen the ' + healthStatus + ' workspace in ' + direction, async ({ page, url }) => {
      await stubInventory(page, {}, healthStatus);
      await page.setViewportSize({ width: 768, height: 840 });
      await page.goto(url + '/workspace.html?dir=' + direction);
      await page.getByRole('button', { name: 'Switch workspace: Omnitron' }).click();
      await page.getByRole('menuitem', { name: /Example/ }).click();
      const stack = page.getByRole('combobox', { name: 'Stack filter' });
      if (healthStatus === 'offline') await expect(page.getByRole('alert').filter({ hasText: 'Daemon offline' })).toBeVisible();
      await stack.hover();
      const tooltip = page.getByRole('tooltip', { name: /Filter workspace views/ });
      await expect(tooltip).toBeVisible();
      const previous = await tooltip.boundingBox();
      const portal = await tooltip.elementHandle();
      await page.setViewportSize({ width: 320, height: 840 });
      // Popper's resize update and pointer-leave can race the browser's new layout.
      // Retain the preceding measured placement for one painted frame, rather than
      // relying on host speed to catch the absolute portal widening the document.
      const measured = await portal.evaluate(async (element, { previous, direction }) => {
        const attached = element.isConnected;
        const style = element.style.cssText;
        if (!attached) document.body.append(element);
        const x = direction === 'ltr' ? previous.x : previous.x - (768 - 320);
        await new Promise(requestAnimationFrame);
        Object.assign(element.style, { left: '0px', right: 'auto', width: previous.width + 'px', transform: `translate(${x}px, 64px)` });
        const result = { width: document.documentElement.scrollWidth, scroll: window.scrollX };
        await new Promise(requestAnimationFrame);
        element.style.cssText = style;
        if (!attached) element.remove();
        window.dispatchEvent(new Event('resize'));
        return result;
      }, { previous, direction });
      expect(measured).toEqual({ width: 320, scroll: 0 });
      await stack.hover();
      await expect(tooltip).toBeVisible();
      await expect.poll(async () => {
        const box = await tooltip.boundingBox();
        return box.x >= 0 && box.x + box.width <= 320;
      }).toBe(true);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320);
    });
  }
  test('workspace gutters and stack selector follow the reading direction in ' + direction, async ({ page, url }) => {
    await stubInventory(page);
    await page.setViewportSize({ width: 1440, height: 840 });
    await page.goto(url + '/workspace.html?dir=' + direction);
    await page.getByRole('button', { name: 'Switch workspace: Omnitron' }).click();
    await page.getByRole('menuitem', { name: /Example/ }).click();
    const workspace = page.getByRole('button', { name: 'Switch workspace: Example' });
    const stack = page.getByRole('combobox', { name: 'Stack filter' });
    const content = page.getByTestId('content');
    await expect(stack).toBeVisible();
    await expect(page.locator('html')).toHaveAttribute('dir', direction);
    const start = box => direction === 'ltr' ? box.x : box.x + box.width;
    const side = direction === 'ltr' ? 1 : -1;
    for (const collapsed of [false, true]) {
      if (collapsed) await page.getByRole('button', { name: 'Collapse sidebar' }).click();
      const nav = page.getByRole('navigation', { name: 'Main navigation' });
      await expect.poll(async () => (await nav.boundingBox()).width).toBe(collapsed ? 73 : 280);
      const rail = await nav.boundingBox();
      const railEnd = start(rail) + side * rail.width;
      await expect.poll(async () => Math.round(side * (start(await workspace.boundingBox()) - railEnd))).toBe(24);
      expect(Math.abs(start(await content.boundingBox()) - start(await workspace.boundingBox()))).toBeLessThanOrEqual(1);
      expect(start(rail)).toBe(direction === 'ltr' ? 0 : 1440);
      const legend = stack.locator('..').locator('legend');
      expect(await legend.evaluate(el => el.getBoundingClientRect().width)).toBeLessThanOrEqual(1);
    }
    for (const [width, expected] of [[768, 16], [320, 8]]) {
      await page.setViewportSize({ width, height: 840 });
      const menu = page.getByRole('button', { name: 'Open menu' });
      await expect(menu).toBeVisible();
      const edge = direction === 'ltr' ? 0 : width;
      await expect.poll(async () => Math.round(side * (start(await menu.boundingBox()) - edge))).toBe(expected);
      expect(Math.round(side * (start(await content.boundingBox()) - edge))).toBe(expected);
      const workspaceName = workspace.locator('span').first();
      await expect(workspaceName).toBeVisible();
      expect((await workspaceName.boundingBox()).width).toBeGreaterThan(28);
      const last = await page.getByRole('button', { name: 'Account menu' }).boundingBox();
      expect(Math.round(direction === 'ltr' ? width - last.x - last.width : last.x)).toBe(expected);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
    }
  });
}

test('resizing an open mobile menu releases desktop focus and scroll without reopening on return', async ({ page, url }) => {
  await stubInventory(page, { 'OmnitronLogs.queryLogs': [], 'OmnitronTraces.queryTraces': [] });
  const mobile = { width: 360, height: 840 };
  await page.setViewportSize(mobile);
  await page.goto(url + '/workspace.html');
  const menu = page.getByRole('button', { name: 'Open menu' });
  const drawer = page.getByRole('dialog', { name: 'Main navigation' });
  const workspace = page.getByRole('button', { name: 'Switch workspace: Omnitron' });
  await expect(menu).toBeVisible();
  const initialOverflow = await page.evaluate(() => document.body.style.overflow);
  await menu.click();
  await expect(drawer).toBeVisible();
  await expect(workspace).toHaveCount(0);
  const group = drawer.getByRole('button', { name: 'Observability', exact: true });
  await expect(group).toHaveAttribute('aria-expanded', 'false');
  await group.press('Enter');
  await expect(group).toHaveAttribute('aria-expanded', 'true');
  await page.keyboard.press('Tab');
  await expect(drawer.getByRole('link', { name: 'Logs', exact: true })).toBeFocused();

  await page.setViewportSize({ width: 1440, height: 840 });
  await expect(page.getByRole('main')).toBeVisible();
  await expect.poll(() => page.evaluate(() => document.body.style.overflow)).toBe(initialOverflow);
  await workspace.focus();
  await expect(workspace).toBeFocused();

  await page.setViewportSize(mobile);
  await expect(menu).toHaveAttribute('aria-expanded', 'false');
  await expect(drawer).toHaveCount(0);
  await menu.press('Enter');
  await expect(drawer).toBeVisible();
  await expect(group).toHaveAttribute('aria-expanded', 'true');
  await page.keyboard.press('Escape');
  await expect(menu).toBeFocused();
});

test('Overview separates observed health from process state and scopes expensive reads', async ({ page, url }) => {
  let processLists = 0;
  const app = (name, health) => ({ name, health, handleKey: 'sample/dev/' + name, status: 'online',
    instances: 1, uptime: 3000, cpu: 1, memory: 1024, restarts: 0 });
  await stubInventory(page, {
    'OmnitronProject.listProjects': [{ name: 'sample', displayName: 'Sample', path: '/sample', totalStacks: 1, runningStacks: 1 }],
    'OmnitronProject.listStacks': [{ name: 'dev', status: 'running', type: 'local', nodes: [],
      apps: [app('search', 'healthy'), app('storage', 'unhealthy'), app('portal', undefined)] }],
    'OmnitronDaemon.list': () => { processLists++; return []; },
  });
  await page.addInitScript(() => localStorage.setItem('omnitron_active_project', 'sample'));
  await page.goto(url + '/workspace.html?view=dashboard&path=/projects/sample');
  const findings = page.getByRole('region', { name: 'Stack issues (1)' });
  await expect(findings.getByRole('link', { name: 'Inspect stack dev' })).toHaveAttribute('href', '/projects/sample/stacks/dev');
  await expect(findings).toContainText('storage · Unhealthy');
  await expect(findings).not.toContainText('portal');
  const table = page.getByRole('table', { name: 'Applications' });
  const rows = table.getByRole('row');
  await expect(rows.nth(1).getByRole('rowheader')).toHaveText(/^storage/);
  await expect(rows.nth(1)).toContainText('online');
  await expect(rows.nth(1)).toContainText('Unhealthy');
  await expect(table.getByRole('row', { name: /portal/ })).toContainText('Health unknown');
  await expect(table.getByRole('link')).toHaveCount(0);
  const attention = page.getByRole('button', { name: 'Needs attention (1)' });
  await attention.click();
  await expect(rows).toHaveCount(2);
  await expect(attention).toHaveAttribute('aria-pressed', 'true');
  await attention.click();
  await expect(rows).toHaveCount(4);
  const filter = page.getByRole('textbox', { name: 'Filter applications' });
  await filter.fill('PORTAL');
  await expect(rows).toHaveCount(2);
  await expect(rows.nth(1)).toContainText('portal');
  await filter.fill('missing');
  await expect(page.getByText('No applications match this filter.')).toBeVisible();
  await filter.press('Escape');
  await expect(filter).toBeFocused();
  await expect(rows).toHaveCount(4);
  const disclosure = page.getByRole('button', { name: 'Show resource distribution' });
  const title = page.getByText('Resource distribution', { exact: true });
  const header = page.getByTestId('prism-dashboard-block-header').filter({ has: title });
  await expect(page.getByRole('combobox', { name: 'Resource' })).toHaveCount(0);
  for (const width of [1440, 360]) {
    await page.setViewportSize({ width, height: 740 });
    const [row, text, icon] = await Promise.all([header, title, disclosure.locator('svg')].map(el => el.boundingBox()));
    const center = box => box.y + box.height / 2;
    expect(Math.abs(center(text) - center(row))).toBeLessThanOrEqual(1);
    expect(Math.abs(center(icon) - center(row))).toBeLessThanOrEqual(1);
    expect((await disclosure.boundingBox()).height).toBeGreaterThanOrEqual(44);
    const selected = page.getByRole('combobox', { name: 'Stack filter' });
    await expect(selected).toHaveText('All stacks');
    expect(await selected.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
    await page.screenshot({ path: test.info().outputPath('overview-' + width + '.png') });
    await title.click();
    await expect(page.getByRole('combobox', { name: 'Resource' })).toBeVisible();
    await page.getByRole('button', { name: 'Hide resource distribution' }).locator('svg').click();
    await expect(disclosure).toHaveAttribute('aria-expanded', 'false');
  }
  await disclosure.focus();
  await disclosure.press('Enter');
  await expect(page.getByRole('combobox', { name: 'Resource' })).toBeVisible();
  await page.keyboard.press('Space');
  await expect(disclosure).toBeFocused();
  await expect(table.getByRole('rowheader', { name: /storage/ })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
  await page.setViewportSize({ width: 320, height: 740 });
  await filter.fill('dev');
  await expect(rows).toHaveCount(4);
  await page.getByRole('button', { name: 'Clear application filter' }).click();
  await expect(filter).toHaveValue('');
  await expect(filter).toBeFocused();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
  expect(processLists).toBe(0);
});

test('Overview sorts observed values on a phone without granting the reader application access', async ({ page, url }) => {
  await page.setViewportSize({ width: 320, height: 740 });
  const app = (name, cpu, memory, restarts) => ({
    name, cpu, memory, restarts, handleKey: 'example/dev/' + name, status: 'online', instances: 1, uptime: 3000,
  });
  const stacks = [{
    name: 'dev', type: 'local', status: 'running', nodes: [],
    apps: [
      { ...app('archive', 100, 50000, 12), status: 'stopped', instances: 0 },
      app('cache', 0, 0, 0),
      app('api', undefined, undefined, 2),
      app('worker', 30, 1024, 1),
      { ...app('storage', 8, 4096, 4), health: 'unhealthy' },
    ],
    health: { status: 'unhealthy', apps: [{ name: 'storage', node: 'local', status: 'unhealthy',
      checks: [{ name: 'db', status: 'fail', message: 'Database read timed out' }] }] },
  }];
  const unexpected = [];
  await stubInventory(page, {
    'OmnitronProject.listStacks': () => stacks,
    'OmnitronDaemon.getApp': () => unexpected.push('detail'),
    'OmnitronMetrics.getSnapshot': () => unexpected.push('metrics'),
    'OmnitronDaemon.list': () => unexpected.push('processes'),
  }, 'online', { grants: ['OmnitronDaemon.status', 'OmnitronProject.listProjects', 'OmnitronProject.listStacks'] });
  await page.goto(url + '/projects/example?stack=dev');
  const table = page.getByRole('table', { name: 'Applications' });
  const names = table.getByRole('rowheader');
  const sort = page.getByRole('combobox', { name: 'Sort applications' });
  await expect(sort).toHaveValue('attention');
  await expect(names.first()).toHaveText(/^storage/);
  await sort.focus();
  await expect(sort).toBeFocused();
  await sort.selectOption({ label: 'Highest CPU' });
  await expect(names).toHaveText([/^worker/, /^storage/, /^cache/, /^api/, /^archive/]);
  await sort.selectOption({ label: 'Most memory' });
  await expect(names).toHaveText([/^storage/, /^worker/, /^cache/, /^api/, /^archive/]);
  await sort.selectOption({ label: 'Most restarts' });
  await expect(names).toHaveText([/^archive/, /^storage/, /^api/, /^worker/, /^cache/]);
  await sort.selectOption('name');
  await expect(names).toHaveText([/^api/, /^archive/, /^cache/, /^storage/, /^worker/]);
  await expect(table.getByRole('link')).toHaveCount(0);
  await expect(page.getByRole('link', { name: 'Metrics', exact: true })).toHaveCount(0);
  const findings = page.getByRole('region', { name: 'Stack issues (1)' });
  await expect(findings).toContainText('Database read timed out');
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
  const inspect = findings.getByRole('link', { name: 'Inspect stack dev' });
  await inspect.focus();
  await expect(inspect).toBeFocused();
  await inspect.press('Enter');
  await expect(page).toHaveURL(url + '/projects/example/stacks/dev');
  expect(unexpected).toEqual([]);
});

test('an unavailable initial daemon inventory never becomes an empty selection', async ({ page, url }) => {
  await stubInventory(page, { 'OmnitronDaemon.list': new Error('Owner connection unavailable') });
  await page.goto(url + '/workspace.html?view=dashboard');
  await expect(page.getByText(/Application inventory is unavailable.*Owner connection unavailable/)).toBeVisible();
  await expect(page.getByText('No applications in this selection.')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Retry' })).toBeVisible();
});

for (const direction of ['ltr', 'rtl']) {
  test('the stack name leaves a clear chevron lane in ' + direction, async ({ page, url }) => {
    const name = 'development-integration-environment';
    await stubInventory(page, {
      'OmnitronProject.listStacks': [{ name, type: 'local', status: 'running', apps: [], nodes: [] }],
    });
    await page.addInitScript(value => {
      localStorage.setItem('omnitron_active_project', 'example');
      localStorage.setItem('omnitron_active_stack', value);
    }, name);
    await page.goto(url + '/workspace.html?dir=' + direction + '&path=' + encodeURIComponent('/projects/example?stack=' + name));
    const field = page.getByRole('combobox', { name: 'Stack filter' });
    await expect(field).toContainText(name);
    await page.evaluate(() => document.fonts.ready);
    for (const width of [320, 360, 768, 1440]) {
      await page.setViewportSize({ width, height: 760 });
      const geometry = await field.evaluate(el => {
        const icon = el.parentElement.querySelector('.MuiSelect-icon').getBoundingClientRect();
        const rect = el.getBoundingClientRect();
        const style = getComputedStyle(el);
        const rtl = style.direction === 'rtl';
        const inset = rtl ? icon.left - rect.left : rect.right - icon.right;
        return {
          inset, space: parseFloat(style.paddingInlineEnd) - inset - icon.width,
          clip: { x: Math.floor(icon.left - 2), y: Math.floor(icon.top),
            width: Math.ceil(icon.width + 4), height: Math.ceil(icon.height) },
        };
      });
      expect(geometry.inset).toBeGreaterThanOrEqual(0);
      expect(geometry.space).toBeGreaterThanOrEqual(2);
      // Compare the pixels surrounding the painted chevron with and without text.
      // An ellipsized text node's DOM Range can extend beyond what the browser paints.
      const visible = await page.screenshot({ clip: geometry.clip, animations: 'disabled' });
      const hideValue = await page.addStyleTag({ content: '.MuiSelect-select { color: transparent !important; }' });
      const withoutText = await page.screenshot({ clip: geometry.clip, animations: 'disabled' });
      await hideValue.evaluate(el => el.remove());
      expect(Buffer.compare(visible, withoutText), 'text painted inside the chevron lane at ' + width).toBe(0);
    }
    await field.focus();
    await field.press('ArrowDown');
    await expect(page.getByRole('option', { name: new RegExp(name) })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(field).toBeFocused();
  });
}
