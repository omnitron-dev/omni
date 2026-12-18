import type { AuditEntry } from '../../src/services/audit.service.js';

/** Keep the terminal audit signal even if it preceded the response to copy(). */
export class TransferAudit {
  private readonly attempts = new Map<string, PromiseWithResolvers<string>>();

  private attempt(id: string) {
    const signal = this.attempts.get(id) ?? Promise.withResolvers<string>();
    this.attempts.set(id, signal);
    return signal;
  }

  async record({ action, resourceId }: AuditEntry): Promise<void> {
    if (resourceId && /^files\.copy\.(completed|failed|interrupted|cancelled)$/.test(action))
      this.attempt(resourceId).resolve(action);
  }

  async settled(id: string) {
    const action = await this.attempt(id).promise;
    this.attempts.delete(id);
    return action;
  }
}
