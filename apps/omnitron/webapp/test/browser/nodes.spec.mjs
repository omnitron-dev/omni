import { expect, stubInventory, test } from './fixtures.mjs';

const registry = [
  { id: 'local', name: 'Controller', host: 'localhost', daemonPort: 9700, sshPort: 22, isLocal: true, tags: [] },
  { id: 'worker-west', name: 'West worker', host: 'worker.example', daemonPort: 9700, sshPort: 22, isLocal: false, tags: [] },
];
const path = '/nodes?node=worker-west';
const handle = 'sample/deployed/reader';
const backendCommit = 'a'.repeat(40);
const ownerCommit = 'b'.repeat(40);

async function setup(context, grants, readings = {}) {
  const reads = [];
  context.on('request', request => {
    if (request.url().endsWith('/netron/invoke')) {
      const { service, method, input } = request.postDataJSON();
      if (service === 'OmnitronNodes') reads.push([method, input[0]?.nodeId ?? input[0]?.id]);
    }
  });
  await stubInventory(context, {
    'OmnitronNodes.listNodes': registry,
    'OmnitronNodes.getNode': ({ id }) => registry.find(item => item.id === id) ?? null,
    'OmnitronNodes.getNodeDaemonStatus': ({ nodeId }) => {
      if (!registry.some(item => item.id === nodeId)) return { nodeId, reachable: false, error: 'No such node', answer: null };
      return {
        nodeId, reachable: true, error: null, answer: { totalCpu: 1, totalMemory: 1024,
          version: '1.2.0', pid: 101, build: { commit: backendCommit, dirty: false },
          execution: { owner: { pid: 102 }, ownerVersion: '1.1.0', ownerBuild: { commit: ownerCommit, dirty: false },
            supervision: { guardianPid: 103 } }, apps: [
          { name: nodeId === 'local' ? 'controller-only' : handle, status: 'online', memory: 1024, pid: 42, port: 4000, restarts: 0, uptime: 1200 },
        ] },
      };
    },
    'OmnitronNodes.getNodeDaemonHealth': ({ nodeId }) => ({
      nodeId, reachable: true, error: null, answer: { timestamp: Date.now(), overall: 'healthy', apps: { [handle]: { status: 'healthy', checks: [] } } },
    }),
    'OmnitronLogs.queryLogs': { entries: [], total: 0, byLevel: [] },
    ...readings,
  }, 'online', { grants });
  return reads;
}

test('node applications open by registry ID and retain the selected runtime through reload, Logs and Back', async ({ page, context, url }) => {
  const reads = await setup(context, ['OmnitronNodes.listNodes', 'OmnitronNodes.getNode', 'OmnitronNodes.getNodeDaemonStatus',
    'OmnitronNodes.getNodeDaemonHealth', 'OmnitronLogs.queryLogs']);
  await page.setViewportSize({ width: 360, height: 800 });
  await page.goto(url + '/nodes');
  const applications = page.getByRole('link', { name: 'Applications on West worker' });
  await expect(applications).toHaveAttribute('href', path);
  expect(reads.some(([method]) => method === 'getNodeDaemonStatus')).toBe(false);
  const opened = context.waitForEvent('page');
  await applications.click({ modifiers: ['ControlOrMeta'] });
  const freshTab = await opened;
  await expect(freshTab).toHaveURL(url + path);
  await expect(freshTab.getByText(handle, { exact: true })).toBeVisible();
  await freshTab.close();
  await applications.focus();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(url + path);
  const logs = page.getByRole('link', { name: 'View logs for ' + handle });
  await expect(logs).toHaveAttribute('href', '/logs?app=sample%2Fdeployed%2Freader&node=worker-west');
  await page.reload();
  await expect(page.getByRole('heading', { level: 1, name: 'Applications on West worker' })).toBeVisible();
  const roles = page.getByRole('table', { name: 'Omnitron roles' });
  await expect(roles.getByRole('row', { name: /backend/ })).toContainText(backendCommit);
  await expect(roles.getByRole('row', { name: /owner/ })).toContainText(ownerCommit);
  await expect(roles.getByRole('row', { name: /guardian/ }).getByText('Not reported')).toHaveCount(2);
  await expect(page.getByText('Health: healthy')).toBeVisible();
  await logs.click();
  await expect(page).toHaveURL(url + '/logs?app=sample%2Fdeployed%2Freader&node=worker-west');
  await page.goBack();
  await expect(page).toHaveURL(url + path);
  await expect(logs).toBeVisible();
  await page.goBack();
  await expect(page).toHaveURL(url + '/nodes');
  await expect(applications).toBeVisible();
  const statusReads = reads.filter(([method]) => method === 'getNodeDaemonStatus');
  expect(statusReads.length).toBeGreaterThan(0);
  expect(statusReads.every(([, id]) => id === 'worker-west')).toBe(true);
});

test('phone node applications filter by check and PID, then expand failing checks without losing focus', async ({ page, context, url }) => {
  const other = 'sample/deployed/logger';
  const app = { generation: 'second', status: 'online', memory: 1024, cpu: 0, restarts: 0, uptime: 1200, instances: 1 };
  const detail = 'Error from ' + 'queue-producer-'.repeat(9);
  const reads = await setup(context, ['OmnitronNodes.getNodeDaemonStatus', 'OmnitronNodes.getNodeDaemonHealth', 'OmnitronLogs.queryLogs'], {
    'OmnitronNodes.getNodeDaemonStatus': ({ nodeId }) => ({
      nodeId, reachable: true, answer: { version: '1.2', pid: 98, uptime: 10000, totalCpu: 0, totalMemory: 2048,
        build: { commit: backendCommit, dirty: false }, apps: [
          { ...app, name: other, pid: 345, port: 4001 }, { ...app, name: handle, pid: 342, port: 4000 },
        ] },
    }),
    'OmnitronNodes.getNodeDaemonHealth': ({ nodeId }) => ({
      nodeId, reachable: true, answer: { timestamp: Date.now(), overall: 'unhealthy', apps: {
        [other]: { generation: 'second', status: 'healthy', checks: [] },
        [handle]: { generation: 'second', status: 'unhealthy', checks: [
          { name: handle + '/cache', status: 'pass' },
          { name: handle + '/queue', status: 'warn' },
          { name: handle + '/database', status: 'fail', message: detail },
        ] },
      } },
    }),
  });
  await page.setViewportSize({ width: 320, height: 720 });
  await page.goto(url + path);
  const checks = page.getByRole('button', { name: 'Checks for ' + handle });
  await expect(checks).toHaveAttribute('aria-expanded', 'false');
  await expect(page.getByText(detail)).toHaveCount(0);
  await page.keyboard.press('/');
  const search = page.getByRole('textbox', { name: 'Search node applications' });
  await expect(search).toBeFocused();
  await search.fill('database 342');
  await expect(page.getByText(other)).toHaveCount(0);
  const attention = page.getByRole('button', { name: 'Needs attention (1)' });
  await attention.press('Enter');
  await search.press('Escape');
  await expect(search).toHaveValue('');
  await expect(search).toBeFocused();
  await expect(attention).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByText(other)).toHaveCount(0);
  await checks.press('Enter');
  await expect(checks).toBeFocused();
  await expect(checks).toHaveAttribute('aria-expanded', 'true');
  const region = page.getByRole('region', { name: 'Readiness of ' + handle });
  await expect(region).toContainText(/fail.*database.*warn.*queue.*pass.*cache/);
  await expect(region.getByText(detail)).toBeVisible();
  await expect(page.getByRole('link', { name: 'View logs for ' + handle })).toHaveAttribute('href', '/logs?app=sample%2Fdeployed%2Freader&node=worker-west');
  for (const area of [page.getByRole('main'), page.getByRole('region', { name: 'Applications on this node' }),
    page.getByRole('region', { name: 'Omnitron roles' })]) {
    expect(await area.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  }
  await page.keyboard.press('Space');
  await expect(checks).toBeFocused();
  await expect(region).toHaveCount(0);
  await page.getByRole('button', { name: 'Clear filters' }).click();
  await expect(search).toBeFocused();
  await expect(page.getByText(other)).toBeVisible();
  expect(reads.every(([, id]) => id === 'worker-west')).toBe(true);
});

test('a new PID on a legacy node retires pending health, even when the old response arrives last', async ({ page, context, url }) => {
  let pid = 20;
  let release;
  const delayed = new Promise(resolve => { release = resolve; });
  const reads = await setup(context, ['OmnitronNodes.getNodeDaemonStatus', 'OmnitronNodes.getNodeDaemonHealth'], {
    'OmnitronNodes.getNodeDaemonStatus': ({ nodeId }) => ({
      nodeId, reachable: true, answer: { version: '1.1', pid: 101, totalCpu: 0, totalMemory: 1024,
        apps: [{ name: handle, status: 'online', memory: 1024, pid, cpu: 0, restarts: 0, uptime: 1000 }] },
    }),
    'OmnitronNodes.getNodeDaemonHealth': async ({ nodeId }) => {
      const old = pid === 20;
      if (old) await delayed;
      const status = old ? 'healthy' : 'unhealthy';
      return { nodeId, reachable: true, answer: { timestamp: Date.now(), overall: status, apps: { [handle]: { status, checks: [] } } } };
    },
  });
  await page.goto(url + path);
  await expect(page.getByText('Health: checking')).toBeVisible();
  await expect.poll(() => reads.some(([method]) => method === 'getNodeDaemonHealth')).toBe(true);
  pid = 21;
  await page.getByRole('button', { name: 'Refresh node applications' }).click();
  await expect(page.getByText('PID 21')).toBeVisible();
  await expect(page.getByText('Health: unhealthy')).toBeVisible();
  const response = page.waitForResponse(async reply => reply.url().endsWith('/netron/invoke') &&
    (await reply.json()).data?.answer?.overall === 'healthy');
  release();
  await response;
  await expect(page.getByText('Health: unhealthy')).toBeVisible();
  await expect(page.getByText('Health: healthy')).toHaveCount(0);
  await expect(page.getByRole('link', { name: /View logs/ })).toHaveCount(0);
});

test('a status-only node link reads just that runtime and exposes an unknown registry ID', async ({ page, context, url }) => {
  const reads = await setup(context, ['OmnitronNodes.getNodeDaemonStatus']);
  await page.goto(url + path);
  await expect(page.getByText(handle, { exact: true })).toBeVisible();
  await expect(page.getByRole('link', { name: /View logs/ })).toHaveCount(0);
  await page.goto(url + '/nodes?node=missing');
  await expect(page.getByText(/No such node/)).toBeVisible();
  await expect(page.getByText(handle, { exact: true })).toHaveCount(0);
  await expect(page.getByText('controller-only')).toHaveCount(0);
  for (const invalid of ['/nodes?node=', '/nodes?node=local&node=worker-west']) {
    await page.goto(url + invalid);
    await expect(page.getByText('Choose one node to view its applications.')).toBeVisible();
  }
  expect([...new Set(reads.map(([method]) => method))]).toEqual(['getNodeDaemonStatus']);
  expect([...new Set(reads.map(([, id]) => id))]).toEqual(['worker-west', 'missing']);
});

test('directory-only access does not expose node application reads', async ({ page, context, url }) => {
  const reads = await setup(context, ['OmnitronNodes.listNodes']);
  await page.goto(url + '/nodes');
  await expect(page.getByText('West worker', { exact: true })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Applications on West worker' })).toHaveCount(0);
  await page.goto(url + path);
  await expect(page.getByText(/does not have access to this area/)).toBeVisible();
  expect([...new Set(reads.map(([method]) => method))]).toEqual(['listNodes']);
});

test('a controller reply for another node cannot supply the application inventory', async ({ page, context, url }) => {
  await setup(context, ['OmnitronNodes.getNodeDaemonStatus'], {
    'OmnitronNodes.getNodeDaemonStatus': { nodeId: 'local', reachable: true, error: null, answer: { apps: [] } },
  });
  await page.goto(url + path);
  await expect(page.getByText(/returned a reading for a different node/)).toBeVisible();
  await expect(page.getByText(/running no applications/)).toHaveCount(0);
});

test('phone fleet triage preserves the filter and keyboard focus without extra node permissions', async ({ page, context, url }) => {
  const host = 'worker-' + 'west'.repeat(14) + '.example';
  const checkedAt = new Date().toISOString();
  const reads = await setup(context, ['OmnitronNodes.listNodes'], {
    'OmnitronNodes.listNodes': [
      { ...registry[0], status: { nodeId: 'local', omnitronConnected: true, checkedAt } },
      { ...registry[1], host, tags: ['Payments'], status: { nodeId: 'worker-west', pingReachable: true,
        sshConnected: null, omnitronConnected: null, omnitronError: 'Probe timed out', checkedAt } },
    ],
  });
  await page.setViewportSize({ width: 320, height: 700 });
  await page.goto(url + '/nodes');
  const search = page.getByRole('textbox', { name: 'Search nodes' });
  const attention = page.getByRole('button', { name: 'Needs attention (1)' });
  await expect(attention).toBeVisible();
  await attention.press('Enter');
  await expect(page.getByText('1 of 2 nodes')).toBeVisible();
  await page.keyboard.press('/');
  await expect(search).toBeFocused();
  await search.fill('controller');
  await expect(page.getByText('No matching nodes need attention')).toBeVisible();
  await search.press('Escape');
  await expect(attention).toHaveAttribute('aria-pressed', 'true');
  await search.fill('PAYMENTS worker-west');
  const card = page.getByRole('article', { name: 'West worker' });
  await expect(card.getByText('No daemon reading')).toBeVisible();
  const diagnostics = card.getByRole('button', { name: 'Diagnostics for West worker' });
  await diagnostics.press('Enter');
  const dialog = page.getByRole('dialog', { name: /Diagnostics — West worker/ });
  await expect(dialog.getByText('Probe timed out')).toBeVisible();
  await expect(dialog.getByText('History')).toHaveCount(0);
  expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await page.keyboard.press('Escape');
  await expect(diagnostics).toBeFocused();
  expect(await card.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await search.fill('nonexistent');
  await expect(page.getByText('No matching nodes', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Clear filters' }).press('Enter');
  await expect(search).toBeFocused();
  await expect(page.getByText('2 of 2 nodes')).toBeVisible();
  expect([...new Set(reads.map(([method]) => method))]).toEqual(['listNodes']);
});

test('fleet directory retry preserves known nodes through a transient read failure', async ({ page, context, url }) => {
  let fail = true;
  await setup(context, ['OmnitronNodes.listNodes'], {
    'OmnitronNodes.listNodes': () => fail ? new Error('Directory unavailable') : registry,
  });
  await page.goto(url + '/nodes');
  await expect(page.getByText('No nodes to show')).toBeVisible();
  await expect(page.getByText('No nodes registered')).toHaveCount(0);
  const retry = page.getByRole('button', { name: 'Retry' });
  fail = false;
  await retry.click();
  const card = page.getByRole('article', { name: 'West worker' });
  await expect(card).toBeVisible();
  await expect(retry).toHaveCount(0);
  fail = true;
  await page.getByRole('button', { name: 'Refresh', exact: true }).click();
  await expect(page.getByText(/last state the daemon reported/)).toBeVisible();
  await expect(card).toBeVisible();
  fail = false;
  await retry.click();
  await expect(retry).toHaveCount(0);
  await expect(card).toBeVisible();
});

test('fleet operator can recheck a node and return to search when the healthy card leaves the filter', async ({ page, context, url }) => {
  let online = false;
  const status = nodeId => ({ nodeId, checkedAt: new Date().toISOString(), pingReachable: true, sshConnected: true,
    omnitronConnected: online, omnitronError: online ? undefined : 'omnitron status reported no running daemon',
    omnitronVersion: online ? '0.4.40' : undefined });
  const reads = await setup(context, ['OmnitronNodes.listNodes', 'OmnitronNodes.triggerNodeCheck',
    'OmnitronNodes.checkNodeStatus', 'OmnitronNodes.removeNode', 'OmnitronNodes.updateNode', 'OmnitronNodes.listSshKeys'], {
    'OmnitronNodes.listNodes': () => [{ ...registry[1], status: status(registry[1].id) }],
    'OmnitronNodes.triggerNodeCheck': ({ nodeId }) => {
      online = nodeId === registry[1].id;
      return [{ nodeId, status: 'online' }];
    },
  });
  await page.goto(url + '/nodes');
  await page.getByRole('button', { name: 'Needs attention (1)' }).press('Enter');
  const card = page.getByRole('article', { name: 'West worker' });
  await expect(card.getByText('Not running')).toBeVisible();
  await card.getByRole('button', { name: 'More actions for West worker' }).press('Enter');
  await expect(page.getByRole('menuitem', { name: 'Remove node' })).toBeVisible();
  await page.keyboard.press('Escape');
  await card.getByRole('button', { name: 'Diagnostics for West worker' }).press('Enter');
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: 'Check now' }).press('Enter');
  await expect(dialog.getByText('v0.4.40')).toBeVisible();
  await expect(dialog.getByText(/reported no running daemon/)).toHaveCount(0);
  await dialog.getByRole('button', { name: 'Close' }).press('Enter');
  await expect(page.getByText('No matching nodes need attention')).toBeVisible();
  await expect(page.getByRole('textbox', { name: 'Search nodes' })).toBeFocused();
  await page.getByRole('button', { name: 'Needs attention (0)' }).press('Enter');
  await expect(card.getByText('Running', { exact: true })).toBeVisible();
  expect(reads.filter(([method]) => method !== 'listNodes')).toEqual([['triggerNodeCheck', 'worker-west']]);
});
