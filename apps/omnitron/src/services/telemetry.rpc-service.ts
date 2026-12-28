import { Service, Public } from '@omnitron-dev/titan/decorators';
import { ADMIN_ROLES, CONTROL_PLANE_READ_ROLES } from '../shared/roles.js';
import type { ITelemetryResetService, TelemetryResetScope } from '../shared/dto/telemetry-reset.js';
import type { TelemetryRelayService } from '@omnitron-dev/titan-telemetry-relay';
import type { TelemetryRelayObservation } from '../shared/dto/nodes.js';

@Service({ name: 'OmnitronTelemetry' })
export class TelemetryRpcService implements ITelemetryResetService {
  constructor(private readonly relay: TelemetryRelayService | null, private readonly history?: ITelemetryResetService) {}

  @Public({ auth: { roles: ADMIN_ROLES } })
  async previewReset(data: { scope: TelemetryResetScope }) {
    if (!this.history) throw Error('Telemetry reset requires a PostgreSQL controller with audit storage.');
    return this.history.previewReset(data);
  }

  @Public({ auth: { roles: ADMIN_ROLES } })
  async resetHistory(data: { scope: TelemetryResetScope; review: string }) {
    if (!this.history) throw Error('Telemetry reset requires a PostgreSQL controller with audit storage.');
    return this.history.resetHistory(data);
  }

  @Public({ auth: { roles: ADMIN_ROLES } })
  async resetReceipt(data: { scope: TelemetryResetScope; review: string }) {
    if (!this.history) throw Error('Telemetry reset requires a PostgreSQL controller with audit storage.');
    return this.history.resetReceipt(data);
  }

  @Public({ auth: { roles: CONTROL_PLANE_READ_ROLES } })
  async getRelayStats(): Promise<TelemetryRelayObservation> {
    return this.relay
      ? { state: 'active', stats: this.relay.stats() }
      : { state: 'not-applicable', reason: 'worker-uses-durable-replication' };
  }
}
