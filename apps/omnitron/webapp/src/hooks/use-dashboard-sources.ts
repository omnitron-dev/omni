import { useAccess } from 'src/auth/access';
import { daemon, alerts, metrics, project, nodes } from 'src/netron/client';
import { useStackContext } from './use-stack-context';
import { usePolledResource, type PolledResource } from './use-polled-resource';
import type { PollState } from 'src/utils/poll-runner';
import { shownApps } from 'src/utils/app-address';
import { METRIC_WINDOWS, metricScope, type MetricWindow } from 'src/utils/metric-series';
import { panelSource, type DashboardConfig } from 'src/utils/dashboard-layout';
import type { ChartData, DashboardSources } from 'src/components/dashboard-panels';

function reading<T>(resource: PollState<T>, granted: boolean): PollState<T> {
  return granted
    ? resource
    : { data: null, loading: false, error: 'This session has no permission to read this source.' };
}

/** Global dashboard panels describe the connected daemon. Metrics also compares reporting nodes. */
export async function readMetricHistory({
  activeProject, activeStack, window, canNodes, globalScope,
}: {
  activeProject: string | null;
  activeStack: string | null;
  window: MetricWindow;
  canNodes: boolean;
  globalScope: 'daemon' | 'all';
}): Promise<ChartData & { received: number }> {
  const period = METRIC_WINDOWS[window];
  const to = Date.now();
  const from = to - period.duration;
  const localOnly = !activeProject && globalScope === 'daemon';
  const [series, stacks, registry] = await Promise.all([
    metrics.querySeries({
      names: ['cpu_percent', 'memory_bytes'], from, to, interval: period.interval, limit: 120,
    }),
    activeProject ? project.listStacks({ project: activeProject }) : [],
    !localOnly && canNodes ? nodes.listNodes() : [],
  ]);
  return {
    series: localOnly ? series.filter(row => !row.labels?.['node']) : series,
    names: Object.fromEntries(registry.map(node => [node.id, node.name])),
    scope: activeProject ? metricScope(activeProject, activeStack, stacks, registry) : undefined,
    from,
    to,
    received: Date.now(),
  };
}

/** Subscribe once per data source, regardless of how many panels display it. */
export function useDashboardSources(board: DashboardConfig, live: boolean) {
  const { can, snapshot } = useAccess();
  const { activeProject, activeStack, namespacePrefix } = useStackContext();
  const canStatus = can('OmnitronDaemon.status');
  const canApps = activeProject ? can('OmnitronProject.getProjectApps') : canStatus;
  const canAlerts = can('OmnitronAlerts.getSummary');
  const canNodes = can('OmnitronNodes.listNodes');
  const canHistory =
    can('OmnitronMetrics.querySeries') && (!activeProject || can('OmnitronProject.listStacks'));
  const required = new Set(board.panels.map(p => panelSource(p.type, p.config.metric)));
  const needHistory = required.has('history');
  const needAlerts = required.has('alerts');
  const needApps = required.has('apps');
  const needStatus = required.has('status') || (!activeProject && needApps);
  const subject = activeProject ? [activeProject, activeStack].filter(Boolean).join(' / ') : 'Connected daemon';
  const scopeKey = JSON.stringify([activeProject, activeStack, snapshot?.userId]);
  const intervalMs = board.refreshInterval;
  const status = usePolledResource(() => daemon.status(), {
    intervalMs,
    paused: !live,
    enabled: needStatus && canStatus,
    resourceKey: snapshot?.userId,
  });
  const inventory = usePolledResource(
    async () => {
      const rows = await project.getProjectApps({ project: activeProject! });
      return shownApps(activeProject, activeStack, rows, [])!;
    },
    {
      intervalMs,
      paused: !live,
      enabled: Boolean(activeProject) && needApps && canApps,
      resourceKey: JSON.stringify([scopeKey, canApps]),
    }
  );
  const alert = usePolledResource(() => alerts.getSummary(), {
    intervalMs,
    paused: !live,
    enabled: needAlerts && canAlerts,
    resourceKey: snapshot?.userId,
  });
  const history = usePolledResource<ChartData>(
    () => readMetricHistory({ activeProject, activeStack, window: board.window, canNodes, globalScope: 'daemon' }),
    {
      intervalMs,
      paused: !live,
      enabled: needHistory && canHistory,
      resourceKey: JSON.stringify([scopeKey, board.window, canHistory, canNodes]),
    }
  );
  const apps = activeProject
    ? inventory
    : { ...status, data: status.data ? shownApps(null, null, null, status.data.apps) : null };
  const sources: DashboardSources = {
    subject,
    prefix: namespacePrefix,
    apps: reading(apps, canApps),
    status: reading(status, canStatus),
    alerts: reading(alert, canAlerts),
    history: reading(history, canHistory),
  };
  const refresh = () => {
    const requests: Array<Promise<void>> = [];
    const read = (needed: boolean, resource: Pick<PolledResource<unknown>, 'refresh'>) => {
      if (needed) requests.push(resource.refresh());
    };
    read(needHistory && canHistory, history);
    read(needAlerts && canAlerts, alert);
    read(needStatus && canStatus, status);
    read(Boolean(activeProject) && needApps && canApps, inventory);
    return Promise.all(requests);
  };
  const available = { apps: canApps, status: canStatus, alerts: canAlerts, history: canHistory };
  return { sources, refresh, available };
}
