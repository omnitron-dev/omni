import { expect, stubInventory, test } from './fixtures.mjs';

const release = 'example-202608041224-ababbbbb-dededddd';
const node = { nodeId: 'edge-node', label: 'Northern region', role: 'app', host: 'edge.invalid', port: 9700 };
const stack = { name: 'dev', type: 'remote', status: 'running', apps: [], nodes: [], config: { type: 'remote', nodes: [node] } };
const at = '2026-08-04T12:24:00Z';
const path = '/projects/example/deployments?stack=dev';

test('retains a preview across preflight failures on the Releases page', async ({ page, url }) => {
  let offline = false;
  const reviewed = '4'.repeat(40), builds = [];
  await stubInventory(page, {
    'OmnitronRelease.preflight': () => offline ? Error('Temporary outage') : { canBuild: true, testSelection: 1, testPreview: 1 },
    'OmnitronRelease.list': { releases: [] }, 'OmnitronRelease.builds': [],
    'OmnitronRelease.previewTests': { projectCommit: reviewed, workspace: 'apps', shallow: false, stackPolicy: 'declared',
      testPlan: { mode: 'none', selected: ['compile'], omitted: ['unit:site'] } },
    'OmnitronRelease.build': input => {
      builds.push(input);
      return { buildId: 'pinned', request: input, state: 'queued', startedAt: at, phase: 'Waiting', history: [], gates: [], percent: 0 };
    },
  });
  await page.clock.install();
  await page.goto(url + '/projects/example/releases?stack=dev');
  await page.getByRole('button', { name: 'Build', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('combobox', { name: 'Application tests' }).click();
  await page.getByRole('option', { name: 'Required checks only' }).click();
  await dialog.getByRole('button', { name: 'Preview tests' }).click();
  await expect(dialog.getByText(reviewed)).toBeVisible();
  offline = true;
  await page.clock.fastForward(21000);
  await expect(dialog).toContainText('Temporary outage');
  await expect(dialog.getByRole('button', { name: 'Build', exact: true })).toBeDisabled();
  offline = false;
  await dialog.getByRole('button', { name: 'Retry checks' }).click();
  await expect(dialog.getByText(reviewed)).toBeVisible();
  await dialog.getByRole('button', { name: 'Build', exact: true }).click();
  await expect(dialog).toBeHidden();
  expect(builds).toEqual([{ project: 'example', forStack: 'dev', projectCommit: reviewed, tests: 'none' }]);
});

for (const role of ['operator', 'admin']) test('keeps issuer preparation separate from deployment for ' + role, async ({ page, url }) => {
  const runId = '13ef0e1d-550b-43c5-abc8-46dc287dabcf';
  await page.clock.install();
  const scope = { project: 'example', stack: 'dev' };
  const artifact = { releaseId: release, captureFor: node.nodeId, manifestSha256: 'a'.repeat(64), declarationsSha256: 'b'.repeat(64) };
  const activity = { ...scope, kind: 'build', nodeId: 'builder', ...artifact, projectCommit: '1'.repeat(40),
    omniCommit: '2'.repeat(40), testScope: 'f'.repeat(64) };
  const run = { id: runId, status: 'success', startedAt: at, completedAt: at, activity, triggeredBy: 'builder' };
  const history = [], changes = [], checks = [];
  const receipt = { ...scope, protocol: 1, digest: 'e'.repeat(64), nodeId: node.nodeId, release, commit: activity.projectCommit,
    manifestSha256: artifact.manifestSha256, declarationsSha256: artifact.declarationsSha256,
    publication: { attemptId: 'attempt', fileTransferId: 'transfer' } };
  await stubInventory(page, {
    'OmnitronProject.listStacks': [stack],
    'OmnitronPipelines.listWorkspace': { definitions: [], runs: [run] },
    'OmnitronPipelines.getRunStatus': { ...run, steps: [{ name: 'build-release', status: 'success', exitCode: 0, duration: 25, releaseBuild: artifact }] },
    'OmnitronProject.listRemoteReleasePreparations': () => history,
    'OmnitronProject.prepareRemoteReleaseSource': input => {
      changes.push(input);
      history.push({ ...scope, state: 'prepared', attemptId: 'attempt', release, manifestSha256: artifact.manifestSha256, nodeId: node.nodeId,
        startedAt: at, finishedAt: at, preparedDigest: receipt.digest, fileTransferId: 'transfer' });
      return receipt;
    },
    'OmnitronProject.checkRelease': input => {
      checks.push(input);
      return { ok: true, deployment: { ...scope, release, prepared: receipt.digest, nodeId: node.nodeId, digest: 'c'.repeat(64),
        stop: { applications: ['api'], containers: ['redis'] }, rollback: { release: 'return' } } };
    },
    'OmnitronProject.deployReviewedRelease': input => changes.push(input),
    'OmnitronProject.startStack': input => changes.push(input),
  }, 'online', { role });
  await page.setViewportSize({ width: 360, height: 840 });
  await page.goto(url + path);
  const card = page.getByRole('region', { name: 'Deployment activity' });
  await expect(card).toContainText('Build · Built');
  const prepare = card.getByRole('button', { name: 'Prepare…' });
  if (role === 'operator') {
    await expect(prepare).toHaveCount(0);
    expect(changes).toEqual([]);
    return;
  }
  await prepare.click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toContainText(release);
  await expect(dialog).toContainText(node.nodeId);
  await expect(dialog.getByText(activity.projectCommit.slice(0, 12), { exact: true })).toBeVisible();
  await expect(dialog.getByText(artifact.manifestSha256)).toBeHidden();
  await dialog.getByText('Build details').click();
  await expect(dialog.getByText(artifact.manifestSha256)).toBeVisible();
  await expect(dialog.getByText(artifact.declarationsSha256)).toBeVisible();
  expect(await dialog.locator('.MuiDialogContent-root').evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBeTruthy();
  await dialog.getByText('Build details').click();
  await dialog.getByLabel(/Source directory/).fill('/archive/source');
  await dialog.getByLabel(/Release store/).fill('/archive/releases');
  await dialog.getByLabel(/Files transfer/).fill('transfer');
  expect(await dialog.locator('.MuiDialogContent-root').evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBeTruthy();
  await dialog.getByRole('button', { name: 'Prepare', exact: true }).click();
  await expect(dialog).toContainText('Release prepared');
  expect(checks).toEqual([]);
  await dialog.getByRole('button', { name: 'Close' }).click();
  await card.getByRole('button', { name: 'Review deployment…' }).click();
  const confirm = dialog.getByRole('button', { name: 'Stop and deploy' });
  await expect(confirm).toBeEnabled();
  await expect(dialog.getByText(receipt.digest)).toBeHidden();
  await dialog.getByText('Build details').click();
  await expect(dialog.getByText(receipt.digest)).toBeVisible();
  history[0].preparedDigest = '9'.repeat(64);
  await page.clock.fastForward(6_000);
  await expect(dialog).toContainText('registration is no longer current');
  await expect(confirm).toBeDisabled();
  expect(checks).toEqual([{ ...scope, release }]);
  expect(changes).toEqual([{ ...scope, release, fileTransferId: 'transfer', input: { sourceRoot: '/archive/source', storeRoot: '/archive/releases',
    nodeId: node.nodeId, manifestSha256: artifact.manifestSha256, declarationsSha256: artifact.declarationsSha256 } }]);
});

test('previews affected checks and uses the reviewed source and baseline even when HEAD advances', async ({ page, url }) => {
  const reviewed = '8'.repeat(40), base = 'a'.repeat(40);
  let head = reviewed;
  const previews = [], builds = [];
  await stubInventory(page, {
    'OmnitronProject.listStacks': [stack],
    'OmnitronRelease.preflight': { canBuild: true, testSelection: 1, testPreview: 1 },
    'OmnitronRelease.builds': [],
    'OmnitronRelease.previewTests': input => {
      previews.push(input);
      return { projectCommit: head, workspace: 'apps', shallow: false, stackPolicy: 'deferred',
        testPlan: { mode: 'affected', selected: ['compile', 'unit:api'], omitted: ['unit:site'], base, changedPackages: ['apps/api'] } };
    },
    'OmnitronRelease.build': input => {
      builds.push(input);
      return { buildId: 'previewed', request: input, state: 'queued', startedAt: at, phase: 'Waiting', history: [], gates: [], percent: 0 };
    },
  });
  await page.setViewportSize({ width: 360, height: 840 });
  await page.goto(url + path);
  await page.getByRole('button', { name: 'Build release' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('combobox', { name: 'Application tests' }).click();
  await page.getByRole('option', { name: 'Affected tests' }).click();
  await dialog.getByRole('button', { name: 'Preview tests' }).click();
  const preview = dialog.getByRole('region', { name: 'Test preview' });
  await expect(preview.getByText(reviewed)).toBeVisible();
  await expect(preview.getByText(base)).toBeVisible();
  await expect(preview.getByText('Selected · compile, unit:api')).toBeVisible();
  await expect(preview.getByText('Omitted · unit:site')).toBeVisible();
  await expect(preview).toContainText('may require additional checks');
  expect(await dialog.locator('.MuiDialogContent-root').evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBeTruthy();
  expect(builds).toEqual([]);
  expect(previews).toEqual([{ project: 'example', forStack: 'dev', tests: 'affected' }]);
  head = '9'.repeat(40);
  await dialog.getByRole('button', { name: 'Build', exact: true }).click();
  await expect(dialog).toBeHidden();
  expect(builds).toEqual([{ project: 'example', forStack: 'dev', tests: 'affected', projectCommit: reviewed, testBase: base }]);
});

test('separates local application health from preservation drift without a deployment receipt', async ({ page, url }) => {
  let ready = false;
  const reason = 'sample-dev-cache: Container generation or configuration changed since the preservation review.';
  const apps = ['api', 'mail', 'queue', 'search'].map(name => ({ name, node: 'local', status: 'healthy', checks: [] }));
  await stubInventory(page, {
    'OmnitronProject.listStacks': () => [{ name: 'dev', type: 'local', status: ready ? 'running' : 'degraded', nodes: [], config: { type: 'local' },
      apps: apps.map(({ name }) => ({ name, handleKey: 'example/dev/' + name, status: 'online', health: 'healthy' })),
      health: { observedAt: at, status: 'healthy', apps }, infrastructure: { ready, services: {} }, notUp: ready ? [] : [reason] }],
  });
  await page.setViewportSize({ width: 360, height: 840 });
  await page.goto(url + path);
  const card = page.getByRole('region', { name: 'Deployment activity' });
  await expect(card.getByRole('alert')).toContainText('Stack degraded · Infrastructure not ready');
  await expect(card.getByRole('alert')).toContainText(reason);
  await expect(card.getByRole('status')).toHaveText('Applications · 4/4 healthy');
  await expect(card).not.toContainText('Launch confirmed');
  expect(await card.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBeTruthy();
  ready = true;
  await page.getByRole('button', { name: 'Refresh deployments' }).click();
  await expect(card.getByRole('alert')).toHaveCount(0);
  await expect(card.getByRole('status')).toHaveText('Applications · 4/4 healthy');
});

test('reviews a just-finished build before its slower release list refreshes', async ({ page, url }) => {
  const job = { buildId: 'accepted-build', request: { project: 'example', forStack: 'dev' }, state: 'done',
    releaseId: release, manifestSha256: 'a'.repeat(64), startedAt: at, phase: 'Completed work', percent: 100, history: [], gates: [], durationMs: 500 };
  const reviewed = [];
  await stubInventory(page, {
    'OmnitronProject.listStacks': [stack], 'OmnitronRelease.builds': [job],
    'OmnitronRelease.list': { releases: [] },
    'OmnitronRelease.get': { id: release, manifestSha256: job.manifestSha256, complete: true, project: 'example' },
    'OmnitronProject.checkRelease': input => { reviewed.push(input); return { ok: false, because: 'Pending admission' }; },
    'OmnitronProject.startStack': {},
  });
  await page.goto(url + '/projects/example/releases?stack=dev');
  await page.getByRole('button', { name: 'Deploy…' }).click();
  await expect(page.getByRole('dialog')).toContainText('Pending admission');
  expect(reviewed).toEqual([{ project: 'example', stack: 'dev', release }]);
});

for (const width of [360, 1280]) test('keeps a selected build through concurrent activity, review and expiry at ' + width + 'px', async ({ page, url }) => {
  const id = 'example-review-' + 'regional-'.repeat(6) + '202608041224-ababbbbb-dededddd';
  const projectCommit = 'b'.repeat(40);
  const sdkCommit = 'd'.repeat(40);
  const testPlan = { mode: 'affected', base: 'a'.repeat(40), selected: ['compile', 'unit:' + 'api'.repeat(24)],
    omitted: ['unit:web'], changedPackages: ['apps/' + 'application'.repeat(6)] };
  const request = { project: 'example', forStack: 'dev', tests: 'affected', projectCommit, omniCommit: sdkCommit };
  const job = { buildId: '8c4c9fb8-5ab7-4e80-87f2-86e44ebccf69', request, state: 'running',
    startedAt: at, phase: 'Compiling selected applications', percent: 30, history: [], gates: [], durationMs: 500 };
  const built = { ...job, state: 'done', releaseId: id, manifestSha256: 'f'.repeat(64), phase: 'Built selected applications', percent: 100, testPlan };
  const other = { ...job, buildId: 'another-job', phase: 'Other build in progress', startedAt: '2026-08-04T12:25:00Z' };
  const requests = [], reviewed = [];
  let jobs = [];
  await stubInventory(page, {
    'OmnitronProject.listStacks': [stack], 'OmnitronProject.getDeployProgress': [],
    'OmnitronRelease.list': { releases: [] },
    'OmnitronRelease.preflight': { testSelection: 1, canBuild: true },
    'OmnitronRelease.builds': () => jobs,
    'OmnitronRelease.build': input => { requests.push(input); jobs = [other, job]; return job; },
    'OmnitronRelease.get': ({ id: requested }) => ({ id: requested, manifestSha256: built.manifestSha256, complete: true,
      project: 'example', projectCommit, omniCommit: sdkCommit, statics: { stack: 'dev' }, testPlan }),
    'OmnitronProject.checkRelease': input => { reviewed.push(input); return { ok: false, because: 'Awaiting receiver confirmation' }; },
    'OmnitronProject.startStack': {},
  });
  const fits = locator => expect.poll(() => locator.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBeTruthy();
  await page.setViewportSize({ width, height: 840 });
  await page.goto(url + path);
  await page.getByRole('button', { name: 'Build release' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('Project commit').fill(projectCommit);
  await dialog.getByLabel('Framework commit').fill(sdkCommit);
  await dialog.getByRole('combobox', { name: 'Application tests' }).click();
  await page.getByRole('option', { name: 'Affected tests' }).click();
  await expect(dialog.getByLabel('Compare with')).toHaveAttribute('placeholder', 'Selected release on dev');
  await fits(dialog.locator('.MuiDialogContent-root'));
  await dialog.getByRole('button', { name: 'Build', exact: true }).click();
  const card = page.getByRole('region', { name: 'Deployment activity' });
  await expect(card).toContainText(job.phase);
  expect(requests).toEqual([request]);
  expect(new URL(page.url()).searchParams.get('activity')).toBe('build/' + job.buildId);
  await expect(card).not.toContainText(other.phase);
  jobs = [other, built];
  await page.getByRole('button', { name: 'Refresh deployments' }).click();
  await expect(card).toContainText(built.phase);
  await card.getByText('Affected tests · 1 omitted · 2 selected').click();
  await expect(card.getByText(testPlan.base)).toBeVisible();
  await fits(card);
  await fits(card.getByText('project ' + projectCommit, { exact: true }));
  await fits(card.getByText('omni ' + sdkCommit, { exact: true }));
  await page.getByRole('combobox', { name: 'Release or build' }).click();
  await fits(page.getByRole('option', { name: new RegExp(id) }));
  await page.keyboard.press('Escape');
  await fits(page.locator('html'));
  await page.reload();
  await expect(card).toContainText(built.phase);
  await card.getByRole('button', { name: 'Deploy…' }).click();
  await expect(dialog).toContainText('Awaiting receiver confirmation');
  expect(reviewed).toEqual([{ project: 'example', stack: 'dev', release: id }]);
  await expect(dialog.getByRole('button', { name: 'Deploy' })).toBeDisabled();
  await fits(dialog.locator('.MuiDialogContent-root'));
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  jobs = [other];
  await page.getByRole('button', { name: 'Refresh deployments' }).click();
  await expect(card).toContainText('Selected activity has no retained record');
  await expect(card).not.toContainText(other.phase);
  await expect(card.getByRole('button', { name: 'Deploy…' })).toHaveCount(0);
});

const preparation = { project: 'example', stack: 'dev', release, nodeId: node.nodeId, manifestSha256: 'a'.repeat(64),
  attemptId: 'prepare-one', startedAt: at, finishedAt: at, state: 'refused', reason: 'Previous installation is still recorded.',
  fileTransferId: 'transfer-for-release', producer: { builtAt: at, gates: [{ name: 'compile', status: 'passed' }], logs: ['gates.log', 'gate-logs/compile.log'] } };

for (const width of [390, 1280]) test('shows completed delivery and blocked registration in one deployment at ' + width + 'px', async ({ page, url }) => {
  const logs = [];
  let sourceAvailable = true;
  await stubInventory(page, {
    'OmnitronProject.listStacks': [stack], 'OmnitronProject.getDeployProgress': [],
    'OmnitronProject.listRemoteReleasePreparations': () => sourceAvailable ? [preparation] : new Error('Controller is reconnecting'),
    'OmnitronFiles.stackNodeTransfers': { nodeId: node.nodeId, transfers: [
      { id: 'transfer-for-release', state: 'completed', phase: 'publishing', bytes: 512, totalBytes: 512,
        completedFiles: 3, totalFiles: 3, updatedAt: at },
      { id: 'other-project', state: 'running', phase: 'transferring', bytes: 4, totalBytes: 8, updatedAt: at },
    ] },
    'OmnitronProject.readRemoteReleasePreparationLog': input => {
      logs.push(input);
      return { name: input.name, bytes: 34, tail: input.name === 'gates.log' ? 'Build checks passed' : 'Compiler finished' };
    },
  });
  await page.setViewportSize({ width, height: 880 });
  await page.goto(url + path);
  const activity = page.getByRole('region', { name: 'Deployment activity' });
  await expect(activity.getByRole('heading', { name: node.label })).toBeVisible();
  await expect(activity).toContainText('Registration blocked');
  await expect(activity.getByRole('alert')).toContainText(preparation.reason);
  await expect(activity.getByRole('tab', { name: 'Launch · No report' })).toHaveAttribute('aria-selected', 'false');
  await activity.getByRole('tab', { name: 'Delivery · Complete' }).click();
  await expect(activity.getByRole('tabpanel')).toContainText('3 / 3 files');
  await expect(activity).not.toContainText('other-project');
  await activity.getByRole('tab', { name: 'Build · Built' }).click();
  await expect(activity.getByLabel('Saved build output')).toHaveText('Build checks passed');
  await activity.getByRole('combobox', { name: 'Build log' }).click();
  await page.getByRole('option', { name: 'gate-logs/compile.log' }).click();
  await expect(activity.getByLabel('Saved build output')).toHaveText('Compiler finished');
  expect(logs.at(-1)).toMatchObject({ project: 'example', stack: 'dev', attemptId: preparation.attemptId, name: 'gate-logs/compile.log' });
  await activity.getByRole('button', { name: 'Follow current stage' }).click();
  await expect(activity.getByRole('tab', { name: 'Registration · Blocked' })).toHaveAttribute('aria-selected', 'true');
  sourceAvailable = false;
  await page.getByRole('button', { name: 'Refresh deployments' }).click();
  await expect(activity).toContainText('Updates unavailable');
  await expect(activity).toContainText(preparation.reason);
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBeTruthy();
});

test('shows confirmed health, the original failed request and launch output in the saved deployment', async ({ page, url }) => {
  const apps = Array.from({ length: 6 }, (_, i) => ({ name: 'service-' + i, generation: 'generation-' + i,
    handle: 'example/runtime/service-' + i, pid: 100 + i, health: 'healthy' }));
  const confirmation = { id: release, manifestSha256: preparation.manifestSha256, nodeId: node.nodeId, node: node.host + ':9700',
    confirmedAt: at, observedAt: at, startAfter: '2026-08-04T12:22:00Z', apps };
  let observed = true;
  let workerHealth = 'healthy';
  let infrastructureReady = true;
  const reason = 'Container generation or configuration changed since the preservation review.';
  await stubInventory(page, {
    'OmnitronProject.listStacks': () => [{ ...stack, launchConfirmation: confirmation, selectedRelease: { id: release, manifestSha256: preparation.manifestSha256 },
      status: infrastructureReady ? 'running' : 'degraded',
      infrastructure: { ready: infrastructureReady, services: {}, ...(!infrastructureReady && { preservationIssues: [
        { code: 'infrastructure.preservation-drift', state: 'blocked', resource: 'sample-dev-cache', message: reason },
      ] }) },
      placements: [{ nodeKey: confirmation.node, appsObserved: observed, apps: apps.map(app => ({ name: app.name, expected: true, process: app })) }],
      health: { observedAt: new Date().toISOString(), apps: apps.map((app, index) => ({ name: app.name, node: confirmation.node, status: index === 0 ? workerHealth : 'healthy' })) } }],
    'OmnitronProject.listRemoteReleasePreparations': [{ ...preparation, state: 'prepared', reason: undefined }],
    'OmnitronProject.getReleaseLaunchAttempts': { attempts: [{ id: 'initial', outcome: 'failed', at, message: 'Registration reply unavailable' }], next: null },
    'OmnitronProject.getDeployProgress': [{ operationId: 'earlier', project: 'example', stack: 'dev', releaseId: release,
      manifestSha256: preparation.manifestSha256, node: confirmation.node, app: apps[0].name, at, status: 'unconfirmed', message: 'Waiting for the owner', progress: 85 }],
    'OmnitronProject.getReleaseStartupLogs': input => ({
      entries: input.nodeId === node.nodeId && input.id === confirmation.id && input.manifestSha256 === confirmation.manifestSha256
        ? [{ app: apps[0].handle, timestamp: at, level: 'info', message: input.before ? 'Starting worker' : 'Ready to serve' }] : [],
      earlier: input.before ? null : { timestamp: at, id: 'row-200' },
    }),
    'OmnitronProject.readRemoteReleasePreparationLog': () => ({ name: 'gates.log', bytes: 16, tail: 'Producer finished' }),
  });
  await page.goto(url + path + '&activity=preparation%2Fprepare-one');
  const card = page.getByRole('region', { name: 'Deployment activity' });
  const badge = card.getByRole('status').filter({ hasText: /\d\/6 healthy/ });
  await expect(badge).toHaveText('6/6 healthy');
  await expect(card.getByRole('tab', { name: 'Launch · Launch confirmed' })).toHaveAttribute('aria-selected', 'true');
  await expect(card).toContainText('Registration reply unavailable');
  await expect(card.getByText('Waiting for the owner', { exact: true })).toBeHidden();
  await card.getByText('Transfer reports before launch confirmation (1)', { exact: true }).click();
  await expect(card.getByText('Unconfirmed at the time', { exact: true })).toBeVisible();
  await expect(card.getByText('Waiting for the owner', { exact: true })).toBeVisible();
  await expect(card).toContainText('Ready to serve');
  await card.getByRole('button', { name: 'Earlier output' }).click();
  await expect(card).toContainText('Starting worker');
  await card.getByRole('button', { name: 'Later output' }).click();
  await expect(card).toContainText('Ready to serve');
  await card.getByRole('tab', { name: 'Build · Built' }).click();
  await expect(card.getByLabel('Saved build output')).toHaveText('Producer finished');
  const refresh = page.getByRole('button', { name: 'Refresh deployments' });
  infrastructureReady = false;
  await refresh.click();
  await expect(card).toContainText('Stack degraded · Infrastructure not ready');
  await expect(card).toContainText('sample-dev-cache: ' + reason);
  await expect(badge).toHaveText('Applications · 6/6 healthy');
  await expect(badge).not.toHaveClass(/MuiChip-colorSuccess/);
  await expect(card.getByRole('tab', { name: 'Launch · Launch confirmed' })).toHaveCount(0);
  infrastructureReady = true;
  await refresh.click();
  await expect(card).not.toContainText(reason);
  await expect(badge).toHaveText('6/6 healthy');
  workerHealth = 'unhealthy';
  await refresh.click();
  await expect(badge).toHaveText('5/6 healthy');
  observed = false;
  await refresh.click();
  await expect(badge).toHaveText('6/6 healthy at confirmation');
  workerHealth = 'healthy';
  observed = true;
  await refresh.click();
  await expect(badge).toHaveText('6/6 healthy');
});

test('keeps a live producer log still while reading and resumes at the latest output', async ({ page, url }) => {
  let output = 'first build line';
  const run = { id: 'producer-run', pipelineId: 'build-pipeline', status: 'running', startedAt: at, completedAt: null,
    triggeredBy: 'operator', activity: { kind: 'build', project: 'example', stack: 'dev', nodeId: 'builder',
      projectCommit: 'a'.repeat(40), omniCommit: 'b'.repeat(40) } };
  await stubInventory(page, {
    'OmnitronProject.listStacks': [stack], 'OmnitronProject.getDeployProgress': [],
    'OmnitronPipelines.listWorkspace': { definitions: [], runs: [run] },
    'OmnitronPipelines.getRunStatus': () => ({ ...run, steps: [{ name: 'compile', status: 'running', duration: 50, output }] }),
  });
  await page.goto(url + path);
  const activity = page.getByRole('region', { name: 'Deployment activity' });
  await expect(activity.getByLabel('compile stdout', { exact: true })).toHaveText(output);
  await activity.getByRole('button', { name: 'Pause compile stdout' }).click();
  const updated = page.waitForResponse(async response => response.url().endsWith('/netron/invoke') &&
    response.request().postDataJSON()?.method === 'getRunStatus' && (await response.text()).includes('second build line'));
  output += '\nsecond build line';
  await updated;
  await expect(activity.getByLabel('compile stdout', { exact: true })).toHaveText('first build line');
  await activity.getByRole('button', { name: 'Resume compile stdout' }).click();
  await expect(activity.getByLabel('compile stdout', { exact: true })).toContainText('second build line');
});
