// Per-tab, per-operator dispatch guard. Only a marker is stored, never a
// receipt, a capability or a credential. Controllers still own all outcomes.
export function operationMarker(kind: 'rollout' | 'deployment', account?: string, id?: string | null) {
  return account && id ? 'omnitron.submitted.' + JSON.stringify([kind, account, id]) : null;
}

export function wasSubmitted(key: string | null) {
  try { return !!key && sessionStorage.getItem(key) === 'sent'; } catch { return false; }
}

export function markSubmitted(key: string | null, active: boolean) {
  if (!key) return;
  try {
    if (active) sessionStorage.setItem(key, 'sent');
    else sessionStorage.removeItem(key);
  } catch { /* The active view still guards its own in-flight command. */ }
}
