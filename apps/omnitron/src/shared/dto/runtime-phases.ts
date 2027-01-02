// Used by both the compiled daemon and the native Node TypeScript loader in Xec.
// Keep this module free of runtime imports from the compiled application.
export type RuntimeUpdatePhase = 'draining' | 'aborted' | 'stopping' | 'starting' | 'verifying' | 'accepted' | 'failed'
  | 'stopping-candidate' | 'restoring' | 'rolled-back' | 'recovery-required';

export const RUNTIME_UPDATE_TERMINAL_PHASES = ['accepted', 'rolled-back', 'aborted'] as const satisfies readonly RuntimeUpdatePhase[];
