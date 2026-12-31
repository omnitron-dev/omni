/** Access-keyed project and stack inventories, workspace bookmarks and daemon operations. */

import { isLostRpcAcknowledgement } from '@omnitron-dev/omnitron/dto/services';
import { readStackStart } from '@omnitron-dev/omnitron/release-reading';
import { create } from 'zustand';
import { isAccessDenied, isRpcTimeout } from '../utils/rpc-error';
export { isRpcTimeout } from '../utils/rpc-error';
import { useShallow } from 'zustand/shallow';
import { invokeStackLifecycle, project as projectRpc } from '../netron/client';
import { readStoredJson, removeStored, writeStoredJson } from '../utils/storage';
import { stacksInScope } from '../utils/stack-inventory';
import { useWorkspace, workspaceLocation } from '../routes/workspace';
import { consoleRoute, mayOpen, workspaceLanding } from '../routes/navigation';
import type { RpcPermission } from '../auth/access';
import type {
  DeploymentRecoveryInput,
  IProjectInfo,
  IStackInfo,
} from '@omnitron-dev/omnitron/dto/services';

// =============================================================================
// Types
// =============================================================================

/** Tracks in-flight start/stop operations per stack */
export type PendingOp = 'starting' | 'stopping' | 'resuming';

export interface AppOperation {
  action: 'start' | 'restart' | 'stop';
  generation?: string;
  state: 'pending' | 'unconfirmed';
}

export interface ContainerOperation {
  action: 'Starting' | 'Stopping' | 'Removing';
  state: AppOperation['state'];
}

export type StackActionResult = { state: 'confirmed' } | { state: 'partial' | 'unconfirmed' | 'failed' | 'busy'; message: string };

export type DirectoryFilter = 'all' | 'active' | 'idle' | 'imported';
export interface DirectoryReturn { entry: string; project: string; query: string; filter: DirectoryFilter }

interface ProjectState {
  /** Tab-local return address. Never persist search text, including filesystem paths. */
  directoryReturn: DirectoryReturn | null;
  rememberDirectory: (view: DirectoryReturn) => void;
  projects: IProjectInfo[];
  hasProjectSnapshot: boolean;
  stacksByProject: Record<string, IStackInfo[]>;
  stackReadErrors: Record<string, string | null>;
  stackNotices: Record<string, string>;
  clearStackNotice(key: string): void;
  /** In-flight operations keyed by "project/stack" */
  pendingOps: Record<string, PendingOp>;
  /** This console's local daemon only. Each entry also identifies one request. */
  appOperations: ReadonlyMap<string, AppOperation>;
  /** Native container IDs, independent of routes, display names and filters. */
  containerOperations: ReadonlyMap<string, ContainerOperation>;
  /** Saved route per workspace (key = project name or '__omnitron__') */
  workspaceRoutes: Record<string, string>;
  loading: boolean;
  error: string | null;

  fetchProjects: (afterChange?: boolean) => Promise<void>;
  setInventoryReaders: (projects: string | null, stacks: string | null, account?: string | null, sessionUser?: string | null) => void;
  fetchStacks: (project: string) => Promise<IStackInfo[] | null>;
  saveCurrentRoute: (path: string, owner: string) => void;
  addProject: (name: string, path: string) => Promise<void>;
  updateProject: (name: string, data: { path?: string; expectedRevision?: string }) => Promise<void>;
  removeProject: (name: string, expectedRevision?: string) => Promise<void>;
  /**
   * Start a stack, optionally FROM A RELEASE.
   *
   * Without `release` the daemon deploys what is on its disk, which is what
   * a development stand is for. A stack whose config says
   * `release: { mode: 'required' }` refuses that outright and names the two
   * commands instead — see `admitRelease`.
   */
  startStack: (project: string, stack: string, opts?: { release?: string; allowDirty?: boolean; workingTree?: boolean; deploymentReview?: string; recovery?: DeploymentRecoveryInput }) => Promise<StackActionResult>;
  resumeInstalledStack: (project: string, stack: string) => Promise<void>;
  stopStack: (project: string, stack: string, review: string, keepInfrastructure?: boolean) => Promise<void>;
  createStack: (project: string, data: { name: string; type: 'local' | 'remote' | 'cluster'; apps: string[] | 'all'; nodeIds?: string[] }) => Promise<IStackInfo>;
  deleteStack: (project: string, stack: string) => Promise<void>;
  /** Clear error message */
  clearError: () => void;
}

// =============================================================================
// Persistence
// =============================================================================

const STORAGE_KEY_ROUTES = 'omnitron_workspace_routes';
const accessChanged = 'Console access changed before the operation completed.';

function routesForAccount(account: string): Record<string, string> {
  const routes = readStoredJson<Record<string, string> | null>(`${STORAGE_KEY_ROUTES}:${account}`, null);
  return routes && typeof routes === 'object' && !Array.isArray(routes) ? routes : {};
}

/** Browser storage can outlive a permission, a route or an entire stack. Never probe a saved target. */
export function workspaceBookmark(
  routes: Record<string, string>,
  project: string | null,
  can: (permission: RpcPermission) => boolean,
  inventory?: readonly Pick<IStackInfo, 'name'>[],
): string | null {
  const saved = routes[project ?? '__omnitron__'];
  const home = { project, stack: null };
  if (typeof saved === 'string' && saved.startsWith('/') && !saved.includes('\\') && !/[\r\n\t]/.test(saved)) {
    const raw = saved.split(/[?#]/)[0]!;
    // Reject ambiguous paths, including encoded dot segments that a browser would resolve elsewhere.
    if (!raw.includes('//')) {
      const { pathname, search } = new URL(saved, 'https://console.invalid');
      const route = consoleRoute(pathname, search);
      if (raw === pathname && !route.invalid && route.project === project) {
        if (route.stack && can('OmnitronProject.listStacks') && inventory && !inventory.some(s => s.name === route.stack))
          return workspaceLanding(home, can, '/stacks')?.path ?? null;
        if (mayOpen(route.permission, can)) return saved;
        return workspaceLanding(route, can, route.parent)?.path ?? null;
      }
    }
  }
  return workspaceLanding(home, can)?.path ?? null;
}

// =============================================================================
// Store
// =============================================================================

export const useProjectStore = create<ProjectState>((set, get) => {

  const stackRequests = new Map<string, Promise<IStackInfo[] | null>>();
  let projectRequest: Promise<void> | null = null;
  let stackReader: string | null = null;
  let projectReader: string | null = null;
  let account: string | null = null;
  let sessionUser: string | null = null;
  let projectAccessGeneration = 0;
  let projectGeneration = 0;
  let inventoryGeneration = 0;

  const notice = (key: string, message?: string) => set(state => {
    const next = { ...state.stackNotices };
    if (message) next[key] = message;
    else delete next[key];
    return { stackNotices: next };
  });

  const refreshAfterStackChange = async (project: string, generation: number) => {
    if (generation !== inventoryGeneration) return;
    // A poll already in flight can have sampled the stack before this change.
    await stackRequests.get(project);
    if (generation === inventoryGeneration) await get().fetchStacks(project);
  };

  const runStackOperation = async (project: string, stack: string, op: PendingOp,
    execute: () => Promise<StackActionResult>, missingAcknowledgement: string): Promise<StackActionResult> => {
    const key = `${project}/${stack}`;
    if (get().pendingOps[key]) return { state: 'busy', message: `An operation is already pending for ${key}.` };
    const generation = inventoryGeneration;
    set(state => {
      const stackNotices = { ...state.stackNotices };
      delete stackNotices[key];
      return {
        stackNotices, pendingOps: { ...state.pendingOps, [key]: op },
        stacksByProject: op === 'resuming' ? state.stacksByProject : patchStackStatus(state.stacksByProject, project, stack, op),
      };
    });
    let result: StackActionResult;
    try {
      result = await execute();
    } catch (error) {
      result = isRpcTimeout(error) || isLostRpcAcknowledgement(error)
        ? { state: 'unconfirmed', message: missingAcknowledgement }
        : { state: 'failed', message: error instanceof Error ? error.message : String(error) };
    }
    if (generation === inventoryGeneration) {
      if (result.state !== 'confirmed') notice(key, result.message);
      try {
        await refreshAfterStackChange(project, generation);
      } finally {
        if (generation === inventoryGeneration) set(state => {
          const pendingOps = { ...state.pendingOps };
          delete pendingOps[key];
          return { pendingOps };
        });
      }
    }
    return generation === inventoryGeneration ? result : { state: 'unconfirmed', message: accessChanged };
  };

  const changeProject = async (execute: () => Promise<unknown>) => {
    const generation = projectAccessGeneration;
    set({ loading: Boolean(projectReader), error: null });
    try {
      await execute();
      if (generation === projectAccessGeneration) await get().fetchProjects(true);
    } catch (error) {
      if (generation === projectAccessGeneration) {
        set({ error: error instanceof Error ? error.message : String(error), loading: false });
        throw error;
      }
    }
    if (generation !== projectAccessGeneration) throw new Error(accessChanged);
  };

  const changeStack = async <T>(project: string, execute: () => Promise<T>, noticeKey?: string): Promise<T> => {
    const generation = inventoryGeneration;
    if (noticeKey) notice(noticeKey);
    try {
      const result = await execute();
      await refreshAfterStackChange(project, generation);
      if (generation === inventoryGeneration) return result;
    } catch (error) {
      if (generation === inventoryGeneration) {
        if (noticeKey) notice(noticeKey, error instanceof Error ? error.message : String(error));
        throw error;
      }
    }
    throw new Error(accessChanged);
  };

  return {
  directoryReturn: null,
  rememberDirectory: view => set({ directoryReturn: view }),
  projects: [],
  hasProjectSnapshot: false,
  stacksByProject: {},
  stackReadErrors: {},
  stackNotices: {},
  clearStackNotice: key => notice(key),
  pendingOps: {},
  appOperations: new Map(),
  containerOperations: new Map(),
  workspaceRoutes: {},
  loading: false,
  error: null,

  fetchProjects: async (afterChange = false) => {
    if (!projectReader) return;
    if (projectRequest && !afterChange) {
      await projectRequest;
      return;
    }
    const generation = ++projectGeneration;
    set({ loading: true, error: null });
    const request = projectRpc.listProjects().then(projects => {
      if (generation === projectGeneration) set({ projects, hasProjectSnapshot: true, loading: false });
    }).catch((err: Error) => {
      if (generation === projectGeneration) set({
        error: err.message, loading: false, hasProjectSnapshot: false,
        ...(isAccessDenied(err) && { projects: [], directoryReturn: null }),
      });
    });
    projectRequest = request;
    try { await request; } finally {
      if (projectRequest === request) projectRequest = null;
    }
  },

  setInventoryReaders: (projects, stacks, nextAccount = projects ?? stacks, nextUser = nextAccount) => {
    // A failed access poll revokes grants but cannot settle the user's earlier command.
    const userChanged = sessionUser !== nextUser;
    const accountChanged = account !== nextAccount;
    const changeProjects = accountChanged || projectReader !== projects;
    const changeStacks = accountChanged || stackReader !== stacks;
    if (!changeProjects && !changeStacks && !userChanged) return;
    sessionUser = nextUser;
    account = nextAccount;
    if (changeProjects) {
      projectReader = projects;
      projectGeneration++;
      projectAccessGeneration++;
      projectRequest = null;
    }
    if (changeStacks) {
      stackReader = stacks;
      inventoryGeneration++;
      stackRequests.clear();
    }
    if (accountChanged) removeStored(STORAGE_KEY_ROUTES);
    set({
      ...(changeProjects && { projects: [], directoryReturn: null, hasProjectSnapshot: false, loading: false, error: null }),
      ...(changeStacks && { stacksByProject: {}, stackReadErrors: {}, stackNotices: {}, pendingOps: {} }),
      ...(userChanged && { appOperations: new Map(), containerOperations: new Map() }),
      ...(accountChanged && { workspaceRoutes: account ? routesForAccount(account) : {} }),
    });
  },

  fetchStacks: async (projectName: string) => {
    if (!stackReader) return null;
    const generation = inventoryGeneration;
    const pending = stackRequests.get(projectName);
    if (pending) return pending;
    const request = (async () => {
    try {
      const stacks = await projectRpc.listStacks({ project: projectName });
      if (generation !== inventoryGeneration) return null;
      set((state) => ({
        stacksByProject: { ...state.stacksByProject, [projectName]: stacks },
        stackReadErrors: { ...state.stackReadErrors, [projectName]: null },
      }));

      return stacks;
    } catch (err) {
      if (generation === inventoryGeneration) {
        set(state => {
          const stackReadErrors = { ...state.stackReadErrors, [projectName]: (err as Error).message };
          if (!isAccessDenied(err)) return { stackReadErrors };
          // The caller may still read other projects. An absent observation is
          // different from a successful response with no configured stacks.
          const stacksByProject = { ...state.stacksByProject };
          delete stacksByProject[projectName];
          return { stackReadErrors, stacksByProject };
        });
      }
      return null;
    }
    })();
    stackRequests.set(projectName, request);
    try { return await request; } finally {
      if (stackRequests.get(projectName) === request) stackRequests.delete(projectName);
    }
  },

  saveCurrentRoute: (path, owner) => {
    if (account !== owner) return;
    const { project } = workspaceLocation({ pathname: path.split(/[?#]/)[0]! });
    const key = project ?? '__omnitron__';
    if (get().workspaceRoutes[key] === path) return;
    const routes = { ...get().workspaceRoutes, [key]: path };
    writeStoredJson(`${STORAGE_KEY_ROUTES}:${account}`, routes);
    set({ workspaceRoutes: routes });
  },

  addProject: (name, path) => changeProject(() => projectRpc.addProject({ name, path })),
  updateProject: (name, data) => changeProject(() => projectRpc.updateProject({ name, ...data })),
  removeProject: (name, expectedRevision) => changeProject(() => projectRpc.removeProject({ name, ...(expectedRevision !== undefined && { expectedRevision }) })),

  startStack: (project, stack, opts) => runStackOperation(project, stack, 'starting', async () => {
    if (opts?.recovery && !opts.deploymentReview) throw Error('A qualified recovery release requires a deployment review');
    if (opts?.deploymentReview !== undefined && (!opts.release || opts.allowDirty || opts.workingTree))
      throw Error('A deployment review requires its exact release');
    const reply = opts?.deploymentReview !== undefined
      ? await invokeStackLifecycle('deployReviewedRelease', { project, stack, release: opts.release!, review: opts.deploymentReview, ...(opts.recovery && { recovery: opts.recovery }) })
      : await invokeStackLifecycle('startStack', { project, stack,
      ...(opts?.release && { release: opts.release }), ...(opts?.workingTree && { workingTree: true }),
      ...(opts?.allowDirty && { allowDirty: true }),
    });
    const { outcome, issues, online, total } = readStackStart(reply);
    return outcome === 'confirmed' ? { state: outcome }
      : { state: outcome, message: `${project}/${stack}: ${online}/${total} apps online. ${issues.join('; ')}.` };
  }, `No start acknowledgement for ${project}/${stack}. Inspect the stack and deployment history before retrying.`),

  resumeInstalledStack: async (project, stack) => {
    await runStackOperation(project, stack, 'resuming', async () => {
      const result = await invokeStackLifecycle('resumeInstalledStack', { project, stack });
      if (result.outcome === 'running') return { state: 'confirmed' };
      const issues = result.nodes.filter(node => node.outcome !== 'running')
        .map(node => [node.node, node.outcome, node.reason].filter(Boolean).join(' · '));
      return { state: 'unconfirmed', message: [`Resume ${result.outcome}`, ...issues, result.operationId].join(' · ') };
    }, 'Resume acknowledgement unavailable. Check the stack and each recipient before another recovery.');
  },

  stopStack: async (project, stack, review, keepInfrastructure = false) => {
    await runStackOperation(project, stack, 'stopping', async () => {
      const result = await invokeStackLifecycle('stopStack', { project, stack, review, ...(keepInfrastructure && { keepInfrastructure: true }) });
      if (result.status !== 'stopped' || result.stopOperation?.phase !== 'stopped') throw new Error('Daemon did not confirm the complete stack stop');
      if (keepInfrastructure && result.stopOperation.keepInfrastructure !== true)
        throw new Error('Daemon did not confirm infrastructure preservation. Inspect the stop operation before retrying.');
      return { state: 'confirmed' };
    }, 'Stop acknowledgement has not arrived. Check the stack operation before retrying; applications may still be running.');
  },

  createStack: (project, data) => changeStack(project, () => projectRpc.createStack({ project, ...data })),
  deleteStack: async (project, stack) => {
    await changeStack(project, () => projectRpc.deleteStack({ project, stack }), `${project}/${stack}`);
  },

  clearError: () => set({ error: null }),
  };
});

// =============================================================================
// Helpers
// =============================================================================

/** Optimistically patch a single stack's status in the store */
function patchStackStatus(
  byProject: Record<string, IStackInfo[]>,
  project: string,
  stack: string,
  status: IStackInfo['status'],
): Record<string, IStackInfo[]> {
  const stacks = byProject[project];
  if (!stacks) return byProject;
  return {
    ...byProject,
    [project]: stacks.map((s) =>
      s.name === stack ? { ...s, status } : s,
    ),
  };
}

// Compare the request itself. A callback from a former reader cannot release
// another account's operation, even if both target the same qualified handle.
function changeOperation<T>(
  operations: ReadonlyMap<string, T>, key: string, expected: T | undefined, next: T | undefined,
  publish: (updated: ReadonlyMap<string, T>) => void,
): boolean {
  if (operations.get(key) !== expected) return false;
  const updated = new Map(operations);
  if (next !== undefined) updated.set(key, next);
  else updated.delete(key);
  publish(updated);
  return true;
}

export function changeAppOperation(name: string, expected: AppOperation | undefined, next?: AppOperation): boolean {
  return changeOperation(useProjectStore.getState().appOperations, name, expected, next,
    appOperations => useProjectStore.setState({ appOperations }));
}

export function changeContainerOperation(id: string, expected: ContainerOperation | undefined, next?: ContainerOperation): boolean {
  return changeOperation(useProjectStore.getState().containerOperations, id, expected, next,
    containerOperations => useProjectStore.setState({ containerOperations }));
}

/** Only a read begun after the lost reply can resolve it. A PID may be reused. */
export function beginLocalAppRead() {
  const operations = useProjectStore.getState().appOperations;
  if (!operations.size) return undefined;
  return (name: string, app: { status: string; generation?: string; pid: number | null }) => {
    const op = operations.get(name);
    if (op?.state !== 'unconfirmed') return;
    const confirmed = op.action === 'stop' ? app.status === 'stopped' && app.pid === null
      : app.status === 'online' && (op.action === 'start' || (op.generation && app.generation && op.generation !== app.generation));
    if (confirmed) changeAppOperation(name, op);
  };
}

// =============================================================================
// Selectors — use useShallow to prevent infinite re-render loops
// =============================================================================

export function useActiveProjectStacks(): IStackInfo[] {
  const { project } = useWorkspace();
  return useProjectStore(s => (project && s.stacksByProject[project]) || EMPTY_STACKS);
}

export function useProjectInfo(name: string) {
  return useProjectStore((s) => s.projects.find((p) => p.name === name));
}

export function useScopedStacks(): IStackInfo[] {
  const { project, stack } = useWorkspace();
  return useProjectStore(useShallow(s => stacksInScope(
    (project && s.stacksByProject[project]) || EMPTY_STACKS, stack,
  )));
}

const EMPTY_STACKS: IStackInfo[] = [];
