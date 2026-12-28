'use client';

import { useEffect, useSyncExternalStore } from 'react';
import type { UpdateMonitor, UpdateSnapshot } from '../../update-monitor/index.js';

export function useUpdateMonitor<T>(monitor: UpdateMonitor<T>): UpdateSnapshot<T> {
  useEffect(() => monitor.start(), [monitor]);
  return useSyncExternalStore(monitor.subscribe, monitor.getSnapshot, monitor.getServerSnapshot);
}
