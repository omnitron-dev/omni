/**
 * omnitron pipeline list — List CI/CD pipelines
 * omnitron pipeline run <id> — Execute a pipeline
 * omnitron pipeline status <runId> — Check run status
 */

import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { log } from '@xec-sh/kit';
import { readFile } from 'node:fs/promises';
import { LONG_REQUEST_TIMEOUT, type IOmnitronPipelinesService } from '../shared/dto/services.js';
import type { Pipeline, PipelineCatalogPage, PipelineDef, PipelineRun, PipelineSummary } from '../shared/dto/pipelines.js';
import { emitJson, emitError } from './output.js';
import { pipelineShellReceipt } from '../../data/operations/pipeline-shell-receipt.js';

/**
 * One call to the daemon's pipelines service, through `client.service()` —
 * the way `secret.ts` and `audit.ts` reach theirs.
 *
 * This used to reach into the client's privates and walk the peers itself:
 * `netron.getPeers ? netron.getPeers() : []`. Netron has no `getPeers` — it
 * keeps its peers in a `peers` Map — so the guard chose `[]` every time, the
 * loop never ran, and every command in this file ended as
 *
 *     ■  Failed: OmnitronPipelines service not available
 *
 * Measured 2026-09-23 on the development daemon, whose registry lists
 * `OmnitronPipelines` (`availableServices` in its log): through
 * `client.service()` the same daemon answered `listPipelines()` and
 * `listRuns()` with `[]` — «No pipelines defined» was the true answer.
 */
export async function withPipelines<T>(call: (svc: IOmnitronPipelinesService) => Promise<T>, timeout?: number): Promise<T> {
  const { createDaemonClient } = await import('../daemon/daemon-client.js');
  const client = createDaemonClient(undefined, timeout);
  try {
    return await call(await client.service<IOmnitronPipelinesService>('OmnitronPipelines'));
  } finally {
    await client.disconnect();
  }
}

function checkedPage(page: PipelineCatalogPage): PipelineCatalogPage {
  if (!Array.isArray(page?.items) || !Number.isSafeInteger(page.total) || page.total < page.items.length)
    throw Error('The controller did not return a paged pipeline catalog');
  return page;
}

async function catalog(svc: IOmnitronPipelinesService) {
  const items = new Map<string, PipelineSummary>();
  let total: number | undefined;
  do {
    const page = checkedPage(await svc.listPipelines({ limit: 100, offset: items.size }));
    total ??= page.total;
    if (page.total !== total || (!page.items.length && total) || items.size + page.items.length > total)
      throw Error('The pipeline catalog changed during listing. Retry the request');
    for (const item of page.items) {
      if (items.has(item.id)) throw Error('A pipeline page repeated during listing. Retry the request');
      items.set(item.id, item);
    }
  } while (items.size < total);
  return [...items.values()];
}

async function namedPipeline(svc: IOmnitronPipelinesService, name: string) {
  const { items, total } = checkedPage(await svc.listPipelines({ name, limit: 2 }));
  if (total > 1) throw Error(`Pipeline name '${name}' is ambiguous; use its id`);
  if (!total) return null;
  if (items[0]?.name !== name) throw Error('The controller did not return the exact pipeline name');
  return items[0];
}

export async function pipelineListCommand(): Promise<void> {
  try {
    const pipelines = await withPipelines(catalog);
    if (emitJson({ pipelines })) return;

    if (pipelines.length === 0) {
      log.info('No pipelines defined');
      return;
    }

    log.info(`Found ${pipelines.length} pipeline(s):\n`);
    const header = 'ID'.padEnd(38) + ['Name', 'Steps', 'Triggers', 'Created'].map((h) => h.padEnd(22)).join('');
    log.info(header);
    log.info('-'.repeat(88));

    for (const p of pipelines) {
      const created = new Date(p.createdAt).toLocaleDateString();
      log.info(
        p.id.padEnd(38) +
          [
            p.name.slice(0, 21).padEnd(22),
            String(p.stepCount).padEnd(22),
            String(p.triggerCount).padEnd(22),
            created.padEnd(22),
          ].join('')
      );
    }
  } catch (err) {
    emitError(`Failed: ${(err as Error).message}`);
    // Every catch in this file printed «Failed» and left with exit 0, so a
    // script — or an `&&` — took the failure for an answer.
    process.exitCode = 1;
  }
}

const pipelineId = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;

export async function pipelineShowCommand(id: string): Promise<void> {
  try {
    if (!pipelineId.test(id)) throw Error('Provide the saved pipeline UUID from pipeline list');
    const definition = await withPipelines(svc => svc.getPipeline({ id: id.toLowerCase() }));
    if (!definition || definition.id !== id.toLowerCase()) throw Error('The saved pipeline was not found');
    if (!emitJson(definition)) log.info(JSON.stringify(definition, null, 2));
  } catch (error) {
    emitError(error);
    process.exitCode = 1;
  }
}

async function resolveRunTarget(svc: IOmnitronPipelinesService, reference: string, expectedRevision?: string) {
  const isId = pipelineId.test(reference);
  if (expectedRevision !== undefined) {
    if (!isId || !/^[a-f0-9]{64}$/.test(expectedRevision))
      throw new Error('--expected-revision requires the saved pipeline UUID and its SHA-256 revision');
    return { id: reference.toLowerCase(), revision: expectedRevision };
  }
  if (isId) {
    const pipeline = await svc.getPipeline({ id: reference });
    if (pipeline) return pipeline;
  }
  const match = await namedPipeline(svc, reference);
  if (!match) throw Error(`No pipeline '${reference}'`);
  return match;
}

export async function unacknowledged(error: unknown) {
  const { isRequestTimeout } = await import('../daemon/daemon-client.js');
  const { isLostRpcAcknowledgement } = await import('../shared/dto/services.js');
  return isRequestTimeout(error) || isLostRpcAcknowledgement(error);
}

function verifyDefinition(saved: Pipeline, definition: PipelineDef) {
  if (!saved.id || !/^[a-f0-9]{64}$/.test(saved.revision) || saved.name !== definition.name.trim()
    || (saved.description ?? null) !== (definition.description ?? null)
    || !isDeepStrictEqual(saved.steps, definition.steps) || !isDeepStrictEqual(saved.triggers, definition.triggers ?? []))
    throw Error('The saved pipeline differs from the reviewed definition');
}

async function observedDefinition(svc: IOmnitronPipelinesService, definition: PipelineDef, id?: string): Promise<Pipeline | null> {
  const name = definition.name.trim();
  const item = id ? null : await namedPipeline(svc, name);
  const target = id ?? item?.id;
  if (!target) return null;
  const saved = await svc.getPipeline({ id: target });
  if (!saved || saved.id !== target || (item && saved.revision !== item.revision))
    throw Error('The saved pipeline changed during review');
  verifyDefinition(saved, definition);
  return saved;
}

/** Never repeat a write to resolve a lost reply. Report only what the fresh connection actually observed. */
async function saveDefinition(svc: IOmnitronPipelinesService, definition: PipelineDef, update?: { id: string; expectedRevision: string }) {
  const current = update && await svc.getPipeline({ id: update.id });
  if (update && !current) throw Error(`Pipeline '${update.id}' not found`);
  if (current && !current.conditionalUpdates) throw Error('Update the daemon to support conditional pipeline edits');
  try {
    const saved = await (update ? svc.updatePipeline({ ...update, definition }) : svc.createPipeline(definition));
    if (update && saved.id !== update.id) throw Error('The update returned a different pipeline ID');
    verifyDefinition(saved, definition);
    return saved;
  } catch (error) {
    if (!await unacknowledged(error) || (update && current?.revision !== update.expectedRevision)) throw error;
    const saved = await withPipelines(peer => observedDefinition(peer, definition, update?.id));
    if (!saved || saved.revision === update?.expectedRevision)
      throw Error('Save reply lost. The requested revision is unconfirmed. Inspect the catalog before retrying', { cause: error });
    return { ...saved, confirmation: 'observed' as const };
  }
}

/** Reuse only the original native graph across issuer preparations. */
async function issuerPipeline(svc: IOmnitronPipelinesService, definition: PipelineDef) {
  const saved = await observedDefinition(svc, definition);
  if (saved) return saved;
  try {
    return await saveDefinition(svc, definition);
  } catch (error) {
    // A concurrent issuer may already have registered this exact graph.
    if ((error as { code?: string })?.code !== '23505') throw error;
    const concurrent = await observedDefinition(svc, definition);
    if (!concurrent) throw error;
    return concurrent;
  }
}

const remoteWorkWarning = 'Remote work may still be running. Check the process and its result on the remote node before retrying.';

function describeRun(run: PipelineRun, label: string, print = log.info) {
  if (['cancelling', 'cancelled', 'interrupted'].includes(run.status) || run.steps?.some(step => step.status === 'cancelled')) {
    log.warn(`${label}. ${remoteWorkWarning}`);
  } else {
    print(label);
  }
}

export async function pipelineRunCommand(id: string | PipelineDef, options: { paramsFile?: string; runId?: string; prepare?: boolean; expectedRevision?: string } = {}): Promise<void> {
  const runId = options.runId ?? randomUUID();
  try {
    if (typeof id !== 'string') {
      const { validateRunId } = await import('../services/pipeline-admission.js');
      validateRunId(runId);
    }
    const params = options.paramsFile ? JSON.parse(await readFile(options.paramsFile, 'utf8')) : undefined;
    const run = await withPipelines(async (svc) => {
      const target = typeof id === 'string' ? await resolveRunTarget(svc, id, options.expectedRevision) : await issuerPipeline(svc, id);
      const request = {
        runId,
        id: target.id,
        expectedRevision: target.revision,
        ...(params !== undefined ? { params } : {}),
      };
      const finish = (service: IOmnitronPipelinesService, prepared: PipelineRun) => {
        if ((typeof id !== 'string' || prepared.activity?.kind === 'build') &&
            (prepared.activity?.kind !== 'build' || prepared.id !== runId || !/^[a-f0-9]{64}$/.test(prepared.review?.issuerArtifact ?? '')))
          throw Error('The controller did not confirm the native issuer installation and build journal. Update it before starting the run');
        return options.prepare ? prepared : service.startRun({ runId, expectedDigest: prepared.review!.digest, params });
      };
      let prepared: PipelineRun;
      try {
        prepared = await svc.prepareRun(request);
      } catch (error) {
        if (!await unacknowledged(error)) throw error;
        // The server matches the original actor, revision and private parameters before returning its receipt.
        return withPipelines(async reconnected => finish(reconnected, await reconnected.prepareRun(request)), LONG_REQUEST_TIMEOUT);
      }
      return finish(svc, prepared);
    }, LONG_REQUEST_TIMEOUT);
    if (['failed', 'interrupted', 'cancelled'].includes(run.status)) process.exitCode = 1;
    if (!emitJson(run)) describeRun(run, `Pipeline run ${run.id}: ${run.status}${run.review ? ` · review ${run.review.digest}` : ''}`, log.success);
  } catch (err) {
    emitError(`Run ${runId}: ${(err as Error).message}. Inspect pipeline status ${runId}; retain this ID when retrying.`);
    process.exitCode = 1;
  }
}

export async function pipelinePhysicalRestoreCommand(verifyRunId: string, project: string, stack: string): Promise<void> {
  try {
    const result = await withPipelines(svc => svc.inspectPhysicalRestore({ verifyRunId, project, stack }), 86_700_000);
    if (emitJson(result)) return;
    log.info(`Verified ${result.volumes.length} stopped physical volumes from ${result.source.nodeId} on ${result.receiver.nodeId} at ${result.verifiedAt}`);
    log.info(`Proof SHA-256 ${result.proofDigest}`);
  } catch (error) {
    emitError((error as Error).message);
    process.exitCode = 1;
  }
}

export async function pipelineStatusCommand(runId: string, options: { output?: boolean; shellReceipt?: true | string } = {}): Promise<void> {
  try {
    const expected = options.shellReceipt;
    if (typeof expected === 'string' && !/^[0-9a-f]{64}$/.test(expected)) throw Error('Expected shell receipt must be a SHA-256 digest');
    const run = await withPipelines((svc) => svc.getRunStatus({ runId }));
    if (!run) {
      emitError(`Run '${runId}' not found`);
      process.exitCode = 1;
      return;
    }
    if (expected !== undefined) {
      const receipt = pipelineShellReceipt(run);
      if (receipt.id !== runId || (typeof expected === 'string' && receipt.digest !== expected)) {
        throw Error('The registered Pipeline shell receipt differs from the requested run or digest');
      }
      if (!emitJson(receipt)) log.info(`Run ${runId} shell receipt SHA-256 ${receipt.digest}`);
      return;
    }
    if (['failed', 'cancelled', 'interrupted'].includes(run.status)) process.exitCode = 1;
    if (emitJson(run)) return;

    describeRun(run, `Run ${run.id}: ${run.status}`);

    if (Array.isArray(run.steps)) {
      for (const step of run.steps) {
        const icon = step.status === 'success' ? '[OK]' : step.status === 'failed' ? '[FAIL]'
          : step.status === 'skipped' ? '[SKIP]' : `[${step.status.toUpperCase()}]`;
        const remote = step.remoteOutcome ? ` · remote command ${step.remoteOutcome}` : '';
        log.info(`  ${icon} ${step.name} (${step.duration}ms)${remote}${step.error ? ` — ${step.error}` : ''}`);
        if (options.output) {
          if (step.output) console.log(step.output);
          if (step.stderr) console.error(step.stderr);
          if (step.outputTruncated) log.warn('Retained output was truncated');
        }
      }
    }

    if (run.completedAt) {
      const label = ['cancelled', 'interrupted'].includes(run.status) ? 'Run record closed' : 'Completed';
      log.info(`${label}: ${new Date(run.completedAt).toLocaleString()}`);
    }
  } catch (err) {
    emitError(`Failed: ${(err as Error).message}`);
    process.exitCode = 1;
  }
}

export function parseDefinition(source: string): PipelineDef {
  try {
    return JSON.parse(source);
  } catch {
    // Node's syntax error can include an excerpt of commands or environment values.
    throw new Error('Pipeline definition must be valid JSON');
  }
}

export async function pipelineSaveCommand(file: string, options: { id?: string; expectedRevision?: string } = {}): Promise<void> {
  try {
    if (options.id && !/^[a-f0-9]{64}$/.test(options.expectedRevision ?? ''))
      throw new Error('Updating requires --expected-revision <revision> from the reviewed pipeline');
    if (!options.id && options.expectedRevision)
      throw new Error('--expected-revision requires --id');
    const definition = parseDefinition(await readFile(file, 'utf8'));
    const update = options.id ? { id: options.id, expectedRevision: options.expectedRevision! } : undefined;
    const result = await withPipelines(svc => saveDefinition(svc, definition, update));
    if (!emitJson(result)) {
      const action = 'confirmation' in result ? 'Matching definition verified after a lost reply' : 'Pipeline saved';
      log.success(`${action} — ${result.id} (${result.name})`);
    }
  } catch (error) {
    emitError(`Failed: ${(error as Error).message}`);
    process.exitCode = 1;
  }
}

export async function pipelineCheckCommand(file: string): Promise<void> {
  try {
    const source = await readFile(file);
    const definition = parseDefinition(source.toString('utf8'));
    const { checkPipelineDefinition } = await import('../services/pipeline-definition.js');
    await checkPipelineDefinition(definition);
    const steps = definition.steps.map(step => ({
      name: step.name, kind: step.kind ?? 'shell', dependsOn: step.dependsOn ?? [],
    }));
    const sourceSha256 = createHash('sha256').update(source).digest('hex');
    if (!emitJson({ scope: 'definition', sourceSha256, name: definition.name, steps }))
      log.success(`Checked pipeline ${definition.name} (${steps.length} steps)`);
  } catch (error) {
    emitError(error);
    process.exitCode = 1;
  }
}

export async function pipelineCancelCommand(runId: string): Promise<void> {
  const check = `Inspect "omnitron pipeline status ${runId}". ${remoteWorkWarning}`;
  let result;
  try {
    result = await withPipelines(svc => svc.cancelRun({ runId }));
  } catch {
    // An independent read cannot establish what happened to this request.
    // Neither the RPC errors nor the full run belong in a cancellation error.
    const run = await withPipelines(svc => svc.getRunStatus({ runId })).catch(() => null);
    const observedStatus = run?.id === runId &&
      ['awaiting-review', 'pending', 'running', 'cancelling', 'success', 'failed', 'cancelled', 'interrupted'].includes(run.status)
      ? run.status : null;
    const observation = observedStatus ? `Observed run status: ${observedStatus}.` : 'Current run status unavailable.';
    if (!emitError(`Cancellation was not confirmed. ${observation}`, { runId, outcome: 'unconfirmed', observedStatus }))
      log.warn(check);
    process.exitCode = 1;
    return;
  }
  if (emitJson({ runId, ...result })) return;
  const status = result.status ? ` Run status: ${result.status}.` : '';
  const pending = result.unconfirmed?.length ? ` Unconfirmed steps: ${result.unconfirmed.join(', ')}.` : '';
  log.warn(`Controller acknowledged the cancellation request.${status}${pending} ${check}`);
}

/** Start only the exact prepared request. Duplicate delivery returns its receipt. */
export async function pipelineStartCommand(runId: string, options: { expectedDigest: string; paramsFile?: string }, resume = false): Promise<void> {
  try {
    const params = options.paramsFile ? JSON.parse(await readFile(options.paramsFile, 'utf8')) : undefined;
    const run = await withPipelines(svc => svc[resume ? 'resumeRun' : 'startRun']({ runId, expectedDigest: options.expectedDigest, params }), LONG_REQUEST_TIMEOUT);
    if (!emitJson(run)) describeRun(run, `Run ${run.id}: ${run.status}`);
    if (['failed', 'interrupted', 'cancelled'].includes(run.status)) process.exitCode = 1;
  } catch (error) {
    emitError(`Run ${runId}: ${(error as Error).message}. Inspect its receipt before retrying.`);
    process.exitCode = 1;
  }
}

export async function pipelineReconcileCommand(runId: string): Promise<void> {
  try {
    const run = await withPipelines(svc => svc.reconcileRun({ runId }));
    if (!emitJson(run)) describeRun(run, `Run ${run.id}: ${run.status} · recovery ${run.recovery?.digest ?? 'unavailable'}`);
    if (run.recovery?.blocked.length) process.exitCode = 1;
  } catch (error) { emitError(`Reconciliation failed: ${(error as Error).message}`); process.exitCode = 1; }
}
