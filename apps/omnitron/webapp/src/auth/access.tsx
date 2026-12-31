import { createContext, useContext, useEffect, useLayoutEffect, useMemo, type ReactNode } from 'react';
import { Alert, Button } from '@mui/material';
import { LoadingScreen } from '@omnitron-dev/prism/components/loading-screen';
import { RoleBasedGuard, hasPermission, type AuthState } from '@omnitron-dev/prism/auth';
import type { ConsoleAccess } from '@omnitron-dev/omnitron/dto/services';
import { Link, useLocation } from 'react-router-dom';
import { consoleRoute, mayOpen, pageRequirements, workspaceLanding, type PagePermission } from 'src/routes/navigation';
import { access, type OmnitronConsoleSchema } from 'src/netron/client';
import { usePolledResource } from 'src/hooks/use-polled-resource';
import { useAuthStore } from './store';
import { useProjectStore } from 'src/stores/project.store';

type Services = OmnitronConsoleSchema['daemon'];
export type RpcPermission = {
  [S in keyof Services]: `${S & string}.${Extract<keyof Services[S], string>}`;
}[keyof Services];
interface AccessState {
  snapshot: ConsoleAccess | null;
  authorization: AuthState;
  can: (permission: RpcPermission) => boolean;
  refresh: () => Promise<void>;
  error: string | null;
}
const Context = createContext<AccessState>({
  snapshot: null,
  authorization: { isAuthenticated: false, isLoading: true },
  can: () => false,
  refresh: async () => {},
  error: null,
});

/** Session-keyed provider. A failed refresh clears effective grants; the server remains authoritative. */
export function ConsoleAccessProvider({ children }: { children: ReactNode }) {
  const user = useAuthStore((s) => s.user);
  const { pathname, search, hash } = useLocation();
  const { data, error, refresh } = usePolledResource(() => access.describe(), {
    intervalMs: 15_000,
    enabled: Boolean(user),
    resourceKey: user?.id ?? null,
  });
  const snapshot = !error && data?.userId === user?.id ? (data ?? null) : null;
  useEffect(() => {
    if (snapshot && user && snapshot.role !== user.role)
      useAuthStore.getState().setUser({ ...user, role: snapshot.role });
  }, [snapshot, user]);
  const value = useMemo<AccessState>(() => {
    const principal = snapshot
      ? {
          id: snapshot.userId,
          roles: [snapshot.role],
          permissions: snapshot.capabilities.filter((c) => c.allowed).map((c) => `${c.service}.${c.method}`),
        }
      : null;
    return {
      snapshot,
      authorization: { isAuthenticated: Boolean(user), isLoading: !snapshot && !error, user: principal },
      can: (permission) => hasPermission(principal, permission),
      refresh,
      error: error ?? null,
    };
  }, [snapshot, user, error, refresh]);
  const account = snapshot?.userId ?? null;
  useEffect(() => {
    const route = consoleRoute(pathname, search);
    if (account && !route.invalid && mayOpen(route.permission, value.can))
      useProjectStore.getState().saveCurrentRoute(pathname + search + hash, account);
  }, [account, pathname, search, hash, value.can]);
  return <Context.Provider value={value}><InventoryReaders sessionUser={user?.id ?? null} />{children}</Context.Provider>;
}
export const useAccess = () => useContext(Context);

// Layout effects run children first. Install the committed grants in a preceding
// sibling so even the first layout-phase poll sees this account's readers.
function InventoryReaders({ sessionUser }: { sessionUser: string | null }) {
  const { can, snapshot } = useAccess();
  const account = snapshot?.userId ?? null;
  const stackReader = can('OmnitronProject.listStacks') ? account : null;
  const projectReader = can('OmnitronProject.listProjects') ? account : null;
  useLayoutEffect(() => {
    useProjectStore.getState().setInventoryReaders(projectReader, stackReader, account, sessionUser);
  }, [projectReader, stackReader, account, sessionUser]);
  useLayoutEffect(() => () => useProjectStore.getState().setInventoryReaders(null, null), []);
  return null;
}

function useAuthorization() {
  return useAccess().authorization;
}

/** A UI hint, never a substitute for RPC authorization. */
export function Can({ permission, children }: { permission: RpcPermission; children: ReactNode }) {
  const { can } = useAccess();
  return can(permission) ? children : null;
}

/** A direct link keeps its URL. Let the reader choose a reachable list without replaying the old query. */
function UnavailablePage({ invalid = false }: { invalid?: boolean }) {
  const { can } = useAccess();
  const { pathname, search } = useLocation();
  const route = consoleRoute(pathname, search);
  const system = { project: null, stack: null };
  const badFilter = invalid && route.invalidStackFilter && !consoleRoute(pathname).invalid;
  const chooseStack = badFilter && can('OmnitronProject.listStacks');
  const destination = ((!invalid || badFilter || route.invalidParams) && workspaceLanding(route, can, chooseStack ? '/stacks' : route.parent))
    || workspaceLanding(system, can);
  return (
    <Alert severity={invalid ? 'warning' : 'info'} action={destination &&
      <Button component={Link} to={destination.path}>{chooseStack ? 'Choose a stack' : 'Open ' + destination.title}</Button>}>
      {badFilter ? 'This link needs one valid stack filter. Remove empty or repeated values.'
        : route.invalidParams ? 'This link repeats a parameter. Open the list and choose one item.'
        : invalid ? 'Invalid project or stack address.' : 'Your account does not have access to this area.'}
    </Alert>
  );
}

export function AccessBoundary({ permission, children }: { permission: PagePermission; children: ReactNode }) {
  const { error, refresh } = useAccess();
  if (error)
    return (
      <Alert severity="error" action={<Button onClick={() => void refresh()}>Retry</Button>}>
        Could not verify your access. {error}
      </Alert>
    );
  return (
    <RoleBasedGuard
      useAuth={useAuthorization}
      {...pageRequirements(permission)}
      loadingComponent={<LoadingScreen />}
      accessDeniedComponent={<UnavailablePage />}
    >
      {children}
    </RoleBasedGuard>
  );
}

export function PageAccess({ children }: { children: ReactNode }) {
  const { pathname, search } = useLocation();
  const { permission, invalid } = consoleRoute(pathname, search);
  if (invalid) return <UnavailablePage invalid />;
  return permission ? <AccessBoundary permission={permission}>{children}</AccessBoundary> : children;
}
