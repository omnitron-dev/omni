import { createContext, useContext, useState, type ReactNode } from 'react';
import { useAccess } from 'src/auth/access';

export type ApplicationOrder = 'attention' | 'name' | 'cpu' | 'memory' | 'restarts';

interface ApplicationVisit {
  // React Router's entry key is the only value shared with history. Keep
  // filters in memory and never use a history-supplied URL as a destination.
  entry: string;
  origin: string;
  target: string;
  deployments: boolean;
  remote: boolean;
  project: string | null;
  handle: string;
  row: string;
  offset: number;
  query: string;
  onlyAttention: boolean;
  order: ApplicationOrder;
  status: string;
  grouped?: boolean;
  folds?: ReadonlyMap<string, boolean>;
  filteredFolds?: ReadonlyMap<string, boolean>;
}

interface ApplicationTrail {
  visit: ApplicationVisit | null;
  remember: (next: ApplicationVisit) => void;
}

const Trail = createContext<ApplicationTrail>({ visit: null, remember: () => {} });

export function useApplicationTrail() {
  return useContext(Trail);
}

/** One inventory visit per signed-in Console. Never retain readings, commands or earlier searches when switching readers or losing the grant. */
export function ApplicationTrailProvider({ children }: { children: ReactNode }) {
  const { can, snapshot } = useAccess();
  const [last, setLast] = useState<{ reader: string; visit: ApplicationVisit } | null>(null);
  const reader = snapshot?.userId;
  const visit = last && reader === last.reader && can(last.visit.remote ? 'OmnitronProject.listStacks' : 'OmnitronDaemon.getApp') && (
    last.visit.deployments ? can('OmnitronProject.getProjectApps') :
      can('OmnitronDaemon.status') && can(last.visit.project ? 'OmnitronProject.listStacks' : 'OmnitronDaemon.list')
  ) ? last.visit : null;
  if (last && !visit) setLast(null);
  const remember = (next: ApplicationVisit) => {
    if (reader) setLast({ reader, visit: next });
  };

  return <Trail.Provider value={{ visit, remember }}>{children}</Trail.Provider>;
}
