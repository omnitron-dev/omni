import type { ResolvedContainer } from '../../infrastructure/types.js';
import type { StackExecutionScope } from './stack-execution.js';

/** A commitment to the *effective* Docker overrides. An explicit --entrypoint
 * clears the image CMD, and every subsequent entrypoint word becomes a CMD argument.
 * Neither argv nor image defaults are persisted or returned to a consumer. */
export interface InternalProcessPin {
  defaults: 'image' | 'entrypoint' | 'none';
  digest: string;
}

export interface InternalGroupPin extends Pick<ResolvedContainer, 'name' | 'image' | 'labels' | 'ports' | 'volumes' | 'resources' | 'shmSize'> {
  network: string;
  internalNetwork: string;
  internalProbeNetrc?: true;
  restart: 'no';
  hash: string;
  process: InternalProcessPin;
  probeDigest?: string;
}

/** Owner-generated launch data covered by installedEntryRevision. Never populated from app settings. */
export interface InternalServicePlan {
  origin: StackExecutionScope;
  execution: StackExecutionScope;
  app: string;
  group: string;
  pins: InternalGroupPin[];
}
