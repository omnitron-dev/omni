import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { releaseCommand, ReleaseCommandError } from '@xec-sh/ops/release';
import { OMNITRON_HOME } from '../config/defaults.js';
import { verifyRuntimeArtifact } from '../shared/runtime-artifact.js';
import { readPreparedRuntimeUpdate, readRuntimeUpdateReceipt, runRuntimeUpdate, type ConsoleReservationResult } from '../daemon/runtime-update.js';
import { reviewRuntimeInfrastructure, runtimeUpdateActions, verifyRuntimeUpdateTarget } from '../daemon/runtime-update-host.js';
import { emitError, emitInfo, emitJson, emitStep, isJsonMode } from './output.js';
import { readCommandResult } from '../shared/command-result.js';
import { createDaemonClient } from '../daemon/daemon-client.js';
import { privateControlClient } from '../daemon/private-control-client.js';
import type { BackendControlService } from '../daemon/backend-control.js';
import type { BackendRpcService } from '../daemon/backend.rpc-service.js';
import { UPDATE_PROGRESS_ENV, withRuntimeUpdateProgress, writeRuntimeProgress } from '../shared/runtime-update-progress.js';
import type { RuntimeUpdateCall } from '../daemon/runtime-update-host.js';
import type { PreparedRuntimeUpdate, RuntimeUpdateReceipt, RuntimeUpdateStatus, VerifiedRuntimeReference } from '../shared/dto/runtime-update.js';

const directory = path.join(OMNITRON_HOME, 'runtime', 'local-updates');

export async function resumeRuntimeApplicationsCommand(digest: string, project: string, stack: string, review?: string): Promise<void> {
  const client = createDaemonClient(path.join(OMNITRON_HOME, 'daemon.sock'));
  let control: Awaited<ReturnType<typeof privateControlClient<BackendControlService>>> | undefined;
  try {
    const address = await (await client.service<BackendRpcService>('OmnitronBackend')).controlAddress();
    control = await privateControlClient<BackendControlService>(address.socket, 'OmnitronBackendControl', 10 * 60_000);
    const report = await control.service.resumeRuntimeApplications({ digest, project, stack, ...(review !== undefined && { review }) });
    if (!emitJson(report)) {
      emitInfo(`Owner ${report.owner.id} · ${report.applications.length} deferred · review ${report.review}`);
      for (const app of report.applications) emitInfo(app + ' · ' + (report.results.find(r => r.name === app)?.status ?? 'ready to resume'));
      for (const app of report.unresolved) emitInfo(app + ' · prior launch is unconfirmed');
    }
    if (report.unresolved.length || report.results.some(app => app.status !== 'online')) process.exitCode = 1;
  } catch (error) { emitError(error); process.exitCode = 1; }
  finally { await control?.close(); await client.disconnect(); }
}

/** A CLI response is admitted once. A missing acknowledgement never repeats a host action. */
export async function callRuntime<T>(runtime: VerifiedRuntimeReference, args: readonly string[], timeoutMs = 30 * 60_000, signal?: AbortSignal, run = releaseCommand): Promise<T> {
  let output: string;
  let failure: ReleaseCommandError | undefined;
  try {
    output = await run(OMNITRON_HOME, runtime.node, [runtime.cli, '--json', ...args], { timeoutMs, ...(signal && { signal }) });
  } catch (error) {
    if (!(error instanceof ReleaseCommandError)) throw error;
    failure = error;
    output = error.stdout.trim() ? error.stdout : error.stderr;
  }
  return readCommandResult<T>(output, args.join(' '), failure ? failure.status || 1 : 0, failure);
}

export async function reviewStackStopRuntime(artifact: string, controller: { instanceHome: string; daemonSocket: string }) {
  if (controller.instanceHome !== OMNITRON_HOME || controller.daemonSocket !== path.join(OMNITRON_HOME, 'daemon.sock'))
    throw Error('The runtime target and application stop must use the same local controller');
  const runtime = await verifyRuntimeUpdateTarget(path.join(OMNITRON_HOME, 'runtime', 'releases', artifact), artifact);
  const reviewInfrastructure = (id: string) => reviewRuntimeInfrastructure(id, args => callRuntime(runtime, args), { requireLive: true });
  const { current, infrastructure } = await reviewInfrastructure(artifact);
  if (!current || !/^[a-f0-9]{64}$/.test(current)) throw Error('The cold-start review did not identify the installed rollback runtime');
  if (current !== artifact && (await reviewInfrastructure(current)).current !== current)
    throw Error('The installed rollback runtime changed during the cold-start review');
  return infrastructure;
}

async function readJournal(digest?: string): Promise<Pick<RuntimeUpdateStatus, 'prepared' | 'receipt'>> {
  const prepared = await readPreparedRuntimeUpdate(directory);
  const receipt = await readRuntimeUpdateReceipt(directory, digest);
  const reviewed = !digest || prepared?.digest === digest ? prepared : null;
  if (digest && !reviewed && !receipt) throw Error('No local update has the requested plan digest');
  if ([reviewed, receipt].some(entry => entry && entry.plan.instance !== OMNITRON_HOME))
    throw Error('The local update belongs to another instance');
  return { prepared: reviewed, receipt };
}

async function inspect(digest?: string): Promise<RuntimeUpdateStatus> {
  const journal = await readJournal(digest);
  const selected = digest ? journal.receipt ?? journal.prepared : journal.prepared ?? journal.receipt;
  if (!selected) return { ...journal, runtime: null };
  const { target } = selected.plan;
  if (typeof target?.artifact !== 'string' || !/^[a-f0-9]{64}$/.test(target.artifact))
    throw Error('Invalid installed runtime artifact in the reviewed plan');
  const installed = path.join(OMNITRON_HOME, 'runtime', 'releases', target.artifact);
  const runtime = await verifyRuntimeUpdateTarget(installed, target.artifact);
  if (runtime.commit !== target.commit) throw Error('Installed runtime revision differs from the reviewed plan');
  if (Object.hasOwn(selected.plan, 'consoleReservation') && (!selected.plan.consoleReservation || runtime.directory !== installed))
    throw Error('The reserved Console requires its exact installed candidate');
  return { ...journal, runtime };
}

async function runsTarget(runtime: VerifiedRuntimeReference): Promise<boolean> {
  const ownRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
  return ownRoot === runtime.directory && await fs.realpath(process.execPath) === runtime.node &&
    Boolean(process.argv[1]) && await fs.realpath(process.argv[1]!) === runtime.cli;
}

export async function runtimeVerifyCommand(runtime: string): Promise<void> {
  try {
    const manifest = await verifyRuntimeArtifact(path.resolve(runtime));
    if (!emitJson(manifest)) emitInfo(`Verified runtime ${manifest.sha256}`);
  } catch (error) { emitError(error); process.exitCode = 1; }
}

export async function runtimeUpdateStatusCommand(digest?: string, journalOnly = false): Promise<void> {
  try {
    const status = journalOnly || (!digest && !isJsonMode()) ? await readJournal(digest) : await inspect(digest);
    if (!emitJson(status)) emitInfo(JSON.stringify(status, null, 2));
  } catch (error) { emitError(error); process.exitCode = 1; }
}

/** Host authority stays in the verified candidate's local CLI and its private instance journal. */
export async function runtimeUpdateCommand(operation: 'prepare' | 'reserve' | 'discard' | 'apply' | 'recover' | 'reconcile', value: string): Promise<void> {
  try {
    const reservation = operation === 'reserve' || operation === 'discard';
    const fromDirectory = operation === 'prepare' || reservation;
    const status = fromDirectory ? undefined : await inspect(value);
    let runtime = status ? status.runtime : await verifyRuntimeUpdateTarget(path.resolve(value));
    const recovery = operation === 'recover' || operation === 'reconcile';
    if (recovery && !status?.receipt) throw Error('Recovery requires a matching local update receipt');
    if (recovery && !status?.receipt?.plan.consoleReservation) {
      // A verified installed CLI can repair an older interrupted transaction.
      // A reserved Console instead needs the candidate's allocation protocol,
      // even if this CLI belongs to a different verified installation.
      const ownRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
      if (runtime?.directory !== ownRoot && path.dirname(ownRoot) === path.join(OMNITRON_HOME, 'runtime', 'releases'))
        runtime = await verifyRuntimeUpdateTarget(ownRoot, path.basename(ownRoot));
    }
    if (!runtime) throw Error('No verified candidate is available for this local update');
    const progress = process.env[UPDATE_PROGRESS_ENV] === '1' ? writeRuntimeProgress : emitStep;
    let result: PreparedRuntimeUpdate | RuntimeUpdateReceipt | ConsoleReservationResult;
    if (!(await runsTarget(runtime))) {
      // A complete transition includes its possible restoration. Its caller must outlive both bounded phases.
      result = await callRuntime(runtime, ['runtime', 'update', operation, fromDirectory ? runtime.directory : value],
        60 * 60_000, undefined, withRuntimeUpdateProgress(releaseCommand, progress));
    } else {
      const call: RuntimeUpdateCall = (args, options) => callRuntime(runtime, args, options?.timeoutMs, options?.signal);
      const actions = await runtimeUpdateActions({ runtime, instance: OMNITRON_HOME, call,
        run: releaseCommand, progress });
      result = reservation
        ? await runRuntimeUpdate({ actions, directory, operation, progress })
        : await runRuntimeUpdate({ actions, directory, operation, ...(operation !== 'prepare' && { digest: value }), progress });
    }
    if (reservation) {
      const hash = (candidate: unknown) => typeof candidate === 'string' && /^[a-f0-9]{64}$/.test(candidate);
      if (!result || !('reservation' in result) || result.protocol !== 1 || !hash(result.reservation) ||
          result.phase !== (operation === 'reserve' ? 'reserved' : 'discarded') ||
          !hash(result.target?.artifact) || typeof result.target.commit !== 'string' || !/^[a-f0-9]{40}$/.test(result.target.commit) ||
          (operation === 'reserve' && (result.target.artifact !== runtime.artifact || result.target.commit !== runtime.commit)) ||
          ((operation === 'reserve' || result.containerId !== undefined) && !hash(result.containerId)))
        throw Error('Invalid Console reservation receipt for this operation');
    }
    if (!emitJson(result)) {
      emitInfo(JSON.stringify(result, null, 2));
      if (!('phase' in result)) emitInfo(`Review the plan, then run omnitron runtime update apply ${result.digest}`);
    }
  } catch (error) { emitError(error); process.exitCode = 1; }
}
