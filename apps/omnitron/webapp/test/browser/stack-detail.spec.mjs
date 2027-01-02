import { test, expect, stubInventory } from './fixtures.mjs';

test('stack filter and recovery labels stay clear of adjacent controls at double text size', async ({ page, url }) => {
  const stack = { name: 'prod', type: 'remote', status: 'running', apps: [], nodes: [], config: { type: 'remote' } };
  await stubInventory(page, {
    'OmnitronProject.listStacks': [stack], 'OmnitronProject.getDeployProgress': [], 'OmnitronRelease.list': { releases: [] },
    'OmnitronProject.checkRelease': { ok: false, state: 'replacement-unavailable', because: 'Choose a compatible return release',
      migrationHistory: { kind: 'added-migrations', total: 1, entries: ['003.sql'] } },
    'OmnitronProject.startStack': () => { throw new Error('Unexpected start'); },
  }, 'online', { role: 'admin' });
  await page.goto(url + '/projects/example/stacks/prod');
  await page.addStyleTag({ content: '* { transition: none !important; }' });
  const sizes = async check => {
    for (const width of [320, 411, 1280]) {
      await page.setViewportSize({ width, height: 840 });
      for (const px of [16, 32]) {
        await page.evaluate(size => document.documentElement.style.setProperty('font-size', size + 'px', 'important'), px);
        await check(width, px);
      }
    }
    await page.evaluate(() => document.documentElement.style.removeProperty('font-size'));
  };
  const filter = page.getByRole('combobox', { name: 'Stack filter' });
  const project = page.getByRole('button', { name: 'Switch workspace: Example' });
  await expect(filter).toContainText('prod');
  await sizes(async (width, px) => {
    const size = await filter.evaluate(el => {
      const box = el.parentElement.getBoundingClientRect();
      const field = el.getBoundingClientRect();
      return { height: box.height, top: field.top, inset: Math.min(field.top - box.top, box.bottom - field.bottom) };
    });
    expect(size.inset).toBeGreaterThanOrEqual(-0.5);
    if (px === 16) expect(size.height).toBe(30);
    if (width <= 411) expect(size.top).toBeGreaterThanOrEqual(await project.evaluate(el => el.getBoundingClientRect().bottom));
    await expect(filter).toBeInViewport();
  });

  await page.getByRole('tab', { name: 'Configuration & actions', exact: true }).click();
  await page.getByRole('button', { name: 'Deploy release…' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('combobox', { name: 'Release ID' }).fill('next');
  const inputs = dialog.getByRole('textbox', { name: /^Recovery / });
  await expect(inputs).toHaveCount(3);
  for (const input of await inputs.all()) await input.fill('sample');
  await sizes(async (_, px) => {
    const gaps = await inputs.evaluateAll(fields => fields.slice(1).map((field, index) => {
      const bottom = fields[index].getBoundingClientRect().bottom;
      return { label: field.labels[0].getBoundingClientRect().top - bottom, input: field.getBoundingClientRect().top - bottom };
    }));
    for (const gap of gaps) {
      expect(gap.label).toBeGreaterThan(0);
      if (px === 16) expect(gap.input).toBeCloseTo(12);
    }
  });
});

test('deploys a prepared release to the selected receiver from the stack workspace', async ({ page, url }) => {
  const digest = 'f'.repeat(64), actions = [];
  const app = { name: 'main', handleKey: 'sample/deployed/main', status: 'online', pid: 213, uptime: 9000, instances: 1, restarts: 0 };
  const stack = { name: 'prod', type: 'remote', status: 'running', apps: [app], nodes: [], config: { type: 'remote' },
    selectedRelease: { id: 'release-one', manifestSha256: 'a'.repeat(64) } };
  await stubInventory(page, {
    'OmnitronProject.listProjects': [{ name: 'sample', displayName: 'Sample', path: '/sample', totalStacks: 1, runningStacks: 1 }],
    'OmnitronProject.listStacks': [stack], 'OmnitronProject.getDeployProgress': [], 'OmnitronRelease.list': { releases: [] },
    'OmnitronProject.checkRelease': input => input.release === 'release-two' ? { ok: true, ...(actions.length && { deploymentPhase: 'starting' }), deployment: {
      nodeId: 'receiver-a', release: input.release, digest, rollback: { release: 'release-one' },
      stop: { applications: ['main'], containers: ['database'] },
    } } : { ok: false, state: 'replacement-unavailable', because: 'Source has not been prepared' },
    'OmnitronProject.startStack': input => { actions.push(['start', input]); return stack; },
    'OmnitronProject.deployReviewedRelease': input => {
      actions.push(['deploy', input]);
      return actions.length === 1 ? new Error('Connection lost before confirmation') : stack;
    },
  }, 'online', { role: 'admin' });
  await page.goto(url + '/projects/sample/stacks/prod');
  await page.getByRole('tab', { name: 'Configuration & actions', exact: true }).click();
  await page.getByRole('button', { name: 'Deploy release…' }).click();
  const dialog = page.getByRole('dialog'), field = dialog.getByRole('combobox', { name: 'Release ID' });
  await field.fill('release-two');
  await expect(dialog.getByText('receiver-a', { exact: true })).toBeVisible();
  await expect(dialog.getByText('Verified return release · release-one')).toBeVisible();
  await dialog.getByText('Full stop · 1 application · 1 container').click();
  await expect(dialog.getByText('Applications to stop · main')).toBeVisible();
  await expect(dialog.getByText('Containers to remove · database')).toBeVisible();
  await field.fill('other');
  await expect(dialog.getByText('Source has not been prepared')).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Deploy', exact: true })).toBeDisabled();
  expect(actions).toEqual([]);
  await field.fill('release-two');
  await dialog.getByRole('button', { name: 'Stop and deploy' }).click();
  await expect(dialog.getByText(/No start acknowledgement|Connection lost before confirmation/i)).toBeVisible();
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await page.getByRole('button', { name: 'Deploy release…' }).click();
  await field.fill('release-two');
  await dialog.getByRole('button', { name: 'Continue deployment' }).click();
  await expect(dialog).toHaveCount(0);
  const expected = ['deploy', { project: 'sample', stack: 'prod', release: 'release-two', review: digest }];
  expect(actions).toEqual([expected, expected]);
});

for (const width of [1440, 360]) {
  test(`stack health, retained history and read permissions at ${width}px`, async ({ page, url }, testInfo) => {
    const at = '2026-11-17T08:00:00Z';
    const apps = [
      { name: 'worker', handleKey: 'source/dev/worker', status: 'online', health: 'degraded', pid: 412, uptime: 120_000, instances: 2, restarts: 1 },
      { name: 'portal', handleKey: 'source/dev/portal', status: 'online', health: 'healthy', pid: 423, uptime: 600_000, instances: 1, restarts: 0 },
    ];
    let historyReads = 0, inspections = 0;
    const inspection = Promise.withResolvers();
    await page.clock.install();
    await stubInventory(page, {
      'OmnitronProject.listProjects': [{ name: 'sample', displayName: 'Sample', path: '/example', totalStacks: 1, runningStacks: 1 }],
      'OmnitronProject.listStacks': [{
        name: 'dev', type: 'local', status: 'running', config: { type: 'local' }, nodes: [], apps, startedAt: at, infrastructureMode: 'preserve',
        health: { status: 'degraded', observedAt: at, apps: [
          { name: 'worker', node: 'local', status: 'degraded', checks: [{ name: 'consumer', status: 'warn', message: 'Consumer lag exceeds 30 seconds' }] },
          { name: 'portal', node: 'local', status: 'healthy', checks: [] },
        ] },
        infrastructure: { ready: false, services: { queue: { status: 'error', nativeStatus: 'running', health: 'unhealthy', provisioning: 'failed',
          service: 'queue', containerName: 'sample-dev-queue', port: 4222, error: 'Queue setup failed' } } },
        stopOperation: { id: 'receipt-dev', phase: 'stopped', nodes: [], startedAt: at, completedAt: at, supersededAt: at, keepInfrastructure: true },
      }],
      'OmnitronDaemon.getApp': {},
      'OmnitronProject.inspectInstalledArtifacts': () => { inspections++; return inspection.promise; },
      'OmnitronAudit.available': { available: true },
      'OmnitronRelease.deployments': () => {
        historyReads++;
        return [{ project: 'sample', stack: 'dev', release: 'recorded-previous-build', at, source: 'operator' }];
      },
    });
    await page.addInitScript(() => {
      localStorage.setItem('omnitron_active_project', 'sample');
      localStorage.setItem('omnitron_active_stack', 'dev');
    });
    await page.route('**/stacks/dev', async route => {
      if (route.request().resourceType() !== 'document') return route.continue();
      await route.fulfill({ response: await route.fetch({ url: url + '/workspace.html' }) });
    });
    await page.setViewportSize({ width, height: width === 360 ? 800 : 900 });
    await page.goto(url + '/projects/sample/stacks/dev');

    const summary = page.getByRole('region', { name: 'Runtime summary' });
    const tabs = page.getByRole('tablist', { name: 'Stack details' });
    await expect(summary.getByText('2/2 online')).toBeVisible();
    await expect(summary.getByText('Not ready')).toBeVisible();
    await expect(summary.getByText('queue · Queue setup failed')).toBeVisible();
    await expect(summary.getByText(/Consumer lag exceeds 30 seconds/)).toBeVisible();
    await expect(summary.locator('time')).toHaveAttribute('datetime', at);
    await expect(page.getByRole('region', { name: 'Nodes', exact: true })).toHaveCount(0);
    const appList = page.getByRole('region', { name: 'Applications', exact: true });
    await expect(appList.getByRole('link', { name: 'worker' })).toHaveAttribute('href', '/projects/sample/apps/dev/worker');
    await expect(page.getByRole('region', { name: 'Stack infrastructure' }).getByText('Queue setup failed')).toBeVisible();
    await expect(appList.getByText('2 instances · 1 restart')).toBeVisible();
    await expect(appList.getByText(/PID 412/)).toHaveCount(0);
    expect(historyReads).toBe(0);
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(overflow).toBeLessThanOrEqual(1);
    await page.screenshot({ path: testInfo.outputPath('stack-runtime.png') });

    const details = appList.getByRole('button', { name: 'Process details' });
    await details.focus();
    await details.press('Space');
    await expect(details).toHaveAttribute('aria-pressed', 'true');
    await expect(details).toBeFocused();
    await expect(appList.getByText(/PID 412/)).toBeVisible();
    await tabs.getByRole('tab', { name: 'Runtime', exact: true }).focus();
    await page.keyboard.press('ArrowRight');
    await page.keyboard.press('Enter');
    const history = page.getByRole('tabpanel', { name: 'Releases & history' });
    await expect(history.getByText('recorded-previous-build')).toBeVisible();
    await expect(history.getByRole('link', { name: 'recorded-previous-build' })).toHaveCount(0);
    expect(historyReads).toBeGreaterThan(0);
    const disclosure = history.locator('summary').filter({ hasText: 'Stop confirmed' });
    await disclosure.focus();
    await disclosure.press('Enter');
    await expect(history.getByText('Operation receipt-dev')).toBeVisible();
    await expect(summary.getByText(/Consumer lag exceeds 30 seconds/)).toBeVisible();
    await history.getByRole('button', { name: 'Inspect installed files' }).click();
    await expect.poll(() => inspections).toBe(1);
    const configuration = tabs.getByRole('tab', { name: 'Configuration', exact: true });
    await configuration.focus();
    await configuration.press('Enter');
    await expect(page.getByText('Preserve existing infrastructure')).toBeVisible();
    await expect(page.getByRole('button', { name: /Review stop|Deploy release|Delete stack/ })).toHaveCount(0);
    const hiddenAt = historyReads;
    inspection.resolve({ observedAt: at, apps: [], nodes: [], catalogComplete: true, limitations: [] });
    await page.clock.fastForward(21_000);
    await expect(configuration).toBeFocused();
    expect(historyReads).toBe(hiddenAt);
    await tabs.getByRole('tab', { name: 'Releases & history' }).click();
    await expect(history.getByText('Operation receipt-dev')).toBeVisible();
    await expect(history.getByText('No application installation handles were reported.')).toBeVisible();
    await expect.poll(() => historyReads).toBeGreaterThan(hiddenAt);
    expect(inspections).toBe(1);
    await tabs.getByRole('tab', { name: 'Runtime', exact: true }).click();
    await expect(appList.getByText(/PID 412/)).toBeVisible();
    await details.click();
    await expect(appList.getByText(/PID 412/)).toHaveCount(0);
    await expect(appList.getByText('2 instances · 1 restart')).toBeVisible();
  });
}

test('a partial remote inventory never certifies the entire stack or suppresses replication warnings', async ({ page, url }) => {
  const infrastructure = { ready: true, services: { queue: { status: 'running', containerName: 'queue', port: 4222 } } };
  const app = { name: 'main', handleKey: 'sample/prod/main', status: 'online', health: 'healthy', instances: 1, restarts: 0 };
  const nodes = ['east', 'west'].map(host => ({ host, port: 9700, connected: true,
    syncStatus: { pendingItems: 0, lastSyncAt: null, reconciliationError: host === 'west' ? 'Receipt scan unavailable' : undefined } }));
  const placements = nodes.map(({ host, port }) => ({
    host, port, nodeKey: host + ':' + port, apps: [], appsObserved: host === 'east', errors: [],
    infrastructureObserved: true, infrastructure: host === 'east' ? infrastructure : {
      ready: false, services: {}, preservationIssues: [{ resource: 'gateway', code: 'bind', state: 'blocked', message: 'Changed bind' }],
    },
  }));
  await stubInventory(page, {
    'OmnitronProject.listProjects': [{ name: 'sample', displayName: 'Sample', path: '/sample', totalStacks: 1, runningStacks: 1 }],
    'OmnitronProject.listStacks': [{ name: 'prod', type: 'cluster', status: 'degraded', config: { type: 'cluster' },
      apps: [app], nodes, placements, infrastructure }],
    'OmnitronDaemon.getApp': {},
  });
  await page.setViewportSize({ width: 360, height: 800 });
  await page.goto(url + '/projects/sample/stacks/prod');
  const summary = page.getByRole('region', { name: 'Runtime summary' });
  await expect(summary.getByText('1/1 online')).toBeVisible();
  await expect(summary.getByText('Inventory incomplete · 1/2 nodes observed')).toBeVisible();
  await expect(summary.getByText('Not ready')).toBeVisible();
  await expect(summary.getByText('west:9700 / gateway: Changed bind')).toBeVisible();
  const peers = page.getByRole('region', { name: 'Nodes', exact: true });
  await expect(peers.getByText(/1\/2 node inventories observed/)).toBeVisible();
  await expect(peers.getByText('Inventory unavailable', { exact: true })).toBeVisible();
  await expect(peers.getByText(/Check replication on 1 node/)).toBeVisible();
  await expect(peers.getByText(/replication in sync/)).toHaveCount(0);
  await expect(peers.getByText(/Receipt scan unavailable/)).toBeVisible();
  await expect(page.getByRole('link', { name: 'main', exact: true })).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);

  // An overflow-hidden card can clip the second term even when the document fits.
  await page.setViewportSize({ width: 320, height: 450 });
  await page.evaluate(async () => {
    document.documentElement.style.fontSize = '200%';
    await document.fonts.ready;
  });
  await expect(summary.getByText('Degraded', { exact: true })).toBeVisible();
  await expect(summary.getByText('Infrastructure', { exact: true })).toBeVisible();
  await expect.poll(() => summary.evaluate(card => {
    const box = card.getBoundingClientRect();
    const labels = card.querySelectorAll('dt, .MuiChip-label');
    return Array.from(labels).every(label => {
      const bounds = label.getBoundingClientRect();
      return label.scrollWidth <= label.clientWidth + 1 && bounds.left >= box.left - 1 && bounds.right <= box.right + 1;
    });
  })).toBe(true);
});
