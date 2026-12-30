import { useLocation, useNavigate } from 'react-router-dom';

/** A link requests a tab. Each page selects only from the current account's permitted tabs. */
export function usePageTab(defaultTab: string) {
  const { pathname, search, hash, state } = useLocation();
  const navigate = useNavigate();
  const params = new URLSearchParams(search);
  const requested = params.getAll('tab');
  const select = (tab: string) => {
    const next = new URLSearchParams(params);
    if (tab === defaultTab) next.delete('tab');
    else next.set('tab', tab);
    void navigate({ pathname, search: next.toString(), hash }, { state, preventScrollReset: true });
  };
  return [requested.length === 1 ? requested[0] : defaultTab, select] as const;
}
