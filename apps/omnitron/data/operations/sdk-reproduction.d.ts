import type { TargetRuntime } from './runtime-identity.js';

export declare function sdkReproduction(manifestSha256: string, upstream: {
  repo: string;
  ref?: string;
  commit: string;
  reproduced: {
    tree: string;
    packages: ReadonlyArray<{ name: string; version: string; file: string; integrity: string }>;
  };
}, target: TargetRuntime): string;
