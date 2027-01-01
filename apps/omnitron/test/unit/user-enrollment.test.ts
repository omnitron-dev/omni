import { afterEach, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { openSqliteDatabase } from '@omnitron-dev/titan-database/sqlite';
import { RuntimeInstallation } from '../../src/daemon/runtime-installation.js';
import { withObservedUser } from '../../src/commands/stage-selection.js';
import { observeUserEnrollment } from '../../src/commands/user-enrollment.js';
import { fleetTransitionTiming } from '../../src/shared/fleet-transition-timing.js';
import { userEnrollmentPurpose, type UserEnrollmentRequest } from '../../src/shared/dto/user-enrollment.js';

const io = vi.hoisted(() => ({
  machine: vi.fn(), receiver: vi.fn(), pin: vi.fn(), account: vi.fn(), guard: vi.fn(), check: vi.fn(),
  observe: vi.fn(), config: vi.fn(), lifetime: vi.fn(), isolate: vi.fn(),
}));
vi.mock('../../src/commands/user-operator-delivery.js', () => ({ passiveReceiver: io.receiver }));
vi.mock('../../src/commands/legacy-stage-fence.js', () => ({ readStageMachineIdentity: io.machine }));
vi.mock('../../src/commands/system-delivery-site.js', () => ({ checkHostPin: io.pin }));
vi.mock('../../src/commands/user-pair-operator.js', () => ({ guarded: io.guard, verifyUserEnrollment: io.account }));
vi.mock('../../src/commands/stage-selection.js', async original => ({
  ...await original<typeof import('../../src/commands/stage-selection.js')>(), observeUserSelection: io.observe,
}));
vi.mock('../../src/daemon/managed-runtime.js', () => ({
  readManagedRuntime: io.config, verifyManagedIsolation: io.isolate,
  managedJobPid: async (_config: unknown, job: string) => job === 'owner' ? 101 : 102,
}));
vi.mock('@omnitron-dev/common/process-identity', () => ({ readProcessLifetime: io.lifetime }));

const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const current = sha('selected');
const selector = { protocol: 1, current, previous: null, bootstrap: null, revision: 8, selectedAt: new Date().toISOString() } as const;
const homes: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  vi.resetAllMocks();
  for (const home of homes.splice(0)) fs.rmSync(home, { recursive: true, force: true });
});

// Only the local SQLite table and its read-only implementation are real.
// No broker, system manager, external registry or elevated account is used.
function registry() {
  const home = fs.mkdtempSync(join(tmpdir(), 'user-selection-'));
  homes.push(home);
  fs.mkdirSync(join(home, 'runtime/releases'), { recursive: true, mode: 0o700 });
  const file = join(home, 'runtime/state.db');
  fs.writeFileSync(file, '', { mode: 0o600 });
  const put = (key: string, value: unknown) => {
    const db = openSqliteDatabase(file);
    try {
      db.exec('CREATE TABLE IF NOT EXISTS state_kv(key TEXT PRIMARY KEY, value TEXT NOT NULL)');
      db.prepare('INSERT OR REPLACE INTO state_kv VALUES(?,?)').run(key, JSON.stringify(value));
    } finally { db.close(); }
  };
  put('runtime.selection', selector);
  io.lifetime.mockReturnValue({ state: 'alive', identity: 'initial' });
  io.config.mockResolvedValue({ scope: 'user', owner: { artifact: current }, backend: { artifact: current } });
  vi.spyOn(fs, 'realpathSync').mockReturnValue(join(home, 'runtime/releases', current, 'node'));
  return { home, file, put };
}

it('opens only settled read-only registry handles across the parent check and creates no lease or claim', async () => {
  const { home, file } = registry();
  const before = fs.readFileSync(file);
  const read = vi.spyOn(RuntimeInstallation, 'openReadOnly');
  const writer = vi.spyOn(RuntimeInstallation.prototype, 'exclusive');
  const confirm = vi.spyOn(RuntimeInstallation.prototype, 'confirmStageSelection');
  const ready = vi.fn(async () => { expect(fs.readFileSync(file)).toEqual(before); });
  await withObservedUser(home, current, ready);
  expect(ready).toHaveBeenCalledWith({ current, revision: selector.revision, uid: process.getuid!(), gid: process.getgid!(),
    homeSha256: sha(home), selectionSha256: sha(JSON.stringify(selector)) }, [101, 102]);
  expect(read.mock.calls).toEqual([[home], [home]]);
  expect(writer).not.toHaveBeenCalled();
  expect(confirm).not.toHaveBeenCalled();
  expect(fs.readFileSync(file)).toEqual(before);
});

it.each(['revision', 'activation', 'lease', 'process', 'database', 'supervisor'])('refuses replaced %s during the parent check', async kind => {
  const { home, file, put } = registry();
  const change = vi.fn(async () => {
    if (kind === 'revision') put('runtime.selection', { ...selector, revision: selector.revision + 2 });
    if (kind === 'activation') put('runtime.activation', {});
    if (kind === 'lease') put('runtime.lease', { token: randomUUID(), pid: 1800 });
    if (kind === 'process') io.lifetime.mockReturnValue({ state: 'alive', identity: 'reused' });
    if (kind === 'supervisor') io.config.mockResolvedValue(null);
    if (kind === 'database') {
      fs.renameSync(file, file + '.old');
      fs.copyFileSync(file + '.old', file);
    }
  });
  await expect(withObservedUser(home, current, change)).rejects.toThrow();
  expect(change).toHaveBeenCalledOnce();
});

it('rejects another selection or a system supervisor before disclosing the observation', async () => {
  const { home } = registry();
  const ready = vi.fn();
  await expect(withObservedUser(home, sha('other'), ready)).rejects.toThrow();
  io.config.mockResolvedValue({ scope: 'system', owner: { artifact: current }, backend: { artifact: current } });
  await expect(withObservedUser(home, current, ready)).rejects.toThrow();
  expect(ready).not.toHaveBeenCalled();
});

function receiver() {
  const request: UserEnrollmentRequest = { schema: 1, scope: 'user', activationAuthorized: false,
    recipient: { nodeId: randomUUID(), endpointSha256: sha('endpoint'), sshFingerprint: 'SHA256:' + 'a'.repeat(43) },
    receiver: { inboxId: randomUUID(), manifest: sha('manifest'), review: sha('review') }, observerArtifact: sha('receiver'), current };
  const machine = { bootId: randomUUID(), machineIdSha256: sha('machine') };
  const account = { uid: 101, gid: 102, homeSha256: sha('private') };
  const digest = { revision: selector.revision, selectionSha256: sha(JSON.stringify(selector)) };
  io.guard.mockImplementation(async (_name, _timeout, work) => work(io.check));
  io.receiver.mockReturnValue(request.observerArtifact);
  io.machine.mockReturnValue(machine);
  io.observe.mockResolvedValue({ ...account, ...digest, current, home: 'private' });
  const settled = vi.spyOn(RuntimeInstallation.prototype, 'settledSelection').mockReturnValue(null);
  const { home } = registry();
  const original = RuntimeInstallation.openReadOnly.bind(RuntimeInstallation);
  vi.spyOn(RuntimeInstallation, 'openReadOnly').mockImplementation(async file => {
    expect(file).toBe('/root/.omnitron-maintenance');
    return original(home);
  });
  return { request, machine, account, digest, settled };
}

it('returns only the pinned enrollment under its exact guard and never grants activation', async () => {
  const { request, machine, account, digest } = receiver();
  expect(await observeUserEnrollment(request)).toEqual({ ...request, ...machine, account, ...digest });
  expect(io.guard).toHaveBeenCalledWith(userEnrollmentPurpose(request), fleetTransitionTiming.inspection, expect.any(Function));
  expect(io.pin).toHaveBeenCalledTimes(2);
  expect(io.pin).toHaveBeenCalledWith(request.recipient.sshFingerprint);
  expect(io.account).toHaveBeenCalledOnce();
  expect(io.observe).toHaveBeenCalledWith(current);
  expect(io.check).toHaveBeenCalledTimes(2);
});

it.each(['receiver', 'guard', 'selection', 'boot', 'machine', 'host', 'alias', 'active', 'unexpected'])(
  'rejects changed %s without disclosing local details', async kind => {
    const { request, machine, account, digest, settled } = receiver();
    const fail = () => { throw Error('/private/fixture-data'); };
    if (kind === 'receiver') io.receiver.mockReturnValue(sha('other'));
    if (kind === 'guard') io.check.mockImplementationOnce(() => {}).mockImplementationOnce(fail);
    if (kind === 'selection') io.observe.mockResolvedValue({ ...account, ...digest, current: sha('other') });
    if (kind === 'boot') io.machine.mockReturnValueOnce(machine).mockReturnValue({ ...machine, bootId: randomUUID() });
    if (kind === 'machine') io.machine.mockReturnValueOnce(machine).mockReturnValue({ ...machine, machineIdSha256: sha('other') });
    if (kind === 'host') io.pin.mockImplementationOnce(() => {}).mockImplementationOnce(fail);
    if (kind === 'alias') io.account.mockImplementation(fail);
    if (kind === 'active') settled.mockReturnValueOnce(null).mockReturnValue(selector);
    if (kind === 'unexpected') Object.assign(request, { home: '/private/fixture-data' });
    await expect(observeUserEnrollment(request)).rejects.toThrow(/^Cannot confirm the passive receiver, registered user and settled selection$/);
  });
