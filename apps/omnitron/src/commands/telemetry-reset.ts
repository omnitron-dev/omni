import { InvalidArgumentError } from 'commander';
import type { OutputCommand } from '../cli/output-command.js';
import {
  isTelemetryResetPreview, isTelemetryResetResult, isTelemetryResetScope, isTelemetryReview,
  type ITelemetryResetService,
} from '../shared/dto/telemetry-reset.js';
import { formatBytes } from '../shared/format.js';
import { emitError, emitInfo, emitJson, emitSuccess } from './output.js';

const coverage = 'Covers all apps and synced copies in this controller’s PostgreSQL database. ' +
  'Audit records, files and remote databases stay intact. New and queued entries can appear after the reset.';

function once(value: string, previous?: string): string {
  if (previous !== undefined) throw new InvalidArgumentError('Specify this option only once.');
  return value;
}

export function registerTelemetryReset(program: OutputCommand): void {
  const telemetry = program.command('telemetry').description('Manage stored metrics and logs');
  telemetry.command('reset').allowExcessArguments(false)
    .description('Preview a permanent history reset. ' + coverage)
    .requiredOption('--scope <kind>', 'Select metrics, logs or both', once)
    .option('--dry-run', 'Preview only (default)')
    .option('--review <uuid>', 'Apply the matching single-use preview before it expires', once)
    .option('--receipt <uuid>', 'Read a completed reset by review UUID without deleting anything', once)
    .structuredAction(telemetryResetCommand);
}

export async function telemetryResetCommand({ scope, review, receipt, dryRun }: {
  scope: string; review?: string; receipt?: string; dryRun?: boolean;
}): Promise<void> {
  const id = review !== undefined ? review : receipt;
  if (!isTelemetryResetScope(scope) || (review !== undefined && receipt !== undefined)
    || (id !== undefined && (dryRun || !isTelemetryReview(id)))) {
    emitError('Use --scope metrics|logs|both with at most one of --dry-run, --review <uuid> or --receipt <uuid>.', { outcome: 'not-started' });
    process.exitCode = 1;
    return;
  }

  const { createDaemonClient } = await import('../daemon/daemon-client.js');
  const client = createDaemonClient();
  let pendingReview = receipt;
  try {
    const service = await client.service<ITelemetryResetService>('OmnitronTelemetry');
    if (id === undefined) {
      const preview = await service.previewReset({ scope });
      if (!isTelemetryResetPreview(preview, scope)) throw Error('Invalid telemetry reset preview.');
      if (emitJson(preview)) return;
      emitInfo(`Preview only · Controller ${preview.controller} · Database ${preview.database}`);
      for (const target of preview.targets) emitInfo(`${target.kind} · ${formatBytes(target.bytes)}`);
      emitInfo(coverage);
      emitInfo(`To permanently delete this history before ${preview.expiresAt}, run\nomnitron telemetry reset --scope ${scope} --review ${preview.review}`);
      return;
    }

    // A lost response can follow a committed reset. Never obtain a new review or retry here.
    pendingReview = id;
    const result = receipt !== undefined
      ? await service.resetReceipt({ scope, review: id })
      : await service.resetHistory({ scope, review: id });
    if (result === null) throw Error('No confirmed reset receipt is available.');
    if (!isTelemetryResetResult(result, scope)) throw Error('Invalid telemetry reset receipt.');
    if (emitJson(result)) return;
    emitSuccess(`History reset at ${result.completedAt} · Controller ${result.controller} · Database ${result.database}`);
    for (const target of result.targets)
      emitInfo(`${target.kind} · ${formatBytes(target.beforeBytes)} → ${formatBytes(target.afterBytes)}`);
    emitInfo(coverage);
  } catch (error) {
    if (pendingReview !== undefined) {
      const message = error instanceof Error ? error.message : 'The controller did not confirm the reset.';
      const receiptCommand = `omnitron telemetry reset --scope ${scope} --receipt ${pendingReview}`;
      emitError(`${message} Do not repeat the reset. Check the receipt with\n${receiptCommand}`,
        { scope, outcome: 'unknown', receiptCommand });
    } else emitError(error, { scope, outcome: 'not-started' });
    process.exitCode = 1;
  } finally {
    await client.disconnect();
  }
}
