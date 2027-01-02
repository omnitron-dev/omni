/** Public projection. Operator paths, SSH parameters and raw host replies stay on the controller. */
export interface PlatformUpdate {
  id: string;
  nodeId: string;
  review: string;
  from: string;
  commit: string;
  version: string;
  stacks: string[];
  phase: 'ready' | 'requested' | 'preparing' | 'staging' | 'checking' | 'updating' | 'verifying'
    | 'accepted' | 'rolled-back' | 'unconfirmed' | 'expired';
  updatedAt: string;
  expiresAt: string;
}
