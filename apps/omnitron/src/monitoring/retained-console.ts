import fs from 'node:fs/promises';
import path from 'node:path';
import { OMNITRON_HOME } from '../config/defaults.js';
import { readRuntimeUpdateReceipt } from '../daemon/runtime-update.js';
import type { ContainerState } from '../infrastructure/types.js';
import { reviewedRuntimeConsole } from '../shared/dto/runtime-update.js';
import { assertConsoleOwnership, consoleContainerName, CONSOLE_INSTANCE_LABEL } from '../webapp/console-container.js';

function localConsole(service: ContainerState, home: string) {
  const labels = service.labels;
  const mounts = service.mounts?.filter(m => m.target === '/etc/nginx/nginx.conf');
  return labels?.['omnitron.managed'] === 'true' && labels['omnitron.internal'] === 'true' &&
    labels['omnitron.service'] === 'omnitron-nginx' && labels[CONSOLE_INSTANCE_LABEL] === home &&
    !service.project && !service.stack && !service.app && !labels['omnitron.project'] && !labels['omnitron.stack'] &&
    !labels['omnitron.app'] && mounts?.length === 1 && mounts[0]?.type === 'bind' && mounts[0].readOnly &&
    mounts[0].source === path.join(home, 'webapp/nginx/nginx.conf') && assertConsoleOwnership(service, home);
}

/** Historical exit codes stay visible. This observation never grants cleanup or restart authority. */
export async function retainedConsoles(services: ContainerState[], required: ReadonlySet<string>, home = OMNITRON_HOME) {
  const retained = new Set<string>();
  const canonical = consoleContainerName(home);
  const prefix = canonical + '-retained-';
  const stopped = services.filter(s => s.status === 'exited' && !required.has(s.name) &&
    s.name.startsWith(prefix) && /^[a-f0-9]{12}$/.test(s.name.slice(prefix.length)));
  if (!stopped.length) return retained;

  try {
    const live = services.filter(s => s.name === canonical);
    const current = live[0];
    if (live.length !== 1 || current?.status !== 'running' || current.health !== 'healthy' || current.error ||
        (current.provisioning && current.provisioning !== 'ready') || !localConsole(current, home)) return retained;

    const directory = path.join(home, 'runtime/local-updates');
    const stat = await fs.lstat(directory);
    if (!stat.isDirectory() || (stat.mode & 0o077) || (process.getuid && stat.uid !== process.getuid()) ||
        await fs.realpath(directory) !== directory) return retained;
    const latest = await readRuntimeUpdateReceipt(directory);
    if (latest?.phase !== 'accepted' || latest.plan.instance !== home) return retained;
    const publication = latest.acceptance?.console;
    const target = reviewedRuntimeConsole(latest.plan, 'target');
    if (!target || !publication || !('containerId' in publication) || publication.containerId !== current.containerId ||
        publication.commit !== target.commit || publication.artifact !== target.artifact ||
        !latest.consoleAllocation?.target?.creation || latest.consoleAllocation.target.creation !== current.labels?.['omnitron.creation']) return retained;

    const files = (await fs.readdir(directory)).filter(name => /^[a-f0-9]{64}\.json$/.test(name));
    for (const service of stopped) {
      const exit = service.exit;
      if (!exit || exit.oomKilled !== false || exit.engineError !== false || !Number.isInteger(exit.code) || exit.code < 0 || exit.code > 255 ||
          (service.error && service.error !== 'exit code ' + exit.code) || service.provisioning || !localConsole(service, home) ||
          service.containerId === current.containerId) continue;
      const matches = files.filter(name => name.startsWith(service.name.slice(prefix.length)));
      if (matches.length !== 1) continue;
      const receipt = await readRuntimeUpdateReceipt(directory, matches[0]!.slice(0, 64));
      if (receipt?.phase !== 'rolled-back' || !receipt.restoreAttempted || receipt.plan.instance !== home ||
          receipt.plan.consolePublication?.containerId !== service.containerId || !receipt.consoleAllocation?.previous?.readyAt) continue;
      const expected = reviewedRuntimeConsole(receipt.plan, 'previous');
      if (!expected || receipt.acceptance?.console.commit !== expected.commit || receipt.acceptance.console.artifact !== expected.artifact) continue;
      const phases = receipt.phaseEnteredAt;
      const timeline = [service.startedAt, phases?.draining, phases?.stopping, exit.finishedAt,
        phases?.['rolled-back'], receipt.updatedAt, latest.updatedAt].map(when => Date.parse(when ?? ''));
      if (timeline.every((time, i) => time > 0 && (!i || time >= timeline[i - 1]!))) retained.add(service.name);
    }
    return retained;
  } catch {
    // Unavailable or conflicting local evidence leaves the ordinary unknown-intent warning in place.
    return new Set<string>();
  }
}
