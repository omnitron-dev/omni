import type { ShownApp } from './app-address';
import { formatUptime } from './formatters';
import { formatBytes, formatCpu } from './metric-series';

type Observation = Pick<ShownApp, 'status' | 'instances' | 'cpu' | 'memory' | 'uptime'> & { restarts: number | null };

// A stopped deployment can carry placeholder zeros even when no process exists.
export const running = (app: Observation) => app.status === 'online' || (app.status === 'degraded' && !!app.instances);
export const cpu = (app: Observation) => formatCpu(running(app) ? app.cpu : null);
export const memory = (app: Observation) => formatBytes(running(app) ? app.memory : null);
export const uptime = (app: Observation) => running(app) ? formatUptime(app.uptime) : '—';
export const restarts = (app: Observation) =>
  app.restarts !== null && Number.isFinite(app.restarts) && (app.restarts > 0 || (running(app) && app.restarts === 0)) ? app.restarts : '—';
