// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

const rpc = vi.hoisted(() => ({ check: vi.fn(), list: vi.fn(), start: vi.fn(), progress: vi.fn(), refresh: vi.fn(), can: vi.fn(), stacks: vi.fn() }));
vi.mock('src/auth/access', () => ({ useAccess: () => ({ can: rpc.can, snapshot: { userId: 'operator' } }) }));
vi.mock('src/netron/client', () => ({ invokeStackLifecycle: rpc.check, daemonClient: { invoke: rpc.refresh }, project: { getDeployProgress: rpc.progress } }));
vi.mock('src/netron/release-wire', () => ({ releaseApi: { list: rpc.list } }));
const readErrors = vi.hoisted(() => ({} as Record<string, string>));
const sampleStacks = vi.hoisted(() => [{ name: 'test', type: 'remote', status: 'running', infrastructureMode: 'reconcile' }]);
const pendingOps = vi.hoisted(() => ({} as Record<string, string>));
vi.mock('src/stores/project.store', () => {
  const state = {
    stacksByProject: { sample: sampleStacks,
      second: [{ name: 'test', type: 'remote', status: 'running', infrastructureMode: 'reconcile' }],
      retained: [{ name: 'test', type: 'local', status: 'running', infrastructureMode: 'preserve' }] },
    stackReadErrors: readErrors, pendingOps, startStack: rpc.start, fetchStacks: rpc.stacks,
  };
  return { useProjectStore: Object.assign((select: (value: typeof state) => unknown) => select(state), { getState: () => state }) };
});
const { DeployReleaseDialog } = await import('../../webapp/src/components/deploy-release-dialog');
afterEach(() => {
  sessionStorage.clear();
  cleanup(); vi.resetAllMocks(); delete readErrors.sample; delete pendingOps['sample/test'];
  sampleStacks[0] = { ...sampleStacks[0]!, status: 'running' };
});

it.each(['prepared', 'nodeId', 'release', 'stack', 'project', 'digest'])('blocks review when the issuer %s no longer matches', async field => {
  const prepared = { release: 'external', project: 'sample', stack: 'test', prepared: 'a'.repeat(64), nodeId: 'receiver', issuer: 'builder',
    projectCommit: 'c'.repeat(40), omniCommit: 'd'.repeat(40), runId: 'run-1', testScope: 'f'.repeat(64),
    manifestSha256: '7'.repeat(64), declarationsSha256: '9'.repeat(64) };
  rpc.can.mockReturnValue(true);
  rpc.check.mockResolvedValue({ ok: true, deployment: { ...prepared, digest: '0'.repeat(64), [field]: 'other' } });
  render(<MemoryRouter><DeployReleaseDialog project="sample" stack="test" open onClose={vi.fn()} release={null} prepared={prepared} /></MemoryRouter>);
  await screen.findByText(/does not match the prepared source/);
  expect(screen.queryByRole('button', { name: 'Stop and deploy' })).toBeNull();
  expect(screen.getByRole('button', { name: 'Deploy' }).hasAttribute('disabled')).toBe(true);
  expect(rpc.list).not.toHaveBeenCalled();
  expect(rpc.start).not.toHaveBeenCalled();
});

it('explains an additive history refusal before allowing a deployment', async () => {
  rpc.can.mockReturnValue(true);
  rpc.list.mockResolvedValue({ releases: [] });
  rpc.check.mockResolvedValue({ ok: false, state: 'replacement-unavailable', because: 'Return release predates 003.sql',
    migrationHistory: { kind: 'added-migrations', total: 1, entries: ['003.sql'] } });
  render(renderRelease());
  fireEvent.change(screen.getByRole('combobox', { name: 'Release ID' }), { target: { value: 'changed-release' } });
  expect(await screen.findByText(/test the candidate on an isolated copy/i)).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Stop and deploy' })).toBeNull();
  expect(rpc.start).not.toHaveBeenCalled();
});

it('reads the explicit native verify run while keeping production deployment withheld', async () => {
  rpc.can.mockImplementation(permission => ['OmnitronProject.inspectFirstWrite', 'OmnitronProject.prepareRehearsal', 'OmnitronProject.rehearseMigrations'].includes(permission));
  rpc.list.mockResolvedValue({ releases: [] });
  rpc.check.mockResolvedValueOnce({ ok: false, state: 'replacement-unavailable', because: 'Unproven first write',
    migrationHistory: { kind: 'added-migrations', total: 1, entries: ['003.sql'] } });
  rpc.check.mockResolvedValueOnce({ writeAdmission: 'withheld', owner: { nodeId: 'source', phase: 'stopped', revision: 8,
    apps: [{ name: 'sample/prod/main', generation: 'launch-3', artifactSha256: 'a'.repeat(64) }] },
    physical: { state: 'verified-closed-copy', evidence: { verifyRunId: 'verify-id', sourceStop: 'exact-stop', receiver: { nodeId: 'replica' }, proofDigest: 'b'.repeat(64) } },
    missing: [{ authority: 'writer-fence', reason: 'Data owners have not fenced external writers.' }] });
  render(renderRelease());
  fireEvent.change(screen.getByRole('combobox', { name: 'Release ID' }), { target: { value: 'new' } });
  const run = await screen.findByLabelText('Physical verify run ID (optional)');
  expect(rpc.check).toHaveBeenCalledTimes(1);
  fireEvent.change(run, { target: { value: 'verify-id' } });
  fireEvent.click(screen.getByRole('button', { name: 'Inspect first-write admission' }));
  expect(await screen.findByText(/Closed copy verified on replica at stop exact-stop/)).toBeTruthy();
  expect(screen.getByText(/Data owners have not fenced external writers/)).toBeTruthy();
  expect(rpc.check).toHaveBeenLastCalledWith('inspectFirstWrite', { project: 'sample', stack: 'test', release: 'new', verifyRunId: 'verify-id' });
  const plan = { operationId:'operation-id', digest:'a'.repeat(64), logicalBytes:40, manifestSha256:'b'.repeat(64), receiver:{nodeId:'replica'} };
  rpc.check.mockResolvedValueOnce({state:'awaiting-confirmation',plan});
  fireEvent.click(screen.getByRole('button', {name:'Review private data copies'}));
  const confirm = await screen.findByRole('button', {name:'Prepare reviewed private copies'});
  expect(rpc.check).toHaveBeenLastCalledWith('prepareRehearsal', {project:'sample',stack:'test',release:'new',verifyRunId:'verify-id',operationId:expect.any(String)});
  const confirmation = { project:'sample',stack:'test',release:'new',verifyRunId:'verify-id',operationId:plan.operationId,review:plan.digest };
  rpc.check.mockRejectedValueOnce(Error('Receiver acknowledgement lost'));
  fireEvent.click(confirm);
  await screen.findByText('Receiver acknowledgement lost');
  expect(rpc.check).toHaveBeenLastCalledWith('prepareRehearsal',confirmation);
  rpc.check.mockResolvedValueOnce({state:'prepared',plan,receipt:{ copies:[{tag:'postgres-data',device:'2',inode:'4',generation:'b'.repeat(64)}] }});
  fireEvent.click(confirm);
  await screen.findByText(/Private data pair prepared/);
  expect(rpc.check).toHaveBeenLastCalledWith('prepareRehearsal',confirmation);
  expect(screen.getByRole('button', { name: 'Deploy' }).hasAttribute('disabled')).toBe(true);
  const trial = { database:'ledger', archiveSha256:'f'.repeat(64), added:['002_capture'], digest:'e'.repeat(64) };
  const request = { project:'sample',stack:'test',release:'new',operationId:plan.operationId,app:'ledger' };
  fireEvent.change(screen.getByLabelText('Migration application'), {target:{value:'ledger'}});
  rpc.check.mockResolvedValueOnce({state:'awaiting-confirmation',plan:trial});
  fireEvent.click(screen.getByRole('button',{name:'Review migration rehearsal'}));
  const execute = await screen.findByRole('button',{name:'Run reviewed migrations on private copy'});
  expect(rpc.check).toHaveBeenLastCalledWith('rehearseMigrations',request);
  rpc.check.mockRejectedValueOnce(Error('Migration acknowledgement lost'));
  fireEvent.click(execute);
  await screen.findByText('Migration acknowledgement lost');
  expect(rpc.check).toHaveBeenLastCalledWith('rehearseMigrations',{...request,review:trial.digest});
  rpc.check.mockResolvedValueOnce({state:'verified',plan:trial,receipt:{after:[{name:'002_capture'}]}});
  fireEvent.click(screen.getByRole('button',{name:'Read migration rehearsal'}));
  await screen.findByText(/Verified 1 migrations/);
  expect(rpc.check).toHaveBeenLastCalledWith('rehearseMigrations',request);
  expect(screen.queryByRole('button',{name:'Run reviewed migrations on private copy'})).toBeNull();
  fireEvent.change(run, { target: { value: 'another-id' } });
  expect(screen.queryByText(/Closed copy verified/)).toBeNull();
  expect(rpc.start).not.toHaveBeenCalled();
});

it('discards an unfinished first-write inspection when the operator selects another release', async () => {
  rpc.can.mockReturnValue(true);
  rpc.list.mockResolvedValue({ releases: [] });
  const refused = { ok: false, state: 'replacement-unavailable', because: 'Return unavailable',
    migrationHistory: { kind: 'added-migrations', total: 1, entries: ['002.sql'] } };
  let finish!: (value: unknown) => void;
  rpc.check.mockImplementation(method => method === 'checkRelease' ? Promise.resolve(refused) : new Promise(resolve => { finish = resolve; }));
  render(renderRelease());
  const release = screen.getByRole('combobox', { name: 'Release ID' });
  fireEvent.change(release, { target: { value: 'first' } });
  fireEvent.click(await screen.findByRole('button', { name: 'Inspect first-write admission' }));
  fireEvent.change(release, { target: { value: 'second' } });
  await screen.findByRole('button', { name: 'Inspect first-write admission' });
  finish({ writeAdmission: 'withheld', owner: { nodeId: 'former-owner', apps: [] }, physical: { state: 'unverified', reason: 'former result' }, missing: [] });
  await waitFor(() => expect(rpc.check).toHaveBeenCalledWith('checkRelease', { project: 'sample', stack: 'test', release: 'second' }));
  expect(screen.queryByText('former result')).toBeNull();
  expect(screen.getByRole('button', { name: 'Deploy' }).hasAttribute('disabled')).toBe(true);
  expect(rpc.start).not.toHaveBeenCalled();
});

it.each([true, false])('uses the reviewed node and checks the administrator grant before a full stop (allowed=%s)', async allowed => {
  const digest = 'a'.repeat(64);
  rpc.can.mockImplementation((permission: string) => permission === 'OmnitronProject.deployReviewedRelease' && allowed);
  rpc.list.mockResolvedValue({ releases: [] });
  rpc.progress.mockResolvedValue([]);
  rpc.check.mockResolvedValue({ ok: true, deployment: { digest, nodeId: 'receiver', rollback: { release: 'previous-release' },
    stop: { applications: ['main'], containers: ['db'] } } });
  rpc.start.mockResolvedValue({ state: 'confirmed' });
  render(renderRelease());
  fireEvent.change(screen.getByRole('combobox', { name: 'Release ID' }), { target: { value: 'second-release' } });
  const apply = await screen.findByRole('button', { name: 'Stop and deploy' });
  expect(screen.getByText('receiver')).toBeTruthy();
  expect(screen.getByText(/Verified return release.*previous-release/)).toBeTruthy();
  expect(apply.hasAttribute('disabled')).toBe(!allowed);
  expect(rpc.start).not.toHaveBeenCalled();
  fireEvent.click(apply);
  if (allowed) {
    await waitFor(() => expect(rpc.start).toHaveBeenCalledExactlyOnceWith('sample', 'test',
      { release: 'second-release', deploymentReview: digest }));
  } else {
    expect(screen.getByText(/administrator must confirm/i)).toBeTruthy();
    expect(rpc.start).not.toHaveBeenCalled();
  }
});

it('accepts an external release ID, fetches on request and requires a separate deployment action', async () => {
  rpc.list.mockResolvedValue({ releases: [] });
  rpc.progress.mockResolvedValue([]);
  rpc.check.mockResolvedValueOnce({ ok: false, state: 'missing', because: 'Release is absent from this controller' });
  let confirm!: (reply: { ok: boolean; because: string }) => void;
  rpc.check.mockReturnValueOnce(new Promise(resolve => { confirm = resolve; }));
  render(<MemoryRouter><DeployReleaseDialog open onClose={vi.fn()} project="sample" stack="test" release={null} /></MemoryRouter>);
  fireEvent.change(screen.getByRole('combobox', { name: 'Release ID' }), { target: { value: 'sample-123' } });
  const fetch = await screen.findByRole('button', { name: 'Fetch and verify' });
  expect(rpc.check).toHaveBeenCalledWith('checkRelease', { project: 'sample', stack: 'test', release: 'sample-123' });
  fireEvent.click(fetch);
  expect(screen.getByRole('status').textContent).toContain('Preparing');
  expect(rpc.check).toHaveBeenLastCalledWith('checkRelease', { project: 'sample', stack: 'test', release: 'sample-123', prepare: true });
  confirm({ ok: true, because: 'Ready for test' });
  const deploy = await screen.findByRole('button', { name: 'Deploy' });
  expect(deploy.hasAttribute('disabled')).toBe(false);
  expect(rpc.start).not.toHaveBeenCalled();
  rpc.start.mockResolvedValue({ state: 'failed', message: 'Node unreachable' });
  fireEvent.click(deploy);
  await waitFor(() => expect(rpc.start).toHaveBeenCalledWith('sample', 'test', { release: 'sample-123' }));
  expect(await screen.findByText('Node unreachable')).toBeTruthy();
});

it('reopens a pending deployment with the original confirmation', async () => {
  const digest = 'd'.repeat(64);
  rpc.can.mockReturnValue(true);
  rpc.list.mockResolvedValue({ releases: [] });
  rpc.progress.mockResolvedValue([]);
  rpc.check.mockResolvedValue({ ok: true, deploymentPhase: 'starting', deployment: {
    digest, nodeId: 'receiver', rollback: { release: 'previous' }, stop: { applications: ['main'], containers: [] },
  } });
  rpc.start.mockResolvedValue({ state: 'confirmed' });
  render(renderRelease());
  fireEvent.change(screen.getByRole('combobox', { name: 'Release ID' }), { target: { value: 'second' } });
  fireEvent.click(await screen.findByRole('button', { name: 'Continue deployment' }));
  await waitFor(() => expect(rpc.start).toHaveBeenCalledExactlyOnceWith('sample', 'test', { release: 'second', deploymentReview: digest }));
});

it('opens the same submitted review for inspection after losing its reply and reopening the dialog', async () => {
  rpc.can.mockReturnValue(true);
  rpc.list.mockResolvedValue({ releases: [] });
  rpc.progress.mockResolvedValue([]);
  rpc.start.mockResolvedValue({ state: 'unconfirmed', message: 'Receipt not available' });
  rpc.check.mockResolvedValue({ ok: true, deploymentPhase: 'starting', deployment: {
    digest: 'd'.repeat(64), nodeId: 'receiver', rollback: { release: 'previous' }, stop: { applications: ['main'], containers: [] },
  } });
  function enter() {
    const view = render(renderRelease());
    fireEvent.change(screen.getByRole('combobox', { name: 'Release ID' }), { target: { value: 'second' } });
    return view;
  }
  const view = enter();
  fireEvent.click(await screen.findByRole('button', { name: 'Continue deployment' }));
  await screen.findByText('Receipt not available');
  view.unmount();
  enter();
  await screen.findByText(/already submitted in this tab/);
  expect(screen.queryByRole('button', { name: 'Continue deployment' })).toBeNull();
  expect(screen.getByRole('link', { name: 'Inspect stack' })).toBeTruthy();
  expect(rpc.start).toHaveBeenCalledOnce();
});

const requiresDeclarations = {
  ok: false, state: 'requires-stop', declarations: 'refresh-required', because: 'The target is running',
  declarationReason: 'Verified declarations are missing for app api.',
};
const renderRelease = (project = 'sample') => <MemoryRouter><DeployReleaseDialog open onClose={vi.fn()} project={project} stack="test" release={null} /></MemoryRouter>;

it('drops a reviewed release on a failed inventory read and checks again after refresh', async () => {
  rpc.can.mockReturnValue(false);
  rpc.list.mockResolvedValue({ releases: [] });
  rpc.check.mockResolvedValueOnce({ ok: true, because: 'Original decision' })
    .mockResolvedValueOnce({ ok: false, because: 'Target changed' });
  const { rerender } = render(renderRelease());
  fireEvent.change(screen.getByRole('combobox', { name: 'Release ID' }), { target: { value: 'demo' } });
  await screen.findByText('Original decision');
  const deploy = screen.getByRole('button', { name: 'Deploy' });
  expect(deploy.hasAttribute('disabled')).toBe(false);
  readErrors.sample = 'Offline';
  fireEvent.click(deploy);
  expect(rpc.start).not.toHaveBeenCalled();
  rerender(renderRelease());
  expect(deploy.hasAttribute('disabled')).toBe(true);
  expect(screen.queryByText('Original decision')).toBeNull();
  delete readErrors.sample;
  rerender(renderRelease());
  await screen.findByText('Target changed');
  expect(deploy.hasAttribute('disabled')).toBe(true);
  expect(rpc.check).toHaveBeenCalledTimes(2);
});

it.each(['starting', 'stopping', 'resuming', 'running'])('withdraws an unsubmitted review on a fresh %s observation', async transition => {
  rpc.can.mockReturnValue(false);
  rpc.list.mockResolvedValue({ releases: [] });
  rpc.check.mockResolvedValueOnce({ ok: true, because: 'Stopped stack decision' })
    .mockResolvedValueOnce({ ok: true, because: 'Running stack decision' });
  sampleStacks[0] = { ...sampleStacks[0]!, status: 'stopped' };
  const { rerender } = render(renderRelease());
  fireEvent.change(screen.getByRole('combobox', { name: 'Release ID' }), { target: { value: 'demo' } });
  await screen.findByText('Stopped stack decision');
  if (transition === 'resuming') pendingOps['sample/test'] = transition;
  else sampleStacks[0] = { ...sampleStacks[0]!, status: transition };
  rerender(renderRelease());
  expect(screen.queryByText('Stopped stack decision')).toBeNull();
  const deploy = screen.getByRole('button', { name: 'Deploy' });
  expect(deploy.hasAttribute('disabled')).toBe(true);
  fireEvent.click(deploy);
  expect(rpc.start).not.toHaveBeenCalled();
  delete pendingOps['sample/test'];
  sampleStacks[0] = { ...sampleStacks[0]!, status: 'running' };
  rerender(renderRelease());
  await screen.findByText('Running stack decision');
  expect(screen.getByRole('button', { name: 'Deploy' }).hasAttribute('disabled')).toBe(false);
  expect(rpc.check).toHaveBeenCalledTimes(2);
});

it('keeps the submitted deployment observable if a later inventory read fails', async () => {
  rpc.can.mockReturnValue(false);
  rpc.list.mockResolvedValue({ releases: [] });
  rpc.check.mockResolvedValue({ ok: true, because: 'Ready to deploy' });
  rpc.progress.mockResolvedValue([]);
  let finish!: (result: unknown) => void;
  rpc.start.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
  const { rerender } = render(renderRelease());
  fireEvent.change(screen.getByRole('combobox', { name: 'Release ID' }), { target: { value: 'demo' } });
  await screen.findByText('Ready to deploy');
  fireEvent.click(screen.getByRole('button', { name: 'Deploy' }));
  await waitFor(() => expect(rpc.start).toHaveBeenCalledOnce());
  sampleStacks[0] = { ...sampleStacks[0]!, status: 'starting' };
  pendingOps['sample/test'] = 'starting';
  rerender(renderRelease());
  expect(screen.getByRole('button', { name: 'Deploying…' }).hasAttribute('disabled')).toBe(true);
  readErrors.sample = 'Offline';
  rerender(renderRelease());
  expect(screen.getByRole('button', { name: 'Deploying…' }).hasAttribute('disabled')).toBe(true);
  finish({ state: 'unconfirmed', message: 'No receipt arrived' });
  await screen.findByRole('link', { name: 'Inspect stack' });
  expect(screen.getByText('No receipt arrived')).toBeTruthy();
  expect(rpc.start).toHaveBeenCalledOnce();
});

it('follows an unconfirmed deployment by review and generation, refreshing the workspace exactly once', async () => {
  const original = sampleStacks[0]!;
  const nodeId = 'receiver', release = 'catalog-v2', digest = 'a'.repeat(64), manifestSha256 = 'b'.repeat(64);
  const prepared = { nodeId, project: 'sample', stack: 'test', runId: 'run-1', issuer: 'build', release,
    prepared: 'c'.repeat(64), projectCommit: '1'.repeat(40), omniCommit: '2'.repeat(40),
    manifestSha256, declarationsSha256: '3'.repeat(64), testScope: '4'.repeat(64) };
  const instance = { name: 'app', handleKey: 'app-01', pid: 6, generation: 'current', status: 'online' };
  const current = {
    ...original, apps: [instance], selectedRelease: { id: release, manifestSha256 },
    placements: [{ nodeKey: 'receiver-key', appsObserved: true, apps: [{ name: 'app', expected: true,
      process: { ...instance, name: 'app-01' } }] }],
    deploymentOperation: { review: digest, nodeId, release, rollbackRelease: 'previous', phase: 'confirmed', manifestSha256 },
    launchConfirmation: { id: release, manifestSha256, nodeId, node: 'receiver-key', confirmedAt: '2027-01-02T01:00:00Z',
      apps: [{ name: 'app', handle: 'app-01', pid: 6, generation: 'current' }] },
  };
  rpc.can.mockReturnValue(true);
  rpc.check.mockResolvedValue({ ok: true, deployment: { ...prepared, digest, rollback: { release: 'previous' },
    stop: { applications: ['app'], containers: [] } } });
  rpc.start.mockResolvedValue({ state: 'unconfirmed', message: 'Reply lost' });
  rpc.progress.mockResolvedValue([]);
  const confirmed = vi.fn();
  const dialog = () => <MemoryRouter><DeployReleaseDialog open project="sample" stack="test" release={null}
    prepared={prepared} onConfirmed={confirmed} onClose={vi.fn()} /></MemoryRouter>;
  const view = render(dialog());
  try {
    rpc.stacks.mockResolvedValue(null);
    fireEvent.click(await screen.findByRole('button', { name: 'Stop and deploy' }));
    await screen.findByText(/Its launch outcome is still unknown/);
    expect(screen.getByRole('timer').textContent).toContain('Since submission');
    expect(screen.queryByRole('button', { name: 'Stop and deploy' })).toBeNull();
    const read = async (stack: typeof current) => {
      sampleStacks[0] = stack;
      rpc.stacks.mockResolvedValue([stack]);
      view.rerender(dialog());
      const before = rpc.stacks.mock.calls.length;
      fireEvent.click(screen.getByRole('button', { name: 'Check launch status' }));
      await waitFor(() => expect(rpc.stacks).toHaveBeenCalledTimes(before + 1));
    };
    await read({ ...current, deploymentOperation: { ...current.deploymentOperation, review: 'e'.repeat(64) } });
    expect(confirmed).not.toHaveBeenCalled();
    expect(screen.queryByText(/Launch recorded/)).toBeNull();
    await read({ ...current, deploymentOperation: { ...current.deploymentOperation, phase: 'starting' } });
    expect(screen.getByText('Starting applications')).toBeTruthy();
    await read({ ...current, deploymentOperation: { ...current.deploymentOperation, nodeId: 'elsewhere' } });
    await read({ ...current, deploymentOperation: { ...current.deploymentOperation, manifestSha256: 'f'.repeat(64) } });
    await read({ ...current, apps: [{ ...instance, generation: 'different' }] });
    expect(confirmed).not.toHaveBeenCalled();
    await read(current);
    await waitFor(() => expect(confirmed).toHaveBeenCalledOnce());
    await read(current);
    expect(confirmed).toHaveBeenCalledOnce();
    expect(rpc.start).toHaveBeenCalledExactlyOnceWith('sample', 'test', { release, deploymentReview: digest });
  } finally { sampleStacks[0] = original; }
});

it.each([false, true])('shows the exact preservation refusal and keeps reconciliation a separate choice (partial=%s)', async partial => {
  rpc.can.mockImplementation(permission => permission === 'OmnitronProject.reviewStackStart');
  rpc.list.mockResolvedValue({ releases: [] });
  rpc.progress.mockResolvedValue([]);
  rpc.start.mockResolvedValue({ state: 'confirmed' });
  const scope = { project: 'sample', stack: 'test', release: 'current' };
  const targets = [{ node: 'east', reason: 'Host identity unavailable' }, ...(partial ? [{ node: 'west', applicationOnly: true }] : [])];
  rpc.check.mockResolvedValueOnce({ ok: true, because: 'Release accepted' })
    .mockResolvedValueOnce({ ...scope, selection: { release: scope.release }, protocol: 1, infrastructure: 'preserve', digest: null, targets });
  render(renderRelease());
  fireEvent.change(screen.getByRole('combobox', { name: 'Release ID' }), { target: { value: scope.release } });
  await screen.findByText('Infrastructure preservation ' + (partial ? 'partial · 1/2' : 'blocked · 0/1') + ' targets verified');
  expect(screen.getByText('east: Host identity unavailable')).toBeTruthy();
  expect(screen.getByText(/may replace resources/)).toBeTruthy();
  expect(rpc.check.mock.calls).toEqual([['checkRelease', scope], ['reviewStackStart', { ...scope, infrastructure: 'preserve' }]]);
  expect(rpc.start).not.toHaveBeenCalled();
  expect(screen.queryByRole('button', { name: 'Stop and deploy' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Deploy and reconcile' }));
  await waitFor(() => expect(rpc.start).toHaveBeenCalledExactlyOnceWith('sample', 'test', { release: 'current' }));
});

it('discards a late preservation review and never treats its digest as a replacement confirmation', async () => {
  rpc.can.mockReturnValue(true);
  rpc.list.mockResolvedValue({ releases: [] });
  const admission = { ok: true, because: 'Release accepted' };
  const review = { project: 'sample', stack: 'test', protocol: 1, infrastructure: 'preserve' };
  let finish!: (value: unknown) => void;
  rpc.check.mockResolvedValueOnce(admission).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
    .mockResolvedValueOnce(admission).mockResolvedValueOnce({ ...review, selection: { release: 'second' },
      digest: '1'.repeat(64), targets: [{ node: 'new', applicationOnly: true }] });
  render(renderRelease());
  const input = screen.getByRole('combobox', { name: 'Release ID' });
  fireEvent.change(input, { target: { value: 'first' } });
  await waitFor(() => expect(rpc.check).toHaveBeenCalledTimes(2));
  fireEvent.change(input, { target: { value: 'second' } });
  finish({ ...review, digest: null, targets: [{ node: 'old', reason: 'Former refusal' }] });
  await screen.findByText('Infrastructure preservation · 1/1 targets verified');
  expect(screen.queryByText(/Former refusal/)).toBeNull();
  expect(screen.queryByRole('button', { name: 'Stop and deploy' })).toBeNull();
  expect(rpc.start).not.toHaveBeenCalled();
});

it('keeps the ordinary deployment available without the optional preservation read grant', async () => {
  rpc.can.mockReturnValue(false);
  rpc.list.mockResolvedValue({ releases: [] });
  rpc.check.mockResolvedValue({ ok: true, because: 'Release accepted' });
  render(renderRelease());
  fireEvent.change(screen.getByRole('combobox', { name: 'Release ID' }), { target: { value: 'current' } });
  await screen.findByText('Release accepted');
  expect(rpc.check).toHaveBeenCalledExactlyOnceWith('checkRelease', { project: 'sample', stack: 'test', release: 'current' });
  expect(screen.getByRole('button', { name: 'Deploy' }).hasAttribute('disabled')).toBe(false);
});

it('does not offer reconciliation or start when a retained stack fails preservation', async () => {
  rpc.can.mockReturnValue(true);
  rpc.list.mockResolvedValue({ releases: [] });
  rpc.check.mockResolvedValueOnce({ ok: true, because: 'Release accepted' })
    .mockResolvedValueOnce({ project: 'retained', stack: 'test', selection: { release: 'candidate' }, protocol: 1,
      infrastructure: 'preserve', digest: null, targets: [{ node: 'local', reason: 'Unverified host resource' }] });
  render(renderRelease('retained'));
  fireEvent.change(screen.getByRole('combobox', { name: 'Release ID' }), { target: { value: 'candidate' } });
  await screen.findByText('local: Unverified host resource');
  expect(screen.getByText(/stack requires preservation/)).toBeTruthy();
  expect(screen.queryByRole('button', { name: /Deploy/ })).toBeNull();
  expect(screen.getByRole('link', { name: 'Inspect stack' })).toBeTruthy();
  expect(rpc.start).not.toHaveBeenCalled();
});

it('shows both a refused release and its target reason without enabling any deployment', async () => {
  rpc.can.mockReturnValue(true);
  rpc.list.mockResolvedValue({ releases: [] });
  rpc.check.mockResolvedValueOnce({ ok: false, because: 'Release manifest unavailable' })
    .mockResolvedValueOnce({ project: 'sample', stack: 'test', protocol: 1, infrastructure: 'preserve', digest: null,
      targets: [{ node: 'preflight', reason: 'Cannot confirm the launch' }] });
  render(renderRelease());
  fireEvent.change(screen.getByRole('combobox', { name: 'Release ID' }), { target: { value: 'candidate' } });
  await screen.findByText('preflight: Cannot confirm the launch');
  expect(screen.getByText('Release manifest unavailable')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Deploy' }).hasAttribute('disabled')).toBe(true);
  expect(rpc.start).not.toHaveBeenCalled();
});

it('lets an authorized operator refresh the exact release before reviewing the running target', async () => {
  rpc.can.mockImplementation(permission => permission === 'OmnitronProject.refreshTopologyMetadata');
  rpc.list.mockResolvedValue({ releases: [] });
  rpc.check.mockResolvedValueOnce(requiresDeclarations).mockResolvedValueOnce({ ok: false, state: 'requires-stop', because: 'Ready after reviewed stop' });
  rpc.refresh.mockResolvedValue({ refreshed: 1, failures: [] });
  render(renderRelease());
  fireEvent.change(screen.getByRole('combobox', { name: 'Release ID' }), { target: { value: 'sample-123' } });
  fireEvent.click(await screen.findByRole('button', { name: 'Update declarations…' }));
  expect(rpc.refresh).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Update declarations' }));
  expect(await screen.findByText('Ready after reviewed stop')).toBeTruthy();
  expect(rpc.refresh).toHaveBeenCalledWith('daemon', 'OmnitronProject', 'refreshTopologyMetadata',
    [{ project: 'sample', stack: 'test', release: 'sample-123' }], { timeout: 120_000 });
  expect(rpc.check.mock.calls).toEqual(Array(2).fill(['checkRelease', { project: 'sample', stack: 'test', release: 'sample-123' }]));
  expect(screen.queryByRole('button', { name: 'Update declarations…' })).toBeNull();
  // The updated verdict arrives before the nested confirmation dialog releases
  // its modal focus boundary. Wait for the parent action to be accessible.
  expect((await screen.findByRole('link', { name: 'Inspect stack' })).hasAttribute('disabled')).toBe(false);
  expect(rpc.start).not.toHaveBeenCalled();
});

it('explains the exact grant needed and keeps a running stack inspectable for an ordinary operator', async () => {
  rpc.can.mockReturnValue(false);
  rpc.list.mockResolvedValue({ releases: [] });
  rpc.check.mockResolvedValue(requiresDeclarations);
  render(renderRelease());
  fireEvent.change(screen.getByRole('combobox', { name: 'Release ID' }), { target: { value: 'sample-123' } });
  expect(await screen.findByText(/An administrator must update/)).toBeTruthy();
  expect(screen.getByText(requiresDeclarations.declarationReason)).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Update declarations…' })).toBeNull();
  expect(screen.getByRole('link', { name: 'Inspect stack' }).hasAttribute('disabled')).toBe(false);
  expect(rpc.start).not.toHaveBeenCalled();
  expect(rpc.refresh).not.toHaveBeenCalled();
});

it('discards a release declaration reply after the workspace changes', async () => {
  rpc.can.mockReturnValue(true);
  rpc.list.mockResolvedValue({ releases: [] });
  rpc.check.mockResolvedValueOnce(requiresDeclarations).mockResolvedValue({ ok: true, because: 'Ready for second project' });
  let finish!: (result: { refreshed: number; failures: [] }) => void;
  rpc.refresh.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  const { rerender } = render(renderRelease());
  fireEvent.change(screen.getByRole('combobox', { name: 'Release ID' }), { target: { value: 'sample-123' } });
  fireEvent.click(await screen.findByRole('button', { name: 'Update declarations…' }));
  fireEvent.click(screen.getByRole('button', { name: 'Update declarations' }));
  rerender(renderRelease('second'));
  fireEvent.change(screen.getByRole('combobox', { name: 'Release ID' }), { target: { value: 'second-123' } });
  expect(await screen.findByText('Ready for second project')).toBeTruthy();
  finish({ refreshed: 1, failures: [] });
  await waitFor(() => expect(screen.queryByText('The target is running')).toBeNull());
  expect(rpc.check.mock.calls.filter(([, input]) => input.project === 'sample')).toHaveLength(1);
  expect(rpc.start).not.toHaveBeenCalled();
});

it.each([false, true])('confirms the exact qualified recovery from the review (reopened=%s)', async reopened => {
  const digest = 'd'.repeat(64);
  const recovery = { release: 'compatible', runId: '31f297a8-93eb-455f-8267-19cdf415bd3f', probeCommit: 'b'.repeat(40) };
  rpc.can.mockReturnValue(true);
  rpc.list.mockResolvedValue({ releases: [] });
  rpc.progress.mockResolvedValue([]);
  rpc.start.mockResolvedValue({ state: 'confirmed' });
  if (!reopened) rpc.check.mockResolvedValueOnce({ ok: false, state: 'replacement-unavailable', because: 'Choose a compatible return release',
    migrationHistory: { kind: 'added-migrations', total: 1, entries: ['003.sql'] } });
  rpc.check.mockResolvedValue({ ok: true, ...(reopened && { deploymentPhase: 'starting' }), deployment: {
    digest, nodeId: 'receiver', stop: { applications: ['ledger'], containers: [] }, rollback: { release: recovery.release },
    postWriteRecovery: { incumbent: { release: 'previous' }, runId: recovery.runId, probeCommit: recovery.probeCommit, proofDigest: 'c'.repeat(64) },
  } });
  render(renderRelease());
  fireEvent.change(screen.getByRole('combobox', { name: 'Release ID' }), { target: { value: 'candidate' } });
  if (!reopened) {
    fireEvent.change(await screen.findByLabelText('Recovery release ID'), { target: { value: recovery.release } });
    const review = screen.getByRole('button', { name: 'Review recovery release' });
    expect(review.hasAttribute('disabled')).toBe(true);
    fireEvent.change(screen.getByLabelText('Recovery qualification run ID'), { target: { value: recovery.runId } });
    fireEvent.change(screen.getByLabelText('Recovery probe commit'), { target: { value: recovery.probeCommit } });
    fireEvent.click(review);
  }
  expect(await screen.findByText('Verified return release · compatible')).toBeTruthy();
  expect(screen.getByText('Currently selected release · previous')).toBeTruthy();
  expect(screen.getByText(new RegExp(recovery.runId))).toBeTruthy();
  if (!reopened) expect(rpc.check).toHaveBeenLastCalledWith('checkRelease', { project: 'sample', stack: 'test', release: 'candidate', recovery });
  expect(rpc.start).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: reopened ? 'Continue deployment' : 'Stop and deploy' }));
  await waitFor(() => expect(rpc.start).toHaveBeenCalledExactlyOnceWith('sample', 'test', { release: 'candidate', deploymentReview: digest, recovery }));
});
