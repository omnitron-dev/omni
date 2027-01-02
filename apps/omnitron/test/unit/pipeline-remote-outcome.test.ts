import { tmpdir } from 'node:os';
import { ExecutionOutcomeUnknownError, type Command } from '@xec-sh/core';
import { sql } from 'kysely';
import { expect, it, onTestFinished, vi } from 'vitest';
import { PipelineService, type PipelineRun } from '../../src/services/pipeline.service.js';
import { createPipelineTestDatabase } from '../fixtures/pipeline-database.js';

const logger = { info() {}, error() {}, warn() {}, debug() {} } as never;
const exit = (exitCode: number) => ({ stdout: '', stderr: '', exitCode, ok: exitCode === 0 });

// Run the real Xec graph. Only the transport is synthetic, including the local
// Node process that would run a remote Xec script with its injected $target.
function fixture() {
  const db = createPipelineTestDatabase();
  const entered = Promise.withResolvers<Command>();
  const reply = Promise.withResolvers<ReturnType<typeof exit> & { signal?: string; aborted?: boolean }>();
  const execute = vi.fn(async (command: Command) => {
    entered.resolve(command);
    return reply.promise;
  });
  const service = new PipelineService(db, logger, { execute } as never);
  onTestFinished(async () => {
    reply.resolve(exit(1));
    await service.dispose();
    await db.destroy();
  });
  service.configure({
    getNode: id => ({ id, host: 'edge.invalid', isLocal: false }) as never,
    nodeToSshTarget: async () => ({ host: 'edge.invalid' }),
  });
  return { db, service, execute, entered, reply };
}

async function dispatch(kind: 'shell' | 'xec', { nodeId = 'edge', retries = 0, dependent = false } = {}) {
  const { db, service, execute, entered, reply } = fixture();
  const graph = await service.createPipeline({ name: 'receipt', steps: [
    { name: 'copy', kind, nodeId, retries, cwd: tmpdir(),
      run: kind === 'xec' ? 'await $target`echo fixture`' : 'echo fixture' },
    ...(dependent ? [{ name: 'publish', dependsOn: ['copy'], run: 'echo dependent' }] : []),
  ] });
  const run = await service.executePipeline(graph.id, {}, 'operator', graph.revision);
  const command = await entered.promise;
  const read = async () => (await service.getRunStatus(run.id))!;
  const finished = async () => {
    await vi.waitFor(() => expect(service.activeRunCount()).toBe(0), { timeout: 5000 });
    return read();
  };
  return { db, service, execute, command, reply, runId: run.id, read, finished };
}

function expectBlocked(run: PipelineRun) {
  expect(run.status).toBe('interrupted');
  expect(run.steps[0]).toMatchObject({
    name: 'copy', status: 'interrupted', remoteOutcome: 'unconfirmed', error: expect.stringMatching(/\S/),
  });
  expect(run.recovery?.blocked).toEqual(['copy']);
}

it('does not send a remote command if the journal fails to record its attempt', async () => {
  const { db, service, execute, reply } = fixture();
  await sql`CREATE TRIGGER reject_attempt BEFORE UPDATE OF steps ON pipeline_runs
    WHEN NEW.status = 'running' AND json_extract(NEW.steps, '$[0].remoteOutcome') = 'unconfirmed'
    BEGIN SELECT RAISE(IGNORE); END`.execute(db);
  const graph = await service.createPipeline({
    name: 'journal', steps: [{ name: 'copy', nodeId: 'edge', run: 'echo fixture' }],
  });
  reply.resolve(exit(0));
  const run = await service.executePipeline(graph.id, {}, 'operator', graph.revision);
  await vi.waitFor(() => expect(service.activeRunCount()).toBe(0), { timeout: 5000 });
  expect(execute).not.toHaveBeenCalled();
  expectBlocked((await service.getRunStatus(run.id))!);
});

it.each(['shell', 'xec'] as const)('persists uncertainty before %s dispatch and never retries a lost reply before onSpawn', async kind => {
  const f = await dispatch(kind, { retries: 2, dependent: true });
  expect(f.command.adapter).toBe(kind === 'xec' ? 'local' : 'ssh');
  const pending = await f.read();
  expect(pending.steps[0]).toMatchObject({ status: 'running', attempts: 1, remoteOutcome: 'unconfirmed' });
  f.reply.reject(new ExecutionOutcomeUnknownError({ adapter: 'ssh' }));
  const run = await f.finished();
  expectBlocked(run);
  expectBlocked(await f.service.reconcileRun(f.runId));
  await expect(f.service.resumeRun({ runId: f.runId, expectedDigest: run.recovery!.digest }, 'operator')).rejects.toThrow(/block/i);
  expect(f.execute).toHaveBeenCalledTimes(1);
});

it.each(['shell', 'xec'] as const)('does not certify remote %s termination after cancelling an open channel or local wrapper', async kind => {
  const f = await dispatch(kind, { retries: 2, dependent: true });
  f.command.onSpawn!({ stdin: null, stdout: null, stderr: null, kill() {} });
  f.command.signal!.addEventListener('abort', () => {
    if (kind === 'shell') f.reply.reject(new ExecutionOutcomeUnknownError({ adapter: 'ssh' }));
    else f.reply.resolve({ ...exit(143), signal: 'SIGTERM', aborted: true });
  }, { once: true });
  await f.service.cancelRun(f.runId);
  expectBlocked(await f.read());
  await f.service.cancelRun(f.runId);
  expectBlocked(await f.read());
  expect(f.execute).toHaveBeenCalledTimes(1);
});

it('retains a rejected completion so a later status read can settle cancellation without replay', async () => {
  const f = await dispatch('shell', { retries: 2, dependent: true });
  await sql`CREATE TRIGGER reject_completion BEFORE UPDATE OF status ON pipeline_runs
    WHEN NEW.status = 'interrupted' BEGIN SELECT RAISE(IGNORE); END`.execute(f.db);
  f.command.signal!.addEventListener('abort', () => {
    f.reply.reject(new ExecutionOutcomeUnknownError({ adapter: 'ssh' }));
  }, { once: true });

  await expect(f.service.cancelRun(f.runId)).rejects.toThrow();
  expect(f.service.activeRunCount()).toBe(0);
  const stored = () => f.db.selectFrom('pipeline_runs').select('status').where('id', '=', f.runId).executeTakeFirstOrThrow();
  expect(await stored()).toEqual({ status: 'cancelling' });

  await sql`DROP TRIGGER reject_completion`.execute(f.db);
  const receipt = await f.read();
  expectBlocked(receipt);
  expect(await stored()).toEqual({ status: 'interrupted' });
  expect(await f.read()).toEqual(receipt);
  expect(f.execute).toHaveBeenCalledTimes(1);
});

it('treats a failed local Xec wrapper as missing remote confirmation even without a typed SSH error', async () => {
  const f = await dispatch('xec', { retries: 2 });
  f.reply.resolve(exit(1));
  expectBlocked(await f.finished());
  expect(f.execute).toHaveBeenCalledTimes(1);
});

it.each([
  ['shell', 0, 'success'], ['shell', 7, 'failed'], ['xec', 0, 'success'],
] as const)('retains a confirmed remote %s exit %i and its %s status', async (kind, code, status) => {
  const f = await dispatch(kind);
  f.reply.resolve(exit(code));
  expect(await f.finished()).toMatchObject({
    status, steps: [{ status, exitCode: code, remoteOutcome: 'completed' }],
  });
});

it('does not assign remote evidence to a local command', async () => {
  const f = await dispatch('shell', { nodeId: 'local' });
  expect((await f.read()).steps[0]).not.toHaveProperty('remoteOutcome');
  f.reply.resolve(exit(0));
  const run = await f.finished();
  expect(run.status).toBe('success');
  expect(run.steps[0]).not.toHaveProperty('remoteOutcome');
});

it('recovers the pre-reply checkpoint after a controller restart without replaying the remote command', async () => {
  const f = await dispatch('shell', { dependent: true });
  const checkpoint = await f.read();
  f.reply.reject(new ExecutionOutcomeUnknownError({ adapter: 'ssh' }));
  await f.finished();
  await f.service.dispose();
  // Restore just the columns changed after the snapshot, as if the controller
  // disappeared before it could persist the final transport observation.
  await f.db.updateTable('pipeline_runs').set({
    status: checkpoint.status, steps: JSON.stringify(checkpoint.steps), completedAt: null,
  }).where('id', '=', f.runId).execute();
  const restarted = new PipelineService(f.db, logger, { execute: f.execute } as never);
  try {
    await restarted.initialize();
    const run = (await restarted.getRunStatus(f.runId))!;
    expectBlocked(run);
    expectBlocked(await restarted.startRun({ runId: f.runId, expectedDigest: run.review!.digest }, 'operator'));
    await expect(restarted.resumeRun({ runId: f.runId, expectedDigest: run.recovery!.digest }, 'operator')).rejects.toThrow(/block/i);
    expect(f.execute).toHaveBeenCalledTimes(1);
  } finally { await restarted.dispose(); }
});
