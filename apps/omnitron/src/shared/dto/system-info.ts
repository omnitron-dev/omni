/**
 * System info DTOs — wire shapes shared with the Omnitron Console.
 *
 * Declared away from the service implementation for the reason set out in
 * `./auth.ts`: a DTO that imports from an implementation drags decorators and
 * the server's dependency graph into the console's build.
 */

import type { DaemonRole } from '../../config/types.js';

/** The parts of a snapshot that are asked separately, each with its own budget. */
export type SnapshotSection = 'os' | 'cpu' | 'memory' | 'disks' | 'network' | 'docker' | 'storage';

export interface HostStorageResource {
  kind: 'array' | 'controller' | 'namespace';
  name: string;
  health: 'healthy' | 'degraded' | 'unknown';
  detail: string;
}

export interface HostStorageSnapshot {
  status: HostStorageResource['health'] | 'unsupported' | 'not-applicable';
  resources: HostStorageResource[];
  issues: string[];
}

export interface SystemSnapshot {
  /** When it was collected. A snapshot is served while the next is collected: read its age from this. */
  timestamp: number;
  /** How long collecting it took. */
  collectedMs: number;
  /**
   * The sections that did not answer, and why. Their fields hold no reading —
   * zeros, empty lists, `null` — and must not be shown as one: `docker: null`
   * with a reason here is not «no Docker».
   */
  unanswered: Partial<Record<SnapshotSection, string>>;

  os: {
    platform: string;
    distro: string;
    release: string;
    kernel: string;
    arch: string;
    hostname: string;
    uptime: number;
  };

  cpu: {
    manufacturer: string;
    brand: string;
    cores: number;
    physicalCores: number;
    speed: number;
    currentLoad: number;
    loadPerCore: number[];
    temperature: number | null;
  };

  memory: {
    total: number;
    used: number;
    free: number;
    available: number;
    /** Memory genuinely spoken for: total minus available. Prefer this over
     * `used`, which counts reclaimable cache on macOS and Linux. */
    committed: number;
    usedPercent: number;
    swapTotal: number;
    swapUsed: number;
  };

  disks: Array<{
    fs: string;
    type: string;
    size: number;
    used: number;
    available: number;
    usedPercent: number;
    mount: string;
  }>;

  /** Older peers omit hardware diagnostics. A timed-out collection returns null and names the section in unanswered. */
  storage?: HostStorageSnapshot | null;

  network: {
    /** False until all reported external interfaces have a measurable rate. Older peers omit this field. */
    rateAvailable?: boolean;
    interfaces: Array<{
      iface: string;
      ip4: string;
      ip6: string;
      mac: string;
      speed: number | null;
      operstate: string;
    }>;
    rxSec: number;
    txSec: number;
  };

  docker: {
    running: number;
    paused: number;
    stopped: number;
  } | null;

  daemon: {
    version?: string;
    build?: import('../build-stamp.js').BuildStamp | null;
    role: DaemonRole;
    pid: number;
    nodeVersion: string;
    v8Version: string;
    uptimeMs: number;
    memoryUsage: {
      rss: number;
      heapTotal: number;
      heapUsed: number;
      external: number;
    };
  };
}

/** A disk poll never needs the network, container or hardware inventory. */
export type DiskSnapshot = Pick<SystemSnapshot, 'timestamp' | 'collectedMs' | 'disks' | 'unanswered'>;
export type CapacitySnapshot = Pick<DiskSnapshot, 'timestamp' | 'unanswered'> & {
  disks: Pick<DiskSnapshot['disks'][number], 'mount' | 'size' | 'available'>[];
};

/** Collection normally completes within 3 s and Console polls every 5 s. */
export function readSystemSnapshot(snapshot: Pick<SystemSnapshot, 'timestamp' | 'unanswered'>, now = Date.now()) {
  const ageMs = now - snapshot.timestamp;
  const timing = !Number.isFinite(ageMs) ? 'unknown' : ageMs < -15_000 ? 'clock-skew' : ageMs > 15_000 ? 'stale' : 'current';
  const missing = Object.entries(snapshot.unanswered ?? {});
  return { ageMs, timing, missing, complete: !missing.length && timing === 'current' };
}
