/** Only public progress. Never return the administrative target, paths or remote command output. */
export interface InitialNodeInstall {
  id: string;
  nodeId: string;
  commit: string;
  artifact: string;
  phase: 'inspecting' | 'preparing' | 'transferring' | 'installing' | 'registering' | 'starting' | 'verifying' | 'ready' | 'blocked';
  /** Live observation only. Never authorizes a state transition or a retry. */
  transferStep?: 'capacity' | 'verifier' | 'archive' | 'extract' | 'source' | 'stage' | 'verify' | 'copy';
  startedAt: number;
  updatedAt: number;
  error?: string;
  retryable?: boolean;
  roles?: { ownerPid: number; guardianPid: number; backendPid: number };
}
