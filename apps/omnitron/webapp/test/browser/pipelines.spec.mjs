import { test, expect, stubInventory } from './fixtures.mjs';
import { Pipeline as XecPipeline } from '@xec-sh/ops/pipeline';

test('follows a reviewed deployment to its exact recovery run and keeps the run outside other workspaces', async ({ page, url }) => {
  const runId = '47b13ec0-e16f-4183-b35a-ffff35bdec09';
  const detailReads = [];
  const target = { host: 'edge.invalid', nodeId: 'edge-node', port: 9700, role: 'app' };
  const stack = { name: 'dev', type: 'remote', status: 'running', apps: [], nodes: [], config: { type: 'remote', nodes: [target] } };
  await stubInventory(page, {
    'OmnitronProject.listStacks': ({ project }) => [{ ...stack, ...(project === 'example' && { deploymentOperation: {
      phase: 'starting', release: 'reviewed-candidate', rollbackRelease: 'compatible-return', nodeId: 'edge-node',
      review: 'a'.repeat(64), recoveryRunId: runId, manifestSha256: 'b'.repeat(64), stopId: 'stop-one',
    } }) }],
    'OmnitronProject.getDeployProgress': [],
    'OmnitronFiles.stackNodeTransfers': ({ project, stack }) => ({ nodeId: 'edge-node', transfers: project === 'example' && stack === 'dev' ? [{
      id: 'transfer-by-another-account', state: 'running', phase: 'transferring', bytes: 384, totalBytes: 960,
      completedFiles: 3, totalFiles: 8, updatedAt: '2026-01-01T14:00:00Z', createdAt: '2026-01-01T12:00:00Z',
    }] : [] }),
    'OmnitronPipelines.listRuns': [], // The qualification is outside the most recent page of runs.
    'OmnitronPipelines.listWorkspace': { definitions: [], runs: [] },
    'OmnitronPipelines.getRunStatus': ({ runId: id }) => {
      detailReads.push(id);
      return { id, pipelineId: 'qualification', status: 'success',
        triggeredBy: 'operator', startedAt: '2026-01-01T12:00:00Z', steps: [], params: {} };
    },
  });
  await page.goto(url + '/projects/example/deployments?stack=dev');
  const journal = page.getByRole('region', { name: 'Deployment activity' });
  await expect(journal.getByRole('tab', { name: /Launch · Starting applications/ })).toHaveAttribute('aria-selected', 'true');
  await expect(journal).toContainText('reviewed-candidate');
  await journal.getByText('Deployment receipt', { exact: true }).click();
  await expect(journal).toContainText('compatible-return');
  await expect(journal).toContainText('edge-node');
  const activity = page.getByRole('region', { name: 'Node file activity' });
  await page.getByText('Transfers and deployment history', { exact: true }).click();
  await expect(activity).toContainText('edge-node across all projects and accounts');
  await expect(activity).toContainText('transfer-by-another-account');
  await expect(activity).toContainText('384 B / 960 B transferred · 3 / 8 files');
  await expect(activity.getByRole('button')).toHaveCount(0);
  await expect(page.getByRole('link', { name: 'Runtime', exact: true })).toHaveAttribute('href', '/projects/example/stacks/dev');
  await journal.getByRole('tab', { name: /Recovery check/ }).click();
  await journal.getByRole('link', { name: runId }).click();
  const drawer = page.getByRole('dialog', { name: 'qualification' });
  await expect(drawer).toContainText(runId);
  await page.reload();
  await expect(drawer).toContainText(runId);
  await drawer.getByRole('button', { name: 'Close run details' }).click();
  await expect(page.getByRole('tab', { name: /Runs/ })).toHaveAttribute('aria-selected', 'true');
  await expect(page).not.toHaveURL(/run=/);
  const count = detailReads.length;
  await page.goto(url + '/projects/other/pipelines?stack=dev&view=runs&run=' + runId);
  await expect(page.getByRole('tab', { name: /Runs/ })).toBeVisible();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await page.goto(url + '/projects/other/deployments?stack=dev');
  await expect(journal).toContainText('No deployment activity is recorded');
  await page.getByText('Transfers and deployment history', { exact: true }).click();
  await expect(activity).toContainText('No retained incoming transfers.');
  expect(detailReads).toHaveLength(count);
});

test('follows a native issuer before a manifest exists and retains its exact run after reload', async ({ page, url }) => {
  const buildId = '075642c6-d608-4146-b921-457d8710342b';
  const node = { host: 'node.invalid', nodeId: 'destination', role: 'app' };
  const build = { id: buildId, pipelineId: 'issuer-pipeline', pipelineName: 'release build', status: 'running',
    triggeredBy: 'builder', startedAt: '2026-01-01T12:00:00Z', completedAt: null, activity: { kind: 'build', project: 'example', stack: 'dev',
      nodeId: 'issuer', projectCommit: 'c'.repeat(40), omniCommit: 'd'.repeat(40) } };
  const requests = [];
  await stubInventory(page, {
    'OmnitronProject.listStacks': [{ name: 'dev', type: 'remote', config: { type: 'remote', nodes: [node] }, apps: [] }],
    'OmnitronPipelines.listWorkspace': input => {
      expect(input.activityOnly).toBe(true);
      expect(input.activityRunId).toBe(buildId);
      return { definitions: [], runs: [build] }; // Older or broader responses must still be scoped by the Console.
    },
    'OmnitronPipelines.getRunStatus': ({ runId }) => {
      requests.push(runId);
      return { ...build, params: {}, steps: [{ name: 'build-release', kind: 'shell', status: 'running', duration: 0,
        stderr: 'qualifying the pinned source', nodeId: 'issuer' }] };
    },
    'OmnitronProject.listRemoteReleasePreparations': [],
  });
  const location = '/projects/example/deployments?stack=dev&activity=run%2F' + buildId;
  await page.goto(url + location);
  const activity = page.getByRole('region', { name: 'Deployment activity' });
  await expect(activity.getByRole('tab', { name: /Build · Running/ })).toHaveAttribute('aria-selected', 'true');
  await expect(activity).toContainText('qualifying the pinned source');
  await page.reload();
  await expect(activity).toContainText('qualifying the pinned source');
  await expect(activity.getByRole('link', { name: buildId })).toHaveAttribute('href', '/pipelines?view=runs&run=' + buildId);
  await page.goto(url + location.replace('example', 'other'));
  await expect(activity).toContainText('Selected activity has no retained record in this workspace.');
  await expect(activity.getByRole('link', { name: buildId })).toHaveCount(0);
  expect(requests.every(id => id === buildId)).toBe(true);
});

for (const width of [1440, 360]) {
  test(`author dependency graph, save and reopen at ${width}px`, async ({ page, url }, testInfo) => {
    const revision = 'a'.repeat(64);
    const check = { name: 'inspect', kind: 'xec', run: 'console.log(params.mode)', cwd: '/srv/check',
      env: { SCOPE: 'fixture' }, retries: 2, timeout: 43000, condition: 'params.enabled' };
    const publish = { name: 'publish', kind: 'deploy', dependsOn: ['inspect'], condition: 'params.ship',
      target: { project: 'example', stack: 'dev', releaseId: 'version-one', manifestSha256: 'c'.repeat(64), review: 'd'.repeat(64) } };
    const report = { name: 'report', kind: 'shell', run: 'echo done', nodeId: 'node-a' };
    const triggers = [{ type: 'manual', config: { source: 'console' } }];
    let stored = { name: 'Reviewed delivery', id: 'qualified-graph', revision, conditionalUpdates: true,
      description: 'Compare the recorded release', triggers, steps: [check, publish, report, { name: 'obsolete', kind: 'shell', run: 'echo old' }] };
    const summary = () => ({ id: stored.id, name: stored.name, description: stored.description,
      revision: stored.revision, stepCount: stored.steps.length, triggerCount: stored.triggers.length });
    const writes = [], runs = [];
    await stubInventory(page, {
      'OmnitronPipelines.getPipeline': ({ id }) => id === stored.id ? stored : null,
      'OmnitronPipelines.listWorkspace': () => ({ definitions: [summary()], definitionTotal: 1, runs: [] }),
      'OmnitronPipelines.listPipelines': () => ({ items: [summary()], total: 1 }), 'OmnitronPipelines.listRuns': [],
      'OmnitronNodes.listNodes': [],
      'OmnitronPipelines.executePipeline': input => { runs.push(input); return new Error('Unexpected run'); },
      'OmnitronPipelines.prepareRun': input => { runs.push(input); return new Error('Unexpected run'); },
      'OmnitronPipelines.startRun': input => { runs.push(input); return new Error('Unexpected run'); },
      'OmnitronPipelines.updatePipeline': input => {
        const graph = XecPipeline.create(input.definition.name);
        for (const step of input.definition.steps) graph.step(step.name, { run: async () => {}, dependsOn: step.dependsOn });
        graph.validate();
        writes.push(input); stored = { ...stored, ...input.definition, revision: 'b'.repeat(64) };
        return stored;
      },
    });
    await page.addInitScript(() => localStorage.setItem('omnitron_active_project', 'example'));
    await page.route('**/pipelines', async route => route.fulfill({ response: await route.fetch({ url: url + '/workspace.html' }) }));
    await page.setViewportSize({ width, height: 940 });
    await page.goto(url + '/projects/example/pipelines');
    await page.getByRole('button', { name: stored.name }).click();
    const dialog = page.getByRole('dialog');
    const edge = (from, to) => dialog.getByRole('group', { name: `${from} to ${to}`, exact: true });
    await expect(edge('inspect', 'publish')).toHaveCount(1);
    await expect(dialog.locator('.react-flow__edge')).toHaveCount(1);
    await dialog.getByRole('textbox', { name: 'Step name' }).fill('verify');
    await expect(edge('verify', 'publish')).toHaveCount(1);
    const choose = name => dialog.getByRole('tab', { name, exact: true }).click();
    if (width > 400) {
      const handle = async (name, port) => {
        const target = dialog.locator(`.react-flow__node[data-id="${name}"] .react-flow__handle.${port}`);
        await target.scrollIntoViewIfNeeded();
        const box = await target.boundingBox(); return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
      };
      const from = await handle('publish', 'source'), to = await handle('report', 'target');
      await page.mouse.move(from.x, from.y); await page.mouse.down();
      await page.mouse.move(to.x, to.y, { steps: 14 }); await page.mouse.up();
    } else {
      await choose('report');
      await dialog.getByRole('combobox', { name: 'Add prerequisite for report' }).selectOption('publish');
      await dialog.getByRole('button', { name: 'Connect', exact: true }).click();
    }
    await expect(edge('publish', 'report')).toHaveCount(1);
    if (width > 400) {
      const path = edge('publish', 'report').locator('.react-flow__edge-interaction');
      await path.scrollIntoViewIfNeeded();
      const point = await path.evaluate(line => {
        const middle = line.getPointAtLength(line.getTotalLength() / 2).matrixTransform(line.getScreenCTM());
        return { x: middle.x, y: middle.y };
      });
      await page.mouse.dblclick(point.x, point.y);
      await expect(edge('publish', 'report')).toHaveCount(0);
      await choose('report');
      await dialog.getByRole('combobox', { name: 'Add prerequisite for report' }).selectOption('publish');
      await dialog.getByRole('button', { name: 'Connect', exact: true }).click();
      await expect(edge('publish', 'report')).toHaveCount(1);
    }
    await choose('verify');
    const prerequisites = dialog.getByRole('combobox', { name: 'Add prerequisite for verify' });
    await expect(prerequisites.locator('option[value="report"]')).toHaveCount(0);
    await expect(prerequisites.locator('option[value="publish"]')).toHaveCount(0);
    await prerequisites.focus();
    await prerequisites.press('o');
    await expect(prerequisites).toHaveValue('obsolete');
    const connect = dialog.getByRole('button', { name: 'Connect', exact: true });
    await prerequisites.press('Tab');
    await expect(connect).toBeFocused();
    await connect.press('Enter');
    await expect(edge('obsolete', 'verify')).toHaveCount(1);
    const remove = dialog.getByRole('button', { name: 'Remove dependency from obsolete to verify' });
    await remove.focus(); await remove.press('Enter');
    await expect(edge('obsolete', 'verify')).toHaveCount(0);
    await prerequisites.selectOption('obsolete');
    await connect.click();
    await dialog.getByRole('button', { name: 'Close obsolete' }).click();
    await expect(edge('obsolete', 'verify')).toHaveCount(0);
    const canvas = dialog.locator('.react-flow');
    await expect.poll(() => canvas.evaluate(element => {
      const viewport = element.getBoundingClientRect();
      const boxes = [...element.querySelectorAll('.react-flow__node')].map(node => node.getBoundingClientRect());
      const left = Math.min(...boxes.map(box => box.left)), right = Math.max(...boxes.map(box => box.right));
      const top = Math.min(...boxes.map(box => box.top)), bottom = Math.max(...boxes.map(box => box.bottom));
      return left >= viewport.left && right <= viewport.right && top >= viewport.top && bottom <= viewport.bottom &&
        Math.abs((left + right) - (viewport.left + viewport.right)) < 5 &&
        Math.abs((top + bottom) - (viewport.top + viewport.bottom)) < 5;
    })).toBe(true);
    expect(await dialog.evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
    await dialog.screenshot({ path: testInfo.outputPath('dependency-editor.png') });
    await dialog.getByRole('button', { name: 'Advanced JSON' }).click();
    const source = dialog.getByRole('textbox', { name: 'Steps JSON' });
    const accepted = JSON.parse(await source.inputValue());
    const cycle = structuredClone(accepted); cycle[0].dependsOn = ['report'];
    await source.fill(JSON.stringify(cycle));
    await dialog.getByRole('button', { name: 'Save definition' }).click();
    await expect(dialog.getByText(/A dependency cycle includes/)).toBeVisible();
    expect(writes).toHaveLength(0);
    await source.fill(JSON.stringify(accepted));
    await dialog.getByRole('button', { name: 'Step editor' }).click();
    await dialog.getByRole('button', { name: 'Save definition' }).click();
    await expect(dialog).toHaveCount(0);
    expect(writes).toHaveLength(1);
    expect(writes[0].expectedRevision).toBe(revision);
    expect(writes[0].definition).toEqual({ name: stored.name, description: stored.description, triggers,
      steps: [{ ...check, name: 'verify', dependsOn: [] }, { ...publish, dependsOn: ['verify'] }, { ...report, dependsOn: ['publish'] }] });
    await page.getByRole('button', { name: stored.name }).click();
    await expect(edge('verify', 'publish')).toHaveCount(1);
    await expect(edge('publish', 'report')).toHaveCount(1);
    await expect(dialog.locator('.react-flow__edge')).toHaveCount(2);
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await page.getByRole('button', { name: 'Run', exact: true }).click();
    await expect(page.getByRole('dialog').getByRole('heading', { name: `Run ${stored.name}` })).toBeVisible();
    expect(runs).toEqual([]);
  });
}

for (const width of [1440, 360]) {
  test(`workspace pipeline recovery at ${width}px`, async ({ page, url }, testInfo) => {
    const at = '2026-11-17T08:00:00Z';
    const digest = 'b'.repeat(64);
    const queries = [], commands = [];
    let inspected = false, finished = false, globalReads = 0;
    const target = project => ({ project, stack: 'dev', releaseId: 'build-one', manifestSha256: 'd'.repeat(64), review: 'e'.repeat(64) });
    const receipt = project => ({
      id: project + '-run', pipelineId: project + '-definition', pipelineName: project + ' recorded delivery',
      status: project === 'other' || finished ? 'success' : 'failed', startedAt: at, completedAt: at, triggeredBy: 'reviewer',
    });
    const detail = () => ({
      ...receipt('example'), params: {}, review: { protocol: 1, digest: 'a'.repeat(64), definitionRevision: 'c'.repeat(64),
        projects: ['example'], parameterNames: [] },
      steps: [{ name: 'ship', kind: 'deploy', duration: 1000, status: inspected ? 'success' : 'failed',
        ...(!inspected && { error: 'Receiver acknowledgement lost' }),
        deployment: { state: inspected ? 'confirmed' : 'unconfirmed',
          target: target('example'),
          scope: { project: 'example', stack: 'dev', registeredAt: at }, expected: [
            { node: 'edge', app: 'api', releaseId: 'build-one', manifestSha256: 'd'.repeat(64), artifactSha256: 'f'.repeat(64) },
          ] } }, { name: 'verify', kind: 'xec', duration: 0, status: finished ? 'success' : 'pending' }],
      ...(!finished && { recovery: { digest: inspected ? digest : 'a'.repeat(64), completed: inspected ? ['ship'] : [],
        pending: ['verify'], blocked: inspected ? [] : ['ship'] } }),
    });
    await stubInventory(page, {
      'OmnitronPipelines.listPipelines': () => { globalReads++; return []; },
      'OmnitronPipelines.listRuns': () => { globalReads++; return []; },
      'OmnitronPipelines.listWorkspace': query => {
        queries.push(query);
        const match = !query.stack || query.stack === 'dev';
        return { definitionTotal: match ? 1 : 0, definitions: match ? [{ id: query.project + '-definition', name: query.project + ' delivery',
          revision: 'c'.repeat(64), stepCount: 1, triggerCount: 0 }] : [],
          runs: match ? [receipt(query.project)] : [] };
      },
      'OmnitronPipelines.getPipeline': ({ id, workspace }) => {
        expect(workspace).toEqual({ project: 'example', stack: 'dev' });
        expect(id).toBe('example-definition');
        return { id, name: 'example delivery', revision: 'c'.repeat(64), triggers: [],
          steps: [{ kind: 'deploy', name: 'ship', target: target(workspace.project) }] };
      },
      'OmnitronPipelines.executePipeline': () => { throw Error('Only the existing receipt is inspected'); },
      'OmnitronPipelines.getRunStatus': ({ runId }) => runId === 'example-run' ? detail() : { ...receipt('other'), steps: [], params: {} },
      'OmnitronPipelines.reconcileRun': input => { commands.push(input); inspected = true; return detail(); },
      'OmnitronPipelines.resumeRun': input => { commands.push(input); finished = true; return detail(); },
      'OmnitronNodes.listNodes': [],
    });
    await page.addInitScript(() => {
      localStorage.setItem('omnitron_active_project', 'example');
      localStorage.setItem('omnitron_workspace_routes:reader', JSON.stringify({ example: '/projects/example/pipelines', other: '/projects/other/pipelines' }));
    });
    await page.route('**/pipelines', async route => {
      if (route.request().resourceType() !== 'document') return route.continue();
      return route.fulfill({ response: await route.fetch({ url: url + '/workspace.html' }) });
    });
    await page.setViewportSize({ width, height: 850 });
    await page.goto(url + '/projects/example/pipelines');
    const stack = page.getByRole('combobox', { name: 'Stack filter' });
    await stack.click();
    await page.getByRole('option', { name: /^dev/ }).click();
    await page.getByRole('button', { name: 'Run', exact: true }).click();
    const review = page.getByRole('dialog');
    await review.locator('summary').filter({ hasText: 'ship · deploy · example/dev' }).click();
    await expect(review.getByText(/"releaseId": "build-one"/)).toBeVisible();
    await expect(review.getByText(/Local daemon host|Daemon working directory/)).toHaveCount(0);
    await review.getByRole('button', { name: 'Cancel' }).click();
    const history = page.getByRole('tab', { name: /Runs · 1/ });
    await history.click();
    expect(queries.at(-1)).toEqual({ definitionsPage: { offset: 0, limit: 25 }, project: 'example', stack: 'dev', limit: 100 });
    const row = page.getByRole('button', { name: 'example recorded delivery' });
    await row.focus();
    await row.press('Enter');
    const resume = page.getByRole('button', { name: 'Continue remaining steps' });
    await expect(resume).toBeDisabled();
    await expect(page.getByText(/Continuation blocked by ship/)).toBeVisible();
    await expect(page.getByText('Receiver acknowledgement lost')).toBeVisible();
    const receiptDetails = page.locator('summary').filter({ hasText: 'Deployment receipt' });
    await receiptDetails.focus();
    await receiptDetails.press('Enter');
    await expect(page.getByLabel('ship deployment evidence')).toContainText('build-one');
    await receiptDetails.press('Enter');
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(1);
    await page.screenshot({ path: testInfo.outputPath('workspace-recovery.png') });
    await page.getByRole('button', { name: 'Inspect remote receipts' }).click();
    await expect(resume).toBeEnabled();
    await resume.click();
    await expect(resume).toHaveCount(0);
    expect(commands).toEqual([{ runId: 'example-run' }, { runId: 'example-run', expectedDigest: digest, params: {} }]);
    await page.goBack();
    await expect(stack).toHaveText('All stacks');
    await expect(page.getByRole('button', { name: 'Close run details' })).toHaveCount(0);
    await page.getByRole('button', { name: 'Switch workspace: Example' }).click();
    await page.getByRole('menuitem', { name: /Other/ }).click();
    await expect(page.getByRole('button', { name: 'other recorded delivery' })).toBeVisible();
    await expect(row).toHaveCount(0);
    expect(queries.at(-1)).toEqual({ definitionsPage: { offset: 0, limit: 25 }, project: 'other', limit: 100 });
    expect(globalReads).toBe(0);
  });
}

for (const width of [320, 1360]) {
  test(`run history identifies one exact request and disables stale actions at ${width}px`, async ({ page, url }) => {
    const selected = { id: '2ebd18e7-c75b-4f50-8dec-c5418c3917b4', pipelineId: 'catalog-deploy',
      pipelineName: 'Publish catalog', triggeredBy: 'operator', status: 'running', startedAt: '2026-02-13T12:00:00Z',
      completedAt: null, activity: { kind: 'build', project: 'catalog', stack: 'test', nodeId: 'west' } };
    const previous = { ...selected, id: '2ebd18e7-c75b-4f50-8dec-c5418c3917a3',
      status: 'interrupted', triggeredBy: 'nightly' };
    const steps = Array.from({ length: 15 }, (_, n) => ({ name: 'Preparation ' + (n + 1), status: 'success', duration: 100 }));
    const calls = [];
    let response = { ...selected, params: {}, steps };
    await page.addInitScript(() => {
      Object.defineProperty(navigator, 'clipboard', { value: { writeText: async text => { window.copiedId = text; } } });
    });
    await stubInventory(page, {
      'OmnitronPipelines.listRuns': ({ limit }) => {
        expect(limit).toBe(100);
        return [selected, previous];
      },
      'OmnitronPipelines.getRunStatus': ({ runId }) => { calls.push(runId); return response; },
      'OmnitronPipelines.cancelRun': () => { throw new Error('Unexpected command'); },
    });
    await page.setViewportSize({ width, height: 720 });
    await page.goto(url + '/pipelines?view=runs');
    const rows = page.getByRole('region', { name: 'Automation run history' });
    const search = page.getByRole('textbox', { name: 'Search runs' });
    const status = page.getByRole('combobox', { name: 'Run status' });
    const target = rows.getByRole('button', { name: new RegExp(selected.id) });
    await expect(target).toBeVisible();
    await expect(rows.getByRole('button', { name: new RegExp(previous.id) })).toBeVisible();
    expect(await rows.evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
    expect(await page.getByRole('main').evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
    await search.fill('catalog/test west');
    await search.press('Enter');
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await status.selectOption('attention');
    await expect(target).toHaveCount(0);
    await search.fill('operator');
    await expect(page.getByText('No runs match these filters.')).toBeVisible();
    await status.selectOption('active');
    await expect(target).toBeVisible();
    expect(calls).toEqual([]);
    await search.press('Enter');
    await expect(page).toHaveURL(url + '/pipelines?view=runs&run=' + selected.id);
    const drawer = page.getByRole('dialog', { name: 'Publish catalog' });
    const control = drawer.getByRole('button', { name: 'Cancel run' });
    const refresh = drawer.getByRole('button', { name: 'Refresh run details' });
    const content = drawer.getByRole('region', { name: 'Run details' });
    await expect(control).toBeEnabled();
    await content.press('End');
    await expect(drawer.getByText('Preparation 15', { exact: true })).toBeInViewport();
    await expect(refresh).toBeInViewport();
    await drawer.getByRole('button', { name: 'Copy run ID' }).press('Enter');
    await expect(drawer.getByRole('button', { name: 'Run ID copied' })).toBeVisible();
    expect(await page.evaluate(() => window.copiedId)).toBe(selected.id);
    expect(await content.evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
    response = new Error('No connection');
    await refresh.press('Enter');
    await expect(drawer.getByText(/Updates unavailable/)).toBeVisible();
    await expect(control).toBeDisabled();
    response = { ...selected, pipelineId: 'foreign', params: {}, steps: [{ name: 'Foreign step', status: 'success' }] };
    await refresh.press('Enter');
    await expect(drawer.getByText(/does not match the selected run/)).toBeVisible();
    await expect(drawer.getByText('Foreign step')).toHaveCount(0);
    await expect(control).toHaveCount(0);
    response = { ...selected, params: {}, steps };
    await refresh.press('Enter');
    await expect(control).toBeEnabled();
    await page.keyboard.press('Escape');
    await expect(drawer).toHaveCount(0);
    await expect(search).toBeFocused();
    await expect(search).toHaveValue('operator');
    await expect(status).toHaveValue('active');
    await search.press('Escape');
    await expect(search).toHaveValue('');
    await expect(status).toHaveValue('active');

    // The next poll can remove a completed run from the active filter.
    await rows.press('ArrowDown');
    await expect(rows.getByRole('row', { name: /Publish catalog/ })).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(drawer).toBeVisible();
    selected.status = 'success';
    await expect(page.getByText('No runs match these filters.')).toBeAttached();
    await page.keyboard.press('Escape');
    await expect(drawer).toHaveCount(0);
    await expect(rows).toBeFocused();
    await expect(rows).toBeInViewport();
    await expect(status).toHaveValue('active');
    expect(new Set(calls)).toEqual(new Set([selected.id]));
  });
}

test('repeated run parameters never select an ambiguous target, even with detail access', async ({ page, url }) => {
  const calls = [];
  await stubInventory(page, {
    'OmnitronPipelines.listRuns': [],
    'OmnitronPipelines.getRunStatus': input => { calls.push(input); return null; },
  });
  await page.goto(url + '/pipelines?view=runs&run=first&run=second');
  await expect(page.getByText('Choose one run ID.')).toBeVisible();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await page.getByRole('button', { name: 'Clear selection' }).click();
  await expect(page).toHaveURL(url + '/pipelines?view=runs');
  expect(calls).toEqual([]);
});

test('an older controller cannot mix global history into a project', async ({ page, url }) => {
  let globalReads = 0;
  await stubInventory(page, {
    'OmnitronPipelines.listPipelines': () => { globalReads++; return []; },
    'OmnitronPipelines.listRuns': () => { globalReads++; return []; },
  });
  await page.addInitScript(() => localStorage.setItem('omnitron_active_project', 'example'));
  await page.route('**/pipelines', async route => route.fulfill({ response: await route.fetch({ url: url + '/workspace.html' }) }));
  await page.goto(url + '/projects/example/pipelines');
  await expect(page.getByText(/Your account does not have access to this area/)).toBeVisible();
  await expect(page.getByRole('link', { name: 'Pipelines', exact: true })).toHaveCount(0);
  expect(globalReads).toBe(0);
});

test('opens an exact registered workflow from Deployments and follows one durable start across tabs', async ({ page, context, url }) => {
  const scope = { project: 'example-public', stack: 'site', nodeId: 'bbb1b8c0-61d2-4ffc-b6f8-124908466122' };
  const target = { ...scope, operator: 'e'.repeat(40), revision: '1'.repeat(40), artifact: 'a'.repeat(64) };
  const node = { nodeId: target.nodeId, role: 'app', host: 'site.invalid', port: 9700 };
  const summary = { name: 'Publish site', id: 'publish-site', revision: '3'.repeat(64), deployment: target, stepCount: 1 };
  const step = { name: 'publish', kind: 'xec', nodeId: target.nodeId };
  const digest = '5'.repeat(64);
  const catalog = [], preparations = [], starts = [];
  const hold = Promise.withResolvers();
  let run;
  const readings = {
    'OmnitronProject.listStacks': [{ name: 'dev', type: 'remote', apps: [], status: 'running',
      config: { type: 'remote', nodes: [node] }, runtimeScope: { project: target.project, stack: target.stack } }],
    'OmnitronProject.getDeployProgress': [],
    'OmnitronPipelines.listPipelines': query => {
      catalog.push(query);
      return { items: [summary], total: 1 };
    },
    'OmnitronPipelines.getPipeline': { ...summary,
      steps: [{ ...step, run: 'console.log("Publish")', env: { OMNITRON_DEPLOYMENT_TARGET: JSON.stringify(target) } }] },
    'OmnitronPipelines.listRuns': [],
    'OmnitronPipelines.prepareRun': query => {
      preparations.push(query);
      run = { id: query.runId, pipelineId: summary.id, deployment: target, startedAt: '2026-12-15T10:00:00Z',
        triggeredBy: 'operator', status: 'awaiting-review', params: {}, steps: [{ ...step, duration: 0, status: 'pending' }],
        review: { protocol: 1, definitionRevision: summary.revision, digest, parameterNames: [], projects: [] } };
      return run;
    },
    'OmnitronPipelines.getRunStatus': () => run,
    'OmnitronPipelines.startRun': async query => {
      starts.push(query);
      await hold.promise;
      run = { ...run, status: 'success', steps: [{ ...step, status: 'success', duration: 120, exitCode: 0,
        output: 'Published site\n' + JSON.stringify({ status: 'confirmed', deployment: target }) }] };
      return new Error('Start reply lost');
    },
  };
  const peer = await context.newPage();
  await stubInventory(page, readings, 'online', { role: 'admin' });
  await stubInventory(peer, readings, 'online', { role: 'admin' });
  await page.setViewportSize({ width: 360, height: 800 });
  await page.goto(url + '/projects/example/deployments?stack=dev');
  const review = { name: 'Review deployment', exact: true };
  const deploy = { name: 'Deploy', exact: true };
  await page.getByRole('button', review).click();
  expect(catalog).toEqual([{ deployment: scope, limit: 2 }]);
  await expect(page.getByRole('button', deploy)).toBeEnabled();
  await expect(page.getByRole('dialog')).toContainText(target.revision);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(1);
  const saved = await page.getByRole('link', { name: /Inspect run/ }).getAttribute('href');
  expect(saved).toBe('/pipelines?view=runs&run=' + run.id);
  await peer.goto(url + saved);
  await peer.reload();
  await peer.getByRole('button', review).click();
  try {
    await page.getByRole('button', deploy).click();
    await expect.poll(() => starts.length).toBe(1);
    await peer.getByRole('button', deploy).click();
    await expect(peer.getByText(/Another tab is starting/)).toBeVisible();
    await expect(peer.getByRole('button', deploy)).toBeDisabled();
  } finally {
    hold.resolve();
  }
  await expect(page).toHaveURL(url + '/projects/example/deployments?stack=dev&activity=workflow%2F' + run.id);
  const activity = page.getByRole('region', { name: 'Registered deployment' });
  await expect(activity.getByText(/Deployment confirmed by the workflow receipt/)).toBeVisible();
  await page.reload();
  await expect(activity.getByLabel('publish stdout')).toContainText('Published site');
  await expect(activity.getByRole('link', { name: 'Open in Pipelines' })).toHaveAttribute('href', saved);
  // A reassigned recipient must not inherit the pinned log viewer.
  node.nodeId = '9eaed27c-892b-40a1-b80c-3783017bbcb4';
  await page.reload();
  await expect(activity.getByText(/No matching run/)).toBeVisible();
  await expect(activity.getByLabel('publish stdout')).toHaveCount(0);
  expect(preparations).toEqual([{ id: summary.id, expectedRevision: summary.revision, runId: run.id }]);
  expect(starts).toEqual([{ runId: run.id, expectedDigest: digest }]);
});
