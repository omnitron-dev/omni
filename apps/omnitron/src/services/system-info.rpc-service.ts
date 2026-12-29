/**
 * SystemInfoRpcService — OmnitronSystemInfo Netron RPC
 *
 * Exposes real-time system metrics to webapp /system page.
 */

import { Service, Public } from '@omnitron-dev/titan/decorators';
import { CONTROL_PLANE_READ_ROLES } from '../shared/roles.js';
import type { SystemInfoService, SystemSnapshot } from './system-info.service.js';

import type { IOmnitronSystemInfoService } from '../shared/dto/services.js';
import type { DiskSnapshot } from '../shared/dto/system-info.js';

@Service({ name: 'OmnitronSystemInfo' })
export class SystemInfoRpcService implements IOmnitronSystemInfoService {
  constructor(private readonly systemInfo: SystemInfoService) {}

  getSnapshot(options: { fresh: true; section: 'disks' }): Promise<DiskSnapshot>;
  getSnapshot(options?: { fresh?: boolean; section?: never }): Promise<SystemSnapshot>;
  @Public({ auth: { roles: CONTROL_PLANE_READ_ROLES } })
  async getSnapshot(options?: { fresh?: boolean; section?: 'disks' }): Promise<SystemSnapshot | DiskSnapshot> {
    if (options?.section === 'disks') return this.systemInfo.getDiskSnapshot();
    if (options?.section !== undefined) throw Error('Unsupported system snapshot section');
    return this.systemInfo.getSnapshot(options);
  }
}
