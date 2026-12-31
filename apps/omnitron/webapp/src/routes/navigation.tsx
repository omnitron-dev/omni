import { hasRepeatedParam, workspaceHref, workspaceLocation, type Workspace } from './workspace';
import type { ReactNode } from 'react';
import type { LayoutNavData, LayoutNavItem } from '@omnitron-dev/prism/layouts';
import type { RpcPermission } from 'src/auth/access';
import {
  AccessIcon,
  AlertIcon,
  AppsIcon,
  AuditIcon,
  BackupIcon,
  ChipIcon,
  ContainersIcon,
  DashboardBuilderIcon,
  DashboardIcon,
  DeployIcon,
  FolderIcon,
  LogsIcon,
  MetricsIcon,
  NodesIcon,
  PipelineIcon,
  ProjectIcon,
  ReleaseIcon,
  SettingsIcon,
  StacksIcon,
  SystemInfoIcon,
  SyncIcon,
  TerminalIcon,
  TopologyIcon,
  TraceIcon,
} from 'src/assets/icons';

type Grants = [RpcPermission, ...RpcPermission[]];
export type PagePermission = RpcPermission | Grants | { all: Grants };

/** Shared by Prism's route guard and the links offered in both navigation surfaces. */
export function pageRequirements(grant: PagePermission) {
  if (typeof grant === 'string') return { permissions: [grant], permissionStrategy: 'all' as const };
  if (Array.isArray(grant)) return { permissions: grant, permissionStrategy: 'any' as const };
  return { permissions: grant.all, permissionStrategy: 'all' as const };
}

export function mayOpen(grant: PagePermission | undefined, can: (permission: RpcPermission) => boolean) {
  if (!grant) return true;
  const { permissions, permissionStrategy } = pageRequirements(grant);
  return permissionStrategy === 'all' ? permissions.every(can) : permissions.some(can);
}

interface Destination {
  path: string;
  title: string;
  icon: ReactNode;
  permission?: PagePermission;
  projectPermission?: PagePermission;
  scope?: 'system' | 'project';
  stackFilter?: boolean;
}

/** The rail, command palette, route guard and stack picker share these destinations. */
const sections: { title: string; pinned?: boolean; items: Destination[] }[] = [
  {
    title: 'Workspace',
    pinned: true,
    items: [
      { path: '/', title: 'Overview', icon: <DashboardIcon />, permission: 'OmnitronDaemon.status', stackFilter: true },
      { path: '/projects', scope: 'system', title: 'Projects', icon: <ProjectIcon />, permission: 'OmnitronProject.listProjects' },
      {
        path: '/stacks',
        title: 'Stacks',
        icon: <StacksIcon />,
        permission: 'OmnitronProject.listStacks',
        scope: 'project',
        stackFilter: true,
      },
      {
        path: '/apps',
        title: 'Applications',
        icon: <AppsIcon />,
        permission: 'OmnitronProject.getProjectApps',
        scope: 'project',
        stackFilter: true,
      },
      { path: '/studio', title: 'Agent Studio', icon: <ChipIcon />, permission: 'OmnitronStudio.workspace', stackFilter: true },
    ],
  },
  {
    title: 'Delivery',
    items: [
      {
        path: '/releases',
        title: 'Releases',
        icon: <ReleaseIcon />,
        permission: 'OmnitronRelease.list',
        stackFilter: true,
      },
      {
        path: '/deployments',
        title: 'Deployments',
        icon: <DeployIcon />,
        permission: ['OmnitronProject.getDeployProgress', 'OmnitronRelease.deployments', 'OmnitronDeploy.getHistory'],
        projectPermission: ['OmnitronProject.listStacks', 'OmnitronProject.getDeployProgress', 'OmnitronRelease.deployments', 'OmnitronDeploy.getHistory'],
        stackFilter: true,
      },
      { path: '/flows', title: 'Flows', icon: <SyncIcon />, permission: ['OmnitronFlows.list', 'OmnitronFlows.catalog'], stackFilter: true },
      { path: '/pipelines', title: 'Pipelines', icon: <PipelineIcon />, permission: ['OmnitronPipelines.listPipelines', 'OmnitronPipelines.listRuns'],
        projectPermission: 'OmnitronPipelines.listWorkspace', stackFilter: true },
    ],
  },
  {
    title: 'Observability',
    items: [
      { path: '/logs', title: 'Logs', icon: <LogsIcon />, permission: 'OmnitronLogs.queryLogs', stackFilter: true },
      {
        path: '/metrics',
        title: 'Metrics',
        icon: <MetricsIcon />,
        permission: ['OmnitronMetrics.getSnapshot', 'OmnitronMetrics.querySeries'],
        stackFilter: true,
      },
      {
        path: '/traces',
        title: 'Traces',
        icon: <TraceIcon />,
        permission: 'OmnitronTraces.queryTraces',
        scope: 'system',
      },
      { path: '/alerts', scope: 'system', title: 'Alerts', icon: <AlertIcon />, permission: ['OmnitronAlerts.getRules', 'OmnitronAlerts.getActiveAlerts', 'OmnitronAlerts.getEvents'] },
      {
        path: '/dashboard-builder',
        title: 'Dashboard Builder',
        icon: <DashboardBuilderIcon />,
        permission: [
          'OmnitronDaemon.status',
          'OmnitronProject.getProjectApps',
          'OmnitronMetrics.querySeries',
          'OmnitronAlerts.getSummary',
        ],
        stackFilter: true,
      },
    ],
  },
  {
    title: 'Infrastructure',
    items: [
      {
        path: '/topology',
        title: 'Topology',
        icon: <TopologyIcon />,
        permission: 'OmnitronNodes.listNodes',
        stackFilter: true,
      },
      { path: '/nodes', scope: 'system', title: 'Nodes', icon: <NodesIcon />, permission: 'OmnitronNodes.listNodes' },
      {
        path: '/containers',
        title: 'Containers',
        icon: <ContainersIcon />,
        permission: 'OmnitronInfra.listContainers',
        projectPermission: ['OmnitronInfra.listContainers', 'OmnitronProject.listStacks'],
        stackFilter: true,
      },
      { path: '/terminal', scope: 'system', title: 'SSH workspace', icon: <TerminalIcon />, permission: 'OmnitronTerminal.open' },
      { path: '/files', scope: 'system', title: 'Files', icon: <FolderIcon />, permission: 'OmnitronFiles.roots' },
      {
        path: '/backups', scope: 'system', title: 'Backups', icon: <BackupIcon />,
        permission: ['OmnitronBackups.getBackupStatus', 'OmnitronBackups.listBackups', 'OmnitronBackups.listOperations'],
      },
    ],
  },
  {
    title: 'Administration',
    items: [
      { path: '/access', scope: 'system', title: 'Access', icon: <AccessIcon />, permission: 'OmnitronAccess.describe' },
      { path: '/audit', scope: 'system', title: 'Audit', icon: <AuditIcon />,
        permission: { all: ['OmnitronAudit.available', 'OmnitronAudit.list'] } },
      { path: '/system', scope: 'system', title: 'System', icon: <SystemInfoIcon />, permission: 'OmnitronSystemInfo.getSnapshot' },
      { path: '/settings', scope: 'system', title: 'Settings', icon: <SettingsIcon /> },
    ],
  },
];

const byPath = new Map(sections.flatMap((section) => section.items.map((item) => [item.path, item] as const)));

function inWorkspace(scope: Destination['scope'], project: string | null) {
  return !scope || scope === (project ? 'project' : 'system');
}

/** Prefer the parent list of a denied detail, then the first readable page in this workspace. */
export function workspaceLanding(workspace: Workspace, can: (permission: RpcPermission) => boolean, parent = '/') {
  const readable = (item: Destination) => inWorkspace(item.scope, workspace.project) &&
    mayOpen(workspace.project ? item.projectPermission ?? item.permission : item.permission, can);
  const preferred = byPath.get(parent);
  const item = preferred && readable(preferred) ? preferred : [...byPath.values()].find(readable);
  return item ? { title: item.title, path: workspaceHref(workspace, item.path) } : null;
}

export function consoleRoute(pathname: string, search = '') {
  const location = workspaceLocation({ pathname, search });
  const { pagePath, project, appDetail, stackDetail } = location;
  const parts = pagePath.split('/').filter(Boolean);
  const [page = ''] = parts;
  const process = page === 'processes' && !project && parts.length === 2;
  const parent = process ? '/' : '/' + page;
  const item = byPath.get(parent);
  const release = page === 'releases' && parts.length === 2;
  const params = new URLSearchParams(search);
  // The permission check, workspace bookmark and page must agree on one target.
  const invalidParams = !location.invalid && parts.length === 1 && (
    (page === 'studio' && hasRepeatedParam(params, 'team', 'tab', 'before')) ||
    (page === 'flows' && hasRepeatedParam(params, 'flow', 'new', 'team', 'proposal', 'before'))
  );
  const invalid = invalidParams || location.invalid || !item || !inWorkspace(item.scope, project) ||
    (parts.length > 1 && !(process || release || appDetail || stackDetail));
  const proposal = !invalid && page === 'flows' && !!params.get('team') && !!params.get('proposal') && !params.has('flow') && !params.has('new');
  let detailPermission: RpcPermission | undefined;
  if (appDetail || process) detailPermission = 'OmnitronDaemon.getApp';
  else if (page === 'nodes' && !project && params.has('node')) detailPermission = 'OmnitronNodes.getNodeDaemonStatus';
  else if (page === 'traces' && !project && params.has('trace')) detailPermission = 'OmnitronTraces.getTrace';
  else if (page === 'pipelines' && !project && params.get('run')) detailPermission = 'OmnitronPipelines.getRunStatus';
  else if (release) detailPermission = 'OmnitronRelease.get';
  else if (proposal) detailPermission = 'OmnitronStudio.flowProposal';
  else if (!invalid && page === 'flows' && params.get('flow')) detailPermission = 'OmnitronFlows.get';
  return {
    permission: detailPermission ?? (project ? item?.projectPermission ?? item?.permission : item?.permission),
    detail: stackDetail || !!detailPermission,
    scope: item?.scope,
    stackFilter: Boolean(!invalid && project && item?.stackFilter),
    ...location, parent, invalid, invalidParams,
  };
}

export function consoleNavigation(workspace: Workspace, can: (permission: RpcPermission) => boolean, pathname = '/', search = ''): LayoutNavData {
  const { project } = workspace;
  const current = consoleRoute(pathname, search);
  return sections
    .map(({ title: sectionTitle, pinned, items }) => ({
      id: sectionTitle.toLowerCase(),
      subheader: sectionTitle,
      collapsible: !pinned,
      items: items
        .flatMap<LayoutNavItem>(({ title, path, icon, scope, permission, projectPermission }) => {
          if (!inWorkspace(scope, project)) return [];
          const grant = project ? projectPermission ?? permission : permission;
          const mayList = mayOpen(grant, can);
          const selected = !current.invalid && current.project === project && current.parent === path;
          const mayReadDetail = selected && typeof current.permission === 'string' && can(current.permission);
          if (!mayList && !mayReadDetail) return [];
          return [{ id: path.slice(1) || 'dashboard', title, icon,
            path: mayList ? workspaceHref(workspace, path) : pathname + search,
            current: selected && (current.detail && mayList ? 'location' : 'page'),
          }];
        }),
    }))
    .filter((section) => section.items.length > 0);
}
