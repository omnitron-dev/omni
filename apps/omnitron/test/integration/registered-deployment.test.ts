import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createNullLogger } from '@omnitron-dev/titan/module/logger';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { PipelineService } from '../../src/services/pipeline.service.js';
import { deploymentConfirmed } from '../../src/shared/deployment-target.js';
import { createPipelineTestDatabase } from '../fixtures/pipeline-database.js';
import { testExecution } from '../fixtures/execution.js';

const scope = { project: 'store', stack: 'edge', nodeId: randomUUID() };
const target = { ...scope, operator: 'a'.repeat(40), revision: 'b'.repeat(40), artifact: 'c'.repeat(64) };
const endpoint = { host: 'example.invalid', port: 22, username: 'runner', expectedHostFingerprint: 'SHA256:' + 'A'.repeat(43) };
let db: ReturnType<typeof createPipelineTestDatabase>, service: PipelineService, cwd: string;
let createdAt: string;

beforeEach(async () => {
  db = createPipelineTestDatabase();
  cwd = await mkdtemp(join(tmpdir(), 'deployment-'));
  createdAt = '2026-01-01';
  service = new PipelineService(db, createNullLogger(), testExecution);
  service.configure({
    getNode: id => ({ id, host: endpoint.host, sshPort: 22, sshUser: 'runner', createdAt }) as never,
    nodeToSshTarget: async () => endpoint,
  });
  await service.initialize();
});
afterEach(async () => {
  await service.dispose();
  await db.destroy();
  await rm(cwd, { recursive: true, force: true });
});

function definition(name: string, run = 'console.log("ok")', deployment = target) {
  return { name, steps: [{ name: 'publish', kind: 'xec' as const, cwd, nodeId: scope.nodeId, run,
    env: { PRIVATE_SETTING: 'must-stay-private', OMNITRON_DEPLOYMENT_TARGET: JSON.stringify(deployment) } }] };
}
async function prepare(script: string, params?: Record<string, string>) {
  const saved = await service.createPipeline(definition(randomUUID(), script));
  const prepared = await service.prepareRun({ id: saved.id, expectedRevision: saved.revision, runId: randomUUID(),
    ...(params && { params }) }, 'operator');
  return { runId: prepared.id, expectedDigest: prepared.review!.digest, ...(params && { params }) };
}
const receipt = 'console.log(JSON.stringify({deployment: JSON.parse(process.env.OMNITRON_DEPLOYMENT_TARGET), status:"confirmed"}))';

async function execute(request: Awaited<ReturnType<typeof prepare>>) {
  let run = await service.startRun(request, 'operator');
  for (let poll = 0; poll < 200 && ['running', 'pending'].includes(run.status); poll++) {
    await delay(25);
    run = (await service.getRunStatus(request.runId))!;
  }
  return run;
}

it('routes only an explicit exact stack and node, filters before paging and never lists script or environment', async () => {
  await service.createPipeline(definition('front'));
  await service.createPipeline(definition('another'));
  await service.createPipeline(definition('other', undefined, { ...target, stack: 'edge-alt' }));
  await service.createPipeline({ name: scope.project, steps: [{ name: 'resemble', run: 'echo unrelated' }] });
  const page = await service.listPipelines({ deployment: scope, offset: 1, limit: 1 });
  expect(page).toMatchObject({ total: 2, items: [{ deployment: target }] });
  expect(JSON.stringify(page)).not.toMatch(/console.log|PRIVATE_SETTING|must-stay-private/);
  expect(await service.listPipelines({ deployment: { ...scope, nodeId: randomUUID() } })).toEqual({ total: 0, items: [] });
  await expect(service.listPipelines({ deployment: { ...scope, project: '' } })).rejects.toThrow(/exact/);
  for (const bad of [{ ...target, nodeId: randomUUID() }, { ...target, artifact: '' }, { ...target, hidden: 'metadata' }])
    await expect(service.createPipeline(definition('bad', undefined, bad))).rejects.toThrow(/pinned target/);
  const unsafe = definition('unsafe');
  await expect(service.createPipeline({ ...unsafe, steps: [{ ...unsafe.steps[0]!, retries: 1 }] })).rejects.toThrow(/no retries/);
});

it('runs Xec through the real journal once and retains the exact receipt through redelivery', async () => {
  const request = await prepare(receipt);
  const run = await execute(request);
  expect(run.steps[0]?.error, JSON.stringify(run.steps)).toBeUndefined();
  expect(deploymentConfirmed(run, target), JSON.stringify(run.steps)).toBe(true);
  const replay = await service.startRun(request, 'operator');
  expect(replay.completedAt).toBe(run.completedAt);
  expect(deploymentConfirmed(replay, target)).toBe(true);
  expect(deploymentConfirmed({ ...run, steps: [{ ...run.steps[0]!, remoteOutcome: 'unconfirmed' }] }, target)).toBe(false);
  expect(deploymentConfirmed(run, { ...target, revision: 'd'.repeat(40) })).toBe(false);
});

it('rejects a stale or missing receipt even on exit 0 and excludes staging from launch evidence', async () => {
  const invalid = await execute(await prepare(receipt + ';console.log("stale")'));
  expect(invalid.status).toBe('failed');
  expect(invalid.steps[0]?.error).toContain('receipt');
  const stage = await execute(await prepare(receipt, { mode: 'stage-only' }));
  expect(stage.status).toBe('success');
  expect(stage.deployment).toBeUndefined();
  expect(deploymentConfirmed(stage, target)).toBe(false);
});

it('refuses a replaced node between review and dispatch', async () => {
  const request = await prepare(receipt);
  createdAt = '2026-03-01';
  await expect(service.startRun(request, 'operator')).rejects.toThrow(/recipient changed/);
});

it('advances only the reviewed definition on SQLite and preserves the actual release on old receipts', async () => {
  const first = await service.createPipeline(definition('portal', receipt));
  const request = { runId: randomUUID(), id: first.id, expectedRevision: first.revision };
  const admission = await service.prepareRun(request, 'operator');
  const launched = await execute({ runId: request.runId, expectedDigest: admission.review!.digest });
  expect(deploymentConfirmed(launched, target)).toBe(true);
  const stale = await service.prepareRun({ ...request, runId: randomUUID() }, 'operator');
  const next = { ...target, revision: 'd'.repeat(40), artifact: 'e'.repeat(64) };
  const changed = await service.updatePipeline(first.id, definition('portal', receipt, next), first.revision);
  expect(changed.revision).not.toBe(first.revision);
  await service.createPipeline({ name: 'other', steps: [{ name: 'build', run: 'echo ok' }] });
  for (const query of [{}, { name: 'portal' }, { deployment: scope }]) {
    const catalog = await service.listPipelines(query);
    expect(catalog.items.find(row => row.id === first.id)?.revision).toBe(changed.revision);
  }
  await expect(service.updatePipeline(first.id, definition('portal', receipt), first.revision)).rejects.toThrow(/changed/);
  await expect(service.startRun({ runId: stale.id, expectedDigest: stale.review!.digest }, 'operator')).rejects.toThrow(/changed/);
  expect((await service.getRunStatus(launched.id))?.deployment).toEqual(target);
  expect((await service.listPipelines({ deployment: scope })).items[0]?.deployment).toEqual(next);
});

it('serializes distinct workflows addressing the same recipient while retaining their separate admissions', async () => {
  const script = 'await new Promise(resolve => setTimeout(resolve, 250));' + receipt;
  const a = await prepare(script), b = await prepare(script);
  const results = await Promise.allSettled([service.startRun(a, 'operator'), service.startRun(b, 'operator')]);
  expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
  expect(results).toContainEqual({ status: 'rejected', reason: expect.objectContaining({ message: expect.stringContaining('already running') }) });
});
